# 제3자 구성 요소 고지

| 구성 요소 | 사용 방식 | 저작권자 | 라이선스 |
|---|---|---|---|
| Supertonic 3 모델 (ONNX 가중치, 설정, 목소리 프리셋 F1~F5·M1~M5) | 브라우저가 내려받아 기기에서 실행. 8비트 변환본은 원본을 양자화한 수정본 | Supertone Inc. | BigScience Open RAIL-M → [`licenses/OpenRAIL-M.txt`](licenses/OpenRAIL-M.txt) |
| Supertonic 웹 예제 코드 (`web/helper.js`) | `tts.js` 가 이 코드를 바탕으로 다시 작성됨 | Copyright (c) 2025 Supertone Inc. | MIT → [`licenses/Supertonic-code-MIT.txt`](licenses/Supertonic-code-MIT.txt) |
| ONNX Runtime Web 1.22.0 | jsDelivr(npm 패키지 그대로)에서 먼저 받고, 안 되면 저장소 `vendor/ort/` 에 수정 없이 포함한 `dist/` 파일 3개를 씀 | Copyright (c) Microsoft Corporation | MIT → [`licenses/onnxruntime-MIT.txt`](licenses/onnxruntime-MIT.txt) |
| Wanted Sans 1.0.3 (가변 글꼴, 글자 범위별로 나뉜 웹 글꼴) | jsDelivr 에서 받아 화면 글꼴로 씀(수정 없음). 서비스 워커가 기기에 보관 | Copyright 2024 The Wanted Sans Project Authors | SIL Open Font License 1.1 → [`licenses/WantedSans-OFL.txt`](licenses/WantedSans-OFL.txt) |
| CrispASR (`qwen/engine/libwhisper.js`, `libwhisper.wasm`) | Qwen3 화면의 브라우저 엔진. 원본 소스(229953c)에 작은 패치(`tools/qwen3/crispasr-qwen3.patch`: qwen3 프레임 상한을 JS 에서 정하게 함, 목소리 넣기를 비동기로)를 적용해 Emscripten 으로 빌드(`--proxy-to-pthread`)한 결과물을 포함 | Copyright (c) 2023-2026 The ggml authors 외 | MIT → [`licenses/CrispASR-MIT.txt`](licenses/CrispASR-MIT.txt), 포함 구성 요소 고지 → [`licenses/CrispASR-THIRD_PARTY_NOTICES.txt`](licenses/CrispASR-THIRD_PARTY_NOTICES.txt) |
| Emdawnwebgpu (Dawn, `qwen/engine/gpu/libwhisper.*` 에 포함) | Qwen3 브라우저 엔진의 WebGPU 실험 빌드(`?gpu=1`). 위 CrispASR 소스에 `tools/qwen3/crispasr-webgpu.patch` 를 더 적용해 빌드 | Copyright 2017-2025 The Dawn & Tint Authors | BSD-3-Clause → [`licenses/Dawn-BSD-3-Clause.txt`](licenses/Dawn-BSD-3-Clause.txt) (일부 파일은 Emscripten 라이선스: MIT / NCSA) |
| Qwen3-TTS 0.6B Base · 12Hz 토크나이저 (GGUF 변환본, Hugging Face `cstr/qwen3-tts-0.6b-base-GGUF`, `cstr/qwen3-tts-tokenizer-12hz-GGUF`) | 저장소에 포함하지 않음. 브라우저가 Hugging Face 에서 직접 받아 기기에서 실행 | Alibaba Qwen 팀(원본) | Apache-2.0 |
| pyworld (WORLD 보코더 파이썬 바인딩) | `tools/qwen3/age_voice.py` 가 사용(사용자가 `pip install pyworld`). 저장소에 포함하지 않음 | pyworld contributors · WORLD: Masanori Morise | MIT (pyworld) · 수정 BSD (WORLD) |
| Qwen3-TTS 1.7B VoiceDesign · 0.6B/1.7B Base (원본) | `tools/qwen3/` 스크립트가 사용자의 GPU 서버에서 받아 실행. 저장소에 포함하지 않음 | Alibaba Qwen 팀 | Apache-2.0 |

## Supertonic 3 모델 사용 조건 (Open RAIL-M 요약)
- 상업적 이용 가능, 영구·무상 라이선스입니다.
- 사용자는 Attachment A 의 사용 제한을 지켜야 합니다(사칭, 허위 정보, 차별, 불법 행위 등에 쓰지 않음).
- 모델이 만든 음성은 기계가 만든 것임을 밝혀야 합니다(Attachment A (e)). 앱 화면에 "AI 음성" 표시가 있습니다.
- Supertone 의 상표·로고를 쓰거나 공식 제품처럼 보이게 하지 않습니다. 이 프로젝트는 Supertone Inc. 와 관계가 없습니다.
- 모델은 "있는 그대로" 제공되며 보증이 없습니다.

## Qwen3 화면
- Qwen3-TTS 모델은 Apache-2.0 입니다. 이 사이트는 모델 파일을 다시 배포하지 않고, 브라우저나 사용자의 서버가 원래 위치에서 받습니다.
- 목소리 프리셋(`qwen/voices/`)은 1.7B VoiceDesign 이 글 설명으로 만든 합성 음성이며, 실제 사람의 녹음이 아닙니다.
- 만든 음성은 AI 음성임을 밝혀 주세요. 실제 사람을 흉내 내는 데 쓰지 않습니다.
