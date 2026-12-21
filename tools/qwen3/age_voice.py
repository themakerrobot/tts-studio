#!/usr/bin/env python3
"""기준 녹음을 나이 든 목소리 쪽으로 다듬기 (WORLD 보코더, pyworld).

1.7B VoiceDesign 은 '70대 할머니'처럼 나이를 적어도 젊은 목소리를 자주 만듦(시드를 바꿔도 마찬가지).
0.6B 복제는 기준 녹음의 특징을 그대로 따라가므로, 기준 녹음에서 나이 든 느낌을 더해 주면 합성 결과에도 이어짐.

바꾸는 것
  f0      : 음높이 배율 (나이가 들면 여성은 낮아짐, 예 0.8)
  tremor  : 떨림 깊이 (5.5Hz 정도로 천천히 떨림 + 미세한 흔들림, 예 0.07)
  breath  : 숨소리 섞기 0~1 (비주기 성분을 높임, 예 0.45)
  warp    : 포먼트(공명) 이동 배율 (1 보다 작으면 성도가 길어진 듯, 예 0.93)
  speed   : 말 속도 배율 (1 보다 작으면 느려짐, 예 0.85)

사용:
  pip install pyworld soundfile numpy
  python age_voice.py in.wav out.wav --f0 0.8 --tremor 0.07 --breath 0.45 --warp 0.93 --speed 0.85
"""
from __future__ import annotations

import argparse

import numpy as np
import pyworld as pw
import soundfile as sf

FRAME_MS = 5.0


def age_voice(x: np.ndarray, sr: int, f0=1.0, tremor=0.0, breath=0.0, warp=1.0, speed=1.0, seed=0) -> np.ndarray:
    x = np.ascontiguousarray(x if x.ndim == 1 else x.mean(1), dtype=np.float64)
    pitch, t = pw.harvest(x, sr, frame_period=FRAME_MS)
    sp = pw.cheaptrick(x, pitch, t, sr)
    ap = pw.d4c(x, pitch, t, sr)
    n = len(pitch)
    rng = np.random.default_rng(seed)
    tt = np.arange(n) * FRAME_MS / 1000
    wobble = 1 + tremor * np.sin(2 * np.pi * 5.5 * tt + rng.uniform(0, 6)) * (1 + 0.3 * np.sin(2 * np.pi * 0.7 * tt))
    jitter = 1 + tremor * 0.4 * rng.standard_normal(n)
    pitch = np.where(pitch > 0, pitch * f0 * wobble * jitter, 0)
    if breath:
        ap = np.clip(ap + breath * (1 - ap) * np.linspace(0.6, 1, ap.shape[1])[None], 0, 1 - 1e-6)
    if warp != 1:
        k = np.arange(sp.shape[1])
        src = np.clip(k / warp, 0, sp.shape[1] - 1)
        sp = np.stack([np.interp(src, k, row) for row in sp])
    if speed != 1:
        idx = np.floor(np.linspace(0, n - 1, int(n / speed))).astype(int)
        pitch, sp, ap = pitch[idx], sp[idx], ap[idx]
    y = pw.synthesize(np.ascontiguousarray(pitch), np.ascontiguousarray(sp), np.ascontiguousarray(ap), sr, FRAME_MS)
    return (y / max(1e-6, np.abs(y).max()) * 0.9).astype(np.float32)


def age_file(src, dst, **fx):
    x, sr = sf.read(str(src), dtype="float64")
    sf.write(str(dst), age_voice(x, sr, **fx), sr, subtype="PCM_16")


def main():
    ap = argparse.ArgumentParser(description="기준 녹음을 나이 든 목소리 쪽으로 다듬기")
    ap.add_argument("src")
    ap.add_argument("dst")
    ap.add_argument("--f0", type=float, default=1.0)
    ap.add_argument("--tremor", type=float, default=0.0)
    ap.add_argument("--breath", type=float, default=0.0)
    ap.add_argument("--warp", type=float, default=1.0)
    ap.add_argument("--speed", type=float, default=1.0)
    a = ap.parse_args()
    age_file(a.src, a.dst, f0=a.f0, tremor=a.tremor, breath=a.breath, warp=a.warp, speed=a.speed)


if __name__ == "__main__":
    main()
