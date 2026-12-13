// Series update rules (see the class comment in src/core/series.ts).

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Series } from "../src/core/series.js";
import type { Bar, Tick } from "../src/core/types.js";
import { T0, expectedBar, makeBars, mulberry32, randInt, shuffle } from "./helpers.js";

const I = 60;

/**
 * ~200 ticks spread over `nBars` consecutive provisional bars, with distinct times (so open and
 * close are well defined) plus exact duplicates that reuse the same seq.
 */
function tickSet(seed: number, nBars = 4, n = 200, dups = 24) {
  const rnd = mulberry32(seed);
  const slotsPerBar = 240; // 0.25 s resolution inside a 60 s bar
  const used = new Set<number>();
  const ticks: Tick[] = [];
  for (let i = 0; i < n; i++) {
    // Guarantee every bar gets at least one tick.
    const bar = i < nBars ? i : randInt(rnd, 0, nBars - 1);
    let slot: number;
    do slot = bar * slotsPerBar + randInt(rnd, 0, slotsPerBar - 1);
    while (used.has(slot));
    used.add(slot);
    ticks.push({ time: T0 + slot * 0.25, price: Math.round((90 + rnd() * 20) * 100) / 100, seq: i });
  }
  const withDups = [...ticks];
  for (let d = 0; d < dups; d++) withDups.push({ ...ticks[randInt(rnd, 0, ticks.length - 1)] });
  const expected: Bar[] = [];
  for (let b = 0; b < nBars; b++) expected.push(expectedBar(ticks.filter((t) => Math.floor((t.time - T0) / I) === b), I));
  return { ticks, withDups, expected };
}

describe("Series: merge is commutative and idempotent", () => {
  test("200 random orders of ~200 ticks (with duplicates) give identical bars", () => {
    const { withDups, expected, ticks } = tickSet(42);
    const rnd = mulberry32(7);
    let first: readonly Bar[] | null = null;
    for (let run = 0; run < 200; run++) {
      const s = new Series(I);
      // Without history a bar slot can only be opened in time order (a tick for a slot before the
      // first bar, or inside a gap, is rejected by design). So open each bar once, in bar order,
      // with a randomly chosen tick of that bar (not necessarily its earliest), then apply the
      // whole set, duplicates included, in a random order.
      for (let b = 0; b < expected.length; b++) {
        const own = ticks.filter((t) => Math.floor((t.time - T0) / I) === b);
        s.applyTick(own[randInt(rnd, 0, own.length - 1)]);
      }
      for (const t of shuffle(withDups, rnd)) {
        const r = s.applyTick(t);
        if (r.kind === "rejected") assert.equal(r.reason, "duplicate", `run ${run}: ${r.detail}`);
      }
      const bars = s.all().map((b) => ({ ...b }));
      assert.deepEqual(bars, expected, `run ${run}`);
      if (first) assert.deepEqual(bars, first);
      else first = bars;
      assert.equal(s.stats.late, 0);
      assert.equal(s.stats.invalid, 0);
      for (let i = 0; i < s.length; i++) assert.equal(s.isConfirmed(i), false);
    }
  });

  test("ticks inside a single provisional bar: every permutation gives the same bar", () => {
    const { withDups, expected } = tickSet(3, 1, 120, 30);
    const rnd = mulberry32(11);
    for (let run = 0; run < 200; run++) {
      const s = new Series(I);
      for (const t of shuffle(withDups, rnd)) s.applyTick(t);
      assert.equal(s.length, 1);
      assert.deepEqual({ ...s.at(0)! }, expected[0], `run ${run}`);
    }
  });

  test(
    "fully arbitrary order across bar boundaries gives the same bars",
    {},
    () => {
      const { withDups, expected } = tickSet(42);
      const rnd = mulberry32(99);
      for (let run = 0; run < 50; run++) {
        const s = new Series(I);
        for (const t of shuffle(withDups, rnd)) s.applyTick(t);
        assert.deepEqual(s.all().map((b) => ({ ...b })), expected, `run ${run}`);
      }
    },
  );

  test(
    "two ticks with the same time but different price: close does not depend on arrival order",
    {},
    () => {
      const a: Tick = { time: T0 + 10, price: 101, seq: 1 };
      const b: Tick = { time: T0 + 10, price: 102, seq: 2 };
      const s1 = new Series(I);
      s1.applyTick(a);
      s1.applyTick(b);
      const s2 = new Series(I);
      s2.applyTick(b);
      s2.applyTick(a);
      assert.equal(s1.last()!.close, s2.last()!.close);
    },
  );
});

describe("Series: duplicates", () => {
  test("same seq is a duplicate even with a different price", () => {
    const s = new Series(I);
    assert.equal(s.applyTick({ time: T0 + 1, price: 100, seq: 5 }).kind, "appended");
    const r = s.applyTick({ time: T0 + 2, price: 200, seq: 5 });
    assert.equal(r.kind, "rejected");
    assert.equal(r.kind === "rejected" && r.reason, "duplicate");
    assert.equal(s.stats.duplicates, 1);
    assert.equal(s.last()!.high, 100, "the duplicate must not touch the bar");
  });

  test("same (time, price) without seq is a duplicate", () => {
    const s = new Series(I);
    s.applyTick({ time: T0 + 1, price: 100, volume: 3 });
    const r = s.applyTick({ time: T0 + 1, price: 100, volume: 3 });
    assert.deepEqual(r.kind === "rejected" && r.reason, "duplicate");
    assert.equal(s.stats.duplicates, 1);
    assert.equal(s.stats.applied, 1);
    assert.equal(s.last()!.volume, 3, "volume must not be counted twice");
    // Same time, different price is a real tick.
    assert.equal(s.applyTick({ time: T0 + 1, price: 101 }).kind, "updated");
  });
});

describe("Series: late ticks and history", () => {
  const hist = makeBars(5, I, 1);

  test("tick for a confirmed bar that is not the newest is rejected as late", () => {
    const s = new Series(I);
    s.setHistory(hist);
    const before = { ...s.at(2)! };
    const r = s.applyTick({ time: hist[2].time + 5, price: 1000 });
    assert.equal(r.kind === "rejected" && r.reason, "late");
    assert.equal(s.stats.late, 1);
    assert.deepEqual({ ...s.at(2)! }, before);
  });

  test("tick for the newest history bar updates it and makes it provisional again", () => {
    const s = new Series(I);
    s.setHistory(hist);
    assert.equal(s.isConfirmed(4), true);
    const r = s.applyTick({ time: hist[4].time + 30, price: 1000 });
    assert.deepEqual(r, { kind: "updated", index: 4 });
    assert.equal(s.isConfirmed(4), false);
    assert.equal(s.isConfirmed(3), true);
    const b = s.at(4)!;
    assert.equal(b.high, 1000);
    assert.equal(b.close, 1000);
    assert.equal(b.open, hist[4].open, "history open is kept");
  });

  test("late tick for an older provisional bar is 'revised'", () => {
    const s = new Series(I);
    s.applyTick({ time: T0 + 10, price: 100 });
    s.applyTick({ time: T0 + 70, price: 105 });
    const r = s.applyTick({ time: T0 + 5, price: 90 });
    assert.deepEqual(r, { kind: "revised", index: 0 });
    assert.equal(s.stats.revised, 1);
    const b = s.at(0)!;
    assert.equal(b.open, 90, "earlier tick moves open");
    assert.equal(b.close, 100, "close stays with the latest tick");
    assert.equal(b.low, 90);
  });

  test("late tick for a gap slot inserts a provisional bar (order-independent)", () => {
    const s = new Series(I);
    s.applyTick({ time: T0 + 1, price: 100 });
    s.applyTick({ time: T0 + 3 * I + 1, price: 100 });
    const r = s.applyTick({ time: T0 + I + 1, price: 101 });
    assert.equal(r.kind, "inserted");
    assert.equal(s.length, 3);
    assert.equal(s.at(1)!.time, T0 + I);
    assert.equal(s.isConfirmed(1), false);
    assert.equal(s.gaps().length, 1, "one slot still missing");
  });

  test("late tick for a gap inside confirmed history still inserts provisional, never final", () => {
    const s = new Series(I);
    s.setHistory([
      { time: T0, open: 1, high: 1, low: 1, close: 1, volume: 0 },
      { time: T0 + 2 * I, open: 1, high: 1, low: 1, close: 1, volume: 0 },
    ]);
    const r = s.applyTick({ time: T0 + I + 5, price: 2 });
    assert.equal(r.kind, "inserted");
    assert.equal(s.isConfirmed(1), false);
    assert.equal(s.isConfirmed(0), true);
  });

  test(
    "a dropped tick span does not let a late tick overwrite close",
    {},
    () => {
      const s = new Series(I);
      s.applyTick({ time: T0 + 50, price: 100 });
      for (let i = 1; i < 600; i++) s.applyTick({ time: T0 + i * I + 1, price: 100 + i });
      s.applyTick({ time: T0 + 10, price: 50 });
      assert.equal(s.at(0)!.close, 100);
    },
  );
});

describe("Series: gaps", () => {
  test("append with a jump reports gapBars and gaps(); mergeHistory fills it", () => {
    const s = new Series(I);
    s.applyTick({ time: T0 + 1, price: 100 });
    const r = s.applyTick({ time: T0 + 4 * I + 1, price: 101 });
    assert.deepEqual(r, { kind: "appended", index: 1, gapBars: 3 });
    assert.equal(s.stats.gapsDetected, 1);
    assert.deepEqual(s.gaps(), [{ from: T0 + I, to: T0 + 3 * I, bars: 3 }]);

    const fill = makeBars(3, I, 5, T0 + I);
    assert.equal(s.mergeHistory(fill), 3);
    assert.deepEqual(s.gaps(), []);
    assert.equal(s.stats.gapsFilled, 1);
    assert.deepEqual(s.all().map((b) => b.time), [0, 1, 2, 3, 4].map((k) => T0 + k * I));
    assert.equal(s.isConfirmed(2), true);
    assert.equal(s.isConfirmed(4), false, "the stream bar after the backfill stays provisional");
  });

  test(
    "backfilling a gap does not confirm stream-built bars that history did not cover",
    {},
    () => {
      const s = new Series(I);
      s.applyTick({ time: T0 + 1, price: 100 });
      s.applyTick({ time: T0 + 3 * I + 1, price: 101 });
      s.mergeHistory(makeBars(2, I, 5, T0 + I));
      assert.equal(s.isConfirmed(0), false);
    },
  );

  test("gap counted only between existing bars, partial fill keeps the rest", () => {
    const s = new Series(I);
    s.setHistory([...makeBars(2, I, 1), ...makeBars(2, I, 2, T0 + 6 * I)]);
    assert.deepEqual(s.gaps(), [{ from: T0 + 2 * I, to: T0 + 5 * I, bars: 4 }]);
    s.mergeHistory(makeBars(1, I, 3, T0 + 2 * I));
    assert.deepEqual(s.gaps(), [{ from: T0 + 3 * I, to: T0 + 5 * I, bars: 3 }]);
  });
});

describe("Series: setHistory normalization", () => {
  test("unsorted, duplicated, misaligned and invalid bars are normalized", () => {
    const b = (time: number, close: number, extra: Partial<Bar> = {}): Bar => ({ time, open: close, high: close + 1, low: close - 1, close, volume: 1, ...extra });
    const s = new Series(I);
    s.setHistory([
      b(T0 + 2 * I, 102),
      b(T0, 100),
      b(T0 + I + 17, 101), // misaligned -> T0 + I
      b(T0 + 2 * I, 222), // duplicate time: last one wins
      b(T0 + 3 * I, NaN), // invalid
      b(T0 + 4 * I, 104, { high: 50 }), // high below open/close: invalid
      b(T0 + 5 * I, 105, { time: Infinity }), // invalid time
      { time: T0 + 6 * I, open: 1, high: 2, low: 0.5, close: 1.5 } as Bar, // missing volume -> 0
    ]);
    assert.deepEqual(s.all().map((x) => x.time), [T0, T0 + I, T0 + 2 * I, T0 + 6 * I]);
    assert.equal(s.at(1)!.close, 101);
    assert.equal(s.at(2)!.close, 222);
    assert.equal(s.at(3)!.volume, 0);
    for (let i = 0; i < s.length; i++) assert.equal(s.isConfirmed(i), true);
    assert.deepEqual(s.gaps(), [{ from: T0 + 3 * I, to: T0 + 5 * I, bars: 3 }]);
  });

  test("setHistory does not mutate the input", () => {
    const h = makeBars(3, I, 1).reverse();
    const copy = JSON.parse(JSON.stringify(h));
    new Series(I).setHistory(h);
    assert.deepEqual(h, copy);
  });
});

describe("Series: invalid input", () => {
  const cases: [string, Tick][] = [
    ["NaN price", { time: T0, price: NaN }],
    ["zero price", { time: T0, price: 0 }],
    ["negative price", { time: T0, price: -5 }],
    ["infinite price", { time: T0, price: Infinity }],
    ["NaN time", { time: NaN, price: 100 }],
  ];
  for (const [name, tick] of cases) {
    test(name, () => {
      const s = new Series(I);
      const r = s.applyTick(tick);
      assert.equal(r.kind === "rejected" && r.reason, "invalid");
      assert.equal(s.stats.invalid, 1);
      assert.equal(s.length, 0);
    });
  }

  test("invalid bar and bad interval", () => {
    const s = new Series(I);
    const r = s.applyBar({ time: T0, open: 1, high: 0.5, low: 1, close: 1, volume: 0 });
    assert.equal(r.kind === "rejected" && r.reason, "invalid");
    assert.throws(() => new Series(0));
  });
});
