"""Tiny local server for Local Narrator.

Run:  python serve.py            (then open http://localhost:5173)
      python serve.py 8080       (custom port)
      python serve.py --no-browser

Why not just open index.html directly? Browsers block ES modules and web
workers on file:// pages. This server also sends the two "cross-origin
isolation" headers, which let the in-browser voice engine use every CPU core.

If you ran setup_chatterbox.py, this server also hosts the Chatterbox natural
voice (on your GPU) at /api/tts/*. It only listens on 127.0.0.1, so nothing is
reachable from other computers.
"""
import http.server
import json
import os
import socketserver
import subprocess
import sys
import threading
import webbrowser
from pathlib import Path
from urllib.parse import parse_qs, urlparse

ROOT = Path(__file__).resolve().parent
VENV_PY = ROOT / ".venv-tts" / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
MAX_UPLOAD = 25 * 1024 * 1024


def maybe_use_tts_env():
    """Re-launch with the Chatterbox environment if it exists and we're not already in it."""
    if not VENV_PY.exists() or os.environ.get("NARRATOR_NO_VENV"):
        return
    try:
        if Path(sys.executable).resolve() == VENV_PY.resolve():
            return
    except OSError:
        return
    env = dict(os.environ, NARRATOR_NO_VENV="1")
    sys.exit(subprocess.call([str(VENV_PY), str(Path(__file__).resolve()), *sys.argv[1:]], env=env))


class Handler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".js": "text/javascript",
        ".mjs": "text/javascript",
        ".wasm": "application/wasm",
    }

    def end_headers(self):
        self.send_header("Cross-Origin-Opener-Policy", "same-origin")
        self.send_header("Cross-Origin-Embedder-Policy", "credentialless")
        self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def log_message(self, fmt, *args):
        if "/api/tts/synth" not in (self.path or ""):  # don't spam one line per sentence
            super().log_message(fmt, *args)

    # ---------------------------------------------------------------- helpers
    def send_json(self, data, status=200):
        body = json.dumps(data).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def read_body(self, limit=MAX_UPLOAD):
        n = int(self.headers.get("Content-Length") or 0)
        if n > limit:
            raise ValueError("Upload too large")
        return self.rfile.read(n) if n else b""

    def tts(self):
        import tts_engine
        return tts_engine.engine

    # ---------------------------------------------------------------- routes
    def do_GET(self):
        url = urlparse(self.path)
        if url.path == "/api/tts/status":
            try:
                self.send_json(self.tts().status())
            except Exception as exc:
                self.send_json({"installed": False, "error": str(exc), "voices": []})
            return
        super().do_GET()

    def do_POST(self):
        url = urlparse(self.path)
        if not url.path.startswith("/api/tts/"):
            self.send_error(404)
            return
        try:
            engine = self.tts()
            if url.path == "/api/tts/load":
                engine.load()
                self.send_json(engine.status())
            elif url.path == "/api/tts/synth":
                req = json.loads(self.read_body(64 * 1024) or b"{}")
                samples, sr = engine.synth(req.get("text", ""), req.get("voice", "default"), float(req.get("temperature", 0.8)))
                body = samples.tobytes()  # raw little-endian float32 PCM
                self.send_response(200)
                self.send_header("Content-Type", "application/octet-stream")
                self.send_header("Content-Length", str(len(body)))
                self.send_header("X-Sample-Rate", str(sr))
                self.end_headers()
                self.wfile.write(body)
            elif url.path == "/api/tts/voices":
                q = parse_qs(url.query)
                info = engine.add_voice(q.get("name", [""])[0], self.read_body(), q.get("ext", [".wav"])[0])
                self.send_json({**engine.status(), "added": info})
            elif url.path == "/api/tts/voices/delete":
                engine.delete_voice(parse_qs(url.query).get("id", [""])[0])
                self.send_json(engine.status())
            else:
                self.send_error(404)
        except ValueError as exc:
            self.send_json({"error": str(exc)}, 400)
        except Exception as exc:
            print(f"[tts] {type(exc).__name__}: {exc}", flush=True)
            self.send_json({"error": f"{type(exc).__name__}: {exc}"}, 500)


class Server(socketserver.ThreadingMixIn, http.server.HTTPServer):
    daemon_threads = True
    allow_reuse_address = True


def main():
    maybe_use_tts_env()
    ports = [a for a in sys.argv[1:] if a.isdigit()]
    port = int(ports[0]) if ports else 5173
    sys.path.insert(0, str(ROOT))
    handler = lambda *a, **kw: Handler(*a, directory=str(ROOT), **kw)  # noqa: E731
    with Server(("127.0.0.1", port), handler) as httpd:
        url = f"http://localhost:{port}"
        try:
            import tts_engine
            voice = "Chatterbox natural voice: available" if tts_engine.is_installed() else "Chatterbox natural voice: not installed (optional: python setup_chatterbox.py)"
        except Exception:
            voice = "Chatterbox natural voice: not installed"
        print(f"Local Narrator running at {url}  (Ctrl+C to stop)\n{voice}", flush=True)
        if "--no-browser" not in sys.argv:
            threading.Timer(0.5, lambda: webbrowser.open(url)).start()
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
