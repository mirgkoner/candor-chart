// ChartEngine: layout, view anchoring under data changes, lifecycle and a golden display list.

import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { ChartEngine, DEFAULT_THEME } from "../src/core/engine.js";
import type { Prim, Scene } from "../src/core/scene.js";
import type { Gap } from "../src/core/types.js";
import { T0, makeBars, measureText } from "./helpers.js";

const I = 60;
const W = 800;
const H = 400;

function engine(nBars = 500) {
  const e = new ChartEngine({ interval: I, timeframes: [I, 5 * I, 60 * I], measureText });
  e.setSize(W, H);
  e.setHistory(makeBars(nBars, I, 1));
  e.render();
  return e;
}

/** Candle bodies are rects in the up or down colour at full or provisional opacity; volume bars are fainter. */
const BODY_FILLS = new Set([DEFAULT_THEME.up, DEFAULT_THEME.down]);
const BODY_ALPHAS = new Set([1, DEFAULT_THEME.provisionalAlpha]);

function candleBodies(scene: Scene): number[][] {
  const out: number[][] = [];
  for (const p of scene.main) {
    if (p.t !== "rects" || !BODY_FILLS.has(p.fill) || !BODY_ALPHAS.has(p.alpha ?? 1)) continue;
    for (let i = 0; i < p.data.length; i += 4) out.push([p.data[i], p.data[i + 1], p.data[i + 2], p.data[i + 3]]);
  }
  return out;
}

/** Fractional bar index at a given x, recovered from the engine's own x() mapping. */
function indexAtX(e: ChartEngine, x: number) {
  const ctx = e.context();
  const x0 = ctx.x(0);
  return (x - x0) / (ctx.x(1) - x0);
}

function timeAtCentre(e: ChartEngine) {
  const ctx = e.context();
  const i = Math.round(indexAtX(e, ctx.width / 2));
  return ctx.bars[Math.max(0, Math.min(ctx.bars.length - 1, i))].time;
}

/** Drag the plot to the right, which scrolls back in time. */
function panToPast(e: ChartEngine, px: number) {
  e.pointerDown(100, 150);
  e.pointerMove(100 + px, 150, 1);
  e.pointerUp();
  e.render();
}

const xOfTime = (e: ChartEngine, time: number) => {
  const ctx = e.context();
  const i = ctx.bars.findIndex((b) => b.time === time);
  assert.ok(i >= 0, `bar ${time} not found`);
  return ctx.x(i);
};

describe("ChartEngine layout", () => {
  test("candle rects only cover the visible bars", () => {
    const e = engine(500);
    const scene = e.render();
    const ctx = e.context();
    const bodies = candleBodies(scene);
    const visible = ctx.to - ctx.from + 1;
    assert.ok(visible > 10 && visible < 500, `visible ${visible}`);
    assert.equal(bodies.length, visible);
    for (const [x, , w] of bodies) assert.ok(x + w >= -ctx.spacing && x <= ctx.width + ctx.spacing, `rect at ${x} outside plot`);
  });

  test("render() without a size draws nothing", () => {
    const e = new ChartEngine({ interval: I, measureText });
    e.setHistory(makeBars(10, I));
    assert.deepEqual(e.render(), { main: [], overlay: [] });
  });
});

describe("ChartEngine view anchoring", () => {
  test("Fit twice then Live restores both the zoom and the drawdown window", () => {
    const e = engine(1500);
    e.key("+", false);
    const start = e.describe().visible!;
    const risk = e.drawdown();
    e.fitContent();
    e.fitContent();
    assert.equal(e.describe().viewMode, "fit");
    assert.ok(e.describe().visible!.bars > start.bars);
    assert.equal(e.drawdown()!.from, e.describe().visible!.from);
    e.scrollToLive();
    assert.equal(e.describe().viewMode, "live");
    assert.deepEqual(e.describe().visible, start);
    assert.deepEqual(e.drawdown(), risk);
  });

  test("Home, resize, pan and End preserve the pre-fit zoom and show the latest tick", () => {
    const e = engine(1500);
    const spacing = e.context().spacing;
    e.key("Home", false);
    e.setSize(375, 450);
    panToPast(e, 80);
    assert.equal(e.describe().viewMode, "custom");
    const time = e.bars().at(-1)!.time + I;
    e.pushTick({ time, price: 101 });
    e.key("End", false);
    assert.equal(e.context().spacing, spacing);
    assert.equal(e.describe().visible?.to, time);
    assert.equal(e.describe().newBarsWhileAway, 0);
  });

  test("Fit only fits loaded data and does not carry its scale to another symbol or interval", () => {
    const e = engine(1500);
    const spacing = e.context().spacing;
    let requests = 0;
    e.on("needHistory", () => requests++);
    e.setTimeframe(300);
    e.fitContent();
    assert.equal(requests, 0);
    e.setTimeframe(60);
    assert.equal(e.context().spacing, spacing);
    e.fitContent();
    e.setHistory(makeBars(300, I));
    assert.equal(e.describe().viewMode, "live");
    assert.equal(e.context().spacing, spacing);
  });

  test("looking at the past: ticks that open new bars do not move the view", () => {
    const e = engine(500);
    panToPast(e, 400);
    const before = e.context();
    // ctx.bars is the engine's live array (updated in place), so copy what we compare later.
    const nBefore = before.bars.length;
    const firstTime = before.bars[before.from].time;
    const probe = before.bars[before.from + 5].time;
    const probeX = xOfTime(e, probe);
    let t = before.bars[before.bars.length - 1].time + I + 1;
    for (let k = 0; k < 20; k++, t += I) assert.equal(e.pushTick({ time: t, price: 100 }).kind, "appended");
    e.render();
    const after = e.context();
    assert.equal(after.bars.length, nBefore + 20);
    assert.equal(after.bars[after.from].time, firstTime);
    assert.equal(xOfTime(e, probe), probeX);
  });

  test(
    "following live: a new bar scrolls the view by one bar",
    {},
    () => {
    const e = engine(500);
    const before = e.context();
    const last = before.bars[before.bars.length - 1];
    const lastX = before.x(before.bars.length - 1);
    e.pushTick({ time: last.time + I + 1, price: 100 });
    e.render();
    const after = e.context();
    assert.equal(after.x(after.bars.length - 1), lastX, "newest bar stays where the newest bar was");
    assert.equal(xOfTime(e, last.time), lastX - after.spacing);
  },
  );

  test("mergeHistory with older bars does not move what is on screen (looking at the past)", () => {
    const e = engine(500);
    panToPast(e, 300);
    const before = e.context();
    const probe = before.bars[Math.floor((before.from + before.to) / 2)].time;
    const probeX = xOfTime(e, probe);
    const firstTime = before.bars[before.from].time;
    assert.equal(e.mergeHistory(makeBars(200, I, 7, T0 - 200 * I)), 200);
    e.render();
    const after = e.context();
    assert.equal(after.bars.length, 700);
    close(xOfTime(e, probe), probeX);
    assert.equal(after.bars[after.from].time, firstTime);
  });

  test("mergeHistory with older bars keeps a live view on the newest bar", () => {
    const e = engine(500);
    const before = e.context();
    const lastX = before.x(before.bars.length - 1);
    e.mergeHistory(makeBars(200, I, 7, T0 - 200 * I));
    e.render();
    const after = e.context();
    assert.equal(after.x(after.bars.length - 1), lastX);
  });

  test("setTimeframe keeps roughly the same time at the centre", () => {
    const e = engine(6000);
    panToPast(e, 3000); // far enough back that the newest bar is off screen at 5m too
    const t1 = timeAtCentre(e);
    e.setTimeframe(300);
    e.render();
    const t5 = timeAtCentre(e);
    assert.ok(Math.abs(t5 - t1) <= 2 * 300, `1m -> 5m: centre moved from ${t1} to ${t5}`);
    e.setTimeframe(60);
    e.render();
    const back = timeAtCentre(e);
    assert.ok(Math.abs(back - t1) <= 2 * 300, `5m -> 1m: centre moved from ${t1} to ${back}`);
  });

  test("setTimeframe while following live stays live", () => {
    const e = engine(2000);
    e.setTimeframe(300);
    e.render();
    const ctx = e.context();
    assert.equal(ctx.to, ctx.bars.length - 1);
    assert.throws(() => e.setTimeframe(120), /not one of/);
  });
});

describe("ChartEngine events and lifecycle", () => {
  test("gap event on a jump", () => {
    const e = engine(50);
    const gaps: Gap[] = [];
    e.on("gap", (g) => gaps.push(g));
    const last = e.context().bars.at(-1)!.time;
    e.pushTick({ time: last + 4 * I + 1, price: 100 });
    assert.deepEqual(gaps, [{ from: last + I, to: last + 3 * I, bars: 3 }]);
    assert.deepEqual(e.gaps(), gaps);
  });

  test("destroy() leaves no listeners and rejects further data", () => {
    const e = engine(50);
    const off = e.on("update", () => {});
    e.on("crosshair", () => {});
    e.on("gap", () => {});
    e.on("needHistory", () => {});
    assert.equal(e.listenerCount(), 4);
    off();
    assert.equal(e.listenerCount(), 3);
    e.destroy();
    assert.equal(e.listenerCount(), 0);
    const r = e.pushTick({ time: T0 + 1e6, price: 1 });
    assert.equal(r.kind, "rejected");
  });
});

// ---------------------------------------------------------------- golden display list

/**
 * GOLDEN CONTRACT. test/golden/scene.json is the display list the core produces for a fixed input
 * (300 history bars, a few live ticks including a gap and provisional bars, a hovered pointer, 800x400,
 * text measured as `text.length * size * 0.6`). It is the reference for the Flutter port: a Dart
 * engine fed the same input must produce the same prims, in the same order, with numbers equal after
 * rounding to 4 decimals. Any change to it is a visible rendering change and must be deliberate:
 * delete the file (or run with UPDATE_GOLDEN=1) to regenerate it, and review the diff.
 */
const GOLDEN = fileURLToPath(new URL("./golden/scene.json", import.meta.url));

function goldenScene(): Scene {
  const e = new ChartEngine({ interval: I, timeframes: [I, 5 * I], measureText });
  e.setSize(W, H);
  e.setHistory(makeBars(300, I, 1));
  const last = makeBars(300, I, 1)[299];
  e.pushTick({ time: last.time + 10, price: last.close + 0.5, volume: 10, seq: 1 });
  e.pushTick({ time: last.time + I + 5, price: last.close + 1, volume: 20, seq: 2 });
  e.pushTick({ time: last.time + 4 * I + 5, price: last.close - 1, volume: 5, seq: 3 }); // 2-bar gap
  // Pin the view explicitly so the golden does not depend on how keepAnchor scrolls while live.
  e.scrollToLive();
  e.pointerMove(400, 200, 0);
  return e.render();
}

const round = (n: number) => Math.round(n * 1e4) / 1e4 + 0; // + 0 turns -0 into 0
function normalize(scene: Scene): unknown {
  return JSON.parse(JSON.stringify(scene, (_k, v) => (typeof v === "number" ? round(v) : ArrayBuffer.isView(v) ? Array.from(v as Float32Array).map(round) : v)));
}
function serialize(scene: unknown): string {
  const s = scene as { main: Prim[]; overlay: Prim[] };
  const list = (ps: Prim[]) => "[\n" + ps.map((p) => "    " + JSON.stringify(p)).join(",\n") + "\n  ]";
  return `{\n  "main": ${list(s.main)},\n  "overlay": ${list(s.overlay)}\n}\n`;
}

describe("ChartEngine history paging, volume pane and visible gaps", () => {
  function bare(nBars: number, tfs = [I, 60 * I]) {
    const e = new ChartEngine({ interval: I, timeframes: tfs, measureText });
    const asked: number[] = [];
    e.on("needHistory", (r) => asked.push(r.before));
    return { e, asked };
  }

  test("needHistory fires when a coarser timeframe brings the oldest bar on screen, once per oldest bar", () => {
    const { e, asked } = bare(2000);
    e.setSize(W, H);
    e.setHistory(makeBars(2000, I, 1));
    assert.deepEqual(asked, [], "2000 one-minute bars fill the plot: nothing to ask for");

    e.setTimeframe(60 * I); // 34 hourly bars: the left edge of the data is now visible
    assert.deepEqual(asked, [T0]);
    e.setTimeframe(I);
    e.setTimeframe(60 * I);
    e.render();
    assert.deepEqual(asked, [T0], "the same oldest bar is not requested twice");

    e.mergeHistory(makeBars(600, I, 2, T0 - 600 * I));
    assert.deepEqual(asked, [T0, T0 - 600 * I], "after older bars arrive and the edge is still visible, ask again");
  });

  test("needHistory fires for a short first page, and only once the chart has a size", () => {
    const { e, asked } = bare(30);
    e.setHistory(makeBars(30, I, 1));
    assert.deepEqual(asked, [], "no size yet: nothing is on screen");
    e.setSize(W, H);
    assert.deepEqual(asked, [T0]);
  });

  test("the volume pane takes space only when the data has volume", () => {
    const withVolume = makeBars(200, I, 1);
    const without = withVolume.map((b) => ({ ...b, volume: 0 }));
    const a = new ChartEngine({ interval: I, measureText });
    const b = new ChartEngine({ interval: I, measureText });
    a.setSize(W, H);
    b.setSize(W, H);
    a.setHistory(withVolume);
    b.setHistory(without);
    assert.ok(b.context().priceHeight > a.context().priceHeight + 30, "no volume: the price pane gets the space");
    // The first tick with volume turns the pane on; it stays on while scrolling.
    b.pushTick({ time: T0 + 200 * I, price: 100, volume: 5 });
    assert.equal(b.context().priceHeight, a.context().priceHeight);
  });

  test("describe() reports only the gaps inside the visible window", () => {
    const bars = makeBars(5000, I, 1);
    bars.splice(100, 3); // a gap far to the left of the live view
    const e = new ChartEngine({ interval: I, measureText });
    e.setSize(W, H);
    e.setHistory(bars);
    assert.equal(e.gaps().length, 1, "the full list still has it");
    assert.deepEqual(e.describe().visible?.gaps, [], "but it is not in view");
  });
});

describe("ChartEngine overlays", () => {
  test("an overlay draws inside the plot clip from the visible bars, and its remover takes it out", () => {
    const e = engine(300);
    // A 20-bar moving average of the close: the kind of thing a host adds without touching the core.
    const remove = e.addOverlay({
      above(ctx, out) {
        const pts: number[] = [];
        for (let i = Math.max(19, ctx.from); i <= ctx.to; i++) {
          let sum = 0;
          for (let k = i - 19; k <= i; k++) sum += ctx.bars[k].close;
          pts.push(ctx.x(i), ctx.y(sum / 20));
        }
        out.push({ t: "polyline", stroke: "#123456", width: 1.5, data: pts });
      },
    });
    const main = e.render().main;
    const at = main.findIndex((p) => p.t === "polyline" && p.stroke === "#123456");
    assert.ok(at > main.findIndex((p) => p.t === "clip") && at < main.findIndex((p) => p.t === "unclip"), "drawn inside the clip");
    const line = main[at] as Extract<Prim, { t: "polyline" }>;
    const { from, to } = e.context();
    assert.equal(line.data.length / 2, to - Math.max(19, from) + 1, "one point per visible bar, none for offscreen bars");

    remove();
    assert.ok(e.needsRender().main, "removing an overlay asks for a repaint");
    assert.ok(!e.render().main.some((p) => p.t === "polyline" && p.stroke === "#123456"));
  });
});

describe("ChartEngine render determinism", () => {
  test("same state gives the same display list", () => {
    const a = normalize(goldenScene());
    const b = normalize(goldenScene());
    assert.deepEqual(a, b);
    const e = engine(300);
    assert.equal(JSON.stringify(normalize(e.render())), JSON.stringify(normalize(e.render())));
  });

  test("display list matches the golden (contract for the Flutter port)", () => {
    const scene = normalize(goldenScene());
    if (!existsSync(GOLDEN) || process.env.UPDATE_GOLDEN) {
      mkdirSync(dirname(GOLDEN), { recursive: true });
      writeFileSync(GOLDEN, serialize(scene));
    }
    assert.deepEqual(scene, JSON.parse(readFileSync(GOLDEN, "utf8")));
  });
});

function close(a: number, b: number, eps = 1e-6) {
  assert.ok(Math.abs(a - b) <= eps, `${a} != ${b}`);
}
