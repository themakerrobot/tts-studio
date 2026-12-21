#!/usr/bin/env python3
"""Qwen3-TTS 목소리 프리셋 만들기 (한국어·영어 각각, NVIDIA GPU 예: RTX 5090 · --device cpu 도 됨)

1) design   : 1.7B VoiceDesign 으로 프리셋마다 한국어 후보·영어 후보를 여러 개 만듦
              → presets_work/<id>/take1.wav …     (한국어 후보, 한국어 문장)
                presets_work/<id>/en_take1.wav …  (영어 후보, 영어 원어민 설명으로 따로 디자인)
                presets_work/takes.html            (브라우저로 열어 비교해 듣기)
2) finalize : 고른 후보를 0.6B Base 로 복제해, 웹에서 쓸 프리셋으로 정리
              → voices/<id>/ref_ko.wav·ref_ko.txt, ref_en.wav·ref_en.txt (기준 녹음)
                voices/<id>/preview_ko.wav·preview_en.wav (0.6B 로 읽은 미리 듣기), meta.json
                voices/index.json (전체 목록, 웹이 읽는 파일)

영어판 만드는 방식
- 기본(design): 영어는 "American ..." 원어민 설명으로 따로 디자인 → 발음이 자연스러움.
  대신 한국어판과 같은 사람 목소리는 아님(나이·성격만 같음).
- --en-from-ko : 한국어 기준 녹음을 0.6B 로 복제해 영어를 읽힘 → 같은 사람 목소리.
  대신 한국어 억양이 섞일 수 있음. 영어 후보가 없는 프리셋도 이 방식으로 만듦.

사용:
  python make_presets.py design                        # 모든 프리셋, 한국어·영어 후보 3개씩
  python make_presets.py design --lang ko --only kid_girl --takes 5
  python make_presets.py finalize                      # 각 프리셋 후보 1 사용
  python make_presets.py finalize --pick kid_girl=2 --pick-en kid_girl=3
  python make_presets.py finalize --en-from-ko         # 영어도 한국어 목소리로
  python make_presets.py --device cpu design --only kid_boy --takes 5   # GPU 없이(후보 하나 30~60초)

나이·성별이 설명대로 안 나올 때
- 1.7B VoiceDesign 은 같은 설명이라도 시드에 따라 아이·노인 느낌이 크게 달라짐 → 후보를 여러 개 만들어 고름.
  고른 후보의 시드는 PRESETS 의 seeds 에 적어 두면 다음에 design 해도 후보 1 로 같은 목소리가 나옴.
- 할머니처럼 시드를 바꿔도 젊게만 나오면 age_fx 로 기준 녹음을 나이 든 쪽으로 다듬음(age_voice.py, finalize 때 적용).
"""
import argparse
import gc
import html
import json
import shutil
from pathlib import Path

import soundfile as sf
import torch
from qwen_tts import Qwen3TTSModel

DEVICE = "cuda:0"  # --device 로 바꿈
DTYPE = torch.bfloat16
WORK = Path("presets_work")
OUT = Path("voices")
DESIGN_MODEL = "Qwen/Qwen3-TTS-12Hz-1.7B-VoiceDesign"
CLONE_MODEL = "Qwen/Qwen3-TTS-12Hz-0.6B-Base"
LANG_NAME = {"ko": "Korean", "en": "English"}
TAKE_PREFIX = {"ko": "take", "en": "en_take"}
PREVIEW_TEXT = {
    "ko": "안녕하세요. 이 목소리로 여러분의 글을 읽어 드릴게요. 천천히 들어 보세요.",
    "en": "Hello! I will read your text in this voice. Take a listen.",
}

# id: 파일·웹에서 쓰는 이름 / ko·en: 화면에 보일 이름 / instruct: 한국어판 목소리 설명(공식 예제처럼 영어)
# instruct_en(없으면 자동): 영어판 목소리 설명 / text·text_en: 기준 녹음으로 읽힐 문장(5~8초 분량)
# seeds(선택): 언어별로 골라 둔 디자인 시드(후보 1, 2 … 순서) / age_fx(선택): 기준 녹음 나이 보정(age_voice.py)
PRESETS = [
    dict(id="kid_girl", ko="어린이 · 여자아이", en="Child, girl",
         instruct="Korean girl, about 8 years old, bright and cheerful, clear articulation, high pitch, lively pace",
         text="안녕! 나는 오늘 로봇이랑 같이 과학 실험을 할 거야. 정말 신난다!",
         text_en="Hi! Today I'm doing a science experiment with my robot. It's so exciting!"),
    dict(id="kid_boy", ko="어린이 · 남자아이", en="Child, boy",
         instruct="A little Korean boy, 8 years old, a real young child's voice before puberty, high-pitched but boyish, small and light timbre, playful, curious and excited",
         instruct_en="A little American boy, 8 years old, a real young child's voice before puberty, high-pitched but boyish, small and light timbre, playful, curious and excited, native American English accent",
         seeds={"ko": [77], "en": [11]},
         text="우와, 이 로봇 진짜 말을 하네? 나도 한번 만들어 보고 싶어!",
         text_en="Wow, this robot can really talk? I want to build one too!"),
    dict(id="teen_girl", ko="청소년 · 여학생", en="Teen, girl",
         instruct="Korean teenage girl, about 16 years old, friendly and confident, natural conversational tone, medium-high pitch",
         text="오늘 동아리에서 만든 로봇을 소개할게요. 생각보다 훨씬 똑똑해요.",
         text_en="Let me show you the robot our club built. It's way smarter than you'd think."),
    dict(id="teen_boy", ko="청소년 · 남학생", en="Teen, boy",
         instruct="Korean teenage boy, about 16 years old, relaxed and friendly, slightly low voice, casual but clear",
         seeds={"en": [33]},
         text="이번 대회에 나가려고 친구들이랑 코딩을 계속 연습하고 있어요.",
         text_en="My friends and I keep practicing our coding for the competition."),
    dict(id="teacher_f", ko="선생님 · 여성", en="Teacher, female",
         instruct="Korean woman in her 30s, calm and warm teacher voice, slow and very clear, gentle and encouraging",
         text="자, 오늘은 소리가 어떻게 만들어지는지 함께 알아볼 거예요. 천천히 따라와 보세요.",
         text_en="All right, today we'll find out how sound is made. Follow along slowly."),
    dict(id="teacher_m", ko="선생님 · 남성", en="Teacher, male",
         instruct="Korean man in his 30s, kind and patient teacher voice, medium pitch, clear and steady pace",
         text="좋아요, 잘했어요. 이번에는 센서 값을 화면에 직접 띄워 볼게요.",
         text_en="Good, well done. Now let's show the sensor values on the screen."),
    dict(id="news_f", ko="아나운서 · 여성", en="Announcer, female",
         instruct="Korean female news anchor in her 30s, crisp and professional, neutral tone, precise articulation",
         text="오늘의 소식입니다. 전국 학교에서 인공지능 교육이 새롭게 시작됩니다.",
         text_en="Here is today's news. Schools across the country are starting new AI classes."),
    dict(id="news_m", ko="아나운서 · 남성", en="Announcer, male",
         instruct="Korean male news anchor in his 40s, authoritative and clear, steady pace, low-medium pitch",
         text="다음 소식입니다. 교육용 로봇을 활용한 수업이 점점 늘고 있습니다.",
         text_en="In other news, more and more classes are using educational robots."),
    dict(id="narrator_m", ko="해설 · 낮은 남성", en="Narrator, deep male",
         instruct="Korean man in his 40s, deep and resonant documentary narrator, slow measured pace, low pitch",
         text="아주 먼 옛날, 사람들은 별을 보며 길을 찾았습니다. 오늘 우리는 그 이야기를 따라가 봅니다.",
         text_en="Long ago, people found their way by the stars. Today, we follow that story."),
    dict(id="narrator_f", ko="해설 · 부드러운 여성", en="Narrator, soft female",
         instruct="Korean woman in her 40s, soft and soothing storyteller, slow pace, warm and gentle tone",
         text="깊은 숲속 작은 마을에, 노래를 좋아하는 로봇 하나가 살고 있었어요.",
         text_en="In a small village deep in the forest, there lived a robot who loved to sing."),
    dict(id="mc_f", ko="진행자 · 밝은 여성", en="Host, bright female",
         instruct="Korean woman in her 20s, energetic event host, bright smile in the voice, fast lively pace, high energy",
         text="여러분, 반갑습니다! 지금부터 신나는 로봇 경연 대회를 시작하겠습니다!",
         text_en="Hello, everyone! Let's get the robot contest started!"),
    dict(id="mc_m", ko="진행자 · 힘찬 남성", en="Host, energetic male",
         instruct="Korean man in his 20s, energetic and upbeat host, strong projection, lively rhythm",
         text="자, 준비됐나요? 첫 번째 팀의 로봇이 지금 출발합니다!",
         text_en="Are you ready? The first team's robot is starting now!"),
    dict(id="grandma", ko="할머니", en="Grandmother",
         instruct="Korean grandmother in her 70s, warm and gentle, slightly slow, soft and affectionate storytelling voice",
         instruct_en="An elderly American woman, about 80 years old, a clearly old and aged female voice, thin, slightly trembling and breathy, slow and gentle speech, warm loving grandmother, native American English accent",
         seeds={"en": [22]},
         age_fx={"ko": dict(f0=0.8, tremor=0.07, breath=0.45, warp=0.93, speed=0.85),
                 "en": dict(f0=0.9, tremor=0.05, breath=0.35, warp=0.95, speed=0.9)},
         text="옛날 옛적에, 호랑이 담배 피우던 시절에 말이다. 할머니가 재미있는 이야기 하나 해 줄게.",
         text_en="Once upon a time, long, long ago. Let grandma tell you a fun story."),
    dict(id="grandpa", ko="할아버지", en="Grandfather",
         instruct="Korean grandfather in his 70s, calm and wise, slightly hoarse, slow and deliberate speech",
         seeds={"ko": [11]},
         text="허허, 그래 그래. 천천히 하나씩 해 보면 다 할 수 있는 거란다.",
         text_en="Well, well. If you take it one step at a time, you can do anything."),
    dict(id="robot_friend", ko="친근한 로봇", en="Friendly robot",
         instruct="Friendly robot assistant, gender-neutral young voice, bright and polite, even rhythm, slightly synthetic but warm",
         text="안녕하세요! 저는 여러분의 학습 도우미 로봇이에요. 무엇이든 물어보세요.",
         text_en="Hello! I'm your learning helper robot. Ask me anything."),
    dict(id="calm_guide", ko="차분한 안내", en="Calm guide",
         instruct="Korean woman in her 30s, calm and reassuring guide voice, soft, slow, very clear for instructions",
         text="안내해 드리겠습니다. 전원 버튼을 길게 누른 뒤, 초록 불이 켜질 때까지 기다려 주세요.",
         text_en="Here's how. Press and hold the power button, then wait for the green light."),
]


def instruct_for(p, lang):
    """언어별 목소리 설명. 영어는 원어민 억양이 나오도록 'Korean' 을 'American' 으로 바꾸고 억양을 밝힘."""
    if lang == "ko":
        return p["instruct"]
    if p.get("instruct_en"):
        return p["instruct_en"]
    return p["instruct"].replace("Korean ", "American ") + ", native American English accent"


def text_for(p, lang):
    return p["text"] if lang == "ko" else p["text_en"]


def free(model):
    del model
    gc.collect()
    if torch.cuda.is_available():
        torch.cuda.empty_cache()


def pick_presets(only):
    if not only:
        return PRESETS
    ids = {x.strip() for x in only.split(",") if x.strip()}
    sel = [p for p in PRESETS if p["id"] in ids]
    missing = ids - {p["id"] for p in sel}
    if missing:
        raise SystemExit(f"모르는 프리셋 id: {', '.join(sorted(missing))}")
    return sel


def parse_langs(s):
    langs = [x.strip() for x in s.split(",") if x.strip()]
    bad = [x for x in langs if x not in LANG_NAME]
    if bad or not langs:
        raise SystemExit(f"--lang 은 ko, en 중에서 고르세요 (받은 값: {s})")
    return langs


def parse_picks(items, flag):
    picks = {}
    for x in items:
        k, _, v = x.partition("=")
        if not v.isdigit():
            raise SystemExit(f"{flag} 형식이 틀렸습니다: {x} (예: kid_girl=2)")
        picks[k] = int(v)
    return picks


def check_gpu():
    if DEVICE == "cpu":
        print(f"[cpu] torch {torch.__version__} · 느림(후보 하나 30~60초)")
        return
    if not torch.cuda.is_available():
        raise SystemExit("CUDA GPU 를 찾지 못했습니다. torch 를 CUDA 판으로 다시 설치하세요.")
    print(f"[gpu] {torch.cuda.get_device_name(0)} · torch {torch.__version__}")


def takes_of(pid, lang):
    d = WORK / pid
    if not d.exists():
        return []
    n = len(TAKE_PREFIX[lang])
    return sorted(d.glob(f"{TAKE_PREFIX[lang]}[0-9]*.wav"), key=lambda f: int(f.stem[n:]))


def write_takes_page():
    """후보 비교용 HTML: presets_work/takes.html"""
    rows = []
    for p in PRESETS:
        blocks = []
        for lang, label, flag in (("ko", "한국어", "--pick"), ("en", "영어", "--pick-en")):
            takes = takes_of(p["id"], lang)
            if not takes:
                continue
            n = len(TAKE_PREFIX[lang])
            audios = "".join(
                f'<div><b>후보 {t.stem[n:]}</b><br>'
                f'<audio controls preload="none" src="{p["id"]}/{t.name}"></audio></div>'
                for t in takes)
            blocks.append(f'<h3>{label} <code>{flag} {p["id"]}=번호</code></h3>'
                          f'<p>{html.escape(instruct_for(p, lang))}</p><p>“{html.escape(text_for(p, lang))}”</p>'
                          f'<div class="takes">{audios}</div>')
        if blocks:
            rows.append(f'<section><h2>{html.escape(p["ko"])} <small>({p["id"]})</small></h2>{"".join(blocks)}</section>')
    page = ("<!doctype html><meta charset='utf-8'><title>Qwen3 프리셋 후보</title>"
            "<style>body{font-family:system-ui,sans-serif;max-width:980px;margin:24px auto;padding:0 16px}"
            "section{border-top:1px solid #ddd;padding:12px 0}.takes{display:flex;flex-wrap:wrap;gap:12px}"
            "h3{font-size:15px;margin:12px 0 4px}small{color:#888}p{color:#555;margin:4px 0}code{background:#eee;padding:0 4px}</style>"
            "<h1>프리셋 후보</h1><p>마음에 드는 후보 번호를 골라 "
            "<code>finalize --pick id=번호 --pick-en id=번호</code> 로 확정하세요.</p>"
            + "".join(rows))
    (WORK / "takes.html").write_text(page, encoding="utf-8")


def seed_of(p, lang, k):
    pinned = p.get("seeds", {}).get(lang, [])
    return pinned[k - 1] if k <= len(pinned) else (1000 if lang == "ko" else 2000) + k


def put_ref(src, dst, p, lang):
    """고른 후보를 기준 녹음으로 복사. age_fx 가 있으면 나이 든 쪽으로 다듬어서 저장"""
    fx = p.get("age_fx", {}).get(lang)
    if not fx:
        shutil.copyfile(src, dst)
        return None
    from age_voice import age_file  # pyworld 는 이때만 필요
    age_file(src, dst, **fx)
    return fx


def design(presets, takes, langs):
    check_gpu()
    model = Qwen3TTSModel.from_pretrained(DESIGN_MODEL, device_map=DEVICE, dtype=DTYPE)
    for p in presets:
        d = WORK / p["id"]
        d.mkdir(parents=True, exist_ok=True)
        for lang in langs:
            (d / f"ref_{lang}.txt").write_text(text_for(p, lang), encoding="utf-8")
            for k in range(1, takes + 1):
                torch.manual_seed(seed_of(p, lang, k))  # 후보마다 다른 결과, 다시 돌리면 같은 결과
                wavs, sr = model.generate_voice_design(
                    text=text_for(p, lang), language=LANG_NAME[lang], instruct=instruct_for(p, lang))
                sf.write(d / f"{TAKE_PREFIX[lang]}{k}.wav", wavs[0], sr)
                print(f"[design] {p['id']} {lang} 후보 {k}: {len(wavs[0]) / sr:.1f}s")
        write_takes_page()  # 프리셋 하나 끝날 때마다 갱신 → 다 끝나기 전에도 들어 볼 수 있음
    free(model)
    write_takes_page()
    print(f"\n후보를 비교해 들으세요: {(WORK / 'takes.html').resolve()}")


def finalize(presets, picks_ko, picks_en, en_from_ko):
    check_gpu()
    model = Qwen3TTSModel.from_pretrained(CLONE_MODEL, device_map=DEVICE, dtype=DTYPE)

    def clone(text, lang, prompt, seed):
        torch.manual_seed(seed)
        wavs, sr = model.generate_voice_clone(text=text, language=LANG_NAME[lang], voice_clone_prompt=prompt)
        return wavs[0], sr

    for p in presets:
        k_ko = picks_ko.get(p["id"], 1)
        src_ko = WORK / p["id"] / f"{TAKE_PREFIX['ko']}{k_ko}.wav"
        if not src_ko.exists():
            print(f"[skip] {p['id']}: {src_ko} 없음 (먼저 design 을 돌리세요)")
            continue
        d = OUT / p["id"]
        d.mkdir(parents=True, exist_ok=True)

        # 한국어: 고른 후보가 기준 녹음
        fx_ko = put_ref(src_ko, d / "ref_ko.wav", p, "ko")
        (d / "ref_ko.txt").write_text(p["text"], encoding="utf-8")
        prompt_ko = model.create_voice_clone_prompt(ref_audio=str(d / "ref_ko.wav"), ref_text=p["text"])
        wav, sr = clone(PREVIEW_TEXT["ko"], "ko", prompt_ko, 7)
        sf.write(d / "preview_ko.wav", wav, sr)

        # 영어: 따로 디자인한 원어민 후보(기본) 또는 한국어 목소리 복제
        k_en = picks_en.get(p["id"], 1)
        src_en = WORK / p["id"] / f"{TAKE_PREFIX['en']}{k_en}.wav"
        fx_en = None
        if not en_from_ko and src_en.exists():
            fx_en = put_ref(src_en, d / "ref_en.wav", p, "en")
            en_source, en_take = "design", k_en
        else:
            if not en_from_ko:
                print(f"[note] {p['id']}: 영어 후보가 없어 한국어 목소리로 영어 기준 녹음을 만듭니다(억양이 섞일 수 있음)")
            wav, sr = clone(p["text_en"], "en", prompt_ko, 11)
            sf.write(d / "ref_en.wav", wav, sr)
            en_source, en_take = "clone_from_ko", None
        (d / "ref_en.txt").write_text(p["text_en"], encoding="utf-8")
        prompt_en = model.create_voice_clone_prompt(ref_audio=str(d / "ref_en.wav"), ref_text=p["text_en"])
        wav, sr = clone(PREVIEW_TEXT["en"], "en", prompt_en, 7)
        sf.write(d / "preview_en.wav", wav, sr)

        meta = {
            "id": p["id"], "name": {"ko": p["ko"], "en": p["en"]},
            "instruct": {"ko": instruct_for(p, "ko"), "en": instruct_for(p, "en")},
            "take": {"ko": k_ko, "en": en_take}, "en_source": en_source,
            "seed": {"ko": seed_of(p, "ko", k_ko), "en": seed_of(p, "en", en_take) if en_take else None},
            **({"age_fx": {k: v for k, v in (("ko", fx_ko), ("en", fx_en)) if v}} if fx_ko or fx_en else {}),
            "refs": {"ko": {"audio": "ref_ko.wav", "text": p["text"]}, "en": {"audio": "ref_en.wav", "text": p["text_en"]}},
            "previews": {"ko": "preview_ko.wav", "en": "preview_en.wav"}, "preview_text": PREVIEW_TEXT,
            "design_model": DESIGN_MODEL, "clone_model": CLONE_MODEL,
        }
        (d / "meta.json").write_text(json.dumps(meta, ensure_ascii=False, indent=1), encoding="utf-8")
        how = f"후보 {k_en}" if en_take else "한국어 목소리 복제"
        print(f"[finalize] {p['id']} ← 한국어 후보 {k_ko} · 영어 {how}")
    free(model)
    write_index()


def write_index():
    """웹이 읽는 전체 목록 voices/index.json. 경로는 voices/ 기준"""
    index = []
    for p in PRESETS:
        m = OUT / p["id"] / "meta.json"
        if not m.exists():
            continue
        meta = json.loads(m.read_text(encoding="utf-8"))
        index.append({
            "id": meta["id"], "name": meta["name"], "instruct": meta["instruct"], "en_source": meta["en_source"],
            "refs": {lang: {"audio": f"{meta['id']}/{r['audio']}", "text": r["text"],
                            **({"pack": pack} if (OUT / (pack := f"{meta['id']}/voice_{lang}.gguf")).exists() else {})}
                     for lang, r in meta["refs"].items()},
            "previews": {lang: f"{meta['id']}/{f}" for lang, f in meta["previews"].items()},
        })
    (OUT / "index.json").write_text(json.dumps({"version": 3, "languages": ["ko", "en"], "voices": index},
                                               ensure_ascii=False, indent=1), encoding="utf-8")
    print(f"\n완료: {OUT.resolve()} (목소리 {len(index)}개 × 한국어·영어)")
    print("기준 녹음이 바뀐 목소리는 make_voice_packs.py --only <id> 로 보이스 팩을 다시 만드세요")


def main():
    global DEVICE, DTYPE
    ap = argparse.ArgumentParser(description="Qwen3-TTS 목소리 프리셋 만들기 (한국어·영어)")
    ap.add_argument("--device", default="cuda:0", help="cuda:0(기본) 또는 cpu")
    sub = ap.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("design", help="1.7B VoiceDesign 으로 후보 만들기")
    a.add_argument("--only", default="", help="쉼표로 구분한 프리셋 id")
    a.add_argument("--takes", type=int, default=3, help="프리셋·언어마다 후보 수(기본 3)")
    a.add_argument("--lang", default="ko,en", help="만들 언어: ko,en(기본) · ko · en")
    b = sub.add_parser("finalize", help="고른 후보로 0.6B 프리셋 만들기")
    b.add_argument("--only", default="", help="쉼표로 구분한 프리셋 id")
    b.add_argument("--pick", nargs="*", default=[], help="한국어 id=후보번호 (예: kid_girl=2)")
    b.add_argument("--pick-en", nargs="*", default=[], help="영어 id=후보번호 (예: kid_girl=3)")
    b.add_argument("--en-from-ko", action="store_true", help="영어도 한국어 목소리로(같은 사람, 억양이 섞일 수 있음)")
    args = ap.parse_args()
    DEVICE = args.device
    DTYPE = torch.float32 if DEVICE == "cpu" else torch.bfloat16
    presets = pick_presets(args.only)
    if args.cmd == "design":
        design(presets, max(1, args.takes), parse_langs(args.lang))
    else:
        finalize(presets, parse_picks(args.pick, "--pick"), parse_picks(args.pick_en, "--pick-en"), args.en_from_ko)


if __name__ == "__main__":
    main()
