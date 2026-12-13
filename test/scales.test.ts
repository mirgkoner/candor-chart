// Time and price axis math.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import * as ts from "../src/core/timescale.js";
import { decimalsFor, formatPrice, niceStep, padRange, priceToY, ticks, yToPrice } from "../src/core/pricescale.js";

test("axis labels preserve exact 2.5-family tick values", () => {
  for (const step of [2.5, 0.25, 0.025, 0.0025, 0.000025]) {
    assert.equal(Number(formatPrice(step, decimalsFor(step))), step);
  }
});
import { mulberry32 } from "./helpers.js";

const close = (a: number, b: number, eps = 1e-9) => assert.ok(Math.abs(a - b) <= eps * Math.max(1, Math.abs(a), Math.abs(b)), `${a} != ${b}`);

describe("timescale", () => {
  const W = 700;

  test("indexToX / xToIndex round trip", () => {
    const rnd = mulberry32(1);
    for (let k = 0; k < 500; k++) {
      const v: ts.TimeView = { spacing: 1.5 + rnd() * 58, rightIndex: rnd() * 2000 - 100 };
      const i = rnd() * 2000;
      close(ts.xToIndex(ts.indexToX(i, v, W), v, W), i);
      const x = rnd() * W;
      close(ts.indexToX(ts.xToIndex(x, v, W), v, W), x);
    }
  });

  test("bar i is centred at x(i) and the right edge is rightIndex", () => {
    const v = { spacing: 10, rightIndex: 99.5 };
    assert.equal(ts.indexToX(99.5, v, W), W);
    assert.equal(ts.indexToX(98.5, v, W), W - 10);
  });

  test("zoomAt keeps the index under the cursor fixed", () => {
    const rnd = mulberry32(2);
    for (let k = 0; k < 500; k++) {
      const v: ts.TimeView = { spacing: 1.5 + rnd() * 58, rightIndex: rnd() * 1000 };
      const x = rnd() * W;
      const factor = Math.exp((rnd() - 0.5) * 4); // includes factors that hit the spacing clamp
      const before = ts.xToIndex(x, v, W);
      const z = ts.zoomAt(v, x, factor, W);
      close(ts.xToIndex(x, z, W), before);
      assert.ok(z.spacing >= ts.MIN_SPACING && z.spacing <= ts.MAX_SPACING);
    }
  });

  test("clampView respects spacing and scroll limits", () => {
    const rnd = mulberry32(3);
    for (let k = 0; k < 500; k++) {
      const count = Math.floor(rnd() * 3000) + 1;
      const v: ts.TimeView = { spacing: rnd() * 120 - 10, rightIndex: (rnd() - 0.5) * 10000 };
      const c = ts.clampView(v, W, count);
      assert.ok(c.spacing >= ts.MIN_SPACING && c.spacing <= ts.MAX_SPACING, `spacing ${c.spacing}`);
      const minRight = Math.min(count - 1, 2) + 0.5;
      const maxRight = count - 1 + Math.max(ts.LIVE_RIGHT_MARGIN, (W / c.spacing) * 0.5);
      assert.ok(c.rightIndex >= minRight && c.rightIndex <= maxRight, `rightIndex ${c.rightIndex} not in [${minRight}, ${maxRight}]`);
      // Something is always on screen.
      const { from, to } = ts.visibleRange(c, W, count);
      assert.ok(from <= to, `nothing visible: ${from}..${to}`);
      // Clamping is idempotent.
      assert.deepEqual(ts.clampView(c, W, count), c);
    }
  });

  test("visibleRange covers exactly the bars that intersect the plot", () => {
    const v = { spacing: 10, rightIndex: 99.5 }; // bars 30..99 fill 700 px exactly
    const { from, to } = ts.visibleRange(v, W, 1000);
    assert.ok(from <= 30 && from >= 29);
    assert.ok(to >= 99 && to <= 101);
    assert.deepEqual(ts.visibleRange(v, W, 50), { from: Math.max(0, from), to: 49 });
  });

  test("liveView and isFollowingLive agree", () => {
    const v = ts.liveView(100, 8);
    assert.equal(ts.isFollowingLive(v, W, 100), true);
    assert.equal(ts.isFollowingLive(ts.pan(v, 200), W, 100), false, "panning right-to-left shows the past");
  });
});

describe("pricescale", () => {
  test("ticks(): 1-2-2.5-5 steps, inside the range, increasing, evenly spaced", () => {
    const rnd = mulberry32(4);
    for (let k = 0; k < 1000; k++) {
      const scale = Math.pow(10, Math.floor(rnd() * 12) - 6);
      const min = (rnd() - 0.3) * 1000 * scale;
      const max = min + (rnd() * 100 + 1e-3) * scale;
      const target = 2 + Math.floor(rnd() * 10);
      const { step, values } = ticks({ min, max }, target);
      const mag = Math.pow(10, Math.floor(Math.log10(step) + 1e-9));
      const mant = +(step / mag).toPrecision(6);
      assert.ok([1, 2, 2.5, 5].includes(mant), `step ${step} (mantissa ${mant})`);
      assert.ok(values.length >= 1, `no ticks for [${min}, ${max}] target ${target}`);
      assert.ok(values.length <= target * 2 + 2, `too many ticks: ${values.length} for target ${target}`);
      for (let i = 0; i < values.length; i++) {
        const tol = step * 1e-6;
        assert.ok(values[i] >= min - tol && values[i] <= max + tol, `tick ${values[i]} outside [${min}, ${max}]`);
        if (i > 0) {
          assert.ok(values[i] > values[i - 1]);
          close(values[i] - values[i - 1], step, 1e-6);
        }
        close(Math.round(values[i] / step) * step, values[i], 1e-6);
      }
    }
  });

  test("niceStep picks from 1, 2, 2.5, 5 x 10^k", () => {
    assert.equal(niceStep(10, 10), 1);
    assert.equal(niceStep(15, 10), 2);
    assert.equal(niceStep(25, 10), 2.5);
    assert.equal(niceStep(40, 10), 5);
    assert.equal(niceStep(70, 10), 10);
    close(niceStep(0.003, 3), 0.001);
  });

  test("padRange with a flat series has no NaN and a positive span", () => {
    for (const p of [100, 0, -5, 1e-7, 65000]) {
      const r = padRange(p, p);
      assert.ok(Number.isFinite(r.min) && Number.isFinite(r.max), `${p}: ${JSON.stringify(r)}`);
      assert.ok(r.max > r.min);
      assert.ok(r.min < p && r.max > p);
      const y = priceToY(p, r, 0, 300);
      assert.ok(Number.isFinite(y));
      close(y, 150, 1e-6);
    }
  });

  test("padRange with empty or invalid data falls back to [0, 1]", () => {
    assert.deepEqual(padRange(Infinity, -Infinity), { min: 0, max: 1 });
    assert.deepEqual(padRange(NaN, 5), { min: 0, max: 1 });
  });

  test("padRange adds the margin on both sides", () => {
    const r = padRange(100, 200);
    close(r.min, 92);
    close(r.max, 208);
  });

  test("priceToY / yToPrice round trip", () => {
    const r = { min: 95, max: 105 };
    for (const p of [95, 97.3, 100, 105]) close(yToPrice(priceToY(p, r, 20, 300), r, 20, 300), p);
    assert.equal(priceToY(105, r, 20, 300), 20);
    assert.equal(priceToY(95, r, 20, 300), 320);
  });

  test("formatPrice: thousands separators, decimals, negatives", () => {
    assert.equal(formatPrice(1234567.891, 2), "1,234,567.89");
    assert.equal(formatPrice(1000, 0), "1,000");
    assert.equal(formatPrice(999.5, 1), "999.5");
    assert.equal(formatPrice(0.00012345, 6), "0.000123");
    assert.equal(formatPrice(-1234.5, 2), "-1,234.50");
    assert.equal(formatPrice(-999, 0), "-999");
    assert.equal(formatPrice(-1000000, 0), "-1,000,000");
    assert.equal(formatPrice(12, 4), "12.0000");
  });
});
