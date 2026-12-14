import { parseFile, parsePastedText, ACCEPT_ATTR } from "./parsers.js";
import { buildSegments, bookStats, chapterChars, makeSpeechFilter, formatDuration, estimateSeconds, safeFileName } from "./text-utils.js";
import { SpeechPlayer, whenVoicesReady } from "./speech-player.js";
import { NeuralVoice, ExportJob, FolderSink, DownloadSink, wavHeader } from "./audio-export.js";
import { ServerVoice } from "./server-voice.js";
import { NeuralPlayer } from "./neural-player.js";
import * as library from "./library.js";

/* ------------------------------------------------------------------ */
/* State                                                               */
/* ------------------------------------------------------------------ */

const DEFAULTS = {
    systemVoice: "", listenVoice: "", rate: 1, pitch: 1, volume: 1,
    readTitles: true, autoScroll: true, highlightWords: true,
    skipUrls: true, skipCitations: true, pronunciations: "",
    neuralVoice: "", neuralSpeed: 1, device: "auto",
    exportMode: "chapter", maxMinutes: 60, splitLong: false, format: "mp3", kbps: "64",
    destination: FolderSink.supported ? "folder" : "download",
    pauseSentence: 0.2, pauseParagraph: 0.6, pauseTitle: 1.0, pauseChapter: 2.0,
};
const KOKORO_CPS = 16;     // Kokoro speaks about 16 characters per second at 1x
const CHATTERBOX_CPS = 15;

// Kokoro's English voices with the quality grades from the model card (best first within each group).
const KOKORO_VOICES = [
    ["af_heart", "Heart", "female", "US", "A"], ["af_bella", "Bella", "female", "US", "A-"], ["af_nicole", "Nicole", "female", "US", "B-"],
    ["af_aoede", "Aoede", "female", "US", "C+"], ["af_kore", "Kore", "female", "US", "C+"], ["af_sarah", "Sarah", "female", "US", "C+"],
    ["af_alloy", "Alloy", "female", "US", "C"], ["af_nova", "Nova", "female", "US", "C"], ["af_sky", "Sky", "female", "US", "C-"],
    ["af_jessica", "Jessica", "female", "US", "D"], ["af_river", "River", "female", "US", "D"],
    ["am_fenrir", "Fenrir", "male", "US", "C+"], ["am_michael", "Michael", "male", "US", "C+"], ["am_puck", "Puck", "male", "US", "C+"],
    ["am_echo", "Echo", "male", "US", "D"], ["am_eric", "Eric", "male", "US", "D"], ["am_liam", "Liam", "male", "US", "D"], ["am_onyx", "Onyx", "male", "US", "D"],
    ["am_adam", "Adam", "male", "US", "F+"],
    ["bf_emma", "Emma", "female", "UK", "B-"], ["bf_isabella", "Isabella", "female", "UK", "C"], ["bf_alice", "Alice", "female", "UK", "D"], ["bf_lily", "Lily", "female", "UK", "D"],
    ["bm_fable", "Fable", "male", "UK", "C"], ["bm_george", "George", "male", "UK", "C"], ["bm_lewis", "Lewis", "male", "UK", "D+"], ["bm_daniel", "Daniel", "male", "UK", "D"],
];

const settings = library.loadSettings(DEFAULTS);
if (settings.neuralVoice && !settings.neuralVoice.includes(":")) settings.neuralVoice = "kk:" + settings.neuralVoice; // old setting format
const speechPlayer = new SpeechPlayer();
const neuralPlayer = new NeuralPlayer(null);
let player = speechPlayer;   // the active player
const neural = new NeuralVoice();        // Kokoro (in-browser) + the MP3/WAV encoder
const server = new ServerVoice(neural);  // Chatterbox (local GPU, via serve.py)

let book = null;        // { id, title, author, format, chapters }
let segments = [];
let segStart = [];      // cumulative char offset of each segment (for time/seek maths)
let totalChars = 0;
let renderedChapter = -1;
let activeSegEl = null;
let exportJob = null;
let exportSelection = new Set();
let sleepTimer = null;
let sleepDeadline = 0;
let wakeLock = null;
let likelyDevice = "wasm";
NeuralVoice.detectDevice().then((d) => { likelyDevice = d; if (book) updateExportUi(); });

const $ = (id) => document.getElementById(id);
const el = {
    fileInput: $("file-input"), openBtn: $("open-btn"), pasteBtn: $("paste-btn"),
    dropZone: $("drop-zone"), dropOverlay: $("drop-overlay"), loading: $("loading"), loadingText: $("loading-text"), loadingBar: $("loading-bar"),
    reader: $("reader"), status: $("status"), toast: $("toast"),
    bookCard: $("book-card"), bookTitle: $("book-title"), bookAuthor: $("book-author"), bookFormat: $("book-format"), bookStats: $("book-stats"),
    chaptersCard: $("chapters-card"), chapterList: $("chapter-list"), chapterCount: $("chapter-count"),
    libraryList: $("library-list"), libraryEmpty: $("library-empty"),
    play: $("play-btn"), stop: $("stop-btn"), back10: $("back10-btn"), back30: $("back30-btn"), fwd10: $("fwd10-btn"), fwd30: $("fwd30-btn"),
    prevCh: $("prev-ch-btn"), nextCh: $("next-ch-btn"), seek: $("seek"), elapsed: $("time-elapsed"), total: $("time-total"), nowChapter: $("now-chapter"),
    systemVoice: $("system-voice"), rate: $("rate"), rateLabel: $("rate-label"), sleep: $("sleep"), sleepLeft: $("sleep-left"),
};

/* ------------------------------------------------------------------ */
/* Helpers                                                             */
/* ------------------------------------------------------------------ */

function setStatus(msg, type = "info") {
    el.status.textContent = msg || "";
    el.status.className = "text-xs mt-3 min-h-[1rem] " + (type === "error" ? "text-red-400" : type === "success" ? "text-emerald-400" : "text-slate-400");
}

let toastTimer = null;
function toast(msg, ms = 3500) {
    el.toast.textContent = msg;
    el.toast.classList.remove("hidden");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.toast.classList.add("hidden"), ms);
}

const esc = (s) => s.replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const persist = () => library.saveSettings(settings);
const speechFilter = () => makeSpeechFilter({ skipUrls: settings.skipUrls, skipCitations: settings.skipCitations, pronunciations: settings.pronunciations });

function cps() { return player.cpsAt1x * settings.rate; }

function segmentAtChar(charPos) {
    // binary search in segStart
    let lo = 0, hi = segments.length - 1;
    while (lo < hi) {
        const mid = (lo + hi + 1) >> 1;
        if (segStart[mid] <= charPos) lo = mid; else hi = mid - 1;
    }
    return lo;
}

/* ------------------------------------------------------------------ */
/* Opening books                                                       */
/* ------------------------------------------------------------------ */

el.fileInput.accept = ACCEPT_ATTR;
el.openBtn.addEventListener("click", () => el.fileInput.click());
el.dropZone.addEventListener("click", () => el.fileInput.click());
el.fileInput.addEventListener("change", () => {
    const file = el.fileInput.files[0];
    el.fileInput.value = ""; // allow re-opening the same file
    if (file) openFile(file);
});

// Drag & drop anywhere on the page
let dragDepth = 0;
window.addEventListener("dragenter", (e) => { if (e.dataTransfer?.types.includes("Files")) { dragDepth++; el.dropOverlay.classList.remove("hidden"); } });
window.addEventListener("dragleave", () => { dragDepth = Math.max(0, dragDepth - 1); if (!dragDepth) el.dropOverlay.classList.add("hidden"); });
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => {
    e.preventDefault();
    dragDepth = 0;
    el.dropOverlay.classList.add("hidden");
    const file = e.dataTransfer?.files?.[0];
    if (file) openFile(file);
});

// Paste text
const pasteDialog = $("paste-dialog");
el.pasteBtn.addEventListener("click", () => { $("paste-text").value = ""; $("paste-title").value = ""; pasteDialog.showModal(); $("paste-text").focus(); });
pasteDialog.addEventListener("close", () => {
    if (pasteDialog.returnValue !== "ok") return;
    const text = $("paste-text").value;
    if (!text.trim()) return;
    const title = $("paste-title").value.trim() || text.trim().split("\n")[0].slice(0, 60);
    loadBook(parsePastedText(text, title));
});

async function openFile(file) {
    if (exportJob) { toast("Finish or cancel the current export before opening another book."); return; }
    player.stop();
    showLoading(true, `Reading ${file.name}...`, 0);
    setStatus("");
    try {
        const parsed = await parseFile(file, {
            onProgress: (f, msg) => showLoading(true, msg || `Reading ${file.name}...`, f),
            askPassword: (wrong) => prompt(wrong ? "Wrong password. Try again:" : `"${file.name}" is password-protected. Enter its password:`),
        });
        await loadBook(parsed);
    } catch (err) {
        console.error(err);
        showLoading(false);
        if (!book) el.dropZone.classList.remove("hidden");
        setStatus(err.message || "Could not read this file.", "error");
    }
}

function showLoading(on, text, fraction) {
    el.loading.classList.toggle("hidden", !on);
    if (on) {
        el.dropZone.classList.add("hidden");
        el.reader.classList.add("hidden");
        if (text) el.loadingText.textContent = text;
        el.loadingBar.style.width = `${Math.round((fraction || 0) * 100)}%`;
    }
}

async function loadBook(parsed, { position = null } = {}) {
    player.stop();
    book = parsed;
    book.id = book.id || await library.bookId(book);
    const saved = await library.getBook(book.id);
    rebuildSegments();
    showLoading(false);
    el.dropZone.classList.add("hidden");
    el.reader.classList.remove("hidden");

    // book info
    const { words } = bookStats(book);
    el.bookCard.classList.remove("hidden");
    el.bookTitle.textContent = book.title;
    el.bookAuthor.textContent = book.author || "";
    el.bookFormat.textContent = (book.format || "").toUpperCase();
    el.bookStats.textContent = `${words.toLocaleString()} words · ${book.chapters.length} ${book.chapters.length === 1 ? "section" : "sections"} · about ${formatDuration(estimateSeconds(totalChars, 1, player.cpsAt1x), { short: true })} at 1x`;
    document.title = `${book.title} - Local Narrator`;
    renderChapterList();
    renderExportChapters(true);
    setControlsEnabled(true);

    // restore position
    const pos = position || saved?.position;
    let index = 0;
    if (pos) index = segmentForPosition(pos);
    player.setSegments(segments, index);
    renderedChapter = -1;
    showSegment(index, { scroll: true });
    updateTime();

    await library.saveBook(book);
    renderLibrary();
    if (pos && index > 0) toast(`Welcome back - continuing from "${book.chapters[segments[index].ch].title}"`);
    else setStatus(`Opened "${book.title}". Press Play or click any sentence.`, "success");
    updateExportUi();
}

function rebuildSegments() {
    segments = buildSegments(book, { readTitles: settings.readTitles });
    segStart = new Array(segments.length);
    let acc = 0;
    segments.forEach((s, i) => { segStart[i] = acc; acc += s.text.length; });
    totalChars = acc;
}

function currentPosition() {
    const s = segments[player.index];
    return s ? { ch: s.ch, para: s.para, start: s.start } : null;
}

function segmentForPosition(pos) {
    const ch = book.chapters[pos.ch];
    if (!ch) return 0;
    for (let i = ch.firstSegment; i <= ch.lastSegment; i++) {
        const s = segments[i];
        if (s.para > pos.para || s.para === pos.para && s.end > pos.start) return i;
    }
    return ch.firstSegment;
}

/* ------------------------------------------------------------------ */
/* Rendering                                                           */
/* ------------------------------------------------------------------ */

function renderChapterList() {
    el.chaptersCard.classList.remove("hidden");
    el.chapterCount.textContent = book.chapters.length;
    el.chapterList.innerHTML = book.chapters.map((c, i) =>
        `<li><button class="ch-item" data-ch="${i}"><span class="ch-title" title="${esc(c.title)}">${esc(c.title)}</span><span class="ch-time">${formatDuration(estimateSeconds(chapterChars(c), settings.rate, player.cpsAt1x), { short: true })}</span></button></li>`
    ).join("");
}

el.chapterList.addEventListener("click", (e) => {
    const btn = e.target.closest("[data-ch]");
    if (btn) goToChapter(+btn.dataset.ch);
});

function renderChapter(ch) {
    const chapter = book.chapters[ch];
    const parts = [];
    const titleSeg = segments[chapter.firstSegment]?.isTitle ? chapter.firstSegment : -1;
    // If the text itself starts with the heading (common in EPUB/PDF), show that paragraph as the heading.
    const norm = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const headingIsText = titleSeg < 0 && chapter.paragraphs[0] && norm(chapter.paragraphs[0]) === norm(chapter.title);
    if (!headingIsText) parts.push(`<h2${titleSeg >= 0 ? ` class="seg" data-i="${titleSeg}"` : ""}>${esc(chapter.title)}</h2>`);
    let i = chapter.firstSegment + (titleSeg >= 0 ? 1 : 0);
    chapter.paragraphs.forEach((p, para) => {
        const tag = headingIsText && para === 0 ? "h2" : "p";
        let html = "", cursor = 0;
        while (i <= chapter.lastSegment && segments[i].para === para) {
            const s = segments[i];
            if (s.start > cursor) html += esc(p.slice(cursor, s.start));
            html += `<span class="seg" data-i="${i}">${esc(p.slice(s.start, s.end))}</span>`;
            cursor = s.end;
            i++;
        }
        if (cursor < p.length) html += esc(p.slice(cursor));
        parts.push(`<${tag}>${html}</${tag}>`);
    });
    parts.push(`<div class="ch-nav">
        ${ch > 0 ? `<button class="link-btn" data-goto="${ch - 1}">&larr; ${esc(book.chapters[ch - 1].title)}</button>` : "<span></span>"}
        ${ch < book.chapters.length - 1 ? `<button class="link-btn" data-goto="${ch + 1}">${esc(book.chapters[ch + 1].title)} &rarr;</button>` : ""}
    </div>`);
    el.reader.innerHTML = parts.join("");
    el.reader.scrollTop = 0;
    renderedChapter = ch;
    activeSegEl = null;
    for (const item of el.chapterList.querySelectorAll(".ch-item")) item.classList.toggle("current", +item.dataset.ch === ch);
    el.chapterList.querySelector(".ch-item.current")?.scrollIntoView({ block: "nearest" });
}

el.reader.addEventListener("click", (e) => {
    const go = e.target.closest("[data-goto]");
    if (go) { goToChapter(+go.dataset.goto); return; }
    const seg = e.target.closest(".seg");
    if (seg && window.getSelection()?.isCollapsed !== false) {
        const i = +seg.dataset.i;
        player.seek(i);
        if (player.state !== "playing") player.play();
    }
});

function showSegment(index, { scroll = settings.autoScroll } = {}) {
    const s = segments[index];
    if (!s) return;
    if (renderedChapter !== s.ch) renderChapter(s.ch);
    if (activeSegEl) { activeSegEl.classList.remove("active"); restoreWord(activeSegEl); }
    activeSegEl = el.reader.querySelector(`[data-i="${index}"]`);
    if (activeSegEl) {
        activeSegEl.classList.add("active");
        if (scroll) {
            const r = activeSegEl.getBoundingClientRect(), box = el.reader.getBoundingClientRect();
            if (r.top < box.top + 40 || r.bottom > box.bottom - 40) {
                el.reader.scrollTo({ top: el.reader.scrollTop + (r.top - box.top) - box.height / 3, behavior: "smooth" });
            }
        }
    }
    el.nowChapter.textContent = book.chapters[s.ch].title;
}

function highlightWord(index, word) {
    if (!settings.highlightWords || !activeSegEl || +activeSegEl.dataset.i !== index || segments[index].isTitle) return;
    const text = segments[index].text;
    if (word.start >= text.length) return;
    const end = Math.min(text.length, word.start + Math.max(1, word.length));
    activeSegEl.innerHTML = esc(text.slice(0, word.start)) + "<mark>" + esc(text.slice(word.start, end)) + "</mark>" + esc(text.slice(end));
    activeSegEl.dataset.marked = "1";
}
function restoreWord(node) {
    if (node.dataset.marked) { node.textContent = segments[+node.dataset.i].text; delete node.dataset.marked; }
}

function updateTime(charInSeg = 0) {
    if (!book) return;
    const pos = (segStart[player.index] || 0) + charInSeg;
    el.elapsed.textContent = formatDuration(pos / cps());
    el.total.textContent = formatDuration(totalChars / cps());
    if (!seeking) el.seek.value = totalChars ? Math.round(pos / totalChars * 1000) : 0;
}

/* ------------------------------------------------------------------ */
/* Player                                                              */
/* ------------------------------------------------------------------ */

function setControlsEnabled(on) {
    for (const b of [el.play, el.stop, el.back10, el.back30, el.fwd10, el.fwd30, el.prevCh, el.nextCh, el.seek]) b.disabled = !on;
}

function onPlayer(type, fn) {
    for (const p of [speechPlayer, neuralPlayer]) p.addEventListener(type, (e) => { if (p === player) fn(e); });
}

let lastSavedAt = 0;
onPlayer("position", ({ detail }) => {
    if (detail.index !== +activeSegEl?.dataset.i || renderedChapter !== segments[detail.index]?.ch) showSegment(detail.index);
    if (detail.word) highlightWord(detail.index, detail.word);
    updateTime(detail.charIndex || 0);
    if (Date.now() - lastSavedAt > 4000) { lastSavedAt = Date.now(); library.savePosition(book.id, currentPosition()); }
});
onPlayer("segmentend", ({ detail }) => {
    // sleep timer "end of chapter"
    if (sleepDeadline === -1 && segments[detail.index + 1] && segments[detail.index + 1].ch !== segments[detail.index].ch) {
        player.pause();
        player.seek(detail.index + 1);
        setSleep("0");
        toast("Sleep timer: stopped at the end of the chapter.");
    }
});
onPlayer("buffering", ({ detail }) => {
    el.play.classList.toggle("animate-pulse", detail.on);
    if (detail.on) el.nowChapter.textContent = "Generating voice...";
    else if (book) el.nowChapter.textContent = book.chapters[segments[player.index].ch].title;
});
onPlayer("state", ({ detail }) => {
    const playing = detail.state === "playing";
    updateMediaSession(detail.state);
    el.play.textContent = playing ? "⏸" : "▶";
    el.play.setAttribute("aria-label", playing ? "Pause" : "Play");
    if (!playing && book) library.savePosition(book.id, currentPosition());
});
onPlayer("ended", () => {
    setStatus("Finished the book.", "success");
    library.savePosition(book.id, { ch: 0, para: 0, start: 0 });
});
onPlayer("error", ({ detail }) => setStatus(detail.message, "error"));

el.play.addEventListener("click", () => player.toggle());
el.stop.addEventListener("click", () => {
    player.stop();
    const ch = segments[player.index]?.ch ?? 0;
    player.seek(book.chapters[ch].firstSegment);
    showSegment(player.index);
    updateTime();
});
function skipSeconds(sec) {
    if (!book) return;
    const target = (segStart[player.index] || 0) + player.offset + sec * cps();
    const i = segmentAtChar(Math.max(0, Math.min(totalChars - 1, target)));
    player.seek(i);
    showSegment(i);
    updateTime();
}
el.back10.addEventListener("click", () => skipSeconds(-10));
el.back30.addEventListener("click", () => skipSeconds(-30));
el.fwd10.addEventListener("click", () => skipSeconds(10));
el.fwd30.addEventListener("click", () => skipSeconds(30));

function goToChapter(ch) {
    if (!book || ch < 0 || ch >= book.chapters.length) return;
    player.seek(book.chapters[ch].firstSegment);
    showSegment(player.index, { scroll: false });
    el.reader.scrollTop = 0;
    updateTime();
    library.savePosition(book.id, currentPosition());
}
el.prevCh.addEventListener("click", () => {
    const s = segments[player.index];
    // like a music player: first press goes to the chapter start, second to the previous chapter
    if (player.index - book.chapters[s.ch].firstSegment > 1) goToChapter(s.ch); else goToChapter(s.ch - 1);
});
el.nextCh.addEventListener("click", () => goToChapter(segments[player.index].ch + 1));

let seeking = false;
el.seek.addEventListener("input", () => {
    seeking = true;
    const target = el.seek.value / 1000 * totalChars;
    el.elapsed.textContent = formatDuration(target / cps());
    const i = segmentAtChar(target);
    if (renderedChapter !== segments[i].ch) renderChapter(segments[i].ch);
    el.nowChapter.textContent = book.chapters[segments[i].ch].title;
});
el.seek.addEventListener("change", () => {
    seeking = false;
    const i = segmentAtChar(el.seek.value / 1000 * totalChars);
    player.seek(i);
    showSegment(i);
    updateTime();
});

// Voices: one menu with Chatterbox (local GPU), Kokoro (in browser) and the browser's own voices.
function kokoroOptions(selected) {
    const groups = { US: [], UK: [] };
    for (const [id, name, gender, accent, grade] of KOKORO_VOICES) groups[accent].push(`<option value="kk:${id}">${name} (${gender}, ${accent}) - grade ${grade}</option>`);
    return `<optgroup label="Kokoro - natural, runs in the browser (American)">${groups.US.join("")}</optgroup>` +
        `<optgroup label="Kokoro - natural, runs in the browser (British)">${groups.UK.join("")}</optgroup>`;
}
function chatterboxOptions() {
    if (!server.installed) return "";
    return `<optgroup label="Chatterbox - most natural, runs on your GPU">${server.voices.map(v =>
        `<option value="cb:${esc(v.id)}">${esc(v.name)}${v.custom ? " (your recording)" : ""}</option>`).join("")}</optgroup>`;
}

async function populateListenVoices() {
    const systemVoices = SpeechPlayer.supported ? await whenVoicesReady() : [];
    const lang = (navigator.language || "en").slice(0, 2);
    const natural = (v) => /natural|online|neural|google/i.test(v.name);
    const sorted = [...systemVoices].sort((a, b) =>
        (b.lang.startsWith(lang) - a.lang.startsWith(lang)) || (natural(b) - natural(a)) || a.name.localeCompare(b.name));
    const sys = sorted.map(v =>
        `<option value="sys:${esc(v.voiceURI)}">${esc(v.name.replace(/^Microsoft |^Google /, ""))} (${esc(v.lang)})${v.localService ? "" : " - online"}</option>`).join("");
    el.systemVoice.innerHTML = chatterboxOptions() + kokoroOptions() +
        (sys ? `<optgroup label="Browser voices - instant, sound more robotic">${sys}</optgroup>` : "");
    // initial choice: saved, else the browser's default voice (no downloads until the user asks)
    let value = settings.listenVoice;
    if (!value && settings.systemVoice) value = "sys:" + settings.systemVoice;
    const exists = (v) => [...el.systemVoice.options].some(o => o.value === v);
    if (!value || !exists(value)) {
        const def = sorted.find(v => v.default && v.lang.startsWith(lang)) || sorted[0];
        value = def ? "sys:" + def.voiceURI : "kk:af_heart";
    }
    el.systemVoice.value = value;
    if (value.startsWith("sys:")) {
        speechPlayer.voice = sorted.find(v => "sys:" + v.voiceURI === value) || null;
    } else {
        // remember the neural choice but load it lazily, on first Play
        pendingListenVoice = value;
        player = neuralPlayer;
        neuralPlayer.setSynth(lazySynth(value));
    }
    if (!systemVoices.length && SpeechPlayer.supported) setStatus("No browser voices found - use a Chatterbox or Kokoro voice instead.");
}
let pendingListenVoice = null;

/** A synth function for the live player that loads its engine on first use. */
function lazySynth(value) {
    const [kind, id] = [value.slice(0, 2), value.slice(3)];
    return async (text) => {
        await ensureEngine(kind, { quiet: false });
        if (kind === "cb") return server.synthSamples(text, id);
        const r = await neural.synth(text, { voice: id, speed: 1 });
        return { samples: r.samples, sampleRate: r.sampleRate };
    };
}

async function selectListenVoice(value) {
    settings.listenVoice = value; persist();
    pendingListenVoice = null;
    const wasPlaying = player.state === "playing";
    const index = player.index;
    let next;
    if (value.startsWith("sys:")) {
        speechPlayer.voice = SpeechPlayer.getVoices().find(v => "sys:" + v.voiceURI === value) || null;
        next = speechPlayer;
    } else {
        neuralPlayer.setSynth(lazySynth(value));
        next = neuralPlayer;
    }
    if (next !== player) {
        player.stop();
        player = next;
        if (segments.length) player.setSegments(segments, index);
        player.setRate(settings.rate);
        updateTime();
        if (wasPlaying) player.play();
    } else {
        player.refresh();
    }
}
el.systemVoice.addEventListener("change", () => selectListenVoice(el.systemVoice.value));
if (window.speechSynthesis) speechSynthesis.addEventListener?.("voiceschanged", () => {
    if (![...el.systemVoice.options].some(o => o.value.startsWith("sys:"))) populateListenVoices();
});

/* Loading the neural engines (shared by Listen and Export) */
const engineLoads = {};
async function ensureEngine(kind) {
    if (kind === "cb" ? server.ready : neural.ready) return kind === "cb" ? server : neural;
    if (location.protocol === "file:") throw new Error("Neural voices need the local server: run  python serve.py");
    if (!engineLoads[kind]) {
        engineLoads[kind] = (async () => {
            showEngineLoading(true, kind === "cb" ? "Starting Chatterbox on your GPU... (the first time it downloads about 4 GB)" : "Starting Kokoro...");
            setStatus(kind === "cb" ? "Loading Chatterbox... the first time this downloads the model (about 4 GB), so it can take a few minutes." : "Loading Kokoro voice...");
            try {
                if (kind === "cb") await server.load(); else await neural.load(settings.device);
                setStatus(`${kind === "cb" ? "Chatterbox" : "Kokoro"} voice ready.`, "success");
                return kind === "cb" ? server : neural;
            } catch (err) {
                setStatus(`Couldn't load ${kind === "cb" ? "Chatterbox" : "Kokoro"}: ${err.message}`, "error");
                throw err;
            } finally {
                engineLoads[kind] = null;
                showEngineLoading(false);
                updateEngineLabel();
            }
        })();
    }
    return engineLoads[kind];
}

/* Lock-screen / media-key controls (work with the neural voices, which play through an <audio> element) */
function updateMediaSession(state) {
    if (!("mediaSession" in navigator) || !book) return;
    navigator.mediaSession.playbackState = state === "playing" ? "playing" : state === "paused" ? "paused" : "none";
    const ch = book.chapters[segments[player.index]?.ch]?.title || "";
    navigator.mediaSession.metadata = new MediaMetadata({ title: ch, artist: book.author || "Local Narrator", album: book.title });
}
if ("mediaSession" in navigator) {
    const ms = navigator.mediaSession;
    ms.setActionHandler("play", () => player.play());
    ms.setActionHandler("pause", () => player.pause());
    ms.setActionHandler("previoustrack", () => el.prevCh.click());
    ms.setActionHandler("nexttrack", () => el.nextCh.click());
    try { ms.setActionHandler("seekbackward", () => skipSeconds(-10)); ms.setActionHandler("seekforward", () => skipSeconds(10)); } catch { /* unsupported */ }
}

function setRate(r) {
    r = Math.round(Math.max(0.5, Math.min(3, r)) * 20) / 20;
    settings.rate = r; persist();
    el.rate.value = r;
    el.rateLabel.textContent = r.toFixed(2) + "x";
    player.setRate(r);
    updateTime(player.offset);
    if (book) {
        renderChapterList();          // chapter durations depend on speed
        renderedChapter = -1;
        showSegment(player.index, { scroll: false });
    }
}
el.rate.addEventListener("input", () => { el.rateLabel.textContent = (+el.rate.value).toFixed(2) + "x"; });
el.rate.addEventListener("change", () => setRate(+el.rate.value));

// Sleep timer
function setSleep(value) {
    clearInterval(sleepTimer);
    el.sleep.value = value;
    el.sleepLeft.textContent = "";
    sleepDeadline = 0;
    if (value === "chapter") { sleepDeadline = -1; el.sleepLeft.textContent = "end of ch."; return; }
    const min = +value;
    if (!min) return;
    sleepDeadline = Date.now() + min * 60_000;
    sleepTimer = setInterval(() => {
        const left = sleepDeadline - Date.now();
        if (left <= 0) {
            setSleep("0");
            if (player.state === "playing") { player.pause(); toast("Sleep timer: paused. Sweet dreams."); }
            return;
        }
        el.sleepLeft.textContent = formatDuration(left / 1000).replace(/^00:/, "");
    }, 1000);
}
el.sleep.addEventListener("change", () => setSleep(el.sleep.value));

// Keyboard shortcuts
window.addEventListener("keydown", (e) => {
    if (!book || e.ctrlKey || e.metaKey || e.altKey || document.querySelector("dialog[open]")) return;
    const t = e.target instanceof Element ? e.target : document.body;
    if (t.closest("input:not([type=range]), textarea, select, [contenteditable]")) return; // typing
    if (t.closest("input[type=range]") && e.key.startsWith("Arrow")) return;              // sliders use arrows
    if (t.closest("button") && e.key === " ") return;                                       // buttons activate on Space
    switch (e.key) {
        case " ": e.preventDefault(); player.toggle(); break;
        case "ArrowLeft": e.preventDefault(); e.shiftKey ? el.prevCh.click() : skipSeconds(-10); break;
        case "ArrowRight": e.preventDefault(); e.shiftKey ? el.nextCh.click() : skipSeconds(10); break;
        case "ArrowUp": e.preventDefault(); setRate(settings.rate + 0.1); toast(`Speed ${settings.rate.toFixed(2)}x`, 1000); break;
        case "ArrowDown": e.preventDefault(); setRate(settings.rate - 0.1); toast(`Speed ${settings.rate.toFixed(2)}x`, 1000); break;
    }
});

window.addEventListener("beforeunload", (e) => {
    if (book) library.savePosition(book.id, currentPosition());
    if (exportJob) { e.preventDefault(); e.returnValue = ""; }
});

/* ------------------------------------------------------------------ */
/* Library                                                             */
/* ------------------------------------------------------------------ */

async function renderLibrary() {
    const books = await library.listBooks();
    el.libraryEmpty.classList.toggle("hidden", books.length > 0);
    el.libraryList.innerHTML = books.map(b => {
        const where = b.position && (b.position.ch > 0 || b.position.para > 0) ? ` · ch. ${b.position.ch + 1}/${b.chapters}` : "";
        const current = book && b.id === book.id;
        return `<li><button class="lib-open ${current ? "text-blue-300" : ""}" data-id="${b.id}">
            <span class="block truncate">${esc(b.title)}</span>
            <span class="block text-[11px] text-slate-500 truncate">${esc(b.author || (b.format || "").toUpperCase())}${where}</span>
        </button><button class="lib-del" data-del="${b.id}" title="Remove from recent books" aria-label="Remove ${esc(b.title)}">✕</button></li>`;
    }).join("");
}
el.libraryList.addEventListener("click", async (e) => {
    const del = e.target.closest("[data-del]");
    if (del) { await library.deleteBook(del.dataset.del); renderLibrary(); return; }
    const open = e.target.closest("[data-id]");
    if (!open) return;
    if (exportJob) { toast("Finish or cancel the current export first."); return; }
    const rec = await library.getBook(open.dataset.id);
    if (rec) loadBook({ id: rec.id, title: rec.title, author: rec.author, format: rec.format, chapters: rec.chapters });
});
$("clear-library").addEventListener("click", async () => {
    if (!confirm("Forget all recent books and reading positions? (Your files are not touched.)")) return;
    for (const b of await library.listBooks()) await library.deleteBook(b.id);
    renderLibrary();
    toast("Recent books cleared.");
});

/* ------------------------------------------------------------------ */
/* Tabs and settings                                                   */
/* ------------------------------------------------------------------ */

for (const btn of document.querySelectorAll(".tab-btn")) {
    btn.addEventListener("click", () => {
        for (const b of document.querySelectorAll(".tab-btn")) b.classList.toggle("active", b === btn);
        for (const p of document.querySelectorAll(".tab-panel")) p.classList.toggle("hidden", p.id !== `tab-${btn.dataset.tab}`);
        if (btn.dataset.tab === "export") updateExportUi();
    });
}

function bindCheckbox(id, key, onChange) {
    const input = $(id);
    input.checked = !!settings[key];
    input.addEventListener("change", () => { settings[key] = input.checked; persist(); onChange?.(); });
}
function bindValue(id, key, { event = "change", parse = (v) => v, onChange } = {}) {
    const input = $(id);
    input.value = settings[key];
    input.addEventListener(event, () => { settings[key] = parse(input.value); persist(); onChange?.(); });
}

const refreshFilter = () => {
    speechPlayer.filter = neuralPlayer.filter = speechFilter();
    if (player === neuralPlayer) neuralPlayer.refresh();
};
bindCheckbox("set-read-titles", "readTitles", () => {
    if (!book) return;
    const pos = currentPosition();
    const wasPlaying = player.state === "playing";
    rebuildSegments();
    player.setSegments(segments, segmentForPosition(pos));
    renderedChapter = -1;
    showSegment(player.index);
    updateTime();
    if (wasPlaying) player.play();
});
bindCheckbox("set-autoscroll", "autoScroll");
bindCheckbox("set-words", "highlightWords");
bindCheckbox("set-skip-urls", "skipUrls", refreshFilter);
bindCheckbox("set-skip-citations", "skipCitations", refreshFilter);
bindValue("set-pronunciations", "pronunciations", { event: "input", onChange: refreshFilter });
bindValue("set-pitch", "pitch", { parse: Number, onChange: () => { speechPlayer.pitch = settings.pitch; speechPlayer.refresh(); } });
bindValue("set-volume", "volume", { parse: Number, onChange: () => { speechPlayer.volume = settings.volume; speechPlayer.refresh(); neuralPlayer.setVolume(settings.volume); } });

/* ------------------------------------------------------------------ */
/* Export                                                              */
/* ------------------------------------------------------------------ */

const ex = {
    nobook: $("export-nobook"), ui: $("export-ui"),
    loading: $("engine-loading"), loadingText: $("engine-loading-text"), bar: $("engine-bar"),
    device: $("device"), voice: $("neural-voice"), speed: $("neural-speed"), speedLabel: $("neural-speed-label"), speedRow: $("neural-speed-row"),
    preview: $("preview-btn"), deviceLabel: $("engine-device"), cbHint: $("chatterbox-hint"), addVoice: $("add-voice-btn"), addVoiceFile: $("add-voice-file"),
    chapters: $("export-chapters"), summary: $("export-summary"), estimate: $("export-estimate"),
    maxMinutes: $("max-minutes"), splitLong: $("split-long"), splitLongRow: $("split-long-row"), format: $("format"), kbps: $("kbps"), kbpsRow: $("kbps-row"), destination: $("destination"),
    start: $("export-btn"), hint: $("export-hint"),
    progress: $("export-progress"), status: $("export-status"), pbar: $("export-bar"), pause: $("export-pause"), cancel: $("export-cancel"),
    percent: $("ex-percent"), eta: $("ex-eta"), audio: $("ex-audio"), speedOut: $("ex-speed"), chapter: $("ex-chapter"), file: $("ex-file"),
};

/** The export voice as { kind: "cb" | "kk", id }. */
function exportVoice() {
    const v = ex.voice.value || settings.neuralVoice || "kk:af_heart";
    return { kind: v.slice(0, 2), id: v.slice(3) };
}
const exportCps = () => exportVoice().kind === "cb" ? CHATTERBOX_CPS : KOKORO_CPS;
const exportSpeed = () => exportVoice().kind === "cb" ? 1 : settings.neuralSpeed;

function populateExportVoices() {
    ex.voice.innerHTML = chatterboxOptions() + kokoroOptions();
    const wanted = settings.neuralVoice || (server.installed ? "cb:default" : "kk:af_heart");
    ex.voice.value = [...ex.voice.options].some(o => o.value === wanted) ? wanted : (server.installed ? "cb:default" : "kk:af_heart");
    updateEngineLabel();
}

function updateEngineLabel() {
    const { kind } = exportVoice();
    ex.speedRow.classList.toggle("hidden", kind === "cb");
    ex.addVoice.classList.toggle("hidden", !server.installed);
    ex.cbHint.classList.toggle("hidden", server.installed);
    if (kind === "cb") {
        ex.deviceLabel.textContent = server.ready
            ? `Chatterbox is running on ${server.info.gpu || (server.info.device === "cuda" ? "your GPU" : "the CPU (slow)")}.`
            : "Chatterbox loads when you preview or start (the first time it downloads about 4 GB).";
    } else {
        ex.deviceLabel.textContent = neural.ready
            ? (neural.device === "webgpu" ? "Kokoro is running on your GPU." : `Kokoro is running on the CPU${crossOriginIsolated ? " (multi-threaded)" : ""}.`)
            : "Kokoro loads when you preview or start (downloads once, then it's cached).";
    }
}

function showEngineLoading(on, text) {
    ex.loading.classList.toggle("hidden", !on);
    if (on) {
        ex.loadingText.textContent = text || "Loading voice...";
        ex.bar.style.width = "0%";
        ex.bar.parentElement.classList.toggle("animate-pulse", text?.includes("Chatterbox"));
        if (text?.includes("Chatterbox")) ex.bar.style.width = "100%"; // no byte progress from the server: show a pulsing bar
    }
}

function updateExportUi() {
    ex.nobook.classList.toggle("hidden", !!book);
    ex.ui.classList.toggle("hidden", !book);
    if (!book) return;
    updateEngineLabel();
    ex.kbpsRow.classList.toggle("hidden", settings.format !== "mp3");
    ex.splitLongRow.classList.toggle("hidden", settings.exportMode !== "chapter");
    for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === settings.exportMode;
    if (!FolderSink.supported) {
        ex.destination.querySelector('[value="folder"]').disabled = true;
        ex.destination.value = "download";
    }
    // summary + estimates
    const cpsNow = exportCps(), speedNow = exportSpeed();
    const selected = [...exportSelection].filter(i => i < book.chapters.length);
    const chars = selected.reduce((n, i) => n + chapterChars(book.chapters[i]), 0);
    const seconds = estimateSeconds(chars, speedNow, cpsNow) * 1.08; // + pauses
    const bytes = settings.format === "mp3" ? seconds * (+settings.kbps * 1000 / 8) : seconds * 48000;
    const files = settings.exportMode === "single" ? 1
        : settings.exportMode === "chapter" ? selected.length + (settings.splitLong ? selected.reduce((n, i) => n + Math.floor(estimateSeconds(chapterChars(book.chapters[i]), speedNow, cpsNow) / 60 / settings.maxMinutes), 0) : 0)
        : Math.max(1, Math.ceil(seconds / 60 / settings.maxMinutes));
    ex.summary.textContent = `${selected.length} of ${book.chapters.length} selected · about ${formatDuration(seconds, { short: true })} of audio`;
    let where, speedGuess;
    if (exportVoice().kind === "cb") {
        speedGuess = measuredSpeed.cb || (server.info.device === "cpu" ? 0.2 : 1.5);
        where = server.info.device === "cpu" ? "on the CPU" : "on your GPU";
    } else {
        const device = neural.device || (settings.device === "auto" ? likelyDevice : settings.device);
        speedGuess = measuredSpeed.kk || (device === "webgpu" ? 4 : crossOriginIsolated ? 1.2 : 0.5);
        where = device === "webgpu" ? "on your GPU" : "on the CPU";
    }
    ex.estimate.textContent = selected.length
        ? `About ${files} ${files === 1 ? "file" : "files"}, ~${formatBytes(bytes)}. Rendering takes roughly ${formatDuration(seconds / speedGuess, { short: true })} ${where} (the real estimate appears once it starts).`
        : "Select at least one chapter.";
    const tooBigForMemory = settings.destination === "download" && bytes > 1.5e9;
    ex.hint.textContent = tooBigForMemory ? "That's a lot for a download. Pick \"A folder I choose\" or MP3 instead." : "";
    ex.start.disabled = !selected.length || !!exportJob;
}
const measuredSpeed = {}; // real-time factor seen in the last export, per engine

function formatBytes(b) {
    if (b > 1e9) return (b / 1e9).toFixed(1) + " GB";
    if (b > 1e6) return Math.round(b / 1e6) + " MB";
    return Math.max(1, Math.round(b / 1e3)) + " KB";
}

function renderExportChapters(reset) {
    if (reset) exportSelection = new Set(book.chapters.map((_, i) => i));
    ex.chapters.innerHTML = book.chapters.map((c, i) =>
        `<li><label><input type="checkbox" class="accent-blue-500" data-exch="${i}" ${exportSelection.has(i) ? "checked" : ""}>
        <span class="t" title="${esc(c.title)}">${esc(c.title)}</span>
        <span class="d">${formatDuration(estimateSeconds(chapterChars(c), exportSpeed(), exportCps()), { short: true })}</span></label></li>`).join("");
}
ex.chapters.addEventListener("change", (e) => {
    const i = +e.target.dataset.exch;
    e.target.checked ? exportSelection.add(i) : exportSelection.delete(i);
    updateExportUi();
});
$("ex-all").addEventListener("click", () => { exportSelection = new Set(book.chapters.map((_, i) => i)); renderExportChapters(); updateExportUi(); });
$("ex-none").addEventListener("click", () => { exportSelection.clear(); renderExportChapters(); updateExportUi(); });

for (const r of document.querySelectorAll('input[name="mode"]')) {
    r.addEventListener("change", () => { settings.exportMode = r.value; persist(); updateExportUi(); });
}
bindValue("max-minutes", "maxMinutes", { parse: (v) => Math.max(5, +v || 60), onChange: updateExportUi });
bindCheckbox("split-long", "splitLong", updateExportUi);
bindValue("format", "format", { onChange: updateExportUi });
bindValue("kbps", "kbps", { onChange: updateExportUi });
bindValue("destination", "destination", { onChange: updateExportUi });
bindValue("device", "device", { onChange: updateExportUi });
bindValue("pause-sentence", "pauseSentence", { parse: Number });
bindValue("pause-paragraph", "pauseParagraph", { parse: Number });
bindValue("pause-title", "pauseTitle", { parse: Number });
bindValue("pause-chapter", "pauseChapter", { parse: Number });
ex.speed.value = settings.neuralSpeed;
ex.speedLabel.textContent = (+settings.neuralSpeed).toFixed(2) + "x";
ex.speed.addEventListener("input", () => { ex.speedLabel.textContent = (+ex.speed.value).toFixed(2) + "x"; });
ex.speed.addEventListener("change", () => { settings.neuralSpeed = +ex.speed.value; persist(); renderExportChapters(); updateExportUi(); });
ex.voice.addEventListener("change", () => {
    settings.neuralVoice = ex.voice.value; persist();
    if (book) { renderExportChapters(); updateExportUi(); }
});

neural.onProgress = ({ loaded, total }) => {
    const f = total ? loaded / total : 0;
    ex.bar.style.width = `${Math.round(f * 100)}%`;
    ex.loadingText.textContent = `Downloading Kokoro voice model... ${formatBytes(loaded)} of ${formatBytes(total)}`;
};

// Add a Chatterbox voice from a recording
ex.addVoice.addEventListener("click", () => {
    const ok = confirm("Make a new voice from a recording?\n\nUse 10-20 seconds of one person speaking clearly, with no music or background noise.\n\nOnly use your own voice, or a recording of someone who has agreed to have their voice used.");
    if (ok) ex.addVoiceFile.click();
});
ex.addVoiceFile.addEventListener("change", async () => {
    const file = ex.addVoiceFile.files[0];
    ex.addVoiceFile.value = "";
    if (!file) return;
    const name = prompt("Name for this voice:", file.name.replace(/\.[^.]+$/, "").slice(0, 30));
    if (!name) return;
    setStatus(`Preparing voice "${name}"... (this can take up to a minute)`);
    ex.deviceLabel.textContent = `Preparing voice "${name}"... (this can take up to a minute)`;
    ex.addVoice.disabled = true;
    try {
        if (!server.ready) await ensureEngine("cb");
        const added = await server.addVoice(file, name);
        populateExportVoices();
        ex.voice.value = `cb:${added.id}`;
        settings.neuralVoice = ex.voice.value; persist();
        populateListenVoices();
        updateExportUi();
        toast(`Added voice "${name}" (${added.seconds}s clip). Press Preview to hear it.`);
        setStatus(`Voice "${name}" is ready. It's also in the Listen tab's voice list.`, "success");
    } catch (err) {
        setStatus(err.message, "error");
        toast(err.message);
    } finally {
        ex.addVoice.disabled = false;
        updateEngineLabel();
    }
});

let previewAudio = null;
ex.preview.addEventListener("click", async () => {
    if (previewAudio) { previewAudio.pause(); previewAudio = null; ex.preview.textContent = "▶ Preview"; return; }
    const s = segments[player.index];
    const text = speechFilter()((s && !s.isTitle ? s.text : "") || "This is how your audiobook will sound.");
    const { kind, id } = exportVoice();
    ex.preview.disabled = true;
    ex.preview.textContent = "Generating...";
    try {
        const engine = await ensureEngine(kind);
        const encoder = await neural.openEncoder("wav");
        const res = await engine.synth(text, { voice: id, speed: exportSpeed(), encoder: encoder.encoder });
        const tail = await neural.closeEncoder(encoder.encoder);
        const blob = new Blob([wavHeader(res.bytes.length, 24000), res.bytes, tail.bytes], { type: "audio/wav" });
        previewAudio = new Audio(URL.createObjectURL(blob));
        previewAudio.onended = () => { previewAudio = null; ex.preview.textContent = "▶ Preview"; };
        await previewAudio.play();
        ex.preview.textContent = "■ Stop";
    } catch (err) {
        setStatus(`Preview failed: ${err.message}`, "error");
        ex.preview.textContent = "▶ Preview";
        previewAudio = null;
    } finally {
        ex.preview.disabled = false;
        updateEngineLabel();
    }
});

ex.start.addEventListener("click", async () => {
    if (exportJob || !book) return;
    // Pick the folder first: browsers only allow the picker right after a click.
    let sink;
    const zipName = `${safeFileName(book.title, 60)} (audio).zip`;
    if (settings.destination === "folder" && FolderSink.supported) {
        try { sink = await FolderSink.pick(book.title); }
        catch (err) { if (err.name !== "AbortError") setStatus(`Couldn't open that folder: ${err.message}`, "error"); return; }
    } else {
        sink = new DownloadSink(zipName);
    }
    const { kind, id } = exportVoice();
    let engine;
    try { engine = await ensureEngine(kind); } catch { return; }

    const mode = settings.exportMode;
    exportJob = new ExportJob({
        book, segments,
        chapters: [...exportSelection].sort((a, b) => a - b),
        mode,
        maxMinutes: mode === "duration" || mode === "chapter" && settings.splitLong ? settings.maxMinutes : 0,
        format: settings.format, kbps: +settings.kbps,
        voice: id, speed: exportSpeed(),
        pauses: { sentence: settings.pauseSentence, paragraph: settings.pauseParagraph, title: settings.pauseTitle, chapter: settings.pauseChapter },
        filter: speechFilter(),
        sink, engine,
    });
    ex.progress.classList.remove("hidden");
    ex.status.textContent = "Creating audio...";
    ex.pause.textContent = "Pause";
    ex.pause.disabled = false; ex.cancel.disabled = false;
    ex.pbar.style.width = "0%";
    for (const n of [ex.percent, ex.eta, ex.audio, ex.speedOut, ex.chapter, ex.file]) n.textContent = "";
    ex.percent.textContent = "Starting...";
    updateExportUi();
    acquireWakeLock();

    exportJob.addEventListener("progress", ({ detail: d }) => {
        ex.pbar.style.width = `${(d.fraction * 100).toFixed(1)}%`;
        ex.percent.textContent = `${(d.fraction * 100).toFixed(1)}% done · ${formatDuration(d.elapsed)} elapsed`;
        ex.eta.textContent = d.fraction > 0.002 ? `~${formatDuration(d.eta, { short: true })} left` : "estimating time left...";
        ex.audio.textContent = `${formatDuration(d.audioSeconds)} of audio made`;
        ex.speedOut.textContent = `${d.speedFactor.toFixed(1)}x real time`;
        ex.chapter.textContent = `Chapter: ${d.chapter}`;
        ex.file.textContent = `Writing: ${d.file}`;
        document.title = `${Math.floor(d.fraction * 100)}% - ${book.title}`;
    });
    try {
        const res = await exportJob.run();
        measuredSpeed[kind] = res.audioSeconds / Math.max(1, res.elapsed);
        ex.pbar.style.width = "100%";
        ex.status.textContent = "Done!";
        ex.eta.textContent = "";
        ex.percent.textContent = `Finished in ${formatDuration(res.elapsed, { short: true })}`;
        ex.file.textContent = `Saved ${res.files} audio ${res.files === 1 ? "file" : "files"} (${formatDuration(res.audioSeconds)}) to ${res.where}.`;
        setStatus(`Audio ready: ${res.files} ${res.files === 1 ? "file" : "files"} saved to ${res.where}.`, "success");
        toast("Your audio is ready.");
    } catch (err) {
        if (err.name === "AbortError") {
            ex.status.textContent = "Cancelled";
            setStatus("Export cancelled. Files already finished were kept.");
        } else {
            console.error(err);
            ex.status.textContent = "Export failed";
            ex.percent.textContent = err.message;
            setStatus(`Export failed: ${err.message}`, "error");
        }
    } finally {
        exportJob = null;
        ex.pause.disabled = true; ex.cancel.disabled = true;
        document.title = `${book.title} - Local Narrator`;
        releaseWakeLock();
        updateExportUi();
    }
});
ex.pause.addEventListener("click", () => {
    if (!exportJob) return;
    if (exportJob.paused) { exportJob.resume(); ex.pause.textContent = "Pause"; ex.status.textContent = "Creating audio..."; }
    else { exportJob.pause(); ex.pause.textContent = "Resume"; ex.status.textContent = "Paused"; }
});
ex.cancel.addEventListener("click", () => {
    if (exportJob && confirm("Stop creating audio? Files that are already finished are kept.")) { exportJob.cancel(); ex.status.textContent = "Cancelling..."; }
});

async function acquireWakeLock() {
    try { wakeLock = await navigator.wakeLock?.request("screen"); } catch { wakeLock = null; }
}
function releaseWakeLock() { wakeLock?.release().catch(() => {}); wakeLock = null; }
document.addEventListener("visibilitychange", () => { if (exportJob && document.visibilityState === "visible") acquireWakeLock(); });

/* ------------------------------------------------------------------ */
/* Start-up                                                            */
/* ------------------------------------------------------------------ */

speechPlayer.rate = neuralPlayer.rate = settings.rate;
speechPlayer.pitch = settings.pitch;
speechPlayer.volume = settings.volume;
neuralPlayer.setVolume(settings.volume);
speechPlayer.filter = neuralPlayer.filter = speechFilter();
el.rate.value = settings.rate;
el.rateLabel.textContent = (+settings.rate).toFixed(2) + "x";
server.refresh().then(() => { populateListenVoices(); populateExportVoices(); updateExportUi(); });
renderLibrary();
updateExportUi();

// for debugging from the console
window.narrator = { get book() { return book; }, get segments() { return segments; }, get player() { return player; }, neural, server, openFile, loadBook };
