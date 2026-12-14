// Live narration with a neural voice (Chatterbox on the local server, or Kokoro in the browser).
// Same events and methods as SpeechPlayer, so the app can switch between them:
//   events: position {index, charIndex, word}, state {state}, segmentend {index}, ended, error {message}, buffering {on}
//
// Sentences are generated a little ahead of playback and played through an <audio> element,
// which keeps the pitch natural when the speed is changed.
import { wavHeader } from "./audio-export.js";

const AHEAD = 2;        // sentences generated ahead of the one playing
const KEEP_BEHIND = 1;  // clips kept for instant "back" jumps

export class NeuralPlayer extends EventTarget {
    /** synth(text) -> Promise<{ samples: Float32Array, sampleRate }> */
    constructor(synth) {
        super();
        this.synth = synth;
        this.segments = [];
        this.index = 0;
        this.offset = 0;
        this.state = "idle";
        this.rate = 1;
        this.volume = 1;
        this.filter = (t) => t;
        this.cpsAt1x = 15;
        this.gen = 0;
        this.clips = new Map();   // index -> { promise, url, seconds }
        this.queue = [];          // indexes waiting for synthesis (one runs at a time)
        this.working = false;
        this.audio = new Audio();
        this.audio.preload = "auto";
        this.audio.preservesPitch = true;
        this.audio.addEventListener("ended", () => this.onEnded());
        this.audio.addEventListener("timeupdate", () => this.onTime());
        this.audio.addEventListener("error", () => {
            if (this.state === "playing" && this.audio.src) this.emit("error", { message: "Couldn't play the generated audio." });
        });
    }

    get playing() { return this.state === "playing"; }

    setSegments(segments, index = 0) {
        this.stop();
        this.clearClips();
        this.segments = segments;
        this.index = Math.max(0, Math.min(index, segments.length - 1));
    }

    /** Use a different voice: drop generated audio and continue from the current sentence. */
    setSynth(synth) {
        const wasPlaying = this.state === "playing";
        this.gen++;
        this.audio.pause();
        this.clearClips();
        this.synth = synth;
        if (wasPlaying) this.playCurrent();
    }

    play() {
        if (!this.segments.length) return;
        if (this.state === "paused" && this.audio.src && this.currentClipIndex === this.index && !this.audio.ended) {
            this.setState("playing");
            this.audio.play().catch((e) => this.playFailed(e));
            return;
        }
        this.setState("playing");
        this.playCurrent();
    }

    pause() {
        if (this.state !== "playing") return;
        this.audio.pause();
        this.setState("paused");
    }

    toggle() { this.state === "playing" ? this.pause() : this.play(); }

    stop() {
        this.gen++;
        this.audio.pause();
        this.currentClipIndex = -1;
        if (this.state !== "idle") this.setState("idle");
    }

    seek(index) {
        if (!this.segments.length) return;
        this.gen++;
        this.audio.pause();
        this.currentClipIndex = -1;
        this.index = Math.max(0, Math.min(index, this.segments.length - 1));
        this.offset = 0;
        this.emit("position", { index: this.index, charIndex: 0 });
        if (this.state === "playing") this.playCurrent();
        else if (this.state === "idle") this.setState("paused");
    }

    refresh() {
        // speech filter / pronunciation changed: regenerate upcoming audio
        this.clearClips();
        if (this.state === "playing") this.seek(this.index);
    }

    setRate(rate) { this.rate = rate; this.audio.playbackRate = rate; }
    setVolume(v) { this.volume = v; this.audio.volume = v; }

    async playCurrent() {
        const gen = ++this.gen;
        const seg = this.segments[this.index];
        if (!seg) { this.finish(); return; }
        this.emit("position", { index: this.index, charIndex: 0 });
        this.prefetch();
        let clip = this.clips.get(this.index);
        if (!clip) { this.request(this.index); clip = this.clips.get(this.index); }
        const ready = clip.url !== undefined;
        if (!ready) this.emit("buffering", { on: true });
        try {
            await clip.promise;
        } catch (err) {
            if (gen !== this.gen) return;
            this.emit("buffering", { on: false });
            this.emit("error", { message: err.message || String(err) });
            this.setState("paused");
            return;
        }
        if (gen !== this.gen || this.state !== "playing") return;
        this.emit("buffering", { on: false });
        if (!clip.url) { this.advance(); return; } // nothing to say (filtered-out text)
        this.currentClipIndex = this.index;
        this.audio.src = clip.url;
        this.audio.playbackRate = this.rate;
        this.audio.volume = this.volume;
        this.clipStartedAt = performance.now();
        this.audio.play().catch((e) => this.playFailed(e));
    }

    playFailed(err) {
        if (err?.name === "AbortError") return; // superseded by a newer play()
        this.emit("error", { message: err?.name === "NotAllowedError" ? "The browser blocked audio. Click Play again." : `Playback error: ${err?.message || err}` });
        this.setState("paused");
    }

    onEnded() {
        if (this.state !== "playing" || this.currentClipIndex !== this.index) return;
        const clip = this.clips.get(this.index);
        if (clip?.seconds) this.learnSpeed(this.segments[this.index].text.length, clip.seconds);
        this.advance();
    }

    onTime() {
        if (this.state !== "playing" || this.currentClipIndex !== this.index || !this.audio.duration) return;
        // No word timings from the model: estimate the word from the position in the clip.
        const seg = this.segments[this.index];
        const clip = this.clips.get(this.index);
        const speechSecs = clip?.speechSeconds || this.audio.duration;
        const frac = Math.min(1, this.audio.currentTime / speechSecs);
        const charIndex = Math.floor(frac * seg.text.length);
        this.offset = charIndex;
        const m = /\S+/g;
        let word = null, w;
        while ((w = m.exec(seg.text))) { if (w.index + w[0].length > charIndex) { word = { start: w.index, length: w[0].length }; break; } }
        this.emit("position", { index: this.index, charIndex, word });
    }

    advance() {
        if (this.state !== "playing") return;
        if (this.index + 1 >= this.segments.length) { this.finish(); return; }
        this.index++;
        this.emit("segmentend", { index: this.index - 1 });
        if (this.state === "playing") this.playCurrent();
    }

    finish() {
        this.gen++;
        this.offset = 0;
        this.currentClipIndex = -1;
        this.setState("idle");
        this.emit("ended", {});
    }

    /* ---------------- generation queue ---------------- */

    prefetch() {
        for (let i = this.index; i <= Math.min(this.segments.length - 1, this.index + AHEAD); i++) {
            if (!this.clips.has(i)) this.request(i);
        }
        // forget clips we've moved past (or jumped away from)
        for (const [i, clip] of this.clips) {
            if (i < this.index - KEEP_BEHIND || i > this.index + AHEAD + 2) {
                if (clip.url) URL.revokeObjectURL(clip.url);
                this.clips.delete(i);
            }
        }
        this.queue = this.queue.filter(i => this.clips.has(i));
    }

    request(i) {
        let resolve, reject;
        const clip = { promise: new Promise((res, rej) => { resolve = res; reject = rej; }) };
        clip.promise.catch(() => {}); // handled in playCurrent
        clip.resolve = resolve; clip.reject = reject;
        this.clips.set(i, clip);
        // the sentence that is needed now jumps the queue
        if (i === this.index) this.queue.unshift(i); else this.queue.push(i);
        this.pump();
    }

    async pump() {
        if (this.working) return;
        this.working = true;
        try {
            while (this.queue.length) {
                const i = this.queue.shift();
                const clip = this.clips.get(i);
                if (!clip || clip.url !== undefined) continue;
                const seg = this.segments[i];
                const synth = this.synth;
                const text = this.filter(seg.text).trim();
                try {
                    if (!text) { clip.url = null; clip.resolve(); continue; }
                    const { samples, sampleRate } = await synth(text);
                    if (this.clips.get(i) !== clip || this.synth !== synth) { clip.reject(new Error("stale")); continue; }
                    const pause = seg.isTitle ? 0.8 : seg.paraEnd ? 0.45 : 0.15;
                    const { blob, seconds, speechSeconds } = toWav(samples, sampleRate, pause);
                    clip.url = URL.createObjectURL(blob);
                    clip.seconds = speechSeconds;
                    clip.speechSeconds = speechSeconds;
                    clip.totalSeconds = seconds;
                    clip.resolve();
                } catch (err) {
                    this.clips.delete(i);
                    clip.reject(err);
                }
            }
        } finally {
            this.working = false;
        }
    }

    clearClips() {
        for (const clip of this.clips.values()) if (clip.url) URL.revokeObjectURL(clip.url);
        this.clips.clear();
        this.queue = [];
    }

    learnSpeed(chars, seconds) {
        if (chars < 30 || seconds < 0.8) return;
        const cps = chars / seconds;
        if (cps > 5 && cps < 40) this.cpsAt1x = this.cpsAt1x * 0.8 + cps * 0.2;
    }

    setState(state) {
        if (this.state === state) return;
        this.state = state;
        this.emit("state", { state });
    }

    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}

/** Float32 samples -> 16-bit WAV blob, with edge silence trimmed and a pause appended. */
function toWav(samples, sampleRate, pauseSeconds) {
    let start = 0, end = samples.length;
    const th = 0.004;
    while (start < end && Math.abs(samples[start]) < th) start++;
    while (end > start && Math.abs(samples[end - 1]) < th) end--;
    const keep = Math.round(sampleRate * 0.03);
    start = Math.max(0, start - keep); end = Math.min(samples.length, end + keep);
    const speech = end - start;
    const pad = Math.round(pauseSeconds * sampleRate);
    const pcm = new Int16Array(speech + pad);
    for (let i = 0; i < speech; i++) {
        const s = Math.max(-1, Math.min(1, samples[start + i]));
        pcm[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    const blob = new Blob([wavHeader(pcm.byteLength, sampleRate), pcm.buffer], { type: "audio/wav" });
    return { blob, seconds: pcm.length / sampleRate, speechSeconds: speech / sampleRate };
}
