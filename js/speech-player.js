// Live narration with the browser's built-in voices (Web Speech API).
//
// Design notes (these fix the bugs in the first version):
//  * One utterance per sentence-sized segment. Chrome silently cuts off long utterances
//    (~15 s with some voices), and short utterances make seeking/highlighting precise.
//  * Every utterance carries a generation number. Calling speechSynthesis.cancel() fires
//    "interrupted"/"canceled" errors and sometimes "end" on the *old* utterance; events from
//    an old generation are ignored instead of being treated as the end of the book.
//  * Pause is implemented as cancel + remember position, because speechSynthesis.pause()
//    is unreliable in Chrome (it never resumes with some voices) and does nothing on Android.

const synth = typeof window !== "undefined" ? window.speechSynthesis : null;

export class SpeechPlayer extends EventTarget {
    constructor() {
        super();
        this.segments = [];
        this.index = 0;          // current segment
        this.offset = 0;         // char offset inside the (filtered) segment text to resume from
        this.state = "idle";     // idle | playing | paused
        this.rate = 1;
        this.pitch = 1;
        this.volume = 1;
        this.voice = null;
        this.filter = (t) => t;
        this.gen = 0;
        this.utterance = null;   // keep a reference: Chrome garbage-collects utterances and drops their events
        this.spokenText = "";
        this.speakStartedAt = 0;
        this.lastEventAt = 0;
        this.cpsAt1x = 15;       // learned speaking speed (chars/sec at rate 1)
        this.watchdog = null;
    }

    static get supported() { return !!synth && typeof SpeechSynthesisUtterance !== "undefined"; }

    static getVoices() { return synth ? synth.getVoices() : []; }

    setSegments(segments, index = 0) {
        this.stop();
        this.segments = segments;
        this.index = Math.max(0, Math.min(index, segments.length - 1));
        this.offset = 0;
    }

    get playing() { return this.state === "playing"; }

    play() {
        if (!this.segments.length) return;
        if (this.index >= this.segments.length) { this.index = 0; this.offset = 0; }
        this.setState("playing");
        this.speakCurrent();
    }

    pause() {
        if (this.state !== "playing") return;
        this.gen++;
        synth.cancel();
        this.setState("paused");
    }

    toggle() { this.state === "playing" ? this.pause() : this.play(); }

    stop() {
        this.gen++;
        if (synth) synth.cancel();
        this.offset = 0;
        if (this.state !== "idle") this.setState("idle");
    }

    /** Jump to a segment. Keeps playing if we were playing. */
    seek(index, { offset = 0 } = {}) {
        if (!this.segments.length) return;
        this.index = Math.max(0, Math.min(index, this.segments.length - 1));
        this.offset = offset;
        this.emit("position", { index: this.index, charIndex: 0 });
        if (this.state === "playing") {
            this.gen++;
            synth.cancel();
            // Chrome sometimes ignores speak() issued in the same tick as cancel()
            const g = this.gen;
            setTimeout(() => { if (g === this.gen && this.state === "playing") this.speakCurrent(); }, 60);
        }
    }

    /** Re-speak the current sentence with new settings (voice/rate changes). */
    refresh() {
        if (this.state === "playing") this.seek(this.index, { offset: this.offset });
    }

    setRate(rate) { this.rate = rate; this.refresh(); }
    setVoice(voice) { this.voice = voice; this.refresh(); }

    speakCurrent() {
        const seg = this.segments[this.index];
        if (!seg) { this.finish(); return; }
        const fullText = this.filter(seg.text);
        if (!fullText.trim() || this.offset >= fullText.length) {
            // nothing speakable here (e.g. a citation that was filtered out)
            this.offset = 0;
            this.advance();
            return;
        }
        const gen = ++this.gen;
        const base = this.offset;
        const text = fullText.slice(base);
        const u = new SpeechSynthesisUtterance(text);
        u.rate = this.rate;
        u.pitch = this.pitch;
        u.volume = this.volume;
        if (this.voice) { u.voice = this.voice; u.lang = this.voice.lang; }
        const sameText = fullText === seg.text;

        u.onstart = () => {
            if (gen !== this.gen) return;
            this.speakStartedAt = performance.now();
            this.lastEventAt = this.speakStartedAt;
            this.emit("position", { index: this.index, charIndex: base });
        };
        u.onboundary = (e) => {
            if (gen !== this.gen || e.name === "sentence") return;
            this.lastEventAt = performance.now();
            this.offset = base + e.charIndex;
            this.emit("position", {
                index: this.index,
                charIndex: this.offset,
                // word highlighting only when the spoken text equals the displayed text
                word: sameText ? { start: this.offset, length: e.charLength || wordLengthAt(fullText, this.offset) } : null,
            });
        };
        u.onend = () => {
            if (gen !== this.gen) return;
            this.learnSpeed(text.length);
            this.offset = 0;
            this.advance();
        };
        u.onerror = (e) => {
            if (gen !== this.gen) return;
            if (e.error === "interrupted" || e.error === "canceled") return; // caused by our own cancel()
            this.emit("error", { message: speechErrorMessage(e.error) });
            if (e.error === "synthesis-failed" || e.error === "text-too-long") { this.offset = 0; this.advance(); return; }
            this.gen++;
            this.setState("paused");
        };

        this.utterance = u;
        this.spokenText = text;
        this.emit("position", { index: this.index, charIndex: base }); // highlight now, not when audio starts
        this.speakStartedAt = performance.now();
        this.lastEventAt = this.speakStartedAt;
        if (synth.paused) synth.resume(); // a stale global pause would swallow speak()
        synth.speak(u);
        this.startWatchdog(gen, text.length);
    }

    advance() {
        if (this.state !== "playing") return;
        if (this.index + 1 >= this.segments.length) { this.finish(); return; }
        this.index++;
        this.emit("segmentend", { index: this.index - 1 });
        if (this.state === "playing") this.speakCurrent(); // a sleep timer may have paused us in "segmentend"
    }

    finish() {
        this.gen++;
        this.index = this.segments.length - 1;
        this.offset = 0;
        this.setState("idle");
        this.emit("ended", {});
    }

    /** Chrome occasionally never fires "end" (or never starts). Detect that and move on. */
    startWatchdog(gen, chars) {
        clearInterval(this.watchdog);
        const expected = (chars / (this.cpsAt1x * this.rate)) * 1000;
        this.watchdog = setInterval(() => {
            if (gen !== this.gen || this.state !== "playing") { clearInterval(this.watchdog); return; }
            const now = performance.now();
            const silentTooLong = !synth.speaking && !synth.pending && now - this.lastEventAt > 1500;
            const wayOverdue = now - this.speakStartedAt > expected * 3 + 8000 && now - this.lastEventAt > 4000;
            if (silentTooLong || wayOverdue) {
                clearInterval(this.watchdog);
                this.gen++;
                synth.cancel();
                this.offset = 0;
                this.advance();
            }
        }, 500);
    }

    learnSpeed(chars) {
        const secs = (performance.now() - this.speakStartedAt) / 1000;
        if (chars < 30 || secs < 0.8) return;
        const cps = chars / secs / this.rate;
        if (cps > 5 && cps < 40) this.cpsAt1x = this.cpsAt1x * 0.85 + cps * 0.15;
    }

    setState(state) {
        if (this.state === state) return;
        this.state = state;
        if (state !== "playing") clearInterval(this.watchdog);
        this.emit("state", { state });
    }

    emit(type, detail) { this.dispatchEvent(new CustomEvent(type, { detail })); }
}

function wordLengthAt(text, i) {
    const m = /^[^\s]+/.exec(text.slice(i));
    return m ? m[0].length : 0;
}

function speechErrorMessage(code) {
    switch (code) {
        case "not-allowed": return "The browser blocked speech. Click Play again (browsers need a click before audio can start).";
        case "audio-busy": return "The audio device is busy. Close other apps using it and press Play.";
        case "audio-hardware": return "No audio output device found.";
        case "network": return "This voice needs an internet connection. Pick a local voice or reconnect.";
        case "synthesis-unavailable": return "No speech engine is available. Install a voice in your OS settings.";
        case "language-unavailable": case "voice-unavailable": return "That voice isn't available. Pick another voice.";
        default: return `Speech error: ${code || "unknown"}`;
    }
}

/** Wait until the browser has loaded its voice list (it arrives asynchronously in Chrome). */
export function whenVoicesReady(timeoutMs = 3000) {
    return new Promise((resolve) => {
        if (!synth) { resolve([]); return; }
        const voices = synth.getVoices();
        if (voices.length) { resolve(voices); return; }
        const done = () => { synth.removeEventListener("voiceschanged", done); resolve(synth.getVoices()); };
        synth.addEventListener("voiceschanged", done);
        setTimeout(done, timeoutMs);
    });
}
