import { test } from "node:test";
import assert from "node:assert/strict";
import { ema, emaValues } from "../src/overlays/ema.js";
import type { OverlayContext } from "../src/core/overlay.js";
import type { Prim } from "../src/core/scene.js";

test("emaValues: recurrence v += (close - v) * 2/(n+1), seeded with the first close", () => {
  const v = emaValues([10, 12, 11, 15], 3, 0, 3); // k = 0.5
  assert.deepEqual(v, [10, 11, 11, 13]);
});

test("ema overlay: one polyline, skips bars before the average is formed", () => {
  const bars = [10, 12, 11, 15, 14].map((close, i) => ({ time: i * 60, open: close, high: close, low: close, close, volume: 0, confirmed: true, coverage: 1 }));
  const ctx = { bars, from: 0, to: 4, x: (i: number) => i * 10, y: (p: number) => p } as unknown as OverlayContext;
  const out: Prim[] = [];
  ema(3, { color: "#000" }).above!(ctx, out);
  assert.equal(out.length, 1);
  const line = out[0] as Extract<Prim, { t: "polyline" }>;
  assert.deepEqual(Array.from(line.data), [20, 11, 30, 13, 40, 13.5]);
});

test("ema overlay: draws nothing for an empty view", () => {
  const out: Prim[] = [];
  ema(3, { color: "#000" }).above!({ bars: [], from: 0, to: -1 } as unknown as OverlayContext, out);
  assert.equal(out.length, 0);
});

test("the EMA breaks at a missing minute and warms up from the next close", () => {
  const bars = [0, 1, 2, 4, 5, 6].map(i => ({ time: i * 60, close: i < 3 ? 10 : 50, coverage: 1 }));
  const ctx = { bars, from: 0, to: 5, interval: 60, x: Number, y: Number } as unknown as OverlayContext;
  const out: Prim[] = [];
  ema(2, { color: "#000" }).above!(ctx, out);
  assert.deepEqual(out.map(p => p.t === "polyline" && p.data), [[1, 10, 2, 10], [4, 50, 5, 50]]);
  assert.throws(() => ema(2.5, { color: "#000" }), RangeError);
  assert.throws(() => emaValues([1], 0, 0, 0), RangeError);
});
