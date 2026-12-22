"""포터블 준비: 패키지와 모델을 이 폴더 안에 받음(인터넷 필요, 처음 한 번). 1_setup.bat 이 부름

  python setup.py               # 전부
  python setup.py --no-design   # 보이스 디자인(1.7B, 약 4.5GB) 빼고
  python setup.py --cross uv경로 --no-models   # Windows 가 아닌 곳에서 조립만(시험용)
중간에 끊기면 다시 실행하면 이어서 받음. 시스템(레지스트리·PATH·다른 폴더)은 건드리지 않음
"""
import argparse
import hashlib
import os
import shutil
import subprocess
import sys
import urllib.request
import zipfile
from pathlib import Path

APP = Path(__file__).resolve().parent
ROOT = APP.parent
PY = ROOT / "python"
SITE = PY / "Lib" / "site-packages"
MODELS = ROOT / "models"
TMP = ROOT / "tmp"
UV = ("https://files.pythonhosted.org/packages/bf/58/06a44d31faa6c149eb8ff52b5f8788a1a7ab49a99600d648c49c96d0f53d/uv-0.14.0-py3-none-win_amd64.whl", "bf2aa77b0798ddc74520593c4a89f37deca603761eec08a792587a934f42ecb3")
XPU_INDEX = "https://download.pytorch.org/whl/xpu"
REPOS = {  # 이름: (저장소, 판, 내려받는 크기 GB)
    "0.6b": ("Qwen/Qwen3-TTS-12Hz-0.6B-Base", "5d83992436eae1d760afd27aff78a71d676296fc", 2.5),
    "1.7b": ("Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign", "5ecdb67327fd37bb2e042aab12ff7391903235d3", 4.5),
}


def stop(msg):
    raise SystemExit(f"\n[중단] {msg}")


def packages_ok():
    f = PY / "packages-ok.txt"
    return f.exists() and f.read_text() == hashlib.sha256((APP / "lock.txt").read_bytes()).hexdigest()


def model_ok(repo, rev):
    f = MODELS / repo.split("/")[1] / "download-ok.txt"
    return f.exists() and f.read_text() == rev


def check_place(want):
    p = str(ROOT)
    if not p.isascii():
        stop(f"폴더 경로에 한글이 있으면 일부 라이브러리가 파일을 열지 못합니다. C:\\Qwen3TTS 같은 곳으로 옮기세요: {p}")
    if len(p) > 60:
        stop(f"폴더 경로가 너무 깁니다(Windows 경로 길이 제한). C:\\Qwen3TTS 같은 짧은 곳으로 옮기세요: {p}")
    # 아직 안 받은 것만큼만 필요(패키지는 받은 것 + 푼 것)
    need_gb = 1 + (0 if packages_ok() else 8) + sum(gb for repo, rev, gb in want if not model_ok(repo, rev))
    free = shutil.disk_usage(ROOT).free / 1e9
    if free < need_gb:
        stop(f"빈 공간이 부족합니다: {free:.0f}GB 남음, {need_gb:.0f}GB 필요")


def get_uv():
    exe = TMP / "uv.exe"
    if not exe.exists():
        print("[1/3] 설치 도구(uv) 받는 중")
        with urllib.request.urlopen(UV[0], timeout=60) as r:
            data = r.read()
        if hashlib.sha256(data).hexdigest() != UV[1]:
            stop("uv 파일이 손상됐습니다. 다시 실행하세요")
        whl = TMP / "uv.whl"
        whl.write_bytes(data)
        with zipfile.ZipFile(whl) as z:
            name = next(n for n in z.namelist() if n.endswith("/uv.exe"))
            exe.write_bytes(z.read(name))
        whl.unlink()
    return str(exe)


def packages(cross):
    done = PY / "packages-ok.txt"
    lock = APP / "lock.txt"
    if packages_ok():
        print("[2/3] 패키지: 이미 있음")
        return
    done.unlink(missing_ok=True)
    print("[2/3] 패키지 받는 중(약 2GB)", flush=True)
    shutil.rmtree(SITE, ignore_errors=True)
    shutil.rmtree(PY / "Library", ignore_errors=True)
    where = ["--python-platform", "x86_64-pc-windows-msvc"] if cross else ["--python", str(PY / "python.exe")]
    env = {**os.environ, "UV_CACHE_DIR": str(TMP / "uv-cache"), "UV_NO_CONFIG": "1", "UV_PYTHON_DOWNLOADS": "never", "UV_HTTP_TIMEOUT": "120"}
    r = subprocess.run([cross or get_uv(), "pip", "install", "-r", str(lock), "--require-hashes", "--no-deps", "--target", str(SITE),
                        "--python-version", "3.13", "--index", XPU_INDEX, "--index-strategy", "unsafe-best-match",
                        "--only-binary", ":all:", *where], env=env)
    if r.returncode:
        stop("패키지를 받지 못했습니다. 인터넷을 확인하고 다시 실행하세요")
    # Intel 실행 파일(SYCL·oneMKL)은 torch 가 찾는 자리(python\Library\bin)로, VC++ 실행 파일은 python.exe 옆으로
    shutil.move(str(SITE / "Library"), str(PY / "Library"))
    for f in (SITE / "Scripts").glob("*140*.dll"):
        if not (PY / f.name).exists():
            (PY / f.name).write_bytes(f.read_bytes())
    # 안 쓰는 것: triton(torch.compile 전용, 1.3GB), 개발용 파일
    for d in ("triton", "torch/include", "bin", "share", "etc"):
        shutil.rmtree(SITE / d, ignore_errors=True)
    for f in [*(SITE / "torch" / "lib").glob("*.lib"), *(PY / "Library" / "bin").glob("sycl9*d.dll")]:
        f.unlink()
    # embeddable Python 이 site-packages 를 보게 함
    pth = next(PY.glob("python3*._pth"))
    pth.write_text(f"{pth.stem}.zip\n.\nLib\\site-packages\nimport site\n", encoding="ascii")
    done.write_text(hashlib.sha256(lock.read_bytes()).hexdigest())


def models(want):
    """패키지가 깔린 뒤 새 Python 으로 받음(huggingface_hub 가 이어받기·검사를 함)"""
    code = ("import sys; from huggingface_hub import snapshot_download as d; "
            "d(sys.argv[1], revision=sys.argv[2], local_dir=sys.argv[3], ignore_patterns=['*.md', '.gitattributes'])")
    for repo, rev, gb in want:
        dst = MODELS / repo.split("/")[1]
        if model_ok(repo, rev):
            print(f"[3/3] {dst.name}: 이미 있음")
            continue
        print(f"[3/3] {dst.name} 받는 중(약 {gb}GB)", flush=True)
        env = {**os.environ, "HF_HOME": str(TMP / "hf"), "HF_HUB_DISABLE_TELEMETRY": "1", "HF_HUB_DISABLE_SYMLINKS_WARNING": "1"}
        if subprocess.run([sys.executable, "-X", "utf8", "-c", code, repo, rev, str(dst)], env=env).returncode:
            stop("모델을 받지 못했습니다. 다시 실행하면 이어서 받습니다")
        shutil.rmtree(dst / ".cache", ignore_errors=True)
        (dst / "download-ok.txt").write_text(rev)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--no-design", action="store_true", help="보이스 디자인 모델(1.7B)을 받지 않음")
    ap.add_argument("--no-models", action="store_true", help="패키지만")
    ap.add_argument("--cross", help="Windows 가 아닌 곳에서 조립(uv 경로)")
    a = ap.parse_args()
    want = [] if a.no_models else [REPOS["0.6b"]] + ([] if a.no_design else [REPOS["1.7b"]])
    if not a.cross:
        check_place(want)
    TMP.mkdir(exist_ok=True)
    packages(a.cross)
    models(want)
    shutil.rmtree(TMP, ignore_errors=True)
    size = sum(f.stat().st_size for f in ROOT.rglob("*") if f.is_file()) / 1e9
    print(f"\n[완료] 폴더 크기 {size:.1f}GB. 이제 인터넷 없이 쓸 수 있고, 폴더째 다른 PC 로 옮겨도 됩니다.")


if __name__ == "__main__":
    main()
