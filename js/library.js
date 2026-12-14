// Recent books + reading positions, stored locally in IndexedDB (nothing leaves the device).

const DB_NAME = "local-narrator";
const STORE = "books";
const MAX_BOOKS = 20;

function openDb() {
    return new Promise((resolve, reject) => {
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
    });
}

async function tx(mode, fn) {
    const db = await openDb();
    return new Promise((resolve, reject) => {
        const t = db.transaction(STORE, mode);
        const store = t.objectStore(STORE);
        let result;
        Promise.resolve(fn(store)).then(r => { result = r; });
        t.oncomplete = () => { db.close(); resolve(result); };
        t.onerror = () => { db.close(); reject(t.error); };
        t.onabort = () => { db.close(); reject(t.error); };
    });
}

const reqP = (req) => new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });

/** Stable id from the book content, so re-opening the same file restores its position. */
export async function bookId(book) {
    const sample = book.title + "|" + book.chapters.length + "|" + book.chapters.map(c => c.paragraphs.length).join(",") + "|" +
        book.chapters.slice(0, 3).map(c => c.paragraphs.slice(0, 3).join(" ")).join(" ").slice(0, 2000);
    const digest = await crypto.subtle.digest("SHA-1", new TextEncoder().encode(sample)).catch(() => null);
    if (!digest) { let h = 0; for (const c of sample) h = (h * 31 + c.charCodeAt(0)) | 0; return "b" + (h >>> 0).toString(16); }
    return [...new Uint8Array(digest)].slice(0, 10).map(b => b.toString(16).padStart(2, "0")).join("");
}

export async function saveBook(book, extra = {}) {
    try {
        await tx("readwrite", async (store) => {
            const existing = await reqP(store.get(book.id));
            store.put({
                id: book.id, title: book.title, author: book.author, format: book.format,
                chapters: book.chapters.map(c => ({ title: c.title, paragraphs: c.paragraphs })),
                addedAt: existing?.addedAt || Date.now(),
                openedAt: Date.now(),
                position: existing?.position || null,
                ...extra,
            });
        });
        await prune();
    } catch (err) { console.warn("Could not save book to library", err); }
}

export async function savePosition(id, position) {
    try {
        await tx("readwrite", async (store) => {
            const rec = await reqP(store.get(id));
            if (rec) { rec.position = position; rec.openedAt = Date.now(); store.put(rec); }
        });
    } catch { /* storage may be unavailable (private mode) */ }
}

export async function getBook(id) {
    try { return await tx("readonly", (store) => reqP(store.get(id))); } catch { return null; }
}

/** Light list (no text) for the "Recent books" panel. */
export async function listBooks() {
    try {
        const all = await tx("readonly", (store) => reqP(store.getAll()));
        return all
            .map(b => ({ id: b.id, title: b.title, author: b.author, format: b.format, openedAt: b.openedAt, position: b.position, chapters: b.chapters.length }))
            .sort((a, b) => b.openedAt - a.openedAt);
    } catch { return []; }
}

export async function deleteBook(id) {
    try { await tx("readwrite", (store) => { store.delete(id); }); } catch { /* ignore */ }
}

async function prune() {
    const books = await listBooks();
    for (const b of books.slice(MAX_BOOKS)) await deleteBook(b.id);
}

/* Settings live in localStorage (small, synchronous). */
const SETTINGS_KEY = "local-narrator-settings";
export function loadSettings(defaults) {
    try { return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) || "{}") }; }
    catch { return { ...defaults }; }
}
export function saveSettings(settings) {
    try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ }
}
