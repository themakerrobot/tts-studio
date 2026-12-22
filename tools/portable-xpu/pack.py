"""포터블 묶음(zip) 만들기: 실행 파일 + 서버 + 화면 + 목소리. 패키지·모델은 받는 쪽에서 1_setup.bat 이 받음

  python tools/portable-xpu/pack.py --out dist            # dist/Qwen3TTS-XPU.zip
  python tools/portable-xpu/pack.py --lock uv경로         # requirements.in → lock.txt (해시 고정)
"""
import argparse
import subprocess
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
NAME = "Qwen3TTS"
SITE = ["index.html", "qwen.html", "*.js", "*.css", "manifest.webmanifest", "icons/*", "vendor/**/*", "qwen/voices/**/*"]
QWEN_TTS = ("0.1.1", "11a290d8dabc7ef91a90c54478c8ab19b3edb1d85c0882313721892bdc4af15d")  # gradio 등 데모용 의존성을 빼려고 따로 적음


def lock(uv):
    r = subprocess.run([uv, "pip", "compile", str(HERE / "requirements.in"), "--python-platform", "x86_64-pc-windows-msvc",
                        "--python-version", "3.13", "--index", "https://download.pytorch.org/whl/xpu", "--index-strategy", "unsafe-best-match",
                        "--only-binary", ":all:", "--generate-hashes", "--no-header", "--no-annotate", "-q"], capture_output=True, text=True, check=True)
    text = "\n".join(x for x in r.stdout.splitlines() if not x.startswith("--"))
    (HERE / "lock.txt").write_text(f"{text}\nqwen-tts=={QWEN_TTS[0]} \\\n    --hash=sha256:{QWEN_TTS[1]}\n", encoding="utf-8")


def pack(out):
    out.mkdir(parents=True, exist_ok=True)
    dst = out / "Qwen3TTS-XPU.zip"
    files = {}
    for f in ("1_setup.bat", "2_start.bat", "3_check.bat", "README.txt"):
        files[f] = HERE / f
    for f in ("setup.py", "env.bat", "lock.txt"):
        files[f"app/{f}"] = HERE / f
    for f in ("server.py", "make_presets.py"):
        files[f"app/{f}"] = REPO / "tools" / "qwen3" / f
    files["app/LICENSE"] = REPO / "LICENSE"
    files["app/THIRD_PARTY_NOTICES.md"] = REPO / "THIRD_PARTY_NOTICES.md"
    for pat in SITE:
        for f in sorted(REPO.glob(pat)):
            if f.is_file() and f.name != "coi-sw.js":
                files[f"app/site/{f.relative_to(REPO).as_posix()}"] = f
    with zipfile.ZipFile(dst, "w", zipfile.ZIP_DEFLATED, compresslevel=9) as z:
        for name, f in files.items():
            data = f.read_bytes()
            if name.endswith((".bat", ".txt")) and "/site/" not in name and not name.endswith("lock.txt"):
                data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")  # Windows 줄바꿈
                if name.endswith(".txt"):
                    data = b"\xef\xbb\xbf" + data  # 메모장이 한글을 바로 읽게
            z.writestr(f"{NAME}/{name}", data)
    print(f"{dst} · 파일 {len(files)}개 · {dst.stat().st_size / 1e6:.1f}MB")


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default="dist")
    ap.add_argument("--lock", metavar="UV")
    a = ap.parse_args()
    lock(a.lock) if a.lock else pack(Path(a.out))
