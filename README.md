# Local Narrator

Read books aloud in your browser, and turn them into audiobook files: one big file, one file per chapter, or equal-length parts. Everything runs on your own computer. Your books are never uploaded.

## Start it

```
python serve.py
```

or double-click `start.bat` on Windows. Then open <http://localhost:5173> (it opens automatically).

Opening `index.html` directly from disk won't work: browsers block the modules and background workers the app needs on `file://` pages. The tiny server also turns on multi-threading, which makes audio export several times faster on the CPU.

## What it reads

| Format | Notes |
| --- | --- |
| PDF | Chapters come from the PDF's bookmarks or from "Chapter N" headings. Running headers, footers and page numbers are removed, and words hyphenated across lines are re-joined. Password-protected PDFs ask for the password. Scanned PDFs (pictures of pages) need OCR first. |
| EPUB | Chapters from the book's table of contents. DRM-protected books can't be read. |
| DOCX, ODT | Chapters from Heading styles. |
| FB2, RTF, HTML, Markdown, TXT | TXT handles hard-wrapped (Project Gutenberg style) text and strips the Gutenberg licence header. |
| Pasted text | Use **Paste text**. |

For MOBI/AZW3, convert to EPUB first, for example with Calibre.

## Voices

Pick one under **Voice**, both for listening and for audio files:

| Voice | Sound | Runs on | Notes |
| --- | --- | --- | --- |
| **Chatterbox** (Resemble AI, MIT licence) | Most natural | Your NVIDIA GPU, through `serve.py` | Optional. Run `python setup_chatterbox.py` once (about 10 GB of disk in total, including the model), then restart the app. The model (about 4 GB) downloads the first time you use it. You can add a voice from a 10-20 second recording of yourself or someone who agreed to it. |
| **Kokoro** (Apache licence) | Natural | Inside the browser (GPU or CPU) | 28 English voices, downloads about 330 MB (GPU) or 90 MB (CPU) once. |
| Browser voices | More robotic | Your operating system | Instant, but can't be saved to a file. |

Everything is free and runs on your computer. Chatterbox adds an inaudible watermark to its audio (Resemble AI's "Perth" watermark), which marks it as AI-generated.

## Listening

- Neural voices are generated a couple of sentences ahead, so the first sentence takes a moment to start.
- Click any sentence to read from there. The current sentence (and word, if the voice supports it) is highlighted.
- Skip ±10 s / ±30 s, jump between chapters, drag the progress bar, speed 0.5x to 3x.
- Sleep timer (minutes, or end of chapter).
- **Recent books** remembers each book and where you stopped, in this browser only.
- Keyboard: `Space` play/pause, `←`/`→` 10 seconds, `Shift+←`/`→` chapter, `↑`/`↓` speed.

## Making audio files (Export audio tab)

Export uses a **Chatterbox** or **Kokoro** voice (see Voices above). Browser voices can't be recorded.

- **Files:** one file (with a chapter list and timestamps), one file per chapter (with an `.m3u` playlist), or equal-length parts split at a paragraph break.
- **Format:** MP3 (48 to 128 kbps, tagged with title, book, author and track number) or WAV.
- **Save to:** a folder you choose (Chrome and Edge; writes straight to disk, so it can handle very long books) or Downloads (a ZIP when there are several files).
- Choose which chapters to include, preview the voice, set the pauses between sentences, paragraphs and chapters, and pause, resume or cancel. The progress panel shows time left and speed.
- Speed depends on hardware. On a GPU (WebGPU, Chrome/Edge) it's typically several times faster than real time, so a 10-hour book takes a couple of hours. On the CPU it's roughly real time or slower.

## Settings

- Read chapter titles aloud, auto-scroll, word highlighting, pitch and volume.
- Skip web addresses and citation markers like `[12]`.
- **Pronunciations:** `word = how to say it`, one per line. Applies to listening and export.

## Files

```
index.html            page layout
css/styles.css        styles
js/app.js             UI wiring
js/parsers.js         file -> chapters (PDF, EPUB, DOCX, ODT, FB2, RTF, HTML, MD, TXT)
js/text-utils.js      sentence splitting, chapter detection, speech filters
js/speech-player.js   live reading with browser voices
js/neural-player.js   live reading with Chatterbox / Kokoro
js/server-voice.js    talks to the Chatterbox server
serve.py              local web server (+ Chatterbox API at /api/tts/*)
tts_engine.py         Chatterbox engine used by serve.py
chatterbox_fast.py    ~4x faster Chatterbox generation on NVIDIA GPUs (CUDA graphs)
setup_chatterbox.py   one-time Chatterbox install into .venv-tts
js/audio-export.js    export pipeline, MP3/WAV/ZIP writers
js/tts-worker.js      neural voice + MP3 encoder (web worker)
js/library.js         recent books and settings (IndexedDB/localStorage)
start.bat             double-click to start (uses .venv-tts automatically if present)
```

Libraries (loaded from jsDelivr): pdf.js, JSZip, mammoth, kokoro-js, lamejs, Tailwind CSS.
