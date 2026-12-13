// Regressions from an independent code review of the first complete version. Each test is the
// scenario that failed, kept small.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { ChartEngine } from "../src/core/engine.js";
import { Series } from "../src/core/series.js";
import { ticks } from "../src/core/pricescale.js";
import type { Prim } from "../src/core/scene.js";
import { T0, makeBars, measureText } from "./helpers.js";

const I = 60;

function engine(n = 300, opts: { timeframes?: number[] } = {}) {
  const e = new ChartEngine({ interval: I, timeframes: opts.timeframes ?? [I, 60 * I], measureText });
  e.setSize(800, 600);
  e.setHistory(makeBars(n, I, 1));
  return e;
}

const texts = (prims: Prim[]) => prims.flatMap((p) => (p.t === "text" ? [p.text] : []));

describe("price scale", () => {
  test("ticks() terminates when the step is below float resolution", () => {
    const r = { min: 60000.5, max: 60000.5 + 2.9e-11 };
    const t = ticks(r, 8);
    assert.ok(t.values.length <= 33);
  });

  test("squeezing the manual scale as far as it goes still renders", () => {
    const e = engine();
    e.render();
    const axisX = 790;
    for (let k = 0; k < 12; k++) {
      e.pointerDown(axisX, 500);
      e.pointerMove(axisX, 0, 1); // each drag shrinks the range by e^-4
      e.pointerUp();
    }
    const { range } = e.context();
    assert.ok(range.max > range.min, "the range never collapses");
    assert.ok(e.render().main.length > 0);
  });

  test("a one-pixel slip on the price axis does not switch to manual scale", () => {
    const e = engine();
    const before = e.context().range;
    e.pointerDown(790, 300);
    e.pointerMove(790, 301, 1);
    e.pointerUp();
    assert.deepEqual(e.context().range, before);
  });

  test("setHistory drops a manual scale that belonged to the old prices", () => {
    const e = engine();
    e.pointerDown(790, 300);
    e.pointerMove(790, 200, 1);
    e.pointerUp();
    e.setHistory(makeBars(300, I, 2, T0, 3000));
    const { range, bars } = e.context();
    const last = bars[bars.length - 1].close;
    assert.ok(range.min < last && last < range.max, "the new data is on screen");
  });
});

describe("crosshair", () => {
  test("two charts synced both ways do not feed back", () => {
    const a = engine();
    const b = engine();
    let events = 0;
    a.on("crosshair", (c) => (events++, b.setCrosshair(c?.time ?? null, c?.price)));
    b.on("crosshair", (c) => (events++, a.setCrosshair(c?.time ?? null, c?.price)));
    a.pointerMove(400, 300, 0);
    a.render();
    b.render();
    a.pointerLeave();
    assert.equal(events, 2, "one event for the move, one for the leave, none from setCrosshair");
    assert.equal(b.renderOverlay().some((p) => p.t === "segments" && p.dash), false, "the mirrored crosshair is gone");
  });
});

describe("stale feed", () => {
  test("'no data for Ns' keeps counting after the bar countdown has run out", () => {
    const e = engine();
    const last = T0 + 299 * I;
    e.setNow(last + 5);
    e.pushTick({ time: last + 5, price: 100 });
    const label = (now: number) => {
      e.setNow(now);
      assert.ok(e.needsRender().main, `a repaint is due at +${now - last}s`);
      return texts(e.render().main).find((t) => t.startsWith("no data"));
    };
    assert.equal(label(last + 70), "no data for 65s");
    assert.equal(label(last + 120), "no data for 115s");
  });
});

describe("bad input", () => {
  test("a bar without volume, then a tick with volume, does not produce NaN", () => {
    const s = new Series(I);
    s.applyBar({ time: T0, open: 1, high: 2, low: 1, close: 2 } as never);
    s.applyTick({ time: T0 + 1, price: 2, volume: 5 });
    s.applyTick({ time: T0 + 2, price: 2, volume: NaN });
    assert.equal(s.last()!.volume, 5);
  });

  test("bars with a price at or below zero are invalid, and bad history bars are counted", () => {
    const s = new Series(I);
    assert.equal(s.applyBar({ time: T0, open: -5, high: 1, low: -5, close: 1, volume: 0 }).kind, "rejected");
    s.setHistory([...makeBars(3, I), { time: T0 + 10 * I, open: NaN, high: 1, low: 1, close: 1, volume: 0 }]);
    assert.equal(s.length, 3);
    assert.equal(s.stats.invalid, 2);
  });

  test("the same live bar twice is a duplicate", () => {
    const s = new Series(I);
    const bar = { time: T0, open: 1, high: 2, low: 1, close: 2, volume: 3 };
    assert.equal(s.applyBar(bar).kind, "appended");
    assert.deepEqual(s.applyBar({ ...bar }), { kind: "rejected", reason: "duplicate", detail: `bar ${T0} repeated` });
  });

  test("a tick older than the loaded history is late, not a phantom bar", () => {
    const s = new Series(I);
    s.setHistory(makeBars(3, I));
    const r = s.applyTick({ time: 0, price: 1 });
    assert.equal(r.kind === "rejected" && r.reason, "late");
    assert.equal(s.gaps().length, 0);
  });
});

describe("ordering", () => {
  test("ticks for the bar history left open and for the next bar commute", () => {
    const build = (order: ("a" | "b")[]) => {
      const s = new Series(I);
      s.setHistory(makeBars(3, I)); // the third bar is still forming
      const a = { time: T0 + 2 * I + 30, price: 105, seq: 1 };
      const b = { time: T0 + 3 * I + 1, price: 106, seq: 2 };
      for (const k of order) s.applyTick(k === "a" ? a : b);
      return s.all();
    };
    assert.deepEqual(build(["a", "b"]), build(["b", "a"]));
  });

  test("a later history load that covers the open bar makes it final", () => {
    const s = new Series(I);
    const bars = makeBars(3, I);
    s.setHistory(bars);
    s.applyTick({ time: T0 + 3 * I + 1, price: 106, seq: 1 });
    s.mergeHistory([bars[2]]); // confirmed closed: it is no longer the newest bar
    const r = s.applyTick({ time: T0 + 2 * I + 30, price: 50, seq: 2 });
    assert.equal(r.kind === "rejected" && r.reason, "late");
  });

  test("a source that restarts its sequence numbers is not treated as replaying", () => {
    const s = new Series(I);
    for (let i = 1; i <= 50; i++) s.applyTick({ time: T0 + i, price: 100, seq: i });
    const r = [1, 2, 3].map((seq) => s.applyTick({ time: T0 + 100 + seq, price: 101, seq }).kind);
    assert.deepEqual(r, ["appended", "updated", "updated"]);
    assert.equal(s.applyTick({ time: T0 + 103, price: 101, seq: 3 }).kind, "rejected", "real replays are still caught");
  });

  test("gap counters stay consistent: detected minus filled is what is still open", () => {
    const s = new Series(I);
    const bars = makeBars(10, I);
    const open = () => s.stats.gapsDetected - s.stats.gapsFilled;
    s.setHistory([bars[0], bars[4], bars[9]]); // two gaps: 1..3 and 5..8
    assert.equal(s.stats.gapsDetected, 2);
    s.mergeHistory([bars[2]]); // splits the first gap in two and fills neither half
    assert.equal(s.stats.gapsFilled, 0);
    assert.equal(open(), s.gaps().length);
    s.mergeHistory([bars[1], bars[3]]);
    assert.equal(s.gaps().length, 1);
    assert.equal(open(), 1);
  });
});

describe("view and anchor state", () => {
  test("hiding and showing the container keeps the place in history", () => {
    const e = engine(1000);
    e.pointerDown(400, 300);
    e.pointerMove(700, 300, 1);
    e.pointerUp();
    const before = e.describe();
    assert.equal(before.followingLive, false);
    e.setSize(0, 0);
    e.setSize(800, 600);
    const after = e.describe();
    assert.equal(after.followingLive, false);
    assert.equal(after.visible?.from, before.visible?.from);
  });

  test("describe() with data but no size says so", () => {
    const e = new ChartEngine({ interval: I, measureText });
    e.setHistory(makeBars(10, I));
    assert.match(e.describe().summary, /no size/);
  });

  test("the anchor measures from the same price on every timeframe", () => {
    const e = engine(600);
    const anchorBar = e.bars()[427];
    e.setAnchor(anchorBar.time);
    const m1 = e.measureFrom(e.bars().length - 1)!;
    e.setTimeframe(60 * I);
    const m60 = e.measureFrom(e.bars().length - 1)!;
    assert.equal(m1.fromPrice, anchorBar.close);
    assert.equal(m60.fromPrice, anchorBar.close);
    assert.equal(m60.changePct, m1.changePct);
  });

  test("setAnchor outside the data snaps to a real bar and getAnchor reports it", () => {
    const e = engine(100);
    e.setAnchor(T0 + 10_000 * I);
    assert.equal(e.getAnchor(), T0 + 99 * I);
    e.setAnchor(T0 + 7 * I + 13);
    assert.equal(e.getAnchor(), T0 + 7 * I);
  });

  test("the new-bars counter resets when the user drags back to live", () => {
    const e = engine(1000);
    const drag = (dx: number) => {
      e.pointerDown(400, 300);
      e.pointerMove(400 + dx, 300, 1);
      e.pointerUp();
    };
    drag(300);
    for (let k = 0; k < 3; k++) e.pushTick({ time: T0 + (1000 + k) * I, price: 100 });
    assert.equal(e.describe().newBarsWhileAway, 3);
    drag(-400);
    assert.equal(e.describe().followingLive, true);
    drag(300);
    assert.equal(e.describe().newBarsWhileAway, 0);
  });

  test("destroying the chart from an update listener does not throw", () => {
    const e = engine(50);
    e.on("update", () => e.destroy());
    assert.doesNotThrow(() => e.pushTick({ time: T0 + 60 * I, price: 100 }));
    assert.equal(e.on("update", () => {})(), undefined, "on() after destroy registers nothing");
    assert.equal(e.listenerCount(), 0);
  });

  test("a timeframe that is not a multiple of the interval is refused up front", () => {
    assert.throws(() => new ChartEngine({ interval: I, timeframes: [I, 90], measureText }), /multiple/);
  });

  test("theme colours can be any CSS colour: opacity travels as a number", () => {
    const e = new ChartEngine({ interval: I, measureText, theme: { up: "green", down: "rgb(200 0 0)" } });
    e.setSize(800, 600);
    e.setHistory(makeBars(100, I));
    e.pushTick({ time: T0 + 100 * I, price: 100, volume: 1 });
    const colours = e.render().main.flatMap((p) => (p.t === "rects" ? [p.fill] : p.t === "segments" || p.t === "hatch" ? [p.stroke] : []));
    assert.ok(colours.includes("green") && colours.includes("rgb(200 0 0)"));
    assert.ok(colours.every((c) => !/^(green|rgb\(200 0 0\))./.test(c)), "nothing appended to the colour strings");
  });
});
