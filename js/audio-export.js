// Audio-file export: drives the TTS worker, decides where files split, and writes the output
// either straight into a folder (File System Access API, best for big books) or as downloads/ZIP.
import { safeFileName, formatDuration } from "./text-utils.js";

/* ------------------------------------------------------------------ */
/* Worker wrapper                                                      */
/* ------------------------------------------------------------------ */

export class NeuralVoice {
    constructor() {
        this.worker = null;
        this.pending = new Map();
        this.nextId = 1;
        this.voices = [];
        this.device = null;
        this.loading = null;
        this.onProgress = () => {};
    }

    get ready() { return !!this.device; }

    static async detectDevice() {
        try {
            if (!navigator.gpu) return "wasm";
            const adapter = await navigator.gpu.requestAdapter();
            return adapter ? "webgpu" : "wasm";
        } catch { return "wasm"; }
    }

    ensureWorker() {
        if (this.worker) return;
        this.worker = new Worker(new URL("./tts-worker.js", import.meta.url), { type: "module" });
        this.worker.onmessage = ({ data }) => {
            if (data.type === "progress") { this.onProgress(data); return; }
            const p = this.pending.get(data.id);
            if (!p) return;
            this.pending.delete(data.id);
            data.ok ? p.resolve(data) : p.reject(new Error(data.error));
        };
        this.worker.onerror = (e) => {
            const err = new Error(e.message || "The voice engine crashed (the browser may be out of memory).");
            for (const p of this.pending.values()) p.reject(err);
            this.pending.clear();
            this.reset();
        };
    }

    call(cmd, payload = {}, transfer = []) {
        this.ensureWorker();
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject });
            this.worker.postMessage({ id, cmd, ...payload }, transfer);
        });
    }

    /** Encode samples produced elsewhere (works without the Kokoro model loaded). */
    encode(samples, { sampleRate, silence = 0, encoder = null }) {
        return this.call("encode", { samples, sampleRate, silence, encoder }, [samples.buffer]);
    }

    /** device: "auto" | "webgpu" | "wasm" */
    async load(device = "auto") {
        const wanted = device === "auto" ? await NeuralVoice.detectDevice() : device;
        if (this.device === wanted) return this;
        if (this.loading) return this.loading;
        if (this.device && this.device !== wanted) this.reset();
        // ask the browser not to evict the cached voice model when disk space runs low
        navigator.storage?.persist?.().catch(() => {});
        this.loading = (async () => {
            try {
                const res = await this.call("load", { device: wanted, dtype: wanted === "webgpu" ? "fp32" : "q8" });
                this.voices = res.voices;
                this.device = res.device;
                return this;
            } catch (err) {
                if (wanted === "webgpu" && device === "auto") {
                    // GPU path failed (old driver, blocklisted GPU...) -> fall back to CPU
                    this.reset();
                    const res = await this.call("load", { device: "wasm", dtype: "q8" });
                    this.voices = res.voices;
                    this.device = res.device;
                    return this;
                }
                throw err;
            } finally {
                this.loading = null;
            }
        })();
        return this.loading;
    }

    reset() {
        if (this.worker) this.worker.terminate();
        this.worker = null;
        this.device = null;
        this.pending.clear();
    }

    synth(text, { voice, speed = 1, silence = 0, encoder = null }) {
        return this.call("synth", { text, voice, speed, silence, encoder });
    }

    openEncoder(format, kbps) { return this.call("openEncoder", { format, kbps }); }
    closeEncoder(encoder) { return this.call("closeEncoder", { encoder }); }
}

/* ------------------------------------------------------------------ */
/* File containers: WAV header, ID3 tag, ZIP (store)                   */
/* ------------------------------------------------------------------ */

export function wavHeader(dataBytes, sampleRate = 24000, channels = 1, bits = 16) {
    const h = new DataView(new ArrayBuffer(44));
    const w = (o, s) => [...s].forEach((c, i) => h.setUint8(o + i, c.charCodeAt(0)));
    w(0, "RIFF"); h.setUint32(4, 36 + dataBytes, true); w(8, "WAVE");
    w(12, "fmt "); h.setUint32(16, 16, true); h.setUint16(20, 1, true); h.setUint16(22, channels, true);
    h.setUint32(24, sampleRate, true); h.setUint32(28, sampleRate * channels * bits / 8, true);
    h.setUint16(32, channels * bits / 8, true); h.setUint16(34, bits, true);
    w(36, "data"); h.setUint32(40, dataBytes, true);
    return new Uint8Array(h.buffer);
}

/** ID3v2.3 tag so audiobook/music players show title, book and track number. */
export function id3Tag({ title, album, artist, track, genre = "Audiobook" }) {
    const frames = [];
    const textFrame = (id, value) => {
        if (!value) return;
        const str = String(value);
        const ascii = /^[\x20-\x7E]*$/.test(str);
        let body;
        if (ascii) {
            body = new Uint8Array(1 + str.length);
            body[0] = 0; // ISO-8859-1
            for (let i = 0; i < str.length; i++) body[i + 1] = str.charCodeAt(i);
        } else {
            body = new Uint8Array(1 + 2 + str.length * 2);
            body[0] = 1; body[1] = 0xFF; body[2] = 0xFE; // UTF-16 with BOM
            for (let i = 0; i < str.length; i++) { const c = str.charCodeAt(i); body[3 + i * 2] = c & 0xFF; body[4 + i * 2] = c >> 8; }
        }
        const f = new Uint8Array(10 + body.length);
        for (let i = 0; i < 4; i++) f[i] = id.charCodeAt(i);
        new DataView(f.buffer).setUint32(4, body.length);
        f.set(body, 10);
        frames.push(f);
    };
    textFrame("TIT2", title);
    textFrame("TALB", album);
    textFrame("TPE1", artist);
    textFrame("TPE2", artist);
    textFrame("TRCK", track);
    textFrame("TCON", genre);
    const size = frames.reduce((n, f) => n + f.length, 0);
    const tag = new Uint8Array(10 + size);
    tag.set([0x49, 0x44, 0x33, 3, 0, 0], 0); // "ID3" v2.3
    tag[6] = (size >> 21) & 0x7F; tag[7] = (size >> 14) & 0x7F; tag[8] = (size >> 7) & 0x7F; tag[9] = size & 0x7F;
    let o = 10;
    for (const f of frames) { tag.set(f, o); o += f.length; }
    return tag;
}

const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
        t[n] = c >>> 0;
    }
    return t;
})();
function crc32Update(crc, bytes) {
    crc = ~crc >>> 0;
    for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xFF] ^ (crc >>> 8);
    return ~crc >>> 0;
}

/** Builds an uncompressed ZIP from files given as arrays of byte chunks (MP3/WAV don't compress anyway). */
export function buildZip(files) {
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;
    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    for (const f of files) {
        const name = enc.encode(f.name);
        let crc = 0, size = 0;
        for (const c of f.chunks) { crc = crc32Update(crc, c); size += c.length; }
        const local = new DataView(new ArrayBuffer(30));
        local.setUint32(0, 0x04034b50, true); local.setUint16(4, 20, true); local.setUint16(6, 0x0800, true); // UTF-8 names
        local.setUint16(8, 0, true); local.setUint16(10, dosTime, true); local.setUint16(12, dosDate, true);
        local.setUint32(14, crc, true); local.setUint32(18, size, true); local.setUint32(22, size, true);
        local.setUint16(26, name.length, true); local.setUint16(28, 0, true);
        parts.push(new Uint8Array(local.buffer), name, ...f.chunks);
        const cd = new DataView(new ArrayBuffer(46));
        cd.setUint32(0, 0x02014b50, true); cd.setUint16(4, 20, true); cd.setUint16(6, 20, true); cd.setUint16(8, 0x0800, true);
        cd.setUint16(10, 0, true); cd.setUint16(12, dosTime, true); cd.setUint16(14, dosDate, true);
        cd.setUint32(16, crc, true); cd.setUint32(20, size, true); cd.setUint32(24, size, true);
        cd.setUint16(28, name.length, true); cd.setUint32(42, offset, true);
        central.push(new Uint8Array(cd.buffer), name);
        offset += 30 + name.length + size;
    }
    const cdSize = central.reduce((n, c) => n + c.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, cdSize, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, new Uint8Array(end.buffer)], { type: "application/zip" });
}

export function downloadBlob(blob, name) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

/* ------------------------------------------------------------------ */
/* Output sinks                                                        */
/* ------------------------------------------------------------------ */

/** Writes files directly into a folder the user picked (Chrome/Edge). Uses almost no memory. */
export class FolderSink {
    static get supported() { return typeof window.showDirectoryPicker === "function"; }
    constructor(dir) { this.dir = dir; this.written = []; }
    static async pick(suggestedName) {
        const dir = await window.showDirectoryPicker({ id: "narrator-export", mode: "readwrite", startIn: "music" });
        // put the book in its own sub-folder
        const sub = await dir.getDirectoryHandle(safeFileName(suggestedName), { create: true });
        return new FolderSink(sub);
    }
    get label() { return this.dir.name; }
    async open(name) {
        const handle = await this.dir.getFileHandle(name, { create: true });
        const stream = await handle.createWritable();
        let size = 0;
        return {
            write: async (bytes) => { if (bytes.length) { await stream.write(bytes); size += bytes.length; } },
            writeAt: async (position, bytes) => { await stream.write({ type: "write", position, data: bytes }); },
            close: async () => { await stream.close(); this.written.push({ name, size }); },
            abort: async () => { try { await stream.abort(); } catch { /* ignore */ } try { await this.dir.removeEntry(name); } catch { /* ignore */ } },
        };
    }
    async writeText(name, text) { const f = await this.open(name); await f.write(new TextEncoder().encode(text)); await f.close(); }
    async finish() { return { files: this.written.length, where: `folder "${this.dir.name}"` }; }
}

/** Keeps files in memory, then downloads one file or a ZIP of all of them. */
export class DownloadSink {
    constructor(zipName) { this.zipName = zipName; this.files = []; }
    get label() { return "downloads"; }
    async open(name) {
        const file = { name, chunks: [] };
        return {
            write: async (bytes) => { if (bytes.length) file.chunks.push(bytes); },
            writeAt: async (position, bytes) => { // only used to patch the WAV header at position 0
                if (position === 0 && file.chunks[0]?.length === bytes.length) file.chunks[0] = bytes;
            },
            close: async () => { this.files.push(file); },
            abort: async () => { file.chunks = []; },
        };
    }
    async writeText(name, text) { this.files.push({ name, chunks: [new TextEncoder().encode(text)] }); }
    async finish() {
        const audio = this.files.filter(f => !/\.(txt|m3u)$/i.test(f.name));
        if (audio.length === 1) {
            const f = audio[0];
            downloadBlob(new Blob(f.chunks, { type: f.name.endsWith(".mp3") ? "audio/mpeg" : "audio/wav" }), f.name);
            const chaptersTxt = this.files.find(x => x.name.endsWith(".txt"));
            if (chaptersTxt) setTimeout(() => downloadBlob(new Blob(chaptersTxt.chunks, { type: "text/plain" }), chaptersTxt.name), 800);
            return { files: 1, where: "your Downloads folder" };
        }
        downloadBlob(buildZip(this.files), this.zipName);
        return { files: audio.length, where: `${this.zipName} in your Downloads folder` };
    }
}

/* ------------------------------------------------------------------ */
/* Export job                                                          */
/* ------------------------------------------------------------------ */

/**
 * Plan which segments go into which file.
 * mode: "single" | "chapter" | "duration"
 * Returns [{ name, title, track, items: [{ seg, silence, chapterStart }] }]
 * For "duration" the split points depend on real audio length, so files are opened lazily during export.
 */
export function planExport(book, segments, { chapters, mode, pauses }) {
    const selected = new Set(chapters);
    const items = [];
    for (let i = 0; i < segments.length; i++) {
        const s = segments[i];
        if (!selected.has(s.ch)) continue;
        const next = segments[i + 1];
        const lastOfChapter = !next || next.ch !== s.ch;
        const silence = lastOfChapter ? pauses.chapter : s.isTitle ? pauses.title : s.paraEnd ? pauses.paragraph : pauses.sentence;
        items.push({ seg: i, ch: s.ch, silence, chapterStart: i === 0 || segments[i - 1].ch !== s.ch });
    }
    return items;
}

export class ExportJob extends EventTarget {
    /**
     * opts: { book, segments, chapters:[idx], mode, maxMinutes, format, kbps, voice, speed,
     *         pauses:{sentence,paragraph,title,chapter}, filter, sink, engine }
     */
    constructor(opts) {
        super();
        this.o = opts;
        this.cancelled = false;
        this.paused = false;
        this.resumeWaiters = [];
    }

    pause() { this.paused = true; this.emit("state", { paused: true }); }
    resume() { this.paused = false; this.resumeWaiters.splice(0).forEach(r => r()); this.emit("state", { paused: false }); }
    cancel() { this.cancelled = true; this.resume(); }

    async waitIfPaused() { if (this.paused) await new Promise(r => this.resumeWaiters.push(r)); }

    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }

    async run() {
        const { book, segments, mode, format, kbps, voice, speed, filter, sink, engine } = this.o;
        const maxSeconds = (this.o.maxMinutes || 0) * 60;
        const items = planExport(book, segments, this.o);
        if (!items.length) throw new Error("Nothing selected to export.");
        const totalChars = items.reduce((n, it) => n + segments[it.seg].text.length, 0);
        const ext = format === "mp3" ? "mp3" : "wav";
        const bookName = safeFileName(book.title, 60);
        const artist = book.author || "Local Narrator";
        const chapterCount = new Set(items.map(it => it.ch)).size;
        const pad = (n, total) => String(n).padStart(String(total).length < 2 ? 2 : String(total).length, "0");

        let file = null;          // current output file
        let fileIndex = 0;
        let fileSeconds = 0;
        let totalSeconds = 0;
        let doneChars = 0;
        const started = performance.now();
        let pausedMs = 0;
        const fileList = [];      // for the playlist
        const chapterMarks = [];  // for single-file mode: chapter start times

        const openFile = async (it) => {
            fileIndex++;
            const ch = it.ch;
            const part = file && file.ch === ch && mode === "chapter" ? file.part + 1 : 0;
            const title = mode === "chapter"
                ? `${book.chapters[ch].title}${part ? ` (part ${part + 1})` : ""}`
                : mode === "duration" ? `Part ${fileIndex}` : book.title;
            const name = mode === "single"
                ? `${bookName}.${ext}`
                : `${pad(fileIndex, mode === "chapter" ? chapterCount : 99)} - ${safeFileName(mode === "chapter" ? title : `${book.title} - Part ${fileIndex}`)}.${ext}`;
            const handle = await sink.open(name);
            const { encoder } = await engine.openEncoder(format, kbps);
            let header = null;
            if (format === "mp3") await handle.write(id3Tag({ title, album: book.title, artist, track: mode === "single" ? "" : String(fileIndex) }));
            else { header = wavHeader(0); await handle.write(header); }
            file = { handle, encoder, name, title, ch, part, bytes: 0 };
            fileSeconds = 0;
            fileList.push({ name, title });
            this.emit("file", { name, index: fileIndex });
        };

        const closeFile = async () => {
            if (!file) return;
            const { bytes } = await engine.closeEncoder(file.encoder);
            await file.handle.write(bytes);
            file.bytes += bytes.length;
            if (format === "wav") await file.handle.writeAt(0, wavHeader(file.bytes));
            await file.handle.close();
            fileList[fileList.length - 1].seconds = fileSeconds;
        };

        try {
            for (let k = 0; k < items.length; k++) {
                const it = items[k];
                if (this.paused) { const t = performance.now(); await this.waitIfPaused(); pausedMs += performance.now() - t; }
                if (this.cancelled) throw new DOMException("Export cancelled", "AbortError");

                const prev = items[k - 1];
                const chapterChanged = prev && prev.ch !== it.ch;
                // Split long files at a paragraph break when possible (allow up to 10% overrun to find one).
                const tooLong = prev && maxSeconds > 0 && mode !== "single" && fileSeconds >= maxSeconds &&
                    (chapterChanged || segments[it.seg].para !== segments[prev.seg].para || fileSeconds >= maxSeconds * 1.1);
                const needNew = !file || (mode === "chapter" && chapterChanged) || tooLong;
                if (needNew) { await closeFile(); await openFile(it); }

                if (it.chapterStart) chapterMarks.push({ at: totalSeconds, title: book.chapters[it.ch].title, file: file.name });

                const seg = segments[it.seg];
                const spoken = filter(seg.text);
                const res = await engine.synth(spoken, { voice, speed, silence: it.silence, encoder: file.encoder });
                await file.handle.write(res.bytes);
                file.bytes += res.bytes.length;
                fileSeconds += res.seconds;
                totalSeconds += res.seconds;
                doneChars += seg.text.length;

                const elapsed = (performance.now() - started - pausedMs) / 1000;
                const rate = doneChars / Math.max(elapsed, 0.001);
                this.emit("progress", {
                    fraction: doneChars / totalChars,
                    elapsed,
                    eta: (totalChars - doneChars) / Math.max(rate, 0.001),
                    audioSeconds: totalSeconds,
                    speedFactor: totalSeconds / Math.max(elapsed, 0.001),
                    chapter: book.chapters[it.ch].title,
                    file: file.name,
                    files: fileIndex,
                    segment: it.seg,
                });
            }
            await closeFile();

            // Extras: chapter list for single files, playlist for multi-file exports.
            if (mode === "single" && chapterMarks.length > 1) {
                const lines = chapterMarks.map(m => `${formatDuration(m.at)}  ${m.title}`);
                await sink.writeText(`${bookName} - chapters.txt`, `${book.title}\n\n${lines.join("\n")}\n`);
            } else if (fileList.length > 1) {
                const m3u = ["#EXTM3U", `#PLAYLIST:${book.title}`];
                for (const f of fileList) m3u.push(`#EXTINF:${Math.round(f.seconds || 0)},${f.title}`, f.name);
                await sink.writeText(`${bookName}.m3u`, m3u.join("\n") + "\n");
            }
            const summary = await sink.finish();
            return { ...summary, audioSeconds: totalSeconds, elapsed: (performance.now() - started - pausedMs) / 1000 };
        } catch (err) {
            if (file) { try { await file.handle.abort(); } catch { /* ignore */ } try { await engine.closeEncoder(file.encoder); } catch { /* ignore */ } }
            throw err;
        }
    }
}
