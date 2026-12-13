// Shared test helpers. Not a test file itself (the runner only picks up *.test.ts).

import type { Bar, Tick } from "../src/core/types.js";

/** mulberry32: tiny seeded PRNG so every "random" test is reproducible. Returns [0, 1). */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const randInt = (rnd: () => number, lo: number, hi: number) => lo + Math.floor(rnd() * (hi - lo + 1));

/** Fisher-Yates shuffle into a new array. */
export function shuffle<T>(items: readonly T[], rnd: () => number): T[] {
  const a = [...items];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Aligned to 60, 300 and 3600 so every timeframe bucket starts here. */
export const T0 = 1_699_999_200;

/** A random-walk history of `n` consecutive bars starting at `start`. */
export function makeBars(n: number, interval: number, seed = 1, start = T0, startPrice = 100): Bar[] {
  const rnd = mulberry32(seed);
  const out: Bar[] = [];
  let p = startPrice;
  for (let i = 0; i < n; i++) {
    const open = p;
    const close = Math.max(1, open + (rnd() - 0.5) * 2);
    const high = Math.max(open, close) + rnd();
    const low = Math.max(0.5, Math.min(open, close) - rnd());
    out.push({ time: start + i * interval, open, high, low, close, volume: Math.round(rnd() * 1000) });
    p = close;
  }
  return out;
}

/** The bar a set of ticks should produce, computed independently of Series. */
export function expectedBar(ticks: readonly Tick[], interval: number): Bar {
  const sorted = [...ticks].sort((a, b) => a.time - b.time);
  const prices = sorted.map((t) => t.price);
  return {
    time: Math.floor(sorted[0].time / interval) * interval,
    open: sorted[0].price,
    high: Math.max(...prices),
    low: Math.min(...prices),
    close: sorted[sorted.length - 1].price,
    volume: sorted.reduce((s, t) => s + (t.volume ?? 0), 0),
  };
}

/** Deterministic stand-in for canvas text measurement. */
export const measureText = (text: string, size: number) => text.length * size * 0.6;
