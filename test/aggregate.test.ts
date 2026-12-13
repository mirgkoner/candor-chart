// Higher timeframes derived from the base series: incremental TimeframeView vs aggregate() from scratch.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Series } from "../src/core/series.js";
import { TimeframeView, aggregate } from "../src/core/aggregate.js";
import { T0, makeBars, mulberry32, randInt } from "./helpers.js";

const I = 60;
const TF = 300;

/**
 * Drives a series with a random mix of live ticks, gaps, late ticks and history merges.
 * `lateScope` limits how far back late ticks go: "bucket" keeps them inside the newest TF bucket.
 */
function randomRun(seed: number, steps: number, lateScope: "bucket" | "any", check: (s: Series, v: TimeframeView) => void) {
  const rnd = mulberry32(seed);
  const s = new Series(I);
  s.setHistory(makeBars(40, I, seed));
  const v = new TimeframeView(s, TF);
  let now = s.last()!.time + 1;
  let seq = 0;
  check(s, v);
  for (let step = 0; step < steps; step++) {
    const r = rnd();
    const price = 90 + rnd() * 20;
    if (r < 0.6) {
      now += rnd() * 25;
      s.applyTick({ time: now, price, volume: randInt(rnd, 0, 5), seq: seq++ });
    } else if (r < 0.65) {
      now += I * randInt(rnd, 2, 8); // a gap
      s.applyTick({ time: now, price, seq: seq++ });
    } else if (r < 0.85) {
      const floor = lateScope === "bucket" ? Math.floor(now / TF) * TF : now - 10 * I;
      s.applyTick({ time: floor + rnd() * (now - floor), price, volume: 1, seq: seq++ });
    } else if (r < 0.92) {
      // Backfill a few bars somewhere in the recent past (may fill gaps or overwrite stream bars).
      const start = Math.floor((now - randInt(rnd, 1, 30) * I) / I) * I;
      const until = Math.floor(now / I) * I - I; // never the bar that is forming
      const n = Math.max(0, Math.min(randInt(rnd, 1, 6), (until - start) / I + 1));
      if (n > 0) s.mergeHistory(makeBars(n, I, seq++, start, price));
    } else {
      // Older page of history before the first bar.
      const first = s.at(0)!.time;
      s.mergeHistory(makeBars(randInt(rnd, 1, 20), I, seq++, first - 20 * I, price));
    }
    check(s, v);
  }
}

const sameAsScratch = (s: Series, v: TimeframeView) => assert.deepEqual(v.sync().map((b) => ({ ...b })), aggregate(s, TF));

describe("TimeframeView", () => {
  for (const seed of [1, 2, 3, 4, 5]) {
    test(`incremental == from scratch, late ticks within the newest bucket (seed ${seed})`, () => {
      randomRun(seed, 1500, "bucket", sameAsScratch);
    });
  }

  test(
    "incremental == from scratch with late ticks for older buckets",
    {},
    () => {
      for (const seed of [1, 2, 3]) randomRun(seed, 1500, "any", sameAsScratch);
    },
  );

  test(
    "minimal repro: revised tick in the previous bucket",
    {},
    () => {
      const s = new Series(I);
      const v = new TimeframeView(s, TF);
      s.applyTick({ time: T0 + 4 * I + 30, price: 100 }); // bucket T0
      s.applyTick({ time: T0 + 5 * I + 1, price: 100 }); // bucket T0 + 300
      v.sync();
      s.applyTick({ time: T0 + 4 * I + 10, price: 150 }); // revised: bucket T0 high -> 150
      assert.equal(v.sync()[0].high, 150);
    },
  );

  test("sync() returns the cached array when nothing changed", () => {
    const s = new Series(I);
    s.setHistory(makeBars(20, I));
    const v = new TimeframeView(s, TF);
    assert.equal(v.sync(), v.sync());
  });
});

describe("aggregate", () => {
  test("OHLCV of a bucket comes from its base bars", () => {
    const s = new Series(I);
    const base = makeBars(10, I, 9);
    s.setHistory(base);
    const out = aggregate(s, TF);
    assert.equal(out.length, 2);
    const part = base.slice(0, 5);
    assert.equal(out[0].time, T0);
    assert.equal(out[0].open, part[0].open);
    assert.equal(out[0].close, part[4].close);
    assert.equal(out[0].high, Math.max(...part.map((b) => b.high)));
    assert.equal(out[0].low, Math.min(...part.map((b) => b.low)));
    assert.equal(out[0].volume, part.reduce((a, b) => a + b.volume, 0));
  });

  test("confirmed only when every base bar in the bucket is confirmed", () => {
    const s = new Series(I);
    s.setHistory(makeBars(7, I)); // bucket T0: 5 bars, bucket T0+300: bars 5, 6
    assert.deepEqual(aggregate(s, TF).map((b) => b.confirmed), [true, true]);
    s.applyTick({ time: T0 + 7 * I + 1, price: 100 }); // provisional bar 7 joins bucket T0+300
    assert.deepEqual(aggregate(s, TF).map((b) => b.confirmed), [true, false]);
    s.applyTick({ time: T0 + 10 * I + 1, price: 100 }); // new bucket, provisional
    assert.deepEqual(aggregate(s, TF).map((b) => b.confirmed), [true, false, false]);
  });

  test("a tick on the newest history bar unconfirms only its bucket", () => {
    const s = new Series(I);
    s.setHistory(makeBars(10, I));
    s.applyTick({ time: T0 + 9 * I + 5, price: 100 });
    assert.deepEqual(aggregate(s, TF).map((b) => b.confirmed), [true, false]);
  });

  test("coverage < 1 for a bucket with a hole that is not the newest; newest bucket is 1", () => {
    const s = new Series(I);
    const bars = makeBars(16, I).filter((_, i) => i !== 7 && i !== 8); // hole inside bucket T0+300
    s.setHistory(bars.slice(0, bars.length - 3)); // newest bucket T0+600 has only bar 10... partially
    const out = aggregate(s, TF);
    assert.deepEqual(out.map((b) => b.time), [T0, T0 + TF, T0 + 2 * TF]);
    assert.equal(out[0].coverage, 1);
    assert.equal(out[1].coverage, 3 / 5);
    assert.equal(out[2].coverage, 1, "the forming bucket is not flagged");
  });

  test("coverage of the last bucket in a partial range is honest", () => {
    const s = new Series(I);
    s.setHistory(makeBars(13, I).filter((_, i) => i !== 2));
    // Aggregate only the first bucket's bars: the range ends before the series does.
    const out = aggregate(s, TF, 0, 3);
    assert.equal(out.length, 1);
    assert.equal(out[0].coverage, 4 / 5);
  });
});
