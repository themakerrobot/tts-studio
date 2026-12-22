#!/usr/bin/env python3
"""Qwen3-TTS 서버 — 사이트 Qwen3 화면(qwen.html)이 붙어서 합성·보이스 디자인을 하는 FastAPI 서버

장치: NVIDIA(CUDA) → Intel(XPU) → CPU 순으로 되는 것을 씀(--device 로 고름). torch 는 장치에 맞는 판을 설치해야 함

- 음성 합성: 프리셋(voices/<id>/ref_*.wav + ref_*.txt)을 0.6B Base 로 복제해 글을 읽음
- 보이스 디자인: 목소리 설명(instruct)으로 1.7B VoiceDesign 이 새 목소리로 읽음
- 프리셋 목록·미리 듣기 파일도 이 서버가 내줌
- 내 목소리: 사이트에서 녹음한 기준 녹음(WAV)과 대본을 요청에 담아 보내면 그 목소리로 읽음(/synth_ref)
  녹음은 디스크에 저장하지 않고, 같은 녹음을 다시 쓸 때를 위해 메모리에만 최근 8개를 둠
  · finalize 한 목소리(voices/<id>/)가 있으면 그것을 씀
  · 없으면 design 만 끝난 후보(presets_work/<id>/take1.wav, en_take1.wav)를 그대로 기준 녹음·미리 듣기로 씀
    → finalize 전에도 웹에서 바로 합성 가능. 다른 후보를 쓰려면 --pick id=번호 / --pick-en id=번호

보안: 기본은 127.0.0.1 에만 열림(같은 컴퓨터에서만 접속). 다른 PC 에서는 SSH 터널로 붙음:
  ssh -L 9880:localhost:9880 <사용자>@<서버>
  → 사이트 Qwen3 화면에서 서버 주소 http://localhost:9880 으로 연결
  (https 인 사이트는 http://192.168.x.x 로 바로 붙을 수 없음. localhost 만 예외라 터널을 씀)

사용:
  python server.py                      # voices/ · presets_work/ 사용, 포트 9880, 모델은 처음 쓸 때 불러옴
  python server.py --pick news_f=2 --pick-en news_f=3   # 후보 번호 고르기(finalize 전)
  python server.py --preload            # 시작할 때 두 모델을 미리 불러옴
  python server.py --mock               # GPU·모델 없이 연결 시험(사인파 소리)
  python server.py --check              # 장치 확인 후 한 문장을 만들어 속도를 재고 끝냄
  python server.py --models models --site site --open   # 폴더 안 모델·화면을 쓰고 브라우저를 엶(포터블)
"""
import argparse
import base64
import hashlib
import io
import json
import re
import shutil
import socket
import sys
import threading
import time
import traceback
import types
import webbrowser
from pathlib import Path

import numpy as np
import soundfile as sf
import uvicorn
from fastapi import FastAPI, HTTPException, Request
from fastapi.responses import FileResponse, JSONResponse, Response
from pydantic import BaseModel, Field

DESIGN_MODEL = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
CLONE_MODEL = "Qwen/Qwen3-TTS-12Hz-0.6B-Base"
LANG_NAME = {"ko": "Korean", "en": "English"}
DEFAULT_ORIGINS = [
    "https://themakerrobot.github.io",
    "http://localhost:8765", "http://127.0.0.1:8765",  # 사이트를 내 PC 에서 띄워 시험할 때
]
MAX_CHARS = 600
MAX_REF_SEC = 30      # 내 목소리 기준 녹음 최대 길이
REF_CACHE = 8         # 메모리에 둘 내 목소리 수
GAP_SEC = 0.25  # 문장 사이 쉼
KEEP_BOTH_GB = 12     # GPU 메모리가 이보다 작으면 두 모델을 함께 올리지 않고 쓸 때마다 바꿔 올림
SITE_TYPES = {".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".json": "application/json", ".wav": "audio/wav",
              ".png": "image/png", ".svg": "image/svg+xml", ".webmanifest": "application/manifest+json", ".wasm": "application/wasm",
              ".mjs": "text/javascript", ".txt": "text/plain", ".gguf": "application/octet-stream"}


# ───────────────────────── 목소리 목록 ─────────────────────────
def load_preset_names(script):
    """make_presets.py 의 PRESETS(이름·설명·문장)를 읽음. torch 를 불러오지 않도록 파일을 직접 해석"""
    import ast
    names = {}
    try:
        tree = ast.parse(Path(script).read_text(encoding="utf-8"))
        for node in tree.body:
            if isinstance(node, ast.Assign) and getattr(node.targets[0], "id", None) == "PRESETS":
                for p in eval(compile(ast.Expression(node.value), str(script), "eval"), {"dict": dict}):
                    names[p["id"]] = p
    except Exception as e:  # 이름이 없어도 id 로 보임
        print(f"[note] 프리셋 이름을 읽지 못함: {e}")
    return names


class VoiceStore:
    """finalize 결과(voices/) 우선, 없으면 design 후보(presets_work/)를 프리셋으로 내줌"""
    TAKE = {"ko": "take", "en": "en_take"}

    def __init__(self, voices_dir, work_dir, presets, picks):
        self.voices = voices_dir.resolve()
        self.work = work_dir.resolve()
        self.presets = presets
        self.picks = picks  # {"ko": {id: n}, "en": {id: n}}

    def _ids(self):
        ids = []
        for base in (self.voices, self.work):
            if base.is_dir():
                ids += [d.name for d in sorted(base.iterdir()) if d.is_dir() and re.fullmatch(r"[a-z0-9_]{1,64}", d.name)]
        order = list(self.presets)
        uniq = list(dict.fromkeys(ids))
        return sorted(uniq, key=lambda i: (order.index(i) if i in order else len(order), i))

    def files(self, vid, lang):
        """(기준 녹음, 기준 문장, 미리 듣기, 출처) 또는 None"""
        f = self.voices / vid
        if (f / f"ref_{lang}.wav").exists() and (f / f"ref_{lang}.txt").exists():
            prev = f / f"preview_{lang}.wav"
            return f / f"ref_{lang}.wav", (f / f"ref_{lang}.txt").read_text(encoding="utf-8").strip(), \
                (prev if prev.exists() else f / f"ref_{lang}.wav"), "final"
        w = self.work / vid
        k = self.picks[lang].get(vid, 1)
        take = w / f"{self.TAKE[lang]}{k}.wav"
        txt = w / f"ref_{lang}.txt"
        if not txt.exists() and lang == "ko":
            txt = w / "ref.txt"  # 예전 판 design 결과
        if take.exists() and txt.exists():
            return take, txt.read_text(encoding="utf-8").strip(), take, f"take{k}"
        return None

    def index(self):
        out = []
        for vid in self._ids():
            p = self.presets.get(vid, {})
            refs, previews, source = {}, {}, {}
            for lang in LANG_NAME:
                got = self.files(vid, lang)
                if got:
                    refs[lang] = {"audio": f"{vid}/ref_{lang}.wav", "text": got[1]}
                    previews[lang] = f"{vid}/preview_{lang}.wav"
                    source[lang] = got[3]
            if not refs:
                continue
            ins = {"ko": p.get("instruct", "")}
            ins["en"] = p.get("instruct_en") or (ins["ko"].replace("Korean ", "American ") + ", native American English accent"
                                                 if ins["ko"] else "")
            out.append({"id": vid, "name": {"ko": p.get("ko", vid), "en": p.get("en", vid)}, "instruct": ins,
                        "refs": refs, "previews": previews, "source": source,
                        "en_source": "design" if source.get("en", "").startswith("take") else "final"})
        return {"version": 3, "languages": list(LANG_NAME), "voices": out}

    def file(self, vid, name):
        m = re.fullmatch(r"(preview|ref)_(ko|en)\.wav", name)
        got = self.files(vid, m.group(2)) if m else None
        if not got:
            return None
        return got[2] if m.group(1) == "preview" else got[0]


# ───────────────────────── 모델 ─────────────────────────
def pick_device(torch, want="auto"):
    """(장치, 표시 이름, 메모리 GB). auto 는 CUDA → XPU → CPU"""
    has = {"cuda": torch.cuda.is_available(), "xpu": hasattr(torch, "xpu") and torch.xpu.is_available(), "cpu": True}
    kind = next(k for k in ("cuda", "xpu", "cpu") if has[k]) if want == "auto" else want.split(":")[0]
    if kind not in has:
        raise SystemExit(f"--device 는 auto, cuda, xpu, cpu 중 하나입니다: {want}")
    if not has[kind]:
        raise SystemExit(f"{kind.upper()} 장치를 찾지 못했습니다. GPU 드라이버와 torch 판({torch.__version__})을 확인하세요.")
    if kind == "cpu":
        return "cpu", "CPU", 0
    dev = want if ":" in want else f"{kind}:0"
    prop = getattr(torch, kind).get_device_properties(int(dev.split(":")[1]))
    return dev, prop.name, prop.total_memory / 1e9


class Engine:
    """두 모델을 처음 쓸 때 불러오고, 한 번에 한 요청만 GPU 를 씀"""

    def __init__(self, mock=False, device="auto", dtype="auto", models=None):
        self.mock = mock
        self.models = Path(models).resolve() if models else None
        self.lock = threading.Lock()
        self.design = None
        self.clone = None
        self.prompts = {}  # (voice_id, lang, ref 파일 수정 시각) → voice_clone_prompt
        self.ref_prompts = {}  # 내 목소리: (녹음+대본 해시) → voice_clone_prompt (최근 REF_CACHE 개)
        self.device = "mock"
        self.keep_both = True
        if not mock:
            import torch
            self.torch = torch
            self.dev, self.device, gb = pick_device(torch, device)
            self.kind = self.dev.split(":")[0]
            self.keep_both = gb >= KEEP_BOTH_GB
            # GPU 는 bf16(원본 가중치 그대로), CPU 는 fp32
            name = {"auto": "float32" if self.kind == "cpu" else "bfloat16", "bf16": "bfloat16", "fp16": "float16", "fp32": "float32"}[dtype]
            self.dtype = getattr(torch, name)
            print(f"[device] {self.dev} · {self.device}" + (f" · 메모리 {gb:.1f}GB" if gb else "") + f" · {name} · torch {torch.__version__}", flush=True)
            if self.kind == "cpu" and device == "auto":
                print("[note] 쓸 수 있는 GPU 가 없어 CPU 로 계산합니다(느림). GPU 드라이버를 확인하세요.", flush=True)

    def _load(self, name):
        if shutil.which("sox") is None:  # sox 는 25Hz 코덱에서만 씀(여기서는 안 씀). 없을 때 나오는 경고를 막음
            sys.modules.setdefault("sox", types.ModuleType("sox"))
        from qwen_tts import Qwen3TTSModel
        path = name
        if self.models:
            path = self.models / name.split("/")[-1]
            if not (path / "config.json").exists():
                raise RuntimeError(f"모델 폴더가 없습니다: {path}")
        print(f"[model] {name} 불러오는 중…", flush=True)
        t0 = time.time()
        model = Qwen3TTSModel.from_pretrained(str(path), device_map=self.dev, dtype=self.dtype)
        print(f"[model] 준비됨 ({time.time() - t0:.1f}s)", flush=True)
        return model

    def _drop(self, which):
        """메모리가 작을 때 안 쓰는 모델을 내림"""
        if self.keep_both or getattr(self, which) is None:
            return
        setattr(self, which, None)
        if which == "clone":
            self.prompts.clear()
            self.ref_prompts.clear()
        import gc
        gc.collect()
        if self.kind != "cpu":
            getattr(self.torch, self.kind).empty_cache()

    def ensure(self, which):
        if self.mock:
            return
        if which == "design" and self.design is None:
            self._drop("clone")
            self.design = self._load(DESIGN_MODEL)
        if which == "clone" and self.clone is None:
            self._drop("design")
            self.clone = self._load(CLONE_MODEL)

    def status(self):
        return {"design": self.mock or self.design is not None, "clone": self.mock or self.clone is not None}

    def _seed(self, seed):
        if not self.mock and seed is not None:
            self.torch.manual_seed(int(seed))

    @staticmethod
    def _mock_wav(text, f0):
        sr = 24000
        n = int(sr * min(8.0, 0.6 + len(text) * 0.06))
        t = np.arange(n) / sr
        env = np.minimum(1, np.minimum(t, t[::-1]) * 8)
        return (0.25 * np.sin(2 * np.pi * f0 * t) * env).astype(np.float32), sr

    def design_one(self, text, lang, instruct, seed):
        if self.mock:
            return self._mock_wav(text, 330)
        self._seed(seed)
        wavs, sr = self.design.generate_voice_design(text=text, language=LANG_NAME[lang], instruct=instruct)
        return np.asarray(wavs[0], dtype=np.float32), sr

    def prompt_for(self, store, voice_id, lang):
        got = store.files(voice_id, lang)
        if not got:
            raise HTTPException(404, f"{voice_id} 에 {lang} 기준 녹음이 없습니다")
        audio, text = got[0], got[1]
        key = (voice_id, lang, str(audio), audio.stat().st_mtime)
        if key not in self.prompts:
            self.prompts[key] = None if self.mock else self.clone.create_voice_clone_prompt(ref_audio=str(audio), ref_text=text)
        return self.prompts[key]

    def prompt_from_ref(self, audio, sr, ref_text):
        """사이트에서 보낸 기준 녹음으로 복제 프롬프트를 만듦(디스크에 쓰지 않음)"""
        key = hashlib.sha1(audio.tobytes() + ref_text.encode("utf-8")).hexdigest()
        if key in self.ref_prompts:
            self.ref_prompts[key] = self.ref_prompts.pop(key)  # 최근 쓴 것으로
            return self.ref_prompts[key]
        prompt = None if self.mock else self.clone.create_voice_clone_prompt(ref_audio=(audio, sr), ref_text=ref_text)
        self.ref_prompts[key] = prompt
        while len(self.ref_prompts) > REF_CACHE:
            self.ref_prompts.pop(next(iter(self.ref_prompts)))
        return prompt

    def clone_one(self, text, lang, prompt, seed):
        if self.mock:
            return self._mock_wav(text, 220)
        self._seed(seed)
        wavs, sr = self.clone.generate_voice_clone(text=text, language=LANG_NAME[lang], voice_clone_prompt=prompt)
        return np.asarray(wavs[0], dtype=np.float32), sr


# ───────────────────────── 글 나누기 · WAV ─────────────────────────
_SPLIT = re.compile(r"(?<=[.!?。！？…])\s+|\n+")


def split_text(text):
    """긴 글은 문장으로 나눠 읽음(한 번에 너무 길면 끝이 흐트러질 수 있음). 짧은 문장은 앞 문장에 붙임"""
    parts = [p.strip() for p in _SPLIT.split(text) if p and p.strip()]
    out = []
    for p in parts:
        if out and len(out[-1]) + len(p) < 60:
            out[-1] = f"{out[-1]} {p}"
        else:
            out.append(p)
    return out or [text.strip()]


def to_wav(chunks, sr):
    gap = np.zeros(int(sr * GAP_SEC), dtype=np.float32)
    pieces = []
    for i, c in enumerate(chunks):
        if i:
            pieces.append(gap)
        pieces.append(c)
    pcm = np.concatenate(pieces) if pieces else np.zeros(1, dtype=np.float32)
    buf = io.BytesIO()
    sf.write(buf, np.clip(pcm, -1, 1), sr, format="WAV", subtype="PCM_16")
    return buf.getvalue(), len(pcm) / sr


# ───────────────────────── 앱 ─────────────────────────
class SynthReq(BaseModel):
    voice: str = Field(..., max_length=64)
    lang: str = "ko"
    text: str = Field(..., max_length=MAX_CHARS)
    seed: int | None = 7


class SynthRefReq(BaseModel):
    audio: str = Field(..., max_length=4_000_000)  # base64 WAV
    ref_text: str = Field(..., max_length=400)
    lang: str = "ko"
    text: str = Field(..., max_length=MAX_CHARS)
    seed: int | None = 7


def read_ref_audio(b64):
    """base64 WAV → (모노 float32, 샘플레이트). 길이 확인"""
    try:
        audio, sr = sf.read(io.BytesIO(base64.b64decode(b64, validate=True)), dtype="float32", always_2d=False)
    except Exception:
        raise HTTPException(400, "기준 녹음을 읽지 못했습니다(WAV 만 받음)")
    if audio.ndim > 1:
        audio = audio.mean(axis=-1)
    sec = len(audio) / sr
    if sec < 1 or sec > MAX_REF_SEC:
        raise HTTPException(400, f"기준 녹음은 1~{MAX_REF_SEC}초여야 합니다({sec:.1f}초)")
    return np.ascontiguousarray(audio, dtype=np.float32), int(sr)


class DesignReq(BaseModel):
    instruct: str = Field(..., max_length=500)
    lang: str = "ko"
    text: str = Field(..., max_length=300)
    seed: int | None = None


def make_app(engine, store, origins, site=None):
    app = FastAPI(title="Qwen3-TTS server", docs_url=None, redoc_url=None)

    @app.exception_handler(Exception)
    async def failed(request: Request, e: Exception):  # 자세한 내용은 창(기록)에, 화면에는 한 줄만
        traceback.print_exception(e)
        return JSONResponse({"detail": f"{type(e).__name__}: {str(e).strip().splitlines()[0][:200] if str(e).strip() else ''}"}, status_code=500)

    # CORS 를 직접 처리: 사이트(https)에서 localhost 로 오는 요청 허용.
    # Access-Control-Allow-Private-Network: 공개 사이트 → 내 컴퓨터(localhost) 접속을 크롬이 확인할 때 필요
    # Cross-Origin-Resource-Policy: 사이트가 교차 출처 격리(COEP) 상태라 <audio> 로 미리 듣기 파일을 받을 때 필요
    @app.middleware("http")
    async def cors(request: Request, call_next):
        origin = request.headers.get("origin")
        allowed = origin in origins
        if request.method == "OPTIONS":
            res = Response(status_code=204 if allowed else 403)
        else:
            res = await call_next(request)
        if allowed:
            res.headers["Access-Control-Allow-Origin"] = origin
            res.headers["Vary"] = "Origin"
            res.headers["Access-Control-Allow-Methods"] = "GET, POST, OPTIONS"
            res.headers["Access-Control-Allow-Headers"] = "Content-Type"
            res.headers["Access-Control-Expose-Headers"] = "X-Duration, X-Elapsed"
            res.headers["Access-Control-Max-Age"] = "600"
            if request.headers.get("access-control-request-private-network"):
                res.headers["Access-Control-Allow-Private-Network"] = "true"
        res.headers["Cross-Origin-Resource-Policy"] = "cross-origin"
        return res

    def check_lang(lang):
        if lang not in LANG_NAME:
            raise HTTPException(400, f"lang 은 {', '.join(LANG_NAME)} 중 하나")

    def check_voice(voice_id):
        if not re.fullmatch(r"[a-z0-9_]{1,64}", voice_id):
            raise HTTPException(400, "잘못된 목소리 id")

    def wav_response(data, dur, started):
        return Response(data, media_type="audio/wav",
                        headers={"X-Duration": f"{dur:.2f}", "X-Elapsed": f"{time.time() - started:.2f}"})

    @app.get("/health")
    def health():
        return {"ok": True, "name": "qwen3-tts-server", "version": 2, "custom": True, "device": engine.device, "mock": engine.mock,
                "loaded": engine.status(), "voices": len(store.index()["voices"]), "max_chars": MAX_CHARS}

    @app.get("/voices/index.json")
    def index():
        return JSONResponse(store.index(), headers={"Cache-Control": "no-cache"})

    @app.get("/voices/{voice_id}/{name}")
    def voice_file(voice_id: str, name: str):
        check_voice(voice_id)
        f = store.file(voice_id, name)
        if not f or not f.exists():
            raise HTTPException(404)
        return FileResponse(f, media_type="audio/wav", headers={"Cache-Control": "no-cache"})

    @app.post("/synth")
    def synth(req: SynthReq):  # def(동기) → FastAPI 가 별도 스레드에서 돌림, 잠금으로 GPU 한 요청씩
        check_lang(req.lang)
        check_voice(req.voice)
        text = req.text.strip()
        if not text:
            raise HTTPException(400, "읽을 글이 없습니다")
        started = time.time()
        with engine.lock:
            engine.ensure("clone")
            prompt = engine.prompt_for(store, req.voice, req.lang)
            chunks, sr = [], 24000
            for part in split_text(text):
                wav, sr = engine.clone_one(part, req.lang, prompt, req.seed)
                chunks.append(wav)
        data, dur = to_wav(chunks, sr)
        print(f"[synth] {req.voice}/{req.lang} {len(text)}자 → {dur:.1f}s ({time.time() - started:.1f}s 걸림)", flush=True)
        return wav_response(data, dur, started)

    @app.post("/synth_ref")
    def synth_ref(req: SynthRefReq):  # 내 목소리(사이트에서 녹음한 것)로 읽기
        check_lang(req.lang)
        text, ref_text = req.text.strip(), req.ref_text.strip()
        if not text or not ref_text:
            raise HTTPException(400, "읽을 글과 녹음 대본이 모두 있어야 합니다")
        audio, sr = read_ref_audio(req.audio)
        started = time.time()
        with engine.lock:
            engine.ensure("clone")
            prompt = engine.prompt_from_ref(audio, sr, ref_text)
            chunks, out_sr = [], 24000
            for part in split_text(text):
                wav, out_sr = engine.clone_one(part, req.lang, prompt, req.seed)
                chunks.append(wav)
        data, dur = to_wav(chunks, out_sr)
        print(f"[synth_ref] {req.lang} 녹음 {len(audio) / sr:.1f}s · {len(text)}자 → {dur:.1f}s ({time.time() - started:.1f}s 걸림)", flush=True)
        return wav_response(data, dur, started)

    @app.post("/design")
    def design(req: DesignReq):
        check_lang(req.lang)
        instruct, text = req.instruct.strip(), req.text.strip()
        if not instruct or not text:
            raise HTTPException(400, "목소리 설명과 문장을 모두 쓰세요")
        started = time.time()
        with engine.lock:
            engine.ensure("design")
            wav, sr = engine.design_one(text, req.lang, instruct, req.seed)
        data, dur = to_wav([wav], sr)
        print(f"[design] {req.lang} “{instruct[:40]}” → {dur:.1f}s ({time.time() - started:.1f}s 걸림)", flush=True)
        return wav_response(data, dur, started)

    if site:
        root = Path(site).resolve()

        @app.get("/{path:path}")
        def page(path: str):  # 화면(사이트 파일). 교차 출처 격리 헤더를 직접 주므로 서비스 워커(coi-sw.js)는 필요 없음
            f = (root / (path or "qwen.html")).resolve()
            if not f.is_relative_to(root) or not f.is_file() or f.suffix not in SITE_TYPES or f.name == "coi-sw.js":
                raise HTTPException(404)
            return FileResponse(f, media_type=SITE_TYPES[f.suffix], headers={
                "Cache-Control": "no-cache", "Cross-Origin-Opener-Policy": "same-origin", "Cross-Origin-Embedder-Policy": "require-corp"})

    return app


def check(engine, store):
    """한 문장을 두 번 만들어 장치가 제대로 도는지 봄(첫 번째는 준비 시간이 섞임)"""
    vid = next((v["id"] for v in store.index()["voices"] if "ko" in v["refs"]), None)
    if not vid:
        raise SystemExit("[check] 목소리가 없습니다")
    text = "안녕하세요. 만나서 반갑습니다. 오늘은 날씨가 참 좋네요."
    engine.ensure("clone")
    prompt = engine.prompt_for(store, vid, "ko")
    for i in (1, 2):
        t0 = time.time()
        wav, sr = engine.clone_one(text, "ko", prompt, 7)
        took, dur = time.time() - t0, len(wav) / sr
        ok = np.isfinite(wav).all() and 0.01 < float(np.abs(wav).max()) and 1.5 < dur < 15
        print(f"[check] {i}번째: 소리 {dur:.1f}초를 {took:.1f}초에 만듦(배속 {took / dur:.2f}, 1보다 작으면 실시간보다 빠름) · {'정상' if ok else '이상함'}", flush=True)
    Path("check.wav").write_bytes(to_wav([wav], sr)[0])
    print(f"[check] {Path('check.wav').resolve()} 를 들어 보세요", flush=True)
    return ok


def port_state(host, port):
    """'free' · 'ours'(이미 켜진 이 서버) · 'busy'(다른 프로그램)"""
    with socket.socket() as c:
        c.settimeout(1)
        if c.connect_ex((host, port)) != 0:
            return "free"
    from urllib.request import urlopen
    try:
        with urlopen(f"http://{host}:{port}/health", timeout=3) as r:
            return "ours" if json.load(r).get("name") == "qwen3-tts-server" else "busy"
    except Exception:
        return "busy"


def main():
    ap = argparse.ArgumentParser(description="Qwen3-TTS 서버 (사이트 Qwen3 화면용)")
    ap.add_argument("--voices", default="voices", help="finalize 결과 폴더")
    ap.add_argument("--work", default="presets_work", help="design 후보 폴더(finalize 전에도 씀)")
    ap.add_argument("--pick", nargs="*", default=[], help="한국어 후보 id=번호 (finalize 전, 기본 1)")
    ap.add_argument("--pick-en", nargs="*", default=[], help="영어 후보 id=번호 (finalize 전, 기본 1)")
    ap.add_argument("--host", default="127.0.0.1", help="기본 127.0.0.1(이 컴퓨터만). 0.0.0.0 은 랜 전체에 열림")
    ap.add_argument("--port", type=int, default=9880)
    ap.add_argument("--allow-origin", action="append", default=[], help="추가로 허용할 사이트 주소")
    ap.add_argument("--preload", action="store_true", help="시작할 때 두 모델을 미리 불러옴")
    ap.add_argument("--mock", action="store_true", help="GPU·모델 없이 연결 시험(사인파)")
    ap.add_argument("--device", default="auto", help="auto(기본: CUDA → XPU → CPU) · cuda · xpu · cpu · xpu:1 처럼 번호도 됨")
    ap.add_argument("--dtype", default="auto", choices=["auto", "bf16", "fp16", "fp32"], help="기본: GPU 는 bf16, CPU 는 fp32")
    ap.add_argument("--models", help="모델 폴더(안에 Qwen3-TTS-12Hz-0.6B-Base 등). 없으면 Hugging Face 에서 받음")
    ap.add_argument("--site", help="화면 파일 폴더. 주면 http://localhost:포트/ 에서 화면까지 띄움")
    ap.add_argument("--open", action="store_true", help="준비되면 브라우저를 엶(--site 와 함께)")
    ap.add_argument("--check", action="store_true", help="장치 확인 후 한 문장을 만들어 보고 끝냄")
    args = ap.parse_args()

    page_url = f"http://localhost:{args.port}/"
    if not args.check:
        st = port_state("127.0.0.1" if args.host == "0.0.0.0" else args.host, args.port)
        if st == "ours" and args.open:
            print(f"[server] 이미 켜져 있습니다. {page_url} 을 엽니다.")
            webbrowser.open(page_url)
            return
        if st != "free":
            raise SystemExit(f"{args.port} 포트를 이미 {'이 서버가' if st == 'ours' else '다른 프로그램이'} 쓰고 있습니다. --port 로 바꾸세요.")

    engine = Engine(mock=args.mock, device=args.device, dtype=args.dtype, models=args.models)
    if args.preload:
        engine.ensure("clone")
        engine.ensure("design")
    def picks(items):
        out = {}
        for x in items:
            k, _, v = x.partition("=")
            if not v.isdigit():
                raise SystemExit(f"--pick 형식이 틀렸습니다: {x} (예: kid_girl=2)")
            out[k] = int(v)
        return out

    store = VoiceStore(Path(args.voices), Path(args.work), load_preset_names(Path(__file__).with_name("make_presets.py")),
                       {"ko": picks(args.pick), "en": picks(args.pick_en)})
    if args.check:
        sys.exit(0 if check(engine, store) else 1)
    n = len(store.index()["voices"])
    if not n:
        print(f"[note] 목소리가 없습니다({store.voices}, {store.work}). 보이스 디자인만 쓸 수 있습니다.")
    app = make_app(engine, store, set(DEFAULT_ORIGINS + args.allow_origin), args.site)
    print(f"[server] http://{args.host}:{args.port} · {engine.device} · 목소리 {n}개", flush=True)
    if args.site:
        print(f"[server] 화면: {page_url}  (이 창을 닫으면 꺼집니다)", flush=True)
        if args.open:
            threading.Timer(1.5, webbrowser.open, [page_url]).start()
    uvicorn.run(app, host=args.host, port=args.port, log_level="warning")


if __name__ == "__main__":
    main()
