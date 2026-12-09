# 제3자 구성 요소 고지

| 구성 요소 | 사용 방식 | 저작권자 | 라이선스 |
|---|---|---|---|
| Supertonic 3 모델 (ONNX 가중치, 설정, 목소리 프리셋 F1~F5·M1~M5) | 브라우저가 내려받아 기기에서 실행. 8비트 변환본은 원본을 양자화한 수정본 | Supertone Inc. | BigScience Open RAIL-M → [`licenses/OpenRAIL-M.txt`](licenses/OpenRAIL-M.txt) |
| Supertonic 웹 예제 코드 (`web/helper.js`) | `tts.js` 가 이 코드를 바탕으로 다시 작성됨 | Copyright (c) 2025 Supertone Inc. | MIT → [`licenses/Supertonic-code-MIT.txt`](licenses/Supertonic-code-MIT.txt) |
| ONNX Runtime Web 1.22.0 | jsDelivr(npm 패키지 그대로)에서 먼저 받고, 안 되면 저장소 `vendor/ort/` 에 수정 없이 포함한 `dist/` 파일 3개를 씀 | Copyright (c) Microsoft Corporation | MIT → [`licenses/onnxruntime-MIT.txt`](licenses/onnxruntime-MIT.txt) |
| Wanted Sans 1.0.3 (가변 글꼴, 글자 범위별로 나뉜 웹 글꼴) | jsDelivr 에서 받아 화면 글꼴로 씀(수정 없음). 서비스 워커가 기기에 보관 | Copyright 2024 The Wanted Sans Project Authors | SIL Open Font License 1.1 → [`licenses/WantedSans-OFL.txt`](licenses/WantedSans-OFL.txt) |

## Supertonic 3 모델 사용 조건 (Open RAIL-M 요약)
- 상업적 이용 가능, 영구·무상 라이선스입니다.
- 사용자는 Attachment A 의 사용 제한을 지켜야 합니다(사칭, 허위 정보, 차별, 불법 행위 등에 쓰지 않음).
- 모델이 만든 음성은 기계가 만든 것임을 밝혀야 합니다(Attachment A (e)). 앱 화면에 "AI 음성" 표시가 있습니다.
- Supertone 의 상표·로고를 쓰거나 공식 제품처럼 보이게 하지 않습니다. 이 프로젝트는 Supertone Inc. 와 관계가 없습니다.
- 모델은 "있는 그대로" 제공되며 보증이 없습니다.
