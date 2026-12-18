#!/usr/bin/env python3
"""Qwen3-TTS 0.6B 보이스 팩 만들기 (브라우저 엔진용).

브라우저 엔진은 기준 녹음(WAV)을 받으면 목소리 특징(화자 임베딩)과 기준 코드를 그 자리에서 계산하는데,
이 계산이 엔진의 주 스레드에서 동기로 돌아 기기에 따라 멈춤(휴대폰에서 확인).
그래서 그 두 값을 미리 계산해 GGUF 보이스 팩으로 저장해 두고, 브라우저는 읽기만 하게 함.

계산은 브라우저 엔진과 같은 C++ 코드(CrispASR)로 함: bake_voice.cpp 를 빌드한 실행 파일을 부름.
  같은 코드라 결과도 같음(같은 시드에서 WAV 로 넣은 것과 프레임 수까지 일치).
  파이썬 qwen-tts 로 계산한 값은 아주 조금 달라 문장에 따라 결과가 바뀌므로 쓰지 않음.

  입력: voices/index.json 과 각 목소리의 ref_{ko,en}.wav · 대본(index.json 의 refs.<lang>.text)
  출력: voices/<id>/voice_{ko,en}.gguf (목소리 하나·언어 하나씩, 수 KB)
        index.json 의 refs.<lang>.pack 에 파일 경로를 적음

형식은 CrispASR 의 models/bake-qwen3-tts-voice-pack.py 와 같음(MIT):
  voicepack.names / voicepack.ref_texts, voicepack.spk.<name>.embd (F32, 1024), voicepack.code.<name>.codes (I32, T×16)

이 목소리들은 1.7B VoiceDesign 이 글 설명으로 만든 합성 음성이며 실제 사람의 녹음이 아님.

준비:
  1) bake_voice.cpp 머리말대로 CrispASR 를 빌드해 bake_voice 실행 파일을 만듦
  2) 브라우저 엔진과 같은 모델 파일(Hugging Face cstr/*):
       qwen3-tts-12hz-0.6b-base-q4_k.gguf, qwen3-tts-tokenizer-12hz.gguf
  3) pip install gguf numpy

실행:
  python tools/qwen3/make_voice_packs.py --bake ./bake_voice \\
      --model qwen3-tts-12hz-0.6b-base-q4_k.gguf --codec qwen3-tts-tokenizer-12hz.gguf --voices qwen/voices
  python tools/qwen3/make_voice_packs.py ... --only kid_girl,news_f
"""
from __future__ import annotations

import argparse
import json
import subprocess
import sys
import tempfile
from pathlib import Path

LANGS = ("ko", "en")
ATTESTATION = "synthetic voice designed with Qwen3-TTS 1.7B VoiceDesign from a text description; no real speaker"
D_MODEL = 1024  # 0.6B
N_GROUPS = 16


def main() -> None:
    ap = argparse.ArgumentParser(description="Qwen3-TTS 0.6B 보이스 팩 만들기")
    ap.add_argument("--bake", required=True, help="bake_voice 실행 파일")
    ap.add_argument("--model", required=True, help="0.6B Base GGUF(브라우저 엔진과 같은 q4_k)")
    ap.add_argument("--codec", required=True, help="tokenizer 12Hz GGUF")
    ap.add_argument("--voices", default="qwen/voices", help="index.json 이 있는 폴더")
    ap.add_argument("--only", default="", help="쉼표로 구분한 목소리 id")
    args = ap.parse_args()

    import numpy as np
    from gguf import GGMLQuantizationType, GGUFWriter

    root = Path(args.voices).resolve()
    index_path = root / "index.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    only = {s for s in args.only.split(",") if s}

    jobs = []  # (voice dict, lang, name)
    for v in index["voices"]:
        if only and v["id"] not in only:
            continue
        for lang in LANGS:
            ref = (v.get("refs") or {}).get(lang)
            if ref:
                jobs.append((v, lang, f"{v['id']}_{lang}"))
    if not jobs:
        sys.exit("만들 목소리가 없습니다")

    with tempfile.TemporaryDirectory() as tmp:
        lines = []
        for v, lang, name in jobs:
            ref = v["refs"][lang]
            text = " ".join(ref["text"].split())  # 탭·줄바꿈 없이 한 줄로
            lines.append(f"{name}\t{root / ref['audio']}\t{text}")
        print(f"C++ 엔진으로 계산 중: {len(jobs)}개")
        subprocess.run([args.bake, args.model, args.codec, tmp], input="\n".join(lines) + "\n",
                       text=True, check=True)

        for v, lang, name in jobs:
            ref = v["refs"][lang]
            spk = np.fromfile(Path(tmp) / f"{name}.spk", dtype=np.float32)
            code = np.fromfile(Path(tmp) / f"{name}.codes", dtype=np.int32)
            if spk.size != D_MODEL or code.size % N_GROUPS:
                sys.exit(f"{name}: 크기가 맞지 않습니다 (spk {spk.size}, codes {code.size})")
            code = code.reshape(-1, N_GROUPS)
            rel = f"{v['id']}/voice_{lang}.gguf"
            out = root / rel
            w = GGUFWriter(str(out), arch="qwen3tts.voicepack", use_temp_file=False)
            w.add_description("Qwen3-TTS voice prompt pack (spk_embedding + ref_code)")
            w.add_array("voicepack.names", [name])
            w.add_array("voicepack.ref_texts", [ref["text"]])
            w.add_bool("crispasr.voice.cloned_from_recording", False)
            w.add_string("crispasr.voice.consent_attestation", ATTESTATION)
            w.add_tensor(f"voicepack.spk.{name}.embd", spk, raw_dtype=GGMLQuantizationType.F32)
            w.add_tensor(f"voicepack.code.{name}.codes", code, raw_dtype=GGMLQuantizationType.I32)
            w.write_header_to_file()
            w.write_kv_data_to_file()
            w.write_tensors_to_file()
            w.close()
            ref["pack"] = rel
            print(f"  {rel}: code {code.shape} · {out.stat().st_size // 1024} KB")

    index_path.write_text(json.dumps(index, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"완료: 보이스 팩 {len(jobs)}개, {index_path} 갱신")


if __name__ == "__main__":
    main()
