// Qwen3-TTS 0.6B 보이스 팩 원본 계산기 (CrispASR C API 사용, MIT)
// 브라우저 엔진과 같은 C++ 코드로 기준 녹음에서 화자 임베딩·기준 코드를 계산해 파일로 씀.
// GGUF 로 묶는 일은 make_voice_packs.py 가 함.
//
// 빌드(CrispASR 저장소 안에서):
//   cmake -B build-native -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF \
//         -DCRISPASR_BUILD_TESTS=OFF -DCRISPASR_BUILD_EXAMPLES=OFF -DCRISPASR_BUILD_SERVER=OFF
//   cmake --build build-native --target qwen3_tts -j
//   g++ -O2 -std=c++17 bake_voice.cpp -Isrc -Iggml/include -o bake_voice \
//       -Wl,--start-group build-native/src/libqwen3_tts.a build-native/src/libcrispasr-core.a \
//       build-native/ggml/src/libggml.a build-native/ggml/src/libggml-cpu.a build-native/ggml/src/libggml-base.a \
//       -Wl,--end-group -fopenmp -lpthread -ldl
//
// 실행: bake_voice <talker.gguf> <codec.gguf> <출력 폴더>
//   표준 입력 한 줄에 하나: 이름<TAB>기준녹음.wav(24kHz 모노)<TAB>대본
//   출력: <이름>.spk (float32 × 1024), <이름>.codes (int32 × T × 16)
#include "qwen3_tts.h"

#include <cstdio>
#include <iostream>
#include <string>

int main(int argc, char** argv) {
    if (argc < 4) {
        fprintf(stderr, "usage: %s <talker.gguf> <codec.gguf> <outdir>  (stdin: name\\twav\\ttext)\n", argv[0]);
        return 1;
    }
    auto p = qwen3_tts_context_default_params();
    p.n_threads = 4;
    p.verbosity = 0;
    qwen3_tts_context* ctx = qwen3_tts_init_from_file(argv[1], p);
    if (!ctx) {
        fprintf(stderr, "model open failed: %s\n", argv[1]);
        return 1;
    }
    if (qwen3_tts_set_codec_path(ctx, argv[2]) != 0) {
        fprintf(stderr, "codec open failed: %s\n", argv[2]);
        return 1;
    }
    std::string line;
    int made = 0;
    while (std::getline(std::cin, line)) {
        const auto a = line.find('\t');
        const auto b = a == std::string::npos ? a : line.find('\t', a + 1);
        if (b == std::string::npos)
            continue;
        const std::string name = line.substr(0, a), wav = line.substr(a + 1, b - a - 1), text = line.substr(b + 1);
        const int rc = qwen3_tts_set_voice_prompt_with_text(ctx, wav.c_str(), text.c_str());
        int ns = 0, nc = 0;
        const float* spk = qwen3_tts_get_runtime_spk_emb(ctx, &ns);
        const int32_t* codes = qwen3_tts_get_runtime_ref_codes(ctx, &nc);
        if (rc != 0 || !spk || !codes || nc % 16 != 0) {
            fprintf(stderr, "%s: failed (rc=%d)\n", name.c_str(), rc);
            qwen3_tts_free(ctx);
            return 2;
        }
        const std::string out = std::string(argv[3]) + "/" + name;
        FILE* f = fopen((out + ".spk").c_str(), "wb");
        if (!f || fwrite(spk, 4, ns, f) != (size_t)ns)
            return 3;
        fclose(f);
        f = fopen((out + ".codes").c_str(), "wb");
        if (!f || fwrite(codes, 4, nc, f) != (size_t)nc)
            return 3;
        fclose(f);
        printf("%s spk=%d frames=%d\n", name.c_str(), ns, nc / 16);
        fflush(stdout);
        made++;
    }
    qwen3_tts_free(ctx);
    return made ? 0 : 1;
}
