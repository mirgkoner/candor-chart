import { test } from "node:test";
import assert from "node:assert/strict";
import { ChartEngine } from "../src/core/engine.js";
import { Series } from "../src/core/series.js";
import { aggregate } from "../src/core/aggregate.js";
import { drawdown } from "../src/core/drawdown.js";
import { T0, measureText, makeBars, mulberry32, shuffle } from "./helpers.js";

const bars = (...closes: number[]) => closes.map((close, i) => ({
  time: T0 + i * 60, open: close, high: close, low: close, close, volume: 0,
}));
const chart = () => {
  const e = new ChartEngine({ interval: 60, timeframes: [60, 300, 3600], measureText });
  e.setSize(720, 360);
  return e;
};

test("missing minutes split the drawdown and can obscure recovery until backfill", () => {
  const path = bars(110, 108, 107, 106, 99, 104, 106, 105, 108, 109, 111);
  const e = chart();
  e.setHistory(path.filter((_, i) => i !== 4), path[9].time);
  const broken = e.drawdown()!;
  assert.equal(broken.changePct.toFixed(2), "-3.64");
  assert.equal(broken.recovery, null);
  assert.equal(broken.interrupted, true);
  assert.equal(broken.missing, 1);
  assert.equal(broken.profile[4], null);
  assert.equal(broken.provisional, 1);
  e.mergeHistory([path[4]]);
  const complete = e.drawdown()!;
  assert.equal(complete.changePct, -10);
  assert.equal(complete.missing, 0);
  assert.equal(complete.interrupted, false);
  assert.deepEqual(complete.peak, { time: T0, close: 110 });
  assert.deepEqual(complete.trough, { time: T0 + 240, close: 99 });
  assert.deepEqual(complete.recovery, { time: T0 + 600, close: 111 });
  e.setTimeframe(3600);
  assert.equal(e.bars().length, 1);
  assert.deepEqual(e.drawdown(), complete);
});

test("only closes determine the order of a drop, even when a wick is extreme", () => {
  const e = chart();
  assert.equal(e.drawdown(), null);
  const input = bars(10, 11, 12);
  input[0].high = 999;
  e.setHistory(input);
  assert.equal(e.drawdown()?.changePct, 0);
  assert.equal(e.drawdown()?.recovery, null);
  e.setSize(0, 0);
  assert.equal(e.drawdown(), null);
});

test("a new decline after a gap has its own peak, trough and first recovery", () => {
  const e = chart();
  e.setHistory(bars(100, 90, 80, 50, 40, 50, 51).filter((_, i) => i !== 2));
  const d = e.drawdown()!;
  assert.equal(d.changePct, -20);
  assert.equal(d.peak.close, 50);
  assert.equal(d.recovery?.time, T0 + 300);
  assert.equal(d.interrupted, false);
});

test("linear drawdown agrees with a pairwise search across 100 sparse series", () => {
  const random = mulberry32(7);
  for (let seed = 0; seed < 100; seed++) {
    const path = makeBars(65, 60, seed).filter(() => random() > 0.12);
    const s = new Series(60);
    s.setHistory(path);
    let worst = 0;
    for (let i = 0; i < path.length; i++) {
      for (let j = i + 1; j < path.length && path[j].time - path[i].time === (j - i) * 60; j++) {
        worst = Math.min(worst, (path[j].close / path[i].close - 1) * 100);
      }
    }
    assert.ok(Math.abs(drawdown(s, 0, path.length - 1)!.changePct - worst) < 1e-10);
  }
});

test("the visible profile excludes offscreen prices, stays bounded and returns copies", () => {
  const e = chart();
  e.setHistory(bars(1e5, ...Array(400).fill(13)));
  assert.equal(e.drawdown()?.changePct, 0);
  e.fitContent();
  const d = e.drawdown()!;
  assert.equal(d.profile.length, 96);
  assert.equal(d.peak.close, 1e5);
  d.peak.close = 1;
  assert.equal(e.drawdown()?.peak.close, 1e5);
});

test("a tap at 5m pins the selected close and excludes earlier extremes at every resolution", () => {
  const e = chart();
  const path = bars(60, 180, 110, 125, 100, 107, 98, 105);
  path[4].high = 250;
  e.setHistory(path);
  e.setTimeframe(300);
  e.tap(e.context().x(0), 140);
  assert.equal(e.getAnchor(), T0 + 240);
  for (const tf of [300, 60, 3600]) {
    e.setTimeframe(tf);
    const m = e.describe().anchor!;
    assert.equal(m.fromPrice, 100);
    assert.equal(m.fromTime, T0 + 240);
    assert.equal(m.seconds, 180);
    assert.ok(Math.abs(m.maxUpPct - 7) < 1e-10);
    assert.equal(m.maxDownPct, -2);
  }
});

test("an anchor spanning a gap reports partial data and updates after repair", () => {
  const e = chart();
  const path = bars(100, 50, 105);
  e.setHistory([path[0], path[2]]);
  e.setAnchor(T0);
  assert.equal(e.describe().anchor?.missing, 1);
  assert.match(e.describe().summary, /Partial measurement/);
  e.mergeHistory([path[1]]);
  assert.equal(e.describe().anchor?.missing, 0);
  assert.equal(e.describe().anchor?.maxDownPct, -50);
});

test("an explicit history cutoff survives reconnect and null trusts no candles", () => {
  const s = new Series(60);
  const path = bars(10, 11, 12);
  s.setHistory(path, null);
  assert.deepEqual(path.map((_, i) => s.isConfirmed(i)), [false, false, false]);
  s.mergeHistory(path, T0 + 60);
  assert.deepEqual(path.map((_, i) => s.isConfirmed(i)), [true, true, false]);
  assert.equal(s.applyTick({ time: T0 + 70, price: 1 }).kind, "rejected");
  assert.equal(s.applyTick({ time: T0 + 125, price: 13 }).kind, "updated");
  s.mergeHistory([path[2]], T0 + 120);
  assert.equal(s.applyTick({ time: T0 + 125, price: 14 }).kind, "rejected");
});

test("a missing minute inside a forming bucket counts, future minutes do not", () => {
  const s = new Series(60);
  const path = bars(10, 11, 12);
  s.setHistory([path[0], path[2]]);
  assert.equal(aggregate(s, 300)[0].coverage, 2 / 3);
  s.mergeHistory([path[1]]);
  assert.equal(aggregate(s, 300)[0].coverage, 1);
});

test("gap counters follow splits and late fills regardless of arrival order", () => {
  const s = new Series(60);
  const rnd = mulberry32(11);
  for (const b of shuffle(makeBars(90, 60), rnd)) {
    s.applyTick({ time: b.time, price: b.close });
    assert.equal(s.stats.gapsDetected - s.stats.gapsFilled, s.gaps().length);
  }
  s.setHistory(makeBars(5, 60));
  assert.equal(s.stats.gapsDetected, 0);
  assert.equal(s.stats.gapsFilled, 0);
});

test("rejected updates cannot activate the volume pane or poison the sequence", () => {
  const s = new Series(60);
  const path = bars(10, 11);
  s.setHistory(path);
  assert.equal(s.applyBar({ ...path[0], volume: 9 }).kind, "rejected");
  assert.equal(s.applyTick({ time: T0, price: 12, volume: 8 }).kind, "rejected");
  assert.equal(s.applyTick({ time: T0 + 61, price: 13, seq: NaN }).kind, "rejected");
  assert.equal(s.hasVolume, false);
  assert.throws(() => new Series(Infinity));
});

test("compressed candle bodies span high to low, independent of the open", () => {
  const e = chart();
  const path = makeBars(400, 60);
  e.setHistory(path.map(b => ({ ...b, open: 100, close: 101, high: 110, low: 98, volume: 0 })));
  e.fitContent();
  const scene = e.render();
  const ctx = e.context();
  assert.ok(ctx.spacing < 3);
  const bodies = scene.main.find(p => p.t === "rects" && p.fill === ctx.theme.up);
  assert.ok(bodies?.t === "rects");
  assert.equal(bodies.data[1], Math.round(ctx.y(110)));
  assert.equal(bodies.data[1] + bodies.data[3], Math.round(ctx.y(98)));
});
