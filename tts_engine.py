"""Chatterbox Turbo voice engine for serve.py (runs on your own GPU, nothing is uploaded).

Chatterbox Turbo by Resemble AI: 350M parameters, MIT licence.
https://github.com/resemble-ai/chatterbox

Voices:
  * "default" - the voice built into the model
  * any audio clip (5+ seconds, ideally 10-20 s of clean speech) in the voices/ folder.
    Only use recordings of your own voice, or of someone who has agreed to it.
"""
import importlib.util
import os
import re
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VOICES_DIR = ROOT / "voices"
CACHE_DIR = VOICES_DIR / ".cache"
AUDIO_EXTS = {".wav", ".mp3", ".flac", ".ogg", ".m4a"}
MAX_TEXT = 600
os.environ.setdefault("TQDM_DISABLE", "1")  # chatterbox prints a progress bar per sentence


def is_installed():
    return importlib.util.find_spec("chatterbox") is not None and importlib.util.find_spec("torch") is not None


def safe_voice_id(name):
    s = re.sub(r"[^A-Za-z0-9 _-]+", "", name or "").strip().replace(" ", "_")
    return s[:40]


class ChatterboxEngine:
    def __init__(self):
        self.model = None
        self.device = None
        self.default_conds = None
        self.loading = False
        self.error = None
        self.gpu = None
        self.fast = False
        self._load_lock = threading.Lock()
        self._gen_lock = threading.Lock()   # one generation at a time on the GPU
        self._conds = {}

    # ------------------------------------------------------------------ status
    def status(self):
        return {
            "installed": is_installed(),
            "loaded": self.model is not None,
            "loading": self.loading,
            "device": self.device,
            "gpu": self.gpu,
            "fast": self.fast,
            "error": self.error,
            "voices": self.voices(),
            "sampleRate": getattr(self.model, "sr", 24000),
        }

    def voices(self):
        out = [{"id": "default", "name": "Default voice", "custom": False}]
        if VOICES_DIR.exists():
            for f in sorted(VOICES_DIR.iterdir()):
                if f.is_file() and f.suffix.lower() in AUDIO_EXTS:
                    out.append({"id": f.stem, "name": f.stem.replace("_", " "), "custom": True})
        return out

    # ------------------------------------------------------------------ loading
    def load(self):
        with self._load_lock:
            if self.model is not None:
                return
            if not is_installed():
                raise RuntimeError("Chatterbox isn't installed. Run: python setup_chatterbox.py")
            self.loading = True
            self.error = None
            try:
                import torch
                from chatterbox.tts_turbo import ChatterboxTurboTTS

                self.device = "cuda" if torch.cuda.is_available() else "cpu"
                if self.device == "cuda":
                    self.gpu = torch.cuda.get_device_name(0)
                t0 = time.time()
                self.model = ChatterboxTurboTTS.from_pretrained(device=self.device)
                self.default_conds = self.model.conds
                if self.device == "cuda" and not os.environ.get("NARRATOR_NO_FAST"):
                    try:
                        import chatterbox_fast
                        self.fast = chatterbox_fast.install(self.model)
                    except Exception as exc:  # stock (slower) generation still works
                        print(f"[chatterbox] fast decoder unavailable: {exc}", flush=True)
                # warm-up so the first real sentence isn't slow
                with torch.inference_mode():
                    self.model.generate("Ready.")
                print(f"[chatterbox] loaded on {self.device}{' (fast decoder)' if self.fast else ''} in {time.time() - t0:.1f}s", flush=True)
            except Exception as exc:  # report to the page instead of crashing the server
                self.error = f"{type(exc).__name__}: {exc}"
                self.model = None
                raise
            finally:
                self.loading = False

    # ------------------------------------------------------------------ voices
    def _voice_file(self, voice_id):
        for ext in AUDIO_EXTS:
            p = VOICES_DIR / f"{voice_id}{ext}"
            if p.exists():
                return p
        return None

    def _conditionals(self, voice_id):
        if not voice_id or voice_id == "default":
            return self.default_conds
        if voice_id in self._conds:
            return self._conds[voice_id]
        path = self._voice_file(voice_id)
        if path is None:
            raise ValueError(f"Unknown voice '{voice_id}'")
        cache = CACHE_DIR / f"{voice_id}.pt"
        conds = None
        if cache.exists() and cache.stat().st_mtime >= path.stat().st_mtime:
            try:
                from chatterbox.tts_turbo import Conditionals
                conds = Conditionals.load(cache, map_location=self.device).to(self.device)
            except Exception:
                conds = None
        if conds is None:
            self.model.prepare_conditionals(str(path))
            conds = self.model.conds
            try:
                CACHE_DIR.mkdir(parents=True, exist_ok=True)
                conds.save(cache)
            except Exception:
                pass
        self._conds[voice_id] = conds
        return conds

    def add_voice(self, name, data, ext):
        ext = ext.lower() if ext.startswith(".") else "." + ext.lower()
        if ext not in AUDIO_EXTS:
            raise ValueError(f"Unsupported audio type {ext}. Use WAV, MP3, FLAC, OGG or M4A.")
        voice_id = safe_voice_id(name)
        if not voice_id or voice_id == "default":
            raise ValueError("Please give the voice a name (letters and numbers).")
        VOICES_DIR.mkdir(parents=True, exist_ok=True)
        for old in AUDIO_EXTS:  # replace an existing voice with the same name
            (VOICES_DIR / f"{voice_id}{old}").unlink(missing_ok=True)
        (CACHE_DIR / f"{voice_id}.pt").unlink(missing_ok=True)
        self._conds.pop(voice_id, None)
        path = VOICES_DIR / f"{voice_id}{ext}"
        path.write_bytes(data)
        try:
            import librosa
            seconds = librosa.get_duration(path=str(path))
        except Exception as exc:
            path.unlink(missing_ok=True)
            raise ValueError(f"Couldn't read that audio file ({exc}).")
        if seconds < 6:
            path.unlink(missing_ok=True)
            raise ValueError(f"That clip is {seconds:.1f} s long. Use at least 6 seconds (10-20 s works best).")
        if self.model is not None:  # prepare it now so the first sentence in this voice is quick
            import torch
            with self._gen_lock, torch.inference_mode():
                self._conditionals(voice_id)
        return {"id": voice_id, "seconds": round(seconds, 1)}

    def delete_voice(self, voice_id):
        voice_id = safe_voice_id(voice_id)
        path = self._voice_file(voice_id)
        if path:
            path.unlink(missing_ok=True)
        (CACHE_DIR / f"{voice_id}.pt").unlink(missing_ok=True)
        self._conds.pop(voice_id, None)

    # ------------------------------------------------------------------ speech
    def synth(self, text, voice_id="default", temperature=0.8):
        """Returns (float32 numpy array, sample_rate)."""
        import numpy as np
        import torch

        text = (text or "").strip()[:MAX_TEXT]
        if not text:
            return np.zeros(0, dtype=np.float32), self.model.sr
        if self.model is None:
            self.load()
        with self._gen_lock, torch.inference_mode():
            self.model.conds = self._conditionals(voice_id)
            wav = self.model.generate(text, temperature=temperature)
        return wav.squeeze(0).float().cpu().numpy().astype(np.float32), self.model.sr


engine = ChatterboxEngine()
