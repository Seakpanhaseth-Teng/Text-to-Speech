"""One-time setup for the Chatterbox natural voice (free, MIT licence, runs on your own GPU).

Run:  python setup_chatterbox.py

Creates a separate Python environment in .venv-tts (so nothing else on your
system is touched) and installs PyTorch + Chatterbox into it. Needs ~10 GB of
disk space. The voice model itself (about 4 GB) downloads the first time you load
it in the app. Afterwards start the app with start.bat (or
.venv-tts\\Scripts\\python serve.py) and pick a "Chatterbox" voice.
"""
import os
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
VENV = ROOT / ".venv-tts"
TORCH_VERSION = "2.6.0"  # chatterbox-tts pins this exact version
CUDA_INDEX = "https://download.pytorch.org/whl/cu124"


def run(cmd):
    print("\n>", " ".join(str(c) for c in cmd), flush=True)
    subprocess.check_call([str(c) for c in cmd])


def has_nvidia_gpu():
    if not shutil.which("nvidia-smi"):
        return False
    try:
        out = subprocess.run(["nvidia-smi", "-L"], capture_output=True, text=True, timeout=20).stdout
        return "GPU" in out
    except Exception:
        return False


def main():
    if sys.version_info < (3, 10) or sys.version_info >= (3, 13):
        print(f"Chatterbox needs Python 3.10-3.12 (this is {sys.version.split()[0]}).")
        print("Install Python 3.11 from https://www.python.org/downloads/ and run this script with it.")
        sys.exit(1)

    py = VENV / ("Scripts/python.exe" if os.name == "nt" else "bin/python")
    if not py.exists():
        run([sys.executable, "-m", "venv", VENV])
    run([py, "-m", "pip", "install", "--upgrade", "pip"])

    gpu = has_nvidia_gpu()
    if gpu:
        print("\nNVIDIA GPU found - installing the CUDA build of PyTorch.")
        torch_pkgs = [f"torch=={TORCH_VERSION}+cu124", f"torchaudio=={TORCH_VERSION}+cu124"]
        extra = ["--extra-index-url", CUDA_INDEX]
    else:
        print("\nNo NVIDIA GPU found - installing the CPU build. Chatterbox will work but slowly;")
        print("the built-in Kokoro voices are a better fit for this computer.")
        torch_pkgs = [f"torch=={TORCH_VERSION}", f"torchaudio=={TORCH_VERSION}"]
        extra = []

    run([py, "-m", "pip", "install", *torch_pkgs, "chatterbox-tts", "soundfile", *extra])

    # quick check
    run([py, "-c", "import torch, chatterbox; print('torch', torch.__version__, '| CUDA available:', torch.cuda.is_available())"])
    print("\nDone. Start the app with start.bat (or: .venv-tts\\Scripts\\python serve.py)")


if __name__ == "__main__":
    main()
