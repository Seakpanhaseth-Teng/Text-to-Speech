// File -> book parsers. Everything runs locally in the browser.
import {
    blocksToChapters, mergeTinyChapters, autoSplitLongChapters, textToParagraphs,
    joinWrappedLines, normalizeWhitespace, stripTocFromChapters, tidyTitle,
} from "./text-utils.js";

const PDFJS_VERSION = "4.10.38";
const PDFJS_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.min.mjs`;
const PDFJS_WORKER_URL = `https://cdn.jsdelivr.net/npm/pdfjs-dist@${PDFJS_VERSION}/build/pdf.worker.min.mjs`;
const JSZIP_URL = "https://cdn.jsdelivr.net/npm/jszip@3.10.1/dist/jszip.min.js";
const MAMMOTH_URL = "https://cdn.jsdelivr.net/npm/mammoth@1.8.0/mammoth.browser.min.js";

export const SUPPORTED_EXTENSIONS = [
    "pdf", "epub", "docx", "odt", "fb2", "rtf", "txt", "text", "md", "markdown", "html", "htm", "xhtml",
];
export const ACCEPT_ATTR = SUPPORTED_EXTENSIONS.map(e => "." + e).join(",") + ",application/pdf,application/epub+zip,text/plain";

const scriptCache = new Map();
function loadScript(url, globalName) {
    if (window[globalName]) return Promise.resolve(window[globalName]);
    if (!scriptCache.has(url)) {
        scriptCache.set(url, new Promise((resolve, reject) => {
            const s = document.createElement("script");
            s.src = url;
            s.onload = () => resolve(window[globalName]);
            s.onerror = () => { scriptCache.delete(url); reject(new Error(`Could not load ${url}. Are you offline?`)); };
            document.head.appendChild(s);
        }));
    }
    return scriptCache.get(url);
}

let pdfjsPromise = null;
function loadPdfJs() {
    if (!pdfjsPromise) {
        pdfjsPromise = import(PDFJS_URL).then(lib => {
            lib.GlobalWorkerOptions.workerSrc = PDFJS_WORKER_URL;
            return lib;
        }).catch(err => { pdfjsPromise = null; throw err; });
    }
    return pdfjsPromise;
}

export function fileExtension(name) {
    const m = /\.([a-z0-9]+)$/i.exec(name || "");
    return m ? m[1].toLowerCase() : "";
}

function titleFromFileName(name) {
    return (name || "Untitled").replace(/\.[a-z0-9]+$/i, "").replace(/[_]+/g, " ").trim() || "Untitled";
}

/**
 * Parse any supported file into a book.
 * onProgress(fraction, message) is called for long operations (PDF pages, EPUB chapters).
 */
export async function parseFile(file, { onProgress = () => {}, askPassword } = {}) {
    let ext = fileExtension(file.name);
    if (!SUPPORTED_EXTENSIONS.includes(ext)) {
        // sniff by MIME type / magic bytes
        const head = new Uint8Array(await file.slice(0, 8).arrayBuffer());
        if (head[0] === 0x25 && head[1] === 0x50 && head[2] === 0x44 && head[3] === 0x46) ext = "pdf";
        else if (file.type === "application/epub+zip") ext = "epub";
        else if (file.type.startsWith("text/")) ext = "txt";
        else if (["mobi", "azw", "azw3", "kfx", "doc", "pages", "djvu", "cbz", "cbr"].includes(ext)) {
            throw new Error(`.${ext} files aren't supported in the browser. Convert it to EPUB or PDF first (for example with Calibre's "Convert books"), then open that.`);
        } else {
            throw new Error(`Unsupported file type ".${ext || "?"}". Supported: ${SUPPORTED_EXTENSIONS.join(", ")}.`);
        }
    }

    const fallbackTitle = titleFromFileName(file.name);
    let book;
    switch (ext) {
        case "pdf": book = await parsePdf(file, { onProgress, askPassword }); break;
        case "epub": book = await parseEpub(file, { onProgress }); break;
        case "docx": book = await parseDocx(file); break;
        case "odt": book = await parseOdt(file); break;
        case "fb2": book = await parseFb2(file); break;
        case "rtf": book = parsePlainText(rtfToText(await readText(file)), fallbackTitle); break;
        case "html": case "htm": case "xhtml": book = parseHtmlString(await readText(file), fallbackTitle); break;
        case "md": case "markdown": book = parseMarkdown(await readText(file), fallbackTitle); break;
        default: book = parsePlainText(await readText(file), fallbackTitle);
    }

    book.title = normalizeWhitespace(book.title || "") || fallbackTitle;
    book.author = normalizeWhitespace(book.author || "");
    book.format = ext;
    book.chapters = stripTocFromChapters((book.chapters || [])
        .map(c => ({ title: tidyTitle(c.title || "") || "Untitled section", paragraphs: c.paragraphs.map(normalizeWhitespace).filter(Boolean) }))
        .filter(c => c.paragraphs.length));
    if (!book.chapters.length) {
        throw new Error(ext === "pdf"
            ? "No text found in this PDF. It is probably a scanned book (pictures of pages). Run it through OCR first (e.g. \"Make searchable\" in your PDF tool), then open the result."
            : "No readable text found in this file.");
    }
    return book;
}

export function parsePastedText(text, title = "Pasted text") {
    return { ...parsePlainText(text, title), format: "paste" };
}

/* ------------------------------------------------------------------ */
/* Plain text, Markdown, RTF                                            */
/* ------------------------------------------------------------------ */

async function readText(file) {
    const buf = await file.arrayBuffer();
    const bytes = new Uint8Array(buf);
    if (bytes[0] === 0xFF && bytes[1] === 0xFE) return new TextDecoder("utf-16le").decode(buf);
    if (bytes[0] === 0xFE && bytes[1] === 0xFF) return new TextDecoder("utf-16be").decode(buf);
    const utf8 = new TextDecoder("utf-8").decode(buf);
    const bad = (utf8.match(/�/g) || []).length;
    // lots of replacement chars -> probably an old Windows-1252 / Latin-1 file
    return bad > 5 && bad > utf8.length / 2000 ? new TextDecoder("windows-1252").decode(buf) : utf8;
}

function parsePlainText(text, fallbackTitle) {
    const paragraphs = textToParagraphs(stripGutenbergBoilerplate(text));
    // "Title" followed by "by Author" at the top of the file
    let title = fallbackTitle, author = "";
    const byLine = paragraphs.slice(0, 4).findIndex(p => /^by\s+\S/i.test(p) && p.length < 80);
    if (byLine > 0 && paragraphs[byLine - 1].length < 100) {
        title = paragraphs[byLine - 1];
        author = paragraphs[byLine].replace(/^by\s+/i, "");
    }
    const blocks = paragraphs.map(p => ({ type: "p", text: p }));
    return { title, author, chapters: blocksToChapters(blocks, "Part") };
}

/** Remove the Project Gutenberg licence header/footer if present. */
function stripGutenbergBoilerplate(text) {
    const start = text.search(/\*\*\*\s*START OF (?:THE|THIS) PROJECT GUTENBERG[^\n]*\n/i);
    const end = text.search(/\*\*\*\s*END OF (?:THE|THIS) PROJECT GUTENBERG/i);
    if (start >= 0) {
        const afterStart = text.indexOf("\n", start) + 1;
        return text.slice(afterStart, end > afterStart ? end : undefined);
    }
    return text;
}

function parseMarkdown(md, fallbackTitle) {
    md = md.replace(/\r\n?/g, "\n").replace(/^---\n[\s\S]*?\n---\n/, ""); // front matter
    md = md.replace(/```[\s\S]*?```/g, "");                               // code blocks
    const blocks = [];
    let title = "";
    let para = [];
    const flush = () => {
        if (para.length) blocks.push({ type: "p", text: joinWrappedLines(para) });
        para = [];
    };
    for (let line of md.split("\n")) {
        const h = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
        if (h) {
            flush();
            const text = stripInlineMarkdown(h[2]);
            if (!title && h[1].length === 1) title = text;
            blocks.push({ type: "h", level: h[1].length, text });
            continue;
        }
        if (!line.trim() || /^\s*([-*_])\s*\1\s*\1[\s\1]*$/.test(line)) { flush(); continue; }
        line = line.replace(/^\s*>\s?/, "").replace(/^\s*(?:[-*+]|\d+[.)])\s+/, () => { flush(); return ""; });
        if (/^\s*\|.*\|\s*$/.test(line)) { // table row
            if (/^\s*\|[\s:|-]+\|\s*$/.test(line)) continue;
            line = line.split("|").map(c => c.trim()).filter(Boolean).join(", ");
        }
        para.push(stripInlineMarkdown(line));
    }
    flush();
    return { title: title || fallbackTitle, author: "", chapters: blocksToChapters(blocks, "Section") };
}

function stripInlineMarkdown(s) {
    return s
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/<[^>]+>/g, "")
        .replace(/(\*\*|__)(.*?)\1/g, "$2")
        .replace(/(\*|_)(.*?)\1/g, "$2")
        .replace(/~~(.*?)~~/g, "$1")
        .replace(/`([^`]*)`/g, "$1");
}

/** Minimal RTF -> text converter (handles groups, \par, \'hh and \uN escapes). */
export function rtfToText(rtf) {
    const SKIP_DESTINATIONS = new Set(["fonttbl", "colortbl", "stylesheet", "info", "pict", "object", "header", "footer",
        "headerl", "headerr", "footerl", "footerr", "footnote", "field", "fldinst", "themedata", "colorschememapping",
        "latentstyles", "datastore", "xmlnstbl", "listtable", "listoverridetable", "rsidtbl", "generator", "mmathPr", "pgdsctbl"]);
    let out = "";
    const stack = [];
    let skip = false, ucSkip = 1, pendingSkip = 0;
    let i = 0;
    const n = rtf.length;
    let win1252 = null;
    const decodeByte = (b) => {
        win1252 = win1252 || new TextDecoder("windows-1252");
        return win1252.decode(new Uint8Array([b]));
    };
    while (i < n) {
        const c = rtf[i];
        if (c === "{") { stack.push({ skip, ucSkip }); i++; continue; }
        if (c === "}") { const s = stack.pop(); if (s) { skip = s.skip; ucSkip = s.ucSkip; } i++; continue; }
        if (c === "\\") {
            const next = rtf[i + 1];
            if (next === "'") {
                const hex = rtf.substr(i + 2, 2);
                if (pendingSkip > 0) pendingSkip--; else if (!skip) out += decodeByte(parseInt(hex, 16));
                i += 4; continue;
            }
            if (next === "*") { skip = true; i += 2; continue; }
            if (next === "\\" || next === "{" || next === "}") { if (!skip) out += next; i += 2; continue; }
            if (next === "~") { if (!skip) out += " "; i += 2; continue; }
            if (next === "-" || next === "_") { i += 2; continue; }
            if (next === "\n" || next === "\r") { if (!skip) out += "\n"; i += 2; continue; }
            const m = /^([a-zA-Z]+)(-?\d+)? ?/.exec(rtf.slice(i + 1, i + 40));
            if (!m) { i++; continue; }
            const word = m[1], param = m[2] !== undefined ? parseInt(m[2], 10) : null;
            i += 1 + m[0].length;
            if (SKIP_DESTINATIONS.has(word)) { skip = true; continue; }
            if (skip) continue;
            switch (word) {
                case "par": case "line": case "sect": case "page": out += "\n"; break;
                case "tab": out += " "; break;
                case "uc": ucSkip = param ?? 1; break;
                case "u": {
                    let code = param; if (code < 0) code += 65536;
                    out += String.fromCharCode(code); pendingSkip = ucSkip; break;
                }
                case "emdash": out += "—"; break;
                case "endash": out += "–"; break;
                case "lquote": out += "‘"; break;
                case "rquote": out += "’"; break;
                case "ldblquote": out += "“"; break;
                case "rdblquote": out += "”"; break;
                case "bullet": out += "•"; break;
            }
            continue;
        }
        if (c === "\r" || c === "\n") { i++; continue; }
        if (pendingSkip > 0) { pendingSkip--; i++; continue; }
        if (!skip) out += c;
        i++;
    }
    // RTF paragraphs are already one per \par: separate with blank lines so they aren't merged.
    return out.split("\n").map(l => l.trim()).join("\n\n");
}

/* ------------------------------------------------------------------ */
/* HTML-based formats (HTML, EPUB chapters, DOCX via mammoth)            */
/* ------------------------------------------------------------------ */

const BLOCK_TAGS = new Set(["p", "div", "section", "article", "aside", "header", "footer", "main", "blockquote", "pre",
    "li", "ul", "ol", "dl", "dt", "dd", "tr", "table", "thead", "tbody", "figure", "figcaption", "hr", "br",
    "address", "center", "body", "html", "caption", "td", "th", "nav", "form", "fieldset", "details", "summary"]);
const SKIP_TAGS = new Set(["script", "style", "noscript", "head", "title", "svg", "math", "template", "iframe", "object", "button", "select", "textarea", "audio", "video", "canvas"]);

/**
 * Walk a DOM tree and produce blocks [{type:"p"|"h", level, text, anchors?}].
 * anchorIds: optional Set of element ids; when one is met a {type:"anchor", id} block is emitted (EPUB TOC fragments).
 */
export function domToBlocks(root, { anchorIds = null } = {}) {
    const blocks = [];
    let buf = "";
    let headingLevel = 0;
    const flush = () => {
        const text = normalizeWhitespace(buf);
        if (text) blocks.push(headingLevel ? { type: "h", level: headingLevel, text } : { type: "p", text });
        buf = "";
    };
    const walk = (node) => {
        if (node.nodeType === 3) { buf += node.nodeValue; return; }
        if (node.nodeType !== 1) return;
        const tag = (node.localName || node.nodeName).toLowerCase();
        if (SKIP_TAGS.has(tag)) return;
        if (node.getAttribute && (node.getAttribute("aria-hidden") === "true" || node.hidden)) return;
        const epubType = node.getAttribute && (node.getAttribute("epub:type") || "");
        if (/\b(pagebreak|noteref)\b/.test(epubType)) return;
        // footnote reference markers like <sup><a href="#fn3">3</a></sup>
        if (tag === "sup" && /^\s*[\[(]?\d{1,3}[\])]?\s*$/.test(node.textContent || "")) return;
        if (anchorIds && node.id && anchorIds.has(node.id)) { flush(); blocks.push({ type: "anchor", id: node.id }); }
        if (tag === "img") { const alt = node.getAttribute("alt"); if (alt && alt.length > 3 && !/^(image|cover|figure)/i.test(alt)) buf += " " + alt + " "; return; }
        const h = /^h([1-6])$/.exec(tag);
        if (h) {
            flush();
            const prev = headingLevel;
            headingLevel = +h[1];
            for (const child of node.childNodes) walk(child);
            flush();
            headingLevel = prev;
            return;
        }
        const isBlock = BLOCK_TAGS.has(tag);
        if (isBlock) flush();
        if (tag === "td" || tag === "th") buf += " ";
        for (const child of node.childNodes) walk(child);
        if (tag === "br") buf += " ";
        if (isBlock) flush();
    };
    walk(root);
    flush();
    // merge heading-anchor duplicates: an anchor followed immediately by a heading is fine
    return blocks;
}

function parseHtmlDocument(source, mime = "text/html") {
    const parser = new DOMParser();
    let doc = parser.parseFromString(source, mime);
    if (mime !== "text/html" && doc.getElementsByTagName("parsererror").length) {
        doc = parser.parseFromString(source, "text/html"); // badly formed XHTML: fall back to forgiving HTML parser
    }
    return doc;
}

function parseHtmlString(html, fallbackTitle) {
    const doc = parseHtmlDocument(html);
    const title = doc.querySelector("title")?.textContent || doc.querySelector("h1")?.textContent || fallbackTitle;
    const author = doc.querySelector('meta[name="author"]')?.getAttribute("content") || "";
    const blocks = domToBlocks(doc.body || doc.documentElement);
    return { title, author, chapters: blocksToChapters(blocks, "Section") };
}

async function parseDocx(file) {
    const mammoth = await loadScript(MAMMOTH_URL, "mammoth");
    const arrayBuffer = await file.arrayBuffer();
    const { value: html } = await mammoth.convertToHtml({ arrayBuffer }, {
        convertImage: mammoth.images.imgElement(() => Promise.resolve({ src: "" })), // don't inline images
    });
    const doc = parseHtmlDocument(`<body>${html}</body>`);
    const blocks = domToBlocks(doc.body);
    // DOCX core properties (title/author) live in docProps/core.xml
    let title = "", author = "";
    try {
        const JSZip = await loadScript(JSZIP_URL, "JSZip");
        const zip = await JSZip.loadAsync(arrayBuffer);
        const core = await zip.file("docProps/core.xml")?.async("string");
        if (core) {
            const x = new DOMParser().parseFromString(core, "application/xml");
            title = x.getElementsByTagNameNS("*", "title")[0]?.textContent || "";
            author = x.getElementsByTagNameNS("*", "creator")[0]?.textContent || "";
        }
    } catch { /* metadata is optional */ }
    if (!title) title = blocks.find(b => b.type === "h")?.text || "";
    return { title, author, chapters: blocksToChapters(blocks, "Section") };
}

/* ------------------------------------------------------------------ */
/* EPUB                                                                */
/* ------------------------------------------------------------------ */

function resolvePath(base, href) {
    const parts = (base.includes("/") ? base.slice(0, base.lastIndexOf("/") + 1) : "").concat(href).split("/");
    const out = [];
    for (const p of parts) {
        if (p === "..") out.pop(); else if (p !== "." && p !== "") out.push(p);
    }
    return out.join("/");
}

function decodeHref(h) { try { return decodeURIComponent(h); } catch { return h; } }

async function parseEpub(file, { onProgress }) {
    const JSZip = await loadScript(JSZIP_URL, "JSZip");
    let zip;
    try { zip = await JSZip.loadAsync(await file.arrayBuffer()); }
    catch { throw new Error("This EPUB file looks damaged (it isn't a valid ZIP archive)."); }
    const readZip = async (path) => {
        const entry = zip.file(path) || zip.file(decodeHref(path)) ||
            Object.values(zip.files).find(f => f.name.toLowerCase() === path.toLowerCase());
        return entry ? entry.async("string") : null;
    };
    const xml = (s) => new DOMParser().parseFromString(s, "application/xml");

    const container = await readZip("META-INF/container.xml");
    let opfPath = container && xml(container).querySelector("rootfile")?.getAttribute("full-path");
    if (!opfPath) opfPath = Object.keys(zip.files).find(n => n.endsWith(".opf"));
    if (!opfPath) throw new Error("This EPUB has no package (.opf) file.");
    const encryption = await readZip("META-INF/encryption.xml");
    if (encryption && /URI="[^"]+\.x?html?"/i.test(encryption)) {
        // (font obfuscation is fine; encrypted chapter files mean DRM)
        throw new Error("This EPUB is DRM-protected, so its text can't be read.");
    }
    const opf = xml(await readZip(opfPath));
    const meta = (name) => opf.getElementsByTagNameNS("*", name)[0]?.textContent?.trim() || "";
    const title = meta("title");
    const author = meta("creator");

    const manifest = new Map();
    for (const item of opf.getElementsByTagNameNS("*", "item")) {
        manifest.set(item.getAttribute("id"), {
            href: resolvePath(opfPath, decodeHref(item.getAttribute("href") || "")),
            type: item.getAttribute("media-type") || "",
            props: item.getAttribute("properties") || "",
        });
    }
    const spineEl = opf.getElementsByTagNameNS("*", "spine")[0];
    const spine = [...opf.getElementsByTagNameNS("*", "itemref")]
        .filter(r => r.getAttribute("linear") !== "no")
        .map(r => manifest.get(r.getAttribute("idref")))
        .filter(it => it && /x?html|xml/.test(it.type));

    // Table of contents: href (file#fragment) -> title, in reading order.
    const toc = []; // { file, frag, title }
    const navItem = [...manifest.values()].find(it => /\bnav\b/.test(it.props));
    if (navItem) {
        const navDoc = parseHtmlDocument(await readZip(navItem.href) || "", "application/xhtml+xml");
        const navs = [...navDoc.getElementsByTagName("nav")];
        const tocNav = navs.find(n => /toc/.test(n.getAttribute("epub:type") || n.getAttributeNS?.("http://www.idpf.org/2007/ops", "type") || "")) || navs[0];
        if (tocNav) {
            for (const a of tocNav.getElementsByTagName("a")) {
                const href = a.getAttribute("href"); if (!href) continue;
                const [f, frag] = decodeHref(href).split("#");
                toc.push({ file: resolvePath(navItem.href, f), frag: frag || "", title: normalizeWhitespace(a.textContent) });
            }
        }
    }
    if (!toc.length) {
        const ncxId = spineEl?.getAttribute("toc");
        const ncxItem = (ncxId && manifest.get(ncxId)) || [...manifest.values()].find(it => it.type === "application/x-dtbncx+xml");
        if (ncxItem) {
            const ncx = xml(await readZip(ncxItem.href) || "<x/>");
            for (const np of ncx.getElementsByTagNameNS("*", "navPoint")) {
                const label = np.getElementsByTagNameNS("*", "text")[0]?.textContent;
                const src = np.getElementsByTagNameNS("*", "content")[0]?.getAttribute("src");
                if (!src) continue;
                const [f, frag] = decodeHref(src).split("#");
                toc.push({ file: resolvePath(ncxItem.href, f), frag: frag || "", title: normalizeWhitespace(label || "") });
            }
        }
    }
    const tocByFile = new Map();
    for (const t of toc) {
        if (!tocByFile.has(t.file)) tocByFile.set(t.file, []);
        if (!tocByFile.get(t.file).some(x => x.frag === t.frag)) tocByFile.get(t.file).push(t);
    }

    // Walk the spine; start a new chapter at each TOC entry (file start or #fragment anchor).
    const chapters = [];
    let current = null;
    const start = (t) => { current = { title: t, paragraphs: [] }; chapters.push(current); };
    for (let i = 0; i < spine.length; i++) {
        onProgress(i / spine.length, `Reading chapter ${i + 1} of ${spine.length}`);
        const item = spine[i];
        if (/\bnav\b/.test(item.props)) continue;
        const src = await readZip(item.href);
        if (!src) continue;
        const doc = parseHtmlDocument(src, item.type.includes("xhtml") || /\.x?html?$/.test(item.href) && src.trimStart().startsWith("<?xml") ? "application/xhtml+xml" : "text/html");
        const entries = tocByFile.get(item.href) || [];
        const anchorMap = new Map(entries.filter(e => e.frag).map(e => [e.frag, e.title]));
        const blocks = domToBlocks(doc.body || doc.documentElement, { anchorIds: new Set(anchorMap.keys()) });
        const fileStart = entries.find(e => !e.frag) || (entries[0] && !blocks.some(b => b.type === "anchor") ? entries[0] : null);

        if (fileStart) start(fileStart.title);
        else if (!current) start("");
        else if (!toc.length) {
            // no TOC at all: each spine file is a chapter, titled by its first heading
            const h = blocks.find(b => b.type === "h");
            start(h ? h.text : "");
        }
        for (const b of blocks) {
            if (b.type === "anchor") { start(anchorMap.get(b.id) || ""); continue; }
            current.paragraphs.push(b.text);
        }
    }
    onProgress(1, "");

    let cleaned = chapters
        .map((c, i) => ({ title: c.title || guessTitle(c.paragraphs) || `Section ${i + 1}`, paragraphs: c.paragraphs }))
        .filter(c => c.paragraphs.length);
    // Drop leading cover/title-page sections that only repeat the book title.
    cleaned = mergeTinyChapters(cleaned, 120);
    if (cleaned.length === 1 && !toc.length) {
        cleaned = blocksToChapters(cleaned[0].paragraphs.map(text => ({ type: "p", text })), "Part");
    }
    return { title, author, chapters: autoSplitLongChapters(cleaned) };
}

function guessTitle(paragraphs) {
    const first = paragraphs[0] || "";
    return first.length <= 80 ? first : "";
}

/* ------------------------------------------------------------------ */
/* ODT and FB2                                                         */
/* ------------------------------------------------------------------ */

async function parseOdt(file) {
    const JSZip = await loadScript(JSZIP_URL, "JSZip");
    const zip = await JSZip.loadAsync(await file.arrayBuffer());
    const content = await zip.file("content.xml")?.async("string");
    if (!content) throw new Error("This ODT file has no content.xml.");
    const doc = new DOMParser().parseFromString(content, "application/xml");
    const blocks = [];
    const textOf = (node) => {
        let s = "";
        for (const c of node.childNodes) {
            if (c.nodeType === 3) s += c.nodeValue;
            else if (c.nodeType === 1) {
                const n = c.localName;
                if (n === "s") s += " ".repeat(+(c.getAttribute("text:c") || 1));
                else if (n === "tab" || n === "line-break") s += " ";
                else if (n === "note" || n === "annotation" || n === "tracked-changes") continue;
                else s += textOf(c);
            }
        }
        return s;
    };
    const walk = (node) => {
        for (const c of node.childNodes) {
            if (c.nodeType !== 1) continue;
            if (c.localName === "h") blocks.push({ type: "h", level: +(c.getAttribute("text:outline-level") || 1), text: textOf(c) });
            else if (c.localName === "p") blocks.push({ type: "p", text: textOf(c) });
            else if (c.localName !== "tracked-changes") walk(c);
        }
    };
    const body = doc.getElementsByTagNameNS("*", "text")[0] || doc.documentElement;
    walk(body);
    let title = "", author = "";
    const metaXml = await zip.file("meta.xml")?.async("string");
    if (metaXml) {
        const m = new DOMParser().parseFromString(metaXml, "application/xml");
        title = m.getElementsByTagNameNS("*", "title")[0]?.textContent || "";
        author = m.getElementsByTagNameNS("*", "initial-creator")[0]?.textContent || m.getElementsByTagNameNS("*", "creator")[0]?.textContent || "";
    }
    return { title, author, chapters: blocksToChapters(blocks, "Section") };
}

async function parseFb2(file) {
    const doc = new DOMParser().parseFromString(await readText(file), "application/xml");
    if (doc.getElementsByTagName("parsererror").length) throw new Error("This FB2 file is not valid XML.");
    const info = doc.getElementsByTagNameNS("*", "title-info")[0];
    const title = info?.getElementsByTagNameNS("*", "book-title")[0]?.textContent || "";
    const a = info?.getElementsByTagNameNS("*", "author")[0];
    const author = a ? ["first-name", "middle-name", "last-name"].map(n => a.getElementsByTagNameNS("*", n)[0]?.textContent || "").filter(Boolean).join(" ") : "";
    const body = [...doc.getElementsByTagNameNS("*", "body")].find(b => b.getAttribute("name") !== "notes");
    if (!body) return { title, author, chapters: [] };
    const blocks = [];
    const walk = (node, depth) => {
        for (const c of node.childNodes) {
            if (c.nodeType !== 1) continue;
            const n = c.localName;
            if (n === "title") blocks.push({ type: "h", level: Math.min(depth, 6), text: [...c.childNodes].map(x => x.textContent).join(" ") });
            else if (n === "section") walk(c, depth + 1);
            else if (n === "p" || n === "v" || n === "subtitle" || n === "text-author") blocks.push({ type: "p", text: c.textContent });
            else if (n === "poem" || n === "stanza" || n === "cite" || n === "epigraph") walk(c, depth);
        }
    };
    walk(body, 0);
    return { title, author, chapters: blocksToChapters(blocks, "Section") };
}

/* ------------------------------------------------------------------ */
/* PDF                                                                 */
/* ------------------------------------------------------------------ */

async function parsePdf(file, { onProgress, askPassword }) {
    const pdfjs = await loadPdfJs();
    const data = new Uint8Array(await file.arrayBuffer());
    const task = pdfjs.getDocument({ data, isEvalSupported: false });
    task.onPassword = (update, reason) => {
        const pw = askPassword ? askPassword(reason === pdfjs.PasswordResponses.INCORRECT_PASSWORD) : null;
        if (pw == null) task.destroy(); else update(pw);
    };
    let pdf;
    try { pdf = await task.promise; }
    catch (err) {
        if (err?.name === "PasswordException") throw new Error("This PDF is password-protected.");
        if (err?.name === "InvalidPDFException") throw new Error("This file is not a valid PDF (it may be damaged).");
        throw err;
    }

    let title = "", author = "";
    try {
        const meta = await pdf.getMetadata();
        title = meta?.info?.Title || "";
        author = meta?.info?.Author || "";
        if (/^(untitled|microsoft word|document\d*|\s*)$/i.test(title) || /\.(docx?|pdf|indd|tex)$/i.test(title)) title = "";
    } catch { /* optional */ }

    // 1) Extract lines from every page.
    const pages = [];
    for (let p = 1; p <= pdf.numPages; p++) {
        onProgress(p / pdf.numPages * 0.9, `Reading page ${p} of ${pdf.numPages}`);
        const page = await pdf.getPage(p);
        const content = await page.getTextContent();
        pages.push(itemsToLines(content.items));
        page.cleanup();
    }

    // 2) Remove running headers/footers and page numbers.
    removeHeadersAndFooters(pages);

    // 3) Chapters from the PDF outline (bookmarks), if it has one.
    onProgress(0.95, "Finding chapters");
    let chapters = await chaptersFromOutline(pdf, pages);
    if (!chapters) {
        const paragraphs = linesToParagraphs(pages.flat());
        chapters = blocksToChapters(paragraphs.map(text => ({ type: "p", text })), "Part");
        if (chapters.length === 1 && pdf.numPages > 30) chapters = chaptersByPages(pages, 10);
    }
    await pdf.destroy();
    onProgress(1, "");
    return { title, author, chapters };
}

/** Group pdf.js text items into lines: [{ text, x, y, h, w }] (y grows upwards). */
function itemsToLines(items) {
    const lines = [];
    let cur = null;
    let lastX = 0;
    for (const it of items) {
        if (it.str === undefined) continue; // marked-content items
        const x = it.transform[4], y = it.transform[5];
        const h = Math.abs(it.transform[3]) || it.height || 10;
        if (!cur || Math.abs(y - cur.y) > h * 0.5 || x < lastX - h * 4) {
            if (cur && cur.text.trim()) lines.push(cur);
            cur = { text: "", x, y, h, w: 0 };
            lastX = x;
        }
        if (it.str) {
            const gap = x - lastX;
            if (cur.text && gap > h * 0.15 && !/\s$/.test(cur.text) && !/^\s/.test(it.str)) cur.text += " ";
            cur.text += it.str;
            lastX = x + (it.width || 0);
            cur.w = Math.max(cur.w, lastX - cur.x);
            cur.h = Math.max(cur.h, h);
        }
        if (it.hasEOL) {
            if (cur.text.trim()) lines.push(cur);
            cur = null;
        }
    }
    if (cur && cur.text.trim()) lines.push(cur);
    lines.forEach(l => { l.text = normalizeWhitespace(l.text); });
    return lines.filter(l => l.text);
}

const PAGE_NUMBER_RE = /^(?:page\s*)?(?:\d{1,4}|[ivxlcdm]{1,7})(?:\s*(?:of|\/)\s*\d{1,4})?$/i;

function removeHeadersAndFooters(pages) {
    if (pages.length < 4) {
        for (const lines of pages) {
            while (lines.length && PAGE_NUMBER_RE.test(lines[lines.length - 1].text)) lines.pop();
            while (lines.length && PAGE_NUMBER_RE.test(lines[0].text)) lines.shift();
        }
        return;
    }
    const key = (t) => t.toLowerCase().replace(/\d+/g, "#").replace(/[^a-z#]+/g, "");
    const counts = new Map();
    const edgeLines = (lines) => {
        const byY = [...lines].sort((a, b) => b.y - a.y);
        return [...byY.slice(0, 2), ...byY.slice(-2)];
    };
    for (const lines of pages) {
        for (const k of new Set(edgeLines(lines).map(l => key(l.text)))) counts.set(k, (counts.get(k) || 0) + 1);
    }
    // a line repeated on at least 25% of pages at the top/bottom edge is a running header/footer
    const threshold = Math.max(3, pages.length * 0.25);
    for (let p = 0; p < pages.length; p++) {
        const edges = new Set(edgeLines(pages[p]));
        pages[p] = pages[p].filter(l => {
            if (!edges.has(l)) return true;
            if (PAGE_NUMBER_RE.test(l.text)) return false;
            const k = key(l.text);
            return !(k && k.length < 80 && counts.get(k) >= threshold);
        });
    }
}

/** Join lines into paragraphs using vertical gaps, indentation and hyphenation. */
function linesToParagraphs(lines) {
    if (!lines.length) return [];
    const gaps = [];
    for (let i = 1; i < lines.length; i++) {
        const g = lines[i - 1].y - lines[i].y;
        if (g > 0 && g < lines[i].h * 4) gaps.push(g);
    }
    gaps.sort((a, b) => a - b);
    const typicalGap = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 14;
    const widths = lines.map(l => l.w).filter(w => w > 0).sort((a, b) => a - b);
    const typicalWidth = widths.length ? widths[Math.floor(widths.length * 0.75)] : 400;
    const xs = lines.map(l => l.x).sort((a, b) => a - b);
    const leftMargin = xs[Math.floor(xs.length * 0.2)] || 0;

    const paragraphs = [];
    let cur = [];
    const flush = () => { if (cur.length) paragraphs.push(joinWrappedLines(cur.map(l => l.text))); cur = []; };
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const prev = lines[i - 1];
        if (prev && cur.length) {
            const gap = prev.y - line.y;
            const newColumnOrPage = gap < 0 || gap > line.h * 6;
            const bigGap = gap > typicalGap * 1.45;
            const indented = line.x > leftMargin + line.h * 0.9 && line.x < leftMargin + line.h * 6 && Math.abs(prev.x - leftMargin) < line.h * 0.5;
            const prevShort = prev.w < typicalWidth * 0.72 && /[.!?:"”’)]$/.test(prev.text);
            const sizeChange = Math.abs(line.h - prev.h) > Math.max(1.5, prev.h * 0.2);
            const heading = looksLikeHeadingLine(line, typicalWidth);
            if (heading || looksLikeHeadingLine(prev, typicalWidth) || sizeChange || bigGap && !newColumnOrPage || indented || prevShort) flush();
            else if (newColumnOrPage && /[.!?"”]$/.test(prev.text) && /^[A-Z“"]/.test(line.text)) flush();
        }
        cur.push(line);
    }
    flush();
    return paragraphs;
}

function looksLikeHeadingLine(line, typicalWidth) {
    return line.text.length < 90 && line.w < typicalWidth * 0.8 && /^(chapter|part|book|prologue|epilogue|introduction|preface|appendix)\b/i.test(line.text);
}

async function resolveDestPage(pdf, dest) {
    try {
        const explicit = typeof dest === "string" ? await pdf.getDestination(dest) : dest;
        if (!Array.isArray(explicit) || !explicit[0]) return null;
        const pageIndex = typeof explicit[0] === "number" ? explicit[0] : await pdf.getPageIndex(explicit[0]);
        // [ref, {name:"XYZ"}, left, top, zoom] -> top is the y coordinate of the target
        const top = explicit[1]?.name === "XYZ" && typeof explicit[3] === "number" ? explicit[3]
            : explicit[1]?.name === "FitH" || explicit[1]?.name === "FitBH" ? explicit[2] : null;
        return { pageIndex, top };
    } catch { return null; }
}

async function chaptersFromOutline(pdf, pages) {
    let outline;
    try { outline = await pdf.getOutline(); } catch { return null; }
    if (!outline || !outline.length) return null;
    // a single top-level entry (often the book title) -> use its children
    let entries = outline;
    while (entries.length === 1 && entries[0].items?.length) entries = entries[0].items;
    if (entries.length < 2) return null;

    const marks = [];
    for (const e of entries) {
        const pos = await resolveDestPage(pdf, e.dest);
        if (pos) marks.push({ title: normalizeWhitespace(e.title || ""), ...pos });
    }
    marks.sort((a, b) => a.pageIndex - b.pageIndex || (b.top ?? 1e9) - (a.top ?? 1e9));
    if (marks.length < 2) return null;

    // lines before the first bookmark are front matter
    const inRange = (p, line, from, to) => {
        const afterStart = p > from.pageIndex || p === from.pageIndex && (from.top == null || line.y <= from.top + 2);
        const beforeEnd = !to || p < to.pageIndex || p === to.pageIndex && to.top != null && line.y > to.top + 2;
        return afterStart && beforeEnd;
    };
    const chapters = [];
    const first = marks[0];
    const front = [];
    for (let p = 0; p <= first.pageIndex && p < pages.length; p++) {
        for (const l of pages[p]) if (!inRange(p, l, first, null)) front.push(l);
    }
    if (front.length) chapters.push({ title: "Front matter", paragraphs: linesToParagraphs(front) });
    for (let i = 0; i < marks.length; i++) {
        const from = marks[i], to = marks[i + 1];
        const lines = [];
        const lastPage = to ? to.pageIndex : pages.length - 1;
        for (let p = from.pageIndex; p <= lastPage && p < pages.length; p++) {
            for (const l of pages[p]) if (inRange(p, l, from, to)) lines.push(l);
        }
        chapters.push({ title: from.title || `Section ${i + 1}`, paragraphs: linesToParagraphs(lines) });
    }
    return mergeTinyChapters(chapters, 100);
}

function chaptersByPages(pages, perPart) {
    const chapters = [];
    for (let i = 0; i < pages.length; i += perPart) {
        const lines = pages.slice(i, i + perPart).flat();
        const paragraphs = linesToParagraphs(lines);
        if (paragraphs.length) chapters.push({ title: `Pages ${i + 1}–${Math.min(i + perPart, pages.length)}`, paragraphs });
    }
    return chapters;
}
