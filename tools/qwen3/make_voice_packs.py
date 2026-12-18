#!/usr/bin/env python3
"""Qwen3-TTS 0.6B Base 보이스 팩 만들기 (브라우저 엔진용).

브라우저 엔진은 기준 녹음(WAV)을 받으면 목소리 특징(화자 임베딩)과 기준 코드를 그 자리에서 계산하는데,
이 계산이 엔진의 주 스레드에서 동기로 돌아 기기에 따라 멈춤(휴대폰에서 확인).
그래서 그 두 값을 미리 계산해 GGUF 보이스 팩으로 저장해 두고, 브라우저는 읽기만 하게 함.

  입력: voices/index.json 과 각 목소리의 ref_{ko,en}.wav · 대본(index.json 의 refs.<lang>.text)
  출력: voices/<id>/voice_{ko,en}.gguf (목소리 하나·언어 하나씩, 수십 KB)
        index.json 의 refs.<lang>.pack 에 파일 경로를 적음

형식은 CrispASR 의 models/bake-qwen3-tts-voice-pack.py 와 같음(MIT):
  voicepack.names / voicepack.ref_texts, voicepack.spk.<name>.embd (F32, 1024), voicepack.code.<name>.codes (I32, T×16)

이 목소리들은 1.7B VoiceDesign 이 글 설명으로 만든 합성 음성이며 실제 사람의 녹음이 아님.

설치(이 PC 의 다른 환경에 영향 없게 가상환경에):
  python3 -m venv .venv-pack && . .venv-pack/bin/activate
  pip install --index-url https://download.pytorch.org/whl/cpu torch torchaudio   # GPU 가 있으면 일반 torch 도 됨
  pip install qwen-tts==0.1.1 gguf soundfile numpy

실행:
  python tools/qwen3/make_voice_packs.py --voices qwen/voices
  python tools/qwen3/make_voice_packs.py --voices qwen/voices --only kid_girl,news_f
"""
from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

MODEL = "Qwen/Qwen3-TTS-12Hz-0.6B-Base"
LANGS = ("ko", "en")
ATTESTATION = "synthetic voice designed with Qwen3-TTS 1.7B VoiceDesign from a text description; no real speaker"


def main() -> None:
    ap = argparse.ArgumentParser(description="Qwen3-TTS 0.6B 보이스 팩 만들기")
    ap.add_argument("--voices", default="qwen/voices", help="index.json 이 있는 폴더")
    ap.add_argument("--model", default=MODEL, help="0.6B Base 모델(브라우저 엔진과 같아야 함)")
    ap.add_argument("--only", default="", help="쉼표로 구분한 목소리 id")
    ap.add_argument("--device", default="cpu", help="cpu(기본) 또는 cuda:0")
    args = ap.parse_args()

    import numpy as np
    import soundfile as sf
    import torch
    from gguf import GGMLQuantizationType, GGUFWriter
    from qwen_tts import Qwen3TTSModel

    root = Path(args.voices)
    index_path = root / "index.json"
    index = json.loads(index_path.read_text(encoding="utf-8"))
    only = {s for s in args.only.split(",") if s}

    print(f"모델 불러오는 중: {args.model} ({args.device})")
    tts = Qwen3TTSModel.from_pretrained(
        args.model, device_map=args.device,
        dtype=torch.float32 if args.device == "cpu" else torch.bfloat16,
        attn_implementation="eager",
    )

    made = 0
    for v in index["voices"]:
        if only and v["id"] not in only:
            continue
        for lang in LANGS:
            ref = (v.get("refs") or {}).get(lang)
            if not ref:
                continue
            wav_path = root / ref["audio"]
            text = ref["text"]
            audio, sr = sf.read(str(wav_path), dtype="float32", always_2d=False)
            if audio.ndim > 1:
                audio = audio.mean(axis=-1)
            with torch.no_grad():
                item = tts.create_voice_clone_prompt(
                    ref_audio=(audio.astype(np.float32), int(sr)), ref_text=text, x_vector_only_mode=False,
                )[0]
            spk = np.ascontiguousarray(item.ref_spk_embedding.detach().cpu().float().numpy().reshape(-1).astype(np.float32))
            code = np.ascontiguousarray(item.ref_code.detach().cpu().numpy().astype(np.int32))

            name = f"{v['id']}_{lang}"
            rel = f"{v['id']}/voice_{lang}.gguf"
            out = root / rel
            w = GGUFWriter(str(out), arch="qwen3tts.voicepack", use_temp_file=False)
            w.add_description("Qwen3-TTS voice prompt pack (spk_embedding + ref_code)")
            w.add_array("voicepack.names", [name])
            w.add_array("voicepack.ref_texts", [text])
            w.add_bool("crispasr.voice.cloned_from_recording", False)
            w.add_string("crispasr.voice.consent_attestation", ATTESTATION)
            w.add_tensor(f"voicepack.spk.{name}.embd", spk, raw_dtype=GGMLQuantizationType.F32)
            w.add_tensor(f"voicepack.code.{name}.codes", code, raw_dtype=GGMLQuantizationType.I32)
            w.write_header_to_file()
            w.write_kv_data_to_file()
            w.write_tensors_to_file()
            w.close()
            ref["pack"] = rel
            made += 1
            print(f"  {rel}: spk {spk.shape} · code {code.shape} · {out.stat().st_size // 1024} KB")

    index_path.write_text(json.dumps(index, ensure_ascii=False, indent=1) + "\n", encoding="utf-8")
    print(f"완료: 보이스 팩 {made}개, {index_path} 갱신")
    if not made:
        sys.exit(1)


if __name__ == "__main__":
    main()
