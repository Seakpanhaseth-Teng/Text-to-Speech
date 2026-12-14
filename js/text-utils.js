// Text helpers shared by the parsers, the live player and the audio exporter.
//
// A "book" everywhere in this app looks like:
//   { title, author, format, chapters: [{ title, paragraphs: [string, ...] }] }

const MAX_SEGMENT_CHARS = 280; // short enough for every TTS engine (Chrome cuts off long utterances)
const MIN_SEGMENT_CHARS = 40;  // very short sentences get merged with the next one

const HEADING_RE = /^(?:(?:chapter|chap\.|part|book|volume|section|act|canto)\s+(?:[0-9]+|[ivxlcdm]+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|[a-z]+-?[a-z]*)\b.{0,70}|prologue|epilogue|introduction|preface|foreword|afterword|acknowledg(?:e)?ments|appendix(?:\s+[a-z0-9]+)?|conclusion|interlude)\.?\s*(?::.{0,70})?$/i;

/** Collapse whitespace, normalise quotes/ligatures and drop invisible characters. */
export function normalizeWhitespace(text) {
    return text
        .replace(/[­​-‍﻿]/g, "") // soft hyphen, zero-width chars, BOM
        .replace(/ﬀ/g, "ff").replace(/ﬁ/g, "fi").replace(/ﬂ/g, "fl")
        .replace(/ﬃ/g, "ffi").replace(/ﬄ/g, "ffl")
        .replace(/[\t  -   　]/g, " ")
        .replace(/ {2,}/g, " ")
        .trim();
}

export function countWords(text) {
    const m = text.match(/\S+/g);
    return m ? m.length : 0;
}

export function bookStats(book) {
    let chars = 0, words = 0;
    for (const ch of book.chapters) {
        for (const p of ch.paragraphs) { chars += p.length; words += countWords(p); }
    }
    return { chars, words };
}

export function chapterChars(chapter) {
    return chapter.paragraphs.reduce((n, p) => n + p.length, 0);
}

/** True if a short paragraph looks like a chapter heading ("Chapter 3", "PART TWO", "Epilogue"...). */
export function looksLikeHeading(paragraph) {
    const p = paragraph.trim();
    if (!p || p.length > 90) return false;
    return HEADING_RE.test(p);
}

/**
 * Turn a flat list of blocks into chapters.
 * blocks: [{ type: "h", level, text } | { type: "p", text }]
 */
export function blocksToChapters(blocks, fallbackTitle = "Text") {
    blocks = blocks
        .map(b => ({ ...b, text: normalizeWhitespace(b.text || "") }))
        .filter(b => b.text);
    blocks = dropTableOfContents(blocks);
    if (!blocks.length) return [];

    // 1) Real headings. Pick the deepest heading level that still gives chapters of a sensible
    //    size: "Part" <h1>s + "Chapter" <h2>s -> split at h2, but not at h3 sub-sections.
    const counts = {};
    for (const b of blocks) if (b.type === "h") counts[b.level] = (counts[b.level] || 0) + 1;
    const levels = Object.keys(counts).map(Number).sort((a, b) => a - b);
    const totalChars = blocks.reduce((n, b) => n + b.text.length, 0);
    let splitLevel;
    let cumulative = 0;
    for (const l of levels) {
        cumulative += counts[l];
        if (cumulative < 2) continue;
        const avg = totalChars / cumulative;
        if (splitLevel === undefined || avg >= 1500 && cumulative <= 400) splitLevel = l;
        else break;
    }
    if (splitLevel === undefined && levels.length) splitLevel = levels[0];

    let chapters;
    if (splitLevel !== undefined) {
        chapters = splitAt(blocks, b => b.type === "h" && b.level <= splitLevel, fallbackTitle);
    } else {
        // 2) No markup headings: look for "Chapter 1" style lines.
        const headingCount = blocks.filter(b => looksLikeHeading(b.text)).length;
        chapters = headingCount >= 2
            ? splitAt(blocks, b => looksLikeHeading(b.text), fallbackTitle)
            : [{ title: fallbackTitle, paragraphs: blocks.map(b => b.text) }];
    }

    chapters = mergeTinyChapters(chapters);
    return autoSplitLongChapters(chapters);
}

/**
 * Remove a table of contents: a run of short lines (before the chapter they name) that repeat
 * later chapter headings, optionally with page numbers ("Chapter 2 .......... 17").
 */
function dropTableOfContents(blocks) {
    const key = (t) => t.toLowerCase().replace(/[\s.…_-]*\d+\s*$/, "").replace(/[^a-z0-9]+/g, " ").trim();
    const lastHeadingAt = new Map(); // heading key -> last index where it appears as a heading
    blocks.forEach((b, j) => {
        if (b.type === "h" || looksLikeHeading(b.text)) lastHeadingAt.set(key(b.text), j);
    });
    const drop = new Set();
    for (let i = 0; i < blocks.length; i++) {
        if (blocks[i].text.length > 120) continue;
        const k = key(blocks[i].text);
        // a later heading with the same text means this line is a TOC entry
        if (k && lastHeadingAt.get(k) > i + 1) drop.add(i);
    }
    // only drop runs of at least 2 entries (a real TOC), plus a "Contents" label right before them
    const out = [];
    for (let i = 0; i < blocks.length; i++) {
        const inRun = drop.has(i) && (drop.has(i - 1) || drop.has(i + 1));
        const isLabel = /^(table of )?contents$/i.test(blocks[i].text) && drop.has(i + 1) && drop.has(i + 2);
        if (!inRun && !isLabel) out.push(blocks[i]);
    }
    return out;
}

/** Same idea for formats that come with their own chapter list (EPUB, PDF bookmarks). */
export function stripTocFromChapters(chapters) {
    const blocks = [];
    chapters.forEach((c, ci) => {
        blocks.push({ type: "h", level: 1, text: c.title, ci });
        c.paragraphs.forEach((p) => blocks.push({ type: "p", text: p, ci }));
    });
    const kept = dropTableOfContents(blocks);
    const out = chapters.map(c => ({ title: c.title, paragraphs: [] }));
    for (const b of kept) if (b.type === "p") out[b.ci].paragraphs.push(b.text);
    return out.filter(c => c.paragraphs.length);
}

/** "CHAPTER ONE: THE STORM" -> "Chapter One: The Storm" (all-caps words get spelled out by some voices). */
export function tidyTitle(title) {
    const t = normalizeWhitespace(title);
    if (!/[A-Z]{3}/.test(t) || t !== t.toUpperCase()) return t;
    const small = new Set(["a", "an", "and", "as", "at", "but", "by", "for", "in", "of", "on", "or", "the", "to", "with"]);
    const roman = /^(?:ii|iii|iv|vi|vii|viii|ix|xi|xii|xiii|xiv|xv|xvi|xvii|xviii|xix|xx|xxi|xxii|xxiii|xxiv|xxv|xxx|xl)$/;
    return t.toLowerCase().replace(/[a-zß-ɏ']+/g, (w, i) => {
        if (roman.test(w)) return w.toUpperCase();
        if (i > 0 && small.has(w) && !/[:.\-—]\s*$/.test(t.slice(0, i))) return w;
        return w[0].toUpperCase() + w.slice(1);
    });
}

function splitAt(blocks, isHeading, fallbackTitle) {
    const chapters = [];
    let current = { title: "", paragraphs: [] };
    for (const b of blocks) {
        if (isHeading(b)) {
            if (current.paragraphs.length || current.title) chapters.push(current);
            current = { title: b.text, paragraphs: [] };
        } else {
            current.paragraphs.push(b.text);
        }
    }
    chapters.push(current);
    return chapters
        .filter(c => c.paragraphs.length || c.title)
        .map((c, i) => ({ title: c.title || (i === 0 ? "Opening" : `${fallbackTitle} ${i + 1}`), paragraphs: c.paragraphs }));
}

/**
 * Headings with (almost) no body - e.g. the lines of a table of contents,
 * or "Part One" directly followed by "Chapter 1" - are folded into a neighbour.
 */
export function mergeTinyChapters(chapters, minChars = 150) {
    const out = [];
    let carried = [];      // text of tiny chapters seen before the first real one
    let titlePrefix = "";  // "Part One" directly followed by "Chapter 1"
    chapters.forEach((ch, i) => {
        const size = chapterChars(ch);
        if (size >= minChars) {
            const title = titlePrefix ? `${titlePrefix}: ${ch.title}` : ch.title;
            out.push({ title, paragraphs: [...carried, ...ch.paragraphs] });
            carried = []; titlePrefix = "";
            return;
        }
        const next = chapters[i + 1];
        if (!ch.paragraphs.length && /^(part|book|volume)\b/i.test(ch.title) && next && chapterChars(next) >= minChars) {
            titlePrefix = ch.title;
            return;
        }
        const text = [...(ch.title ? [ch.title] : []), ...ch.paragraphs];
        if (out.length) out[out.length - 1].paragraphs.push(...text);
        else carried.push(...text);
    });
    if (carried.length) {
        if (out.length) out[out.length - 1].paragraphs.push(...carried);
        else out.push({ title: chapters[0]?.title || "Text", paragraphs: carried });
    }
    return out.filter(c => c.paragraphs.length);
}

/** Books with no chapter structure get split into ~20-minute "Parts" so they are easy to navigate. */
export function autoSplitLongChapters(chapters, maxChars = 60000, targetChars = 25000) {
    if (chapters.length !== 1) return chapters;
    const only = chapters[0];
    if (chapterChars(only) <= maxChars) return chapters;
    const parts = [];
    let cur = [], size = 0;
    for (const p of only.paragraphs) {
        cur.push(p); size += p.length;
        if (size >= targetChars) { parts.push(cur); cur = []; size = 0; }
    }
    if (cur.length) {
        if (parts.length && size < targetChars / 4) parts[parts.length - 1].push(...cur);
        else parts.push(cur);
    }
    return parts.map((paragraphs, i) => ({ title: `Part ${i + 1}`, paragraphs }));
}

/**
 * Plain text -> paragraphs. Handles both "one paragraph per line" files and
 * hard-wrapped files (Project Gutenberg style) where blank lines separate paragraphs.
 */
export function textToParagraphs(text) {
    text = text.replace(/\r\n?/g, "\n");
    const lines = text.split("\n");
    const blank = lines.filter(l => !l.trim()).length;
    const nonBlank = lines.length - blank;
    let paragraphs;
    if (nonBlank > 0 && blank / lines.length > 0.04 && hasHardWraps(lines)) {
        // Hard-wrapped: blank lines separate paragraphs, single newlines are just wraps.
        paragraphs = text.split(/\n\s*\n/).map(block => {
            const blockLines = block.split("\n").map(l => l.trim()).filter(Boolean);
            // keep short heading-like blocks as-is
            return joinWrappedLines(blockLines);
        });
    } else {
        paragraphs = lines;
    }
    return paragraphs.map(normalizeWhitespace).filter(Boolean);
}

function hasHardWraps(lines) {
    const lens = lines.map(l => l.trim().length).filter(n => n > 0).sort((a, b) => a - b);
    if (lens.length < 5) return false;
    const p80 = lens[Math.floor(lens.length * 0.8)];
    return p80 > 40 && p80 < 100; // typical wrapped line widths
}

/** Join wrapped lines, removing end-of-line hyphenation ("exam-\nple" -> "example"). */
export function joinWrappedLines(lines) {
    let out = "";
    for (const raw of lines) {
        const line = raw.trim();
        if (!line) continue;
        if (!out) { out = line; continue; }
        if (/[A-Za-zÀ-ɏ]-$/.test(out) && /^[a-zß-ɏ]/.test(line)) {
            out = out.slice(0, -1) + line;            // de-hyphenate
        } else if (/[‐-—]$/.test(out)) {
            out += line;                              // em dash / real hyphen at line end
        } else {
            out += " " + line;
        }
    }
    return out;
}

const segmenter = typeof Intl !== "undefined" && Intl.Segmenter
    ? new Intl.Segmenter(undefined, { granularity: "sentence" })
    : null;

/** Split a paragraph into sentences, returning [{ start, end }] offsets. */
function sentenceRanges(text) {
    const ranges = [];
    if (segmenter) {
        for (const s of segmenter.segment(text)) {
            ranges.push({ start: s.index, end: s.index + s.segment.length });
        }
    } else {
        const re = /[^.!?…]+(?:[.!?…]+["'”’)\]]*|$)\s*/g;
        let m;
        while ((m = re.exec(text)) && m[0]) ranges.push({ start: m.index, end: m.index + m[0].length });
    }
    return mergeAbbreviations(text, ranges);
}

// Intl.Segmenter splits after "Dr." / "Mrs." / "e.g." - glue those back together.
const ABBREV_RE = /(?:^|\s)(?:Mr|Mrs|Ms|Dr|Prof|Sr|Jr|St|Mt|Capt|Col|Gen|Lt|Sgt|Rev|Hon|vs|etc|e\.g|i\.e|No|Vol|pp?|Fig|cf|approx|Inc|Ltd|Co)\.\s*$/i;
function mergeAbbreviations(text, ranges) {
    const out = [];
    for (const r of ranges) {
        const prev = out[out.length - 1];
        if (prev && (ABBREV_RE.test(text.slice(prev.start, prev.end)) || /(?:^|\s)[A-Z]\.\s*$/.test(text.slice(prev.start, prev.end)))) {
            prev.end = r.end;
        } else {
            out.push({ ...r });
        }
    }
    return out;
}

/** Break a too-long range at the best punctuation / space before the limit. */
function splitLongRange(text, start, end, max) {
    const out = [];
    while (end - start > max) {
        const windowText = text.slice(start, start + max);
        let cut = -1;
        for (const re of [/[;:]\s/g, /,\s/g, /\s[–—-]\s/g, /\s/g]) {
            let m, last = -1;
            re.lastIndex = 0;
            while ((m = re.exec(windowText))) if (m.index > max * 0.4) last = m.index + m[0].length;
            if (last > 0) { cut = last; break; }
        }
        if (cut <= 0) cut = max;
        out.push({ start, end: start + cut });
        start += cut;
    }
    if (end > start) out.push({ start, end });
    return out;
}

/**
 * Build the speakable segments of a book.
 * Each segment: { ch, para, start, end, text, paraEnd, isTitle }
 * `ch`/`para` index into book.chapters[ch].paragraphs[para]; start/end are char offsets in that paragraph.
 * With readTitles, a title segment (para = -1) is added when the chapter text doesn't already start with it.
 */
export function buildSegments(book, { readTitles = true } = {}) {
    const segments = [];
    book.chapters.forEach((chapter, ch) => {
        chapter.firstSegment = segments.length;
        if (readTitles && chapter.title && !startsWithTitle(chapter)) {
            segments.push({ ch, para: -1, start: 0, end: chapter.title.length, text: chapter.title, paraEnd: true, isTitle: true });
        }
        chapter.paragraphs.forEach((paragraph, para) => {
            const ranges = [];
            for (const r of sentenceRanges(paragraph)) ranges.push(...splitLongRange(paragraph, r.start, r.end, MAX_SEGMENT_CHARS));
            // merge very short pieces with their neighbour
            const merged = [];
            for (const r of ranges) {
                const prev = merged[merged.length - 1];
                if (prev && (prev.end - prev.start < MIN_SEGMENT_CHARS) && (r.end - prev.start) <= MAX_SEGMENT_CHARS) prev.end = r.end;
                else merged.push({ ...r });
            }
            merged.forEach((r, i) => {
                const text = paragraph.slice(r.start, r.end);
                if (!text.trim()) return;
                segments.push({ ch, para, start: r.start, end: r.end, text, paraEnd: i === merged.length - 1, isTitle: false });
            });
        });
        chapter.lastSegment = segments.length - 1;
    });
    return segments;
}

function startsWithTitle(chapter) {
    const first = (chapter.paragraphs[0] || "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    const title = chapter.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
    if (!title) return true;
    return first.startsWith(title) || title.startsWith(first) && first.length > 3;
}

/**
 * Speech filters - applied only to what is *spoken*, never to the text you see.
 * rules: "word = replacement" lines (pronunciation dictionary).
 */
export function makeSpeechFilter({ skipUrls = true, skipCitations = true, pronunciations = "" } = {}) {
    const rules = parsePronunciations(pronunciations);
    return (text) => {
        let t = text;
        if (skipUrls) t = t.replace(/\b(?:https?:\/\/|www\.)\S*[^\s.,;:!?)\]"'\u201D\u2019]/gi, " link ").replace(/\S+@\S+\.\w{2,}/g, " email address ");
        if (skipCitations) {
            t = t.replace(/\[(?:\d+[a-z]?(?:\s*[,–—-]\s*\d+[a-z]?)*|citation needed|[a-z]{1,3})\]/gi, "");
            // superscript-style footnote digits glued to words: "end of sentence.12 Next"
            t = t.replace(/([a-z][.,;:!?”"'])\d{1,3}(?=\s|$)/gi, "$1");
        }
        for (const { re, to } of rules) t = t.replace(re, to);
        return t.replace(/\s{2,}/g, " ").trim();
    };
}

export function parsePronunciations(src) {
    const rules = [];
    for (const line of (src || "").split("\n")) {
        const m = line.match(/^\s*(.+?)\s*(?:=|=>|->)\s*(.*?)\s*$/);
        if (!m || !m[1] || line.trim().startsWith("#")) continue;
        const escaped = m[1].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const edgeStart = /^\w/.test(m[1]) ? "\\b" : "";
        const edgeEnd = /\w$/.test(m[1]) ? "\\b" : "";
        rules.push({ re: new RegExp(edgeStart + escaped + edgeEnd, "gi"), to: m[2] });
    }
    return rules;
}

/** Safe file name for exported audio. */
export function safeFileName(name, max = 80) {
    return (name || "untitled")
        .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, max)
        .replace(/[. ]+$/, "") || "untitled";
}

export function formatDuration(seconds, { short = false } = {}) {
    const total = Math.max(0, Math.round(seconds || 0));
    const h = Math.floor(total / 3600), m = Math.floor((total % 3600) / 60), s = total % 60;
    if (short) {
        if (h) return `${h}h ${String(m).padStart(2, "0")}m`;
        if (m) return `${m}m ${String(s).padStart(2, "0")}s`;
        return `${s}s`;
    }
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** Rough listening time for N characters at a given speed (about 15 chars/sec at 1x). */
export function estimateSeconds(chars, rate = 1, charsPerSecond = 15) {
    return chars / (charsPerSecond * rate);
}
