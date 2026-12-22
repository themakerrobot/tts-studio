Qwen3-TTS 포터블 (Windows · Intel GPU)

[필요한 것]
- Windows 11 64비트
- Intel Arc 계열 GPU: Arc A/B 시리즈, 또는 Arc 내장 그래픽이 든 Core Ultra
- 최신 Intel 그래픽 드라이버 (PC 에 따로 까는 것은 이것뿐입니다)
- 빈 공간 16GB, 처음 한 번 인터넷

[쓰는 법]
1. 이 폴더를 C:\Qwen3TTS 처럼 짧은 영문 경로에 둡니다.
2. 1_setup.bat : 패키지와 모델을 이 폴더 안에 받습니다. 끊기면 다시 실행하세요.
3. 3_check.bat : GPU 를 확인하고 한 문장을 만듭니다. check.wav 를 들어 보세요.
4. 2_start.bat : 브라우저에 화면이 열립니다. 검은 창을 닫으면 꺼집니다.

준비가 끝나면 인터넷 없이 되고, 폴더째 USB 로 다른 PC 에 옮겨도 됩니다.
지울 때는 폴더만 지우면 됩니다.

[선택]
- 보이스 디자인 없이 작게: 명령 창에서 1_setup.bat --no-design
- CPU 로 돌리기: 2_start.bat --device cpu

[안 될 때]
- "Windows의 PC 보호" 창이 뜨면 : 추가 정보 → 실행. 서명이 없는 배치 파일이라 나옵니다.
- "flash-attn is not installed" : 무시해도 됩니다.
- "쓸 수 있는 GPU 가 없어 CPU 로 계산합니다" : Intel 그래픽 드라이버를 새로 깔고 다시 해 보세요.
- 3_check.bat 이 실패하면 check.log 를 보내 주세요.
- 화면의 Supertonic 탭은 처음 쓸 때 모델을 인터넷에서 받습니다.

만든 음성은 AI 로 만든 것임을 밝히고, 사람을 흉내 내거나 속이는 데 쓰지 마세요.
