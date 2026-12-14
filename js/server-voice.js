// Client for the Chatterbox natural voice hosted by serve.py on your own GPU (/api/tts/*).
// Exposes the same synth/openEncoder/closeEncoder interface as NeuralVoice, so ExportJob
// and the live player can use either engine.

export class ServerVoice {
    /** encoderHost: a NeuralVoice, used only for its MP3/WAV encoder (no Kokoro model needed). */
    constructor(encoderHost) {
        this.encoderHost = encoderHost;
        this.info = { installed: false, loaded: false, voices: [] };
        this.loading = null;
    }

    get installed() { return !!this.info.installed; }
    get ready() { return !!this.info.loaded; }
    get voices() { return this.info.voices || []; }

    async refresh() {
        try {
            const res = await fetch("/api/tts/status", { cache: "no-store" });
            this.info = res.ok ? await res.json() : { installed: false, voices: [] };
        } catch {
            this.info = { installed: false, voices: [] };
        }
        return this.info;
    }

    async load() {
        if (this.ready) return this;
        if (!this.loading) {
            this.loading = (async () => {
                try {
                    const res = await fetch("/api/tts/load", { method: "POST" });
                    const data = await res.json();
                    if (!res.ok) throw new Error(data.error || "Couldn't load Chatterbox");
                    this.info = data;
                    return this;
                } finally {
                    this.loading = null;
                }
            })();
        }
        return this.loading;
    }

    /** Raw audio for one sentence: { samples: Float32Array, sampleRate, seconds }. */
    async synthSamples(text, voice = "default") {
        const res = await fetch("/api/tts/synth", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ text, voice }),
        });
        if (!res.ok) {
            let msg = `Chatterbox error (${res.status})`;
            try { msg = (await res.json()).error || msg; } catch { /* not JSON */ }
            throw new Error(msg);
        }
        const sampleRate = +(res.headers.get("X-Sample-Rate") || 24000);
        const samples = new Float32Array(await res.arrayBuffer());
        return { samples, sampleRate, seconds: samples.length / sampleRate };
    }

    /** Same contract as NeuralVoice.synth (speed is not supported by Chatterbox and is ignored). */
    async synth(text, { voice, silence = 0, encoder = null } = {}) {
        const { samples, sampleRate } = await this.synthSamples(text, voice);
        return this.encoderHost.encode(samples, { sampleRate, silence, encoder });
    }

    openEncoder(format, kbps) { return this.encoderHost.openEncoder(format, kbps); }
    closeEncoder(encoder) { return this.encoderHost.closeEncoder(encoder); }

    async addVoice(file, name) {
        const ext = (/\.[a-z0-9]+$/i.exec(file.name) || [".wav"])[0];
        const res = await fetch(`/api/tts/voices?name=${encodeURIComponent(name)}&ext=${encodeURIComponent(ext)}`, {
            method: "POST",
            body: file,
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || "Couldn't add that voice");
        this.info = data;
        return data.added;
    }

    async deleteVoice(id) {
        const res = await fetch(`/api/tts/voices/delete?id=${encodeURIComponent(id)}`, { method: "POST" });
        const data = await res.json();
        if (res.ok) this.info = data;
    }
}
