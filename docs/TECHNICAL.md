# TTS Studio 기술 문서

사용법은 [README](../README.md)를 보세요. 이 문서는 구조, 엔진, 모델 위치, 실행 방법을 다룹니다.

## 구조
정적 파일만으로 돕니다. 빌드 단계와 서버 코드가 없습니다.

| 파일 | 역할 |
|---|---|
| `index.html` | 화면 구조. 전문가 모드는 PC 3칸(설정 / 편집기 / 문장 목록), 900px 미만은 한 칸 + 설정 시트. 간단 모드는 가운데 카드 하나(편집기 + 재생 막대). 모드·테마·화면 언어는 `<head>` 스크립트가 그리기 전에 `<html data-mode data-theme lang>` 로 적용 |
| `i18n.js` | 화면 문구 한국어/영어. HTML 은 `data-i18n` · `data-i18n-html` · `data-i18n-title` · `data-i18n-aria` · `data-i18n-ph`, JS 는 `t('키', {값})` |
| `style.css` | 배치·테마. 색은 `:root` 변수, 다크 모드는 `prefers-color-scheme`, 직접 고른 테마는 `<html data-theme>`. 간단 모드는 `html[data-mode="simple"]` 규칙(`.pro-only` 숨김, `.simple-only` 보임) |
| `app.js` | 편집기, 문장 나누기, 재생·일시정지, 다시 뽑기 후보, 문장별 설정, 쉼 표기, 읽기 사전, 내보내기(WAV/SRT/ZIP), 프로젝트(.json), 단축키, 설정 저장 |
| `tts-client.js` | 화면 쪽 창구. `tts-worker.js`(별도 스레드)를 쓰고, 워커를 못 쓰면 화면 스레드에서 직접 실행 |
| `tts-worker.js` | 워커 안에서 `tts.js` 실행 |
| `tts.js` | Supertonic 3 추론(ONNX Runtime Web). 모델 받기·캐시, 문장 나누기, 시드 고정 잡음 |
| `sentences.js` | 문장 끝 판정. `app.js`(문장 목록)와 `tts.js`(합성 조각)가 같이 씀 |
| `coi-sw.js` | 서비스 워커. 교차 출처 격리(COOP/COEP, WASM 다중 스레드용) + 앱 파일 보관(오프라인 실행) |
| `manifest.webmanifest`, `icons/` | 홈 화면에 추가(앱 설치)용 정보와 아이콘 |
| `vendor/ort/` | onnxruntime-web 1.22.0 `dist/` 파일 3개(수정 없음). jsDelivr 에서 못 받을 때 쓰는 대비 사본 |
| `qwen.html`, `qwen.js`, `qwen.css`, `qwen-debug.js` | Qwen3 화면(음성 합성 / 보이스 디자인). 엔진은 GPU 서버 연결 → 브라우저 엔진 순서 |
| `qwen/voices/` | 목소리 프리셋 `index.json` 과 `<id>/ref_{ko,en}.wav·txt`, `preview_{ko,en}.wav` |
| `qwen/engine/` | 브라우저 엔진. `manifest.json`(진입 파일·모델), `qwen3.js`(화면 쪽 창구·글 나누기·24kHz 변환), `worker.js`, `libwhisper.js/.wasm`(CrispASR 빌드) |
| `tools/qwen3/` | `make_presets.py`(프리셋 만들기), `age_voice.py`(기준 녹음 나이 보정), `server.py`(GPU 서버, FastAPI) |
| `licenses/` | 모델·코드·런타임 라이선스 원문 |

## 엔진
- 모델: [Supertonic 3](https://huggingface.co/supertone-oss-archive/supertonic-3) ONNX 4개 — `duration_predictor`, `text_encoder`, `vector_estimator`, `vocoder`. 출력 표본율은 모델 설정(`tts.json` 의 `ae.sample_rate`)을 따름.
- 언어: 공식 31개 + `na`(언어 미지정. 언어 태그 없이 처리하며 언어 판별은 하지 않음, supertone-inc/supertonic README 기준). 목록 항목 수는 32개.
- 목소리: `voice_styles/F1~F5, M1~M5.json`.
- 실행 방식: WebGPU → WASM 순서로 시도. 휴대폰·태블릿 GPU(Adreno, Mali 등)는 WebGPU 를 건너뜀(소리가 깨진 적이 있음). 화면에서 실행 방식은 고르지 않음.
- WASM 스레드: `crossOriginIsolated` 일 때 `min(4, hardwareConcurrency)`, 아니면 1.
- 런타임(onnxruntime-web 1.22.0) 받는 곳: ① jsDelivr `onnxruntime-web@1.22.0/dist/`(버전 고정) ② 같은 사이트 `vendor/ort/`. CDN 은 먼저 기기 보관본이 있는지 보고, 없으면 HEAD 요청이 4초 안에 성공해야 씀(막힌 망에서 오래 기다리지 않도록). jsDelivr 는 `Access-Control-Allow-Origin: *`, `Cross-Origin-Resource-Policy: cross-origin` 을 보내므로 교차 출처 격리(COEP) 상태에서도 다중 스레드로 돎. 서비스 워커가 CDN 파일을 `tts-studio-app` 에 보관하고 보관본을 먼저 씀 → 한 번 받은 기기는 CDN 없이도 동작. 평소에는 Pages 전송량(새 기기마다 약 22MB)이 들지 않음.
- 모델 파일은 처음 받을 때 Cache Storage(`supertonic3-aafc6e3`)에 바로 흘려 넣고, 다음부터 네트워크 없이 읽음.
- 기기에는 모델 1개만 둠: 로딩이 끝나면 지금 쓰는 4개 파일이 아닌 `.onnx`(다른 모델, 예전 리비전 등)는 지움. 설정 › 엔진에 지금 쓰는 모델(`사용 중`)과 `navigator.storage.estimate()` 사용량 표시.

## 모델 위치
위에서부터 차례로 시도하고, 없거나 구성이 다르면 다음으로 넘어갑니다.

| 이름 | 위치 | 비고 |
|---|---|---|
| 자체 호스팅 | `./assets` | 있을 때만 |
| 32비트 | `leeyunjai/edge-lab@main/tts` | PC·WebGPU 기본, 379MB. 공식 원본과 4개 파일 해시(sha256) 같음 |
| 8비트 | `leeyunjai/edge-lab@71800e5/tts-int8` | 휴대폰·WASM 기본. vocoder 만 32비트(전부 8비트는 vocoder 잡음), 177MB |
| 공식 원본 | `supertone-oss-archive/supertonic-3@aafc6e3…` | 고정 리비전, 379MB. 32비트와 같은 파일이라 화면 선택지에는 없고, edge-lab 을 못 받을 때의 대체 위치로만 씀 |

8비트 모델은 WebGPU 에서 정수 연산이 CPU 로 넘어가 느려지므로 WASM 과 함께 쓰는 것이 맞습니다.

### 주소 매개변수
| 매개변수 | 뜻 |
|---|---|
| `?ep=webgpu` / `?ep=wasm` | 실행 방식 강제 |
| `?model=계정/저장소[@리비전][/폴더]` | 이 위치를 가장 먼저 시도 |
| `&strict=1` | `model` 로 지정한 위치만 씀(다른 모델로 넘어가지 않음) |
| `?ort=local` / `?ort=cdn` | onnxruntime-web 받는 곳 강제(진단용) |

설정 화면의 `엔진` 칸(PC 만)에서는 모델만 고릅니다(자동 / 32비트 / 8비트). 고른 값은 `localStorage` 의 `tts-studio:engine` 에 저장되고, 다음 방문부터 `model` 매개변수처럼 쓰입니다(주소 매개변수가 있으면 그쪽이 우선).
- 8비트를 고르면 `ep=wasm` 을 함께 붙임(WebGPU 에서 매우 느림). 32비트는 `ep` 없이 WebGPU → WASM.
- 저장한 선택은 `strict` 없이 써서, 그 기기에서 모델이 열리지 않으면 다른 모델로 넘어감.
- 휴대폰·태블릿(`isMobileDevice`)은 엔진 칸을 숨기고 저장값을 무시함 → 늘 자동(8비트·WASM). 32비트는 메모리가 모자라 멈출 수 있고, 휴대폰 GPU 는 소리가 깨진 적이 있음.
- 예전 저장값의 `official`·`ep` 는 무시함. 위 주소 매개변수는 진단용으로 그대로 동작함.

## 합성 처리
- **문장 나누기**: `. ! ? …` 는 뒤에 공백이 올 때, `。 ！ ？ । ؟` 는 공백 없이도 문장 끝. 일본어 따옴표 안(`「…」` `『…』`)이거나 따옴표를 닫고 바로 글이 이어지면(`「…？」と言った`) 나누지 않음. 빈 줄은 문단 표시. 줄 앞의 마크다운 제목·목록 기호(`#`, `-`, `*`, `1.`)는 떼어 냄.
- **합성 조각**: 한 문장이 길면(ko·ja 120자, 그 밖 300자 초과) 쉼표·쉼 부호 → 띄어쓰기 → 글자 수 순서로 더 나눠 합성하고 0.25초 쉼으로 이어 붙임.
- **대본 모드**: `이름: 대사` 줄. 인물마다 목소리·나이 지정. 새 인물은 기본 목소리를 빼고 남성·여성을 번갈아 배정.
- **쉼 표기**: `[1초]` `[0.5초]` `[1.5s]` `[500ms]`(최대 10초). 합성 때 표기 위치에서 글을 나눠 따로 합성하고 그 길이만큼 무음을 넣음. 조각마다 시드는 `시드 + 조각번호 × 101`. 태그·쉼 표기·문장부호뿐인 조각은 앞 문장(줄 첫 조각이면 다음 문장)에 붙임.
- **읽기 사전**: `원래 글 → 읽을 말` 목록을 정규식 하나로 묶어 한 번에 바꿈(바꾼 말을 다시 바꾸지 않음). 긴 말 먼저, 대소문자 무시, 영숫자로 시작·끝나는 말은 영숫자 경계에서만. 태그 처리 뒤, 모델 전처리 앞에 적용. 자막·대본 파일에는 원래 글을 씀.
- **문장별 설정**: 문장 키(인물 + 글)마다 목소리·빠르기·뒤 쉼. 우선순위: 문장별 > 대본 인물 > 전체 설정.
- **자막**: `.srt` / `.vtt` 를 열면 각 자막의 시작 시간에 맞춰 이어 붙임(앞 문장이 길면 바로 뒤에).
- **시드**: mulberry32 로 초기 잡음을 고정. 전체 시드가 비면 문장 내용의 FNV-1a 해시(0~999999)를 씀 → 같은 문장은 늘 같은 소리. `↻` 는 그 문장만 무작위 시드로 바꾸고, 최근 3개를 후보로 남김(지금 고른 것은 지우지 않음).
- **나이·음 높이**: 합성 뒤 다시 표본화로 음 높이를 바꾸고, 합성 빠르기를 `speed × 나이빠르기 ÷ 음높이` 로 맞춰 말 빠르기는 유지.
- **표현 태그**: 모델에 특수 토큰이 없고 `<`, `>`, 영문자를 보통 글자로 넣음(공식 전처리도 태그를 따로 다루지 않음). 개발사 답변(supertone-inc/supertonic 이슈 124·148)에 따르면 태그 데이터는 주로 한·영·일이고, 문장 처음·끝에서 잘 되며, 겹쳐 쓰면 효과가 커지지만 글자로 읽힐 수도 있음. 설정 `표현 태그`: 자동(ko·en·ja·na 는 그대로, 그 밖은 빼기) / 그대로 / 두 번 겹치기 / 빼기. 캐시 키는 처리한 뒤의 글로 계산.
- **캐시**: (언어, 목소리, 나이, 빠르기, 음 높이, 품질 단계, 시드, 태그·사전 처리한 글) 이 같으면 다시 합성하지 않음. 최대 600 문장. 같은 문장을 동시에 요청하면(모두 만들기 + 듣기) 한 번만 합성하고, 먼저 요청한 쪽이 취소되면 남은 쪽이 다시 합성.
- **듣기와 만들기 분리**: 듣기(`ctl`)와 모두 만들기·내보내기(`buildCtl`)는 따로 취소. 만드는 중에 다른 문장을 들어도 만들기는 계속되고, `Esc`·멈춤은 둘 다 멈춤. 만드는 동안 내보내기 버튼은 잠김.
- **일시정지**: `AudioContext.suspend()` / `resume()`.
- **글 넣기**: 파일 열기·예시·지우기·태그·쉼은 `document.execCommand('insertText')` 로 넣어 `Ctrl+Z` 기록을 남김(안 되면 `setRangeText`). 한글 조합 중 `Ctrl+Enter` 는 `compositionend` 뒤에 실행.

## 화면 안내
- **엔진 준비 카드**: `tts.js` 가 진행 문구와 함께 숫자(`{ step, total: 4, got, size, cached, source }`)를 넘기고, 화면은 파일 4개 기준으로 진행 막대를 그림. 처음 받기면 모델 크기(8비트 약 177MB, 32비트 약 379MB)를 안내. 실패하면 원인별 문구(아래)와 `다시 시도`(새로고침).
- **만드는 중 표시**: 첫 소리 전까지 재생 버튼이 돌아가는 표시로 바뀌고 파형 칸에 "소리 만드는 중… i/n 문장"(엔진 준비 전이면 "준비되면 바로 읽어 드려요"). 이때 다시 눌러도 처음부터 다시 시작하지 않음. 재생 중에는 "i/n · 문장".
- **글 언어 짐작**: 태그·쉼을 뺀 글에서 글자 체계별 글자 수를 세어, 4자 이상이고 한 체계가 60% 이상이면 판단. 한글→ko, 가나→ja, 키릴→ru(і ї є ґ 가 있으면 uk), 아랍→ar, 데바나가리→hi, 그리스→el, 로마자→(설정 언어가 로마자 언어가 아니면) en 을 권함. `na`(언어 미지정)이면 안내하지 않음. 닫으면 같은 (글자 체계, 설정 언어) 조합은 그 페이지에서 다시 띄우지 않음.
- **오류 문구**(`explain`): 런타임 못 받음 / 모델 못 받음(네트워크·HF 차단) / 저장 공간 / 메모리 / 그 밖(원문 120자 덧붙임).
- **알림**: 파일 저장(이름 포함)·열기·지우기·멈춤·오류는 화면 아래 알림으로도 몇 초 보여 줌(휴대폰에서 머리줄 상태 글이 잘리는 것 보완).

## 내보내기
- **WAV**: 16bit PCM 모노. 44.1k / 24k / 16k 중 선택, 낮출 때는 구간 평균으로 다시 표본화. 음량 배율 → 자동 맞춤(최대치 0.944 ≈ −0.5dB).
- **SRT**: 전체 WAV 와 같은 시간축(문장 쉼·문단 쉼 또는 원래 자막 시간 반영). 태그는 자막에서 뺌.
- **ZIP**: `001_인물_문장앞부분.wav …` + `timeline.srt` + `script.txt`. 압축 없이 저장(store), CRC32 직접 계산, 파일 이름은 UTF-8 표시(0x0800).
- **프로젝트**: `{ type: 'tts-studio-project', version: 1, text, script, settings, cast, seedOver, takes, segOpt, dict }`. 열 때 사전은 합침(같은 말은 프로젝트 것).
- 내려받는 파일 이름: `tts-YYYYMMDD-HHMM[-번호].wav`, `tts-project-YYYYMMDD-HHMM.json` (ASCII 만 — 일부 브라우저가 한글 파일 이름을 바꾸거나 버림).

## 저장
`localStorage` 에 설정·글(최대 30만 자)·인물 설정·고른 시드·후보·문장별 설정(`tts-studio:v2`), 프리셋(`tts-studio:presets`), 읽기 사전(`tts-studio:dict`), 화면 테마(`tts-studio:theme`), 화면 모드(`tts-studio:mode`, 없으면 처음 온 사람은 간단·이미 쓰던 사람은 전문가), 화면 언어(`tts-studio:ui`, 없으면 브라우저 언어), 엔진 모델(`tts-studio:engine`, PC 만), 설정 묶음 펼침 상태(`tts-studio:open`, 처음에는 '목소리'만). 문장 키로 남긴 값이 400개를 넘으면 지금 글에 없는 것부터 정리. 브라우저마다 따로이며 서버로 가지 않습니다.

앱 파일은 서비스 워커가 Cache Storage(`tts-studio-app`)에 보관하고, 네트워크가 끊기면 보관본을 씀. 모델 파일(`supertonic3-aafc6e3`)과 함께 있으면 인터넷 없이 열고 합성할 수 있음.

## Qwen3 브라우저 엔진
- 런타임: [CrispASR](https://github.com/CrispStrobe/CrispASR)(MIT)의 WebAssembly 빌드. 다중 스레드라 `crossOriginIsolated` 가 필요.
  ```
  git apply tools/qwen3/crispasr-qwen3.patch   # 이 저장소의 패치(아래 '프레임 상한')
  ./build-wasm.sh --proxy-to-pthread -- "-DCMAKE_CXX_FLAGS=-msimd128 -include cstdlib"
  # 결과 libwhisper.js, libwhisper.wasm → qwen/engine/
  ```
- WebGPU 실험 빌드(`?gpu=1` 일 때만, `qwen/engine/gpu/`): 그래픽카드로 계산. 크롬 137 이상(JSPI + WebGPU)이 필요하고, GPU 가 `shader-f16` 을 지원하지 않으면 엔진이 스스로 CPU 로 계산함.
  ```
  git apply tools/qwen3/crispasr-qwen3.patch tools/qwen3/crispasr-webgpu.patch
  ./build-wasm.sh --proxy-to-pthread -- "-DCMAKE_CXX_FLAGS=-msimd128 -include cstdlib -fwasm-exceptions" \
    "-DCMAKE_C_FLAGS=-msimd128 -fwasm-exceptions" -DGGML_WEBGPU=ON -DGGML_WEBGPU_JSPI=ON
  # 결과 → qwen/engine/gpu/ (Emscripten 7.0.5 내장 emdawnwebgpu 포트)
  ```
  - 패치: GPU 응답을 기다리려면 계산이 JSPI 로 멈출 수 있는 곳(계산 스레드 main)에서 돌아야 함 → main 이 작업 줄을 직접 꺼내 실행(원래는 메시지 처리기에서 실행돼 `SuspendError`). 예외는 WASM 방식으로 통일. 기록에 `ggml_webgpu: adapter= shader-f16=`, `qwen3_tts: backend=` 를 남김
  - 확인한 것: 소프트웨어 GPU(SwiftShader, f16 없음)에서 CPU 로 넘어가 합성됨, 기본 화면은 그대로. 실제 그래픽카드에서의 속도·정확성은 확인 필요
  패치 두 가지:
  - `sessionSetMaxNewTokens(n)` 이 qwen3 의 디코드 프레임 상한(`max_codec_steps`)도 바꾸게 함(원본은 qwen3 에 안 먹음)
  - `ttsSetVoiceAsync(path, refText, cb)`: 목소리 넣기를 계산 스레드에서 비동기로. 원래 `ttsSetVoice` 는 워커 주 스레드를 막은 채 기준 녹음(WAV)의 화자·코덱 인코더를 돌리며 계산 스레드를 새로 띄우려다 기기에 따라 멈췄음(스레드 6에서 재현 → 패치 후 3초 안팎)
- 모델: Hugging Face `cstr/qwen3-tts-0.6b-base-GGUF` 의 `q8_0`(986MB, PC) 또는 `q4_k`(533MB, 휴대폰·RAM 8GB 미만 PC) + `cstr/qwen3-tts-tokenizer-12hz-GGUF`(358MB). Cache Storage `tts-studio-qwen3` 에 보관. 지금 모델을 열고 나면 기기에 남은 다른 모델 파일은 지움(`dropOtherModels`).
  - PC 를 q8 로 둔 이유(아나운서 남자, 3문장 × 시드 3개): 4비트는 음높이가 기준 녹음(108Hz)보다 평균 28Hz 높고 문장 첫머리가 여자 목소리로 튄 경우가 1번 있었음. 8비트는 +20Hz, 튄 경우 없음. 원본(bf16 가중치, fp32 계산)은 +14Hz. 1.7B Base 는 0.6B 원본보다 낫지 않았음(닮음 0.946 대 0.966)
  - 대가: 문장당 20~50% 느림, 브라우저 메모리 최대 약 3.3GB(q4 는 2.6GB)
  - 보이스 팩은 q4 로 계산했지만 q8 로 계산해도 바이트까지 같음(화자 인코더는 양자화되지 않음) → 그대로 씀
- 목소리: 프리셋마다 미리 계산한 보이스 팩 `voice_{lang}.gguf`(화자 임베딩 1024 + 기준 코드 T×16, 7~13KB)를 읽기만 함. 팩이 없거나 내 목소리면 기준 녹음(WAV)을 그 자리에서 계산(`ttsSetVoiceAsync`, 3~4초).
  팩 만들기: `tools/qwen3/bake_voice.cpp`(CrispASR C API, 브라우저 엔진과 같은 C++ 계산)로 값을 뽑고 `tools/qwen3/make_voice_packs.py` 가 GGUF 로 묶음. 같은 시드에서 WAV 로 넣은 것과 결과가 같음. 파이썬 qwen-tts 로 계산한 값은 조금 달라 문장에 따라 결과가 바뀌어 쓰지 않음.
- 프리셋 나이·성별: 0.6B 복제는 기준 녹음의 나이·성별 느낌을 그대로 따라감(기준 녹음과 미리 듣기의 추정치가 거의 같음). 설명대로 안 들리면 원인은 1.7B VoiceDesign 단계이며, 같은 설명에서도 시드에 따라 크게 달라짐. 그래서 후보를 여러 개 만들어 고르고(`seeds`), 할머니처럼 시드로 안 되는 목소리는 기준 녹음을 WORLD 로 다듬음(`age_fx`: 음높이 0.8~0.9배, 5.5Hz 떨림, 숨소리, 공명 0.93~0.95배, 속도 0.85~0.9배). 바꾼 목소리: 남자아이(한·영), 할아버지(한), 할머니(한·영), 남학생(영).
- 글은 40자 안팎으로 나눠 차례로 합성하고 0.25초 쉼으로 이음(긴 조각은 코덱 메모리가 넘침).
- 진행 표시: 모델과 코덱을 합친 양으로 막대 하나. 만드는 중에는 글자당 걸린 시간(`tts-studio:qwen-rate`, 모델별, 문장마다 갱신)으로 남은 시간을 어림함. 기기에 다른 모델만 남아 있으면(`cacheInfo().old`) 새로 받을 양만 알림
- 문장별 결과: `onPartDone` 으로 조각마다 소리를 받아 목록에 보이고 첫 조각은 바로 재생. 다시 만들기는 그 조각만 다른 시드로(`seeds`, `whole: true`) 만들어 끼우고 `joinParts` 로 다시 이음. 멈추기는 만들던 조각까지 끝낸 뒤 멈추고, 모델을 받거나 여는 중이면 엔진을 바로 끔
- 소리 꺼내기: 결과 위치가 메모리 2GB 를 넘으면 끝 위치를 부호 있는 정수로 계산해 메모리 끝까지 읽던 문제를 고침(`session_async_audio.h`, `>>` → `>>>`). 증상: 소리 길이가 몇천 초로 나오거나, 정상 결과를 폭주로 보고 여러 번 다시 만듦
- 끝맺음 실패(폭주): 모델이 확률적으로 말을 끝내지 못할 때가 있음(같은 문장·목소리·시드면 늘 같음, WAV·팩 모두). 엔진 기본 상한은 240프레임(19.2초)이고, 그 긴 소리를 복원하다 WASM 메모리(4GB)가 넘쳐 `GGML_ASSERT(rc == 0)`(스레드 생성 실패)로 죽음.
  - 프레임 상한: 조각마다 `min(200, 글자 수 × 4 + 30)`(정상은 글자당 1.3~3프레임) → 폭주해도 짧게 끊김
  - 상한에 닿으면 시드를 바꿔(42 → 4242 → 777) 그 조각만 다시 만듦. 셋 다 닿으면 끊긴 소리를 씀
  - 워커가 죽거나(`Aborted(` 기록, `onerror`) 멈추면(60초) 새로 띄우고 모델을 기기 저장소에서 다시 읽은 뒤 다음 시드로 이어 감(한 번 만들기에 최대 2회)
- 스레드: `max(2, min(4, hardwareConcurrency - 1))`. 워커가 60초 동안 소식이 없으면 끄고 새 워커로 이어 감.
  - 엔진 워커와 계산 스레드에는 코어 수를 최대 4로 보여 줌(`worker.js` 가 `hardwareConcurrency` 를 덮어씀). 코덱을 열 때 가중치 재배열(`permute_convt1d_weight`)이 코어 수만큼 스레드를 만들고 워커 주 스레드에서 기다리는데, 코어가 많으면(20에서 재현) 미리 만든 스레드 8개를 넘어 새 스레드가 필요해지고 그걸 만들 주 스레드가 막혀 있어 영영 멈췄음(코덱 열기 → 60초 감시로 꺼짐). 4로 줄인 뒤 0.5초 안팎
- 내 목소리(`qwen-my.js`): 마이크(`MediaRecorder` 128kbps, 에코 제거·잡음 제거·자동 음량 끔 — 켜면 고음 목소리의 음질 추정치(SQUIM MOS)가 4.4→2.2~3.1로 떨어짐) 또는 소리 파일 → 24kHz 모노 16bit WAV(앞뒤 무음 자르기·크기 0.9·최대 20초) → IndexedDB `tts-studio-qwen-my`(`voices`: `{ id, name, lang, text, wav, sec, created, consent }`). 목록 맨 앞 `업로드한 목소리` 묶음.
  - 녹음한 언어의 대본으로 두 언어 모두 읽음(녹음한 언어가 가장 자연스러움).
  - 내보내기 파일: `{ type: 'tts-studio-qwen-voice', version: 1, name, lang, text, sec, created, consent: true, wav: base64 }`, 이름 `qwen3-voice-YYYYMMDD-HHMM.json`. 가져올 때 WAV 형식이 다르면 다시 다듬음.
  - GPU 서버: `/health` 의 `custom: true` 일 때 `POST /synth_ref { audio: base64 WAV, ref_text, lang, text }`. 서버는 녹음을 디스크에 쓰지 않고 복제 프롬프트만 메모리에 최근 8개 둠.
- 메모리(Chromium 렌더러 최대 RSS): q4 최대 약 2.6GB(합성 중 약 2.3GB), q8 최대 약 3.3GB. 모델 파일은 미리 잡은 버퍼 하나에 받고(기기 저장은 `tee` 로 동시에), 가상 파일이 그 버퍼를 복사 없이 쓰며(`canOwn`), 엔진이 읽은 뒤 바로 지움. 모델을 열고 지운 다음에 코덱을 받음. 나머지는 엔진 쪽(가중치, KV 캐시 4096 칸, 코덱 F16→F32 변환본)이라 엔진 소스를 고치지 않고는 더 줄지 않음.
- 휴대폰: Android 만 실험으로 엶(`navigator.deviceMemory` < 4 이면 막음). iPhone·iPad 는 미리 듣기만. 엔진을 쓰는 동안 `localStorage` 에 표시를 두고, 다음에 열 때 남아 있으면 페이지가 강제로 닫혔던 것으로 보고 알림.
- 보이스 디자인(1.7B)은 서버 연결에서만.
- 서버 장치: `--device auto` 는 CUDA → XPU → CPU. GPU 는 bf16, CPU 는 fp32. GPU 메모리가 12GB 보다 작거나 CPU 면 0.6B 와 1.7B 를 함께 올리지 않고 바꿔 올림. `--site` 를 주면 화면까지 직접 내주고(교차 출처 격리 헤더 포함, `coi-sw.js` 는 안 내줌) 화면은 `/health` 로 그 서버를 알아보고 바로 연결함
- Windows 포터블(`tools/portable-xpu`):
  - embeddable Python 3.13.17 + `lock.txt`(해시 고정 85개) → `uv` 가 `python/Lib/site-packages` 에 설치. Intel 실행 파일(SYCL·oneMKL)은 torch 가 찾는 `python/Library/bin` 으로, VC++ 실행 파일(`msvc-runtime`)은 `python.exe` 옆으로 옮김. `triton-xpu`(1.3GB, `torch.compile` 전용)와 `gradio`(데모용)는 뺌
  - `PYTORCH_ENABLE_XPU_FALLBACK=1`: GPU 가 지원하지 않는 연산은 CPU 로. SYCL·numba 캐시도 폴더 안(`cache/`)
  - 확인한 것: Wine 9 에서 배치 파일 세 개로 설치 → 점검 → 화면 합성(CPU 계산, Wine 에 없는 함수는 시험용으로 채움). 소리는 Linux 결과와 같음(상관 1.0). Intel GPU 에서의 동작·속도는 확인 필요
- 디버그: `qwen.html?debug` 로 열면 화면 아래에 기록 창(기기 정보, 받기·엔진 준비·목소리·문장별 시간과 배속, 엔진 로그, 오류)이 뜸. 기록은 `?debug` 없이도 `localStorage`(`tts-studio:qwen-debug`, 최근 500줄)에 남으므로 페이지가 강제로 닫힌 뒤 `?debug` 로 다시 열어도 볼 수 있음. 일하는 동안 워커가 5초마다 `… 단계 n초` 를 남겨 멈춤과 느림을 가름.

## 로컬 실행
```
python3 -m http.server 8000
# http://localhost:8000/
```
`coi-sw.js` 는 HTTPS 또는 localhost 에서만 동작합니다. 첫 방문 때 한 번 자동으로 새로고침해 교차 출처 격리를 켭니다. 강력 새로고침(Ctrl+F5)은 서비스 워커를 건너뛰어 격리가 꺼지고, 같은 주소로 다시 열어도(`reload`·`replace`) 그 상태가 이어지므로 주소에 `?coi=시도 횟수`를 붙여 새로 이동합니다(최대 2번, 켜지면 표시를 지움). 그래도 꺼져 있으면 Qwen3 화면에 '새로고침(F5)' 안내가 뜹니다.

## GitHub Pages
저장소 Settings → Pages → Branch `main` / `(root)`. 게시 주소: https://themakerrobot.github.io/tts-studio/

## 라이선스
- TTS Studio 코드: MIT ([LICENSE](../LICENSE)).
- 모델: BigScience Open RAIL-M — 사용 제한(Attachment A)과 AI 생성물 표시 의무. 화면에 `AI 음성` 표시가 있습니다.
- `tts.js` 는 Supertonic 웹 예제(`web/helper.js`, MIT)를 바탕으로 다시 작성.
- onnxruntime-web: MIT.
- Qwen3-TTS 모델: Apache-2.0. CrispASR 빌드: MIT.
- 자세한 내용: [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)
