// Web worker: neural text-to-speech (Kokoro-82M via kokoro-js / transformers.js) + MP3 encoding.
// Runs off the main thread so the page stays responsive while a whole book is rendered.
//
// Messages in:  { id, cmd: "load", device, dtype }
//               { id, cmd: "synth", text, voice, speed, silence, encoder }   encoder: id from "openEncoder" or null
//               { id, cmd: "openEncoder", format: "mp3"|"wav", kbps }
//               { id, cmd: "closeEncoder", encoder }
// Messages out: { type: "progress", file, loaded, total }   (model download)
//               { id, ok: true, ... } | { id, ok: false, error }

const KOKORO_URL = "https://cdn.jsdelivr.net/npm/kokoro-js@1.2.1/dist/kokoro.web.js";
const LAME_URL = "https://cdn.jsdelivr.net/npm/@breezystack/lamejs@1.2.7/dist/lamejs.js";
const MODEL_ID = "onnx-community/Kokoro-82M-v1.0-ONNX";
const SAMPLE_RATE = 24000;

let tts = null;
let lame = null;
let device = null;
const encoders = new Map();
let nextEncoderId = 1;

// Commands run strictly one after another: the ONNX session can't run two generations at once,
// and live listening + export may both send requests.
let queue = Promise.resolve();
self.onmessage = ({ data }) => {
    queue = queue.then(() => handle(data));
};

async function handle(data) {
    const { id, cmd } = data;
    try {
        let result;
        switch (cmd) {
            case "load": result = await load(data); break;
            case "synth": result = await synth(data); break;
            case "encode": result = await encode(data); break;
            case "openEncoder": result = await openEncoder(data); break;
            case "closeEncoder": result = closeEncoder(data); break;
            default: throw new Error(`Unknown command ${cmd}`);
        }
        const transfer = result && result.bytes ? [result.bytes.buffer] : result && result.samples ? [result.samples.buffer] : [];
        self.postMessage({ id, ok: true, ...result }, transfer);
    } catch (err) {
        self.postMessage({ id, ok: false, error: String(err?.message || err) });
    }
}

/**
 * Model cache in the Origin Private File System. transformers.js normally uses the Cache API,
 * but Chrome refuses to store the 330 MB GPU model there ("Unexpected internal error"), which
 * meant re-downloading it on every visit. OPFS handles big files and streams them back from disk.
 */
const opfsCache = {
    async dir() {
        const root = await navigator.storage.getDirectory();
        return root.getDirectoryHandle("model-cache", { create: true });
    },
    name(key) { return String(key).replace(/^https?:\/\//, "").replace(/[^a-z0-9._-]+/gi, "_").slice(-180); },
    async match(key) {
        try {
            const file = await (await (await this.dir()).getFileHandle(this.name(key))).getFile();
            if (!file.size) return undefined;
            return new Response(file, { headers: { "content-length": String(file.size) } });
        } catch { return undefined; }
    },
    async put(key, response) {
        const dir = await this.dir();
        const name = this.name(key);
        try {
            // write to a temp file first so an interrupted download never looks complete
            const tmp = await dir.getFileHandle(name + ".part", { create: true });
            const writable = await tmp.createWritable();
            await response.body.pipeTo(writable);
            if (typeof tmp.move === "function") await tmp.move(name);
            else {
                const final = await (await dir.getFileHandle(name, { create: true })).createWritable();
                await (await tmp.getFile()).stream().pipeTo(final);
                await dir.removeEntry(name + ".part");
            }
        } catch (err) {
            console.warn("Could not cache", key, err);
            try { await dir.removeEntry(name + ".part"); } catch { /* ignore */ }
        }
    },
};

// kokoro-js doesn't expose transformers.js' cache settings, so serve model files through fetch():
// from OPFS when we have them, otherwise download while saving a copy.
if (navigator.storage?.getDirectory) {
    const networkFetch = self.fetch.bind(self);
    self.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (!/^https:\/\/huggingface\.co\/.+\/resolve\//.test(url)) return networkFetch(input, init);
        const cached = await opfsCache.match(url);
        if (cached) return cached;
        const res = await networkFetch(input, init);
        if (!res.ok || !res.body) return res;
        const [forCaller, forCache] = res.body.tee();
        opfsCache.put(url, new Response(forCache));
        return new Response(forCaller, { status: res.status, statusText: res.statusText, headers: res.headers });
    };
}

async function load({ device: wanted, dtype }) {
    if (tts && device === wanted) return { voices: listVoices(), device };
    const { KokoroTTS } = await import(KOKORO_URL);
    const progress = new Map();
    tts = await KokoroTTS.from_pretrained(MODEL_ID, {
        dtype,
        device: wanted,
        progress_callback: (p) => {
            if (p.status === "progress" && p.total) {
                progress.set(p.file, { loaded: p.loaded, total: p.total });
                let loaded = 0, total = 0;
                for (const v of progress.values()) { loaded += v.loaded; total += v.total; }
                self.postMessage({ type: "progress", loaded, total, file: p.file });
            }
        },
    });
    device = wanted;
    // Warm-up (compiles GPU shaders) so the first real sentence isn't slow.
    await tts.generate("Hello.", { voice: "af_heart" });
    return { voices: listVoices(), device };
}

function listVoices() {
    return Object.entries(tts.voices).map(([id, v]) => ({
        id,
        name: v.name || id,
        language: v.language || (id[0] === "b" ? "en-gb" : "en-us"),
        gender: v.gender || "",
        grade: v.overallGrade || "",
    }));
}

/** Generate one segment. Returns encoded bytes (if an encoder is given) or raw Float32 samples. */
async function synth({ text, voice, speed = 1, silence = 0, encoder }) {
    if (!tts) throw new Error("Voice model not loaded");
    const clean = text.trim();
    const samples = clean ? (await tts.generate(clean, { voice, speed })).audio : new Float32Array(0);
    return finish(samples, silence, encoder);
}

/** Encode audio made elsewhere (the Chatterbox server) with the same trimming/padding as Kokoro audio. */
async function encode({ samples, sampleRate = SAMPLE_RATE, silence = 0, encoder }) {
    if (sampleRate !== SAMPLE_RATE) samples = resample(samples, sampleRate, SAMPLE_RATE);
    return finish(samples, silence, encoder);
}

function resample(samples, from, to) {
    const out = new Float32Array(Math.round(samples.length * to / from));
    const ratio = from / to;
    for (let i = 0; i < out.length; i++) {
        const x = i * ratio, i0 = Math.floor(x), f = x - i0;
        out[i] = (samples[i0] || 0) * (1 - f) + (samples[i0 + 1] || 0) * f;
    }
    return out;
}

function finish(raw, silence, encoder) {
    let samples = raw.length ? trimSilence(raw) : raw;
    const padding = Math.round(silence * SAMPLE_RATE);
    if (padding > 0) {
        const padded = new Float32Array(samples.length + padding);
        padded.set(samples);
        samples = padded;
    }
    const seconds = samples.length / SAMPLE_RATE;
    if (encoder == null) return { samples, seconds, sampleRate: SAMPLE_RATE };
    const enc = encoders.get(encoder);
    if (!enc) throw new Error("Encoder closed");
    return { bytes: enc.encode(samples), seconds };
}

/** Kokoro leaves a little silence at both ends; trim it so our own pauses are consistent. */
function trimSilence(samples, threshold = 0.004) {
    let start = 0, end = samples.length;
    while (start < end && Math.abs(samples[start]) < threshold) start++;
    while (end > start && Math.abs(samples[end - 1]) < threshold) end--;
    const keep = Math.round(SAMPLE_RATE * 0.03); // keep 30 ms so plosives aren't clipped
    start = Math.max(0, start - keep);
    end = Math.min(samples.length, end + keep);
    return samples.slice(start, end);
}

function toInt16(samples) {
    const out = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) {
        const s = Math.max(-1, Math.min(1, samples[i]));
        out[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return out;
}

async function openEncoder({ format, kbps = 64 }) {
    const id = nextEncoderId++;
    if (format === "mp3") {
        lame = lame || await import(LAME_URL);
        const mp3 = new lame.Mp3Encoder(1, SAMPLE_RATE, kbps);
        encoders.set(id, {
            encode: (samples) => {
                const pcm = toInt16(samples);
                const parts = [];
                const BLOCK = 1152 * 20;
                for (let i = 0; i < pcm.length; i += BLOCK) {
                    const chunk = mp3.encodeBuffer(pcm.subarray(i, i + BLOCK));
                    if (chunk.length) parts.push(chunk);
                }
                return concat(parts);
            },
            flush: () => new Uint8Array(mp3.flush()),
        });
    } else {
        encoders.set(id, {
            encode: (samples) => new Uint8Array(toInt16(samples).buffer),
            flush: () => new Uint8Array(0),
        });
    }
    return { encoder: id, sampleRate: SAMPLE_RATE };
}

function closeEncoder({ encoder }) {
    const enc = encoders.get(encoder);
    encoders.delete(encoder);
    return { bytes: enc ? enc.flush() : new Uint8Array(0) };
}

function concat(parts) {
    let n = 0;
    for (const p of parts) n += p.length;
    const out = new Uint8Array(n);
    let o = 0;
    for (const p of parts) { out.set(p, o); o += p.length; }
    return out;
}
