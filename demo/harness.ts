// Test harness: integrates the chart through its public API only, the way a host app would.
import { createChart, type Bar, type Chart, type CrosshairInfo, type Gap, type ThemeName, type UpdateResult } from "../src/index.js";

/** Resolved by the inline script in harness.html (?theme= or the system preference). */
const theme: ThemeName = document.documentElement.dataset.theme === "ink" ? "ink" : "paper";

const $ = (id: string) => document.getElementById(id)!;
/** Next frame, or 100 ms if the browser is not painting (background tab). Cleans up whichever loses. */
const frame = () =>
  new Promise<number>((resolve) => {
    const id = requestAnimationFrame((t) => {
      clearTimeout(to);
      resolve(t);
    });
    const to = setTimeout(() => {
      cancelAnimationFrame(id);
      resolve(performance.now());
    }, 100);
  });

type Row = { name: string; input?: string; expected: string; actual: string; status: "PASS" | "FAIL" | "INFO" };

function table(id: string, rows: Row[], withInput = false) {
  const t = $(id) as HTMLTableElement;
  t.replaceChildren();
  const head = t.insertRow();
  for (const h of ["#", "Check", ...(withInput ? ["Input"] : []), "Expected", "Actual", ""]) head.append(Object.assign(document.createElement("th"), { textContent: h }));
  rows.forEach((r, i) => {
    const tr = t.insertRow();
    const cells = [String(i + 1), r.name, ...(withInput ? [r.input ?? ""] : []), r.expected, r.actual, r.status];
    cells.forEach((c, j) => {
      const td = tr.insertCell();
      td.textContent = c;
      if (j >= cells.length - 3) td.className = j === cells.length - 1 ? r.status : "mono";
    });
  });
}

function summary(id: string, rows: Row[], extra = "") {
  const pass = rows.filter((r) => r.status === "PASS").length;
  const fail = rows.filter((r) => r.status === "FAIL").length;
  const verdict = fail ? "FAIL" : pass ? "PASS" : "INFO";
  const word = pass + fail ? verdict : "not measured";
  const span = Object.assign(document.createElement("span"), { className: verdict, textContent: word });
  $(id).replaceChildren(span, ` · ${pass} passed, ${fail} failed ${extra}`);
  // Totals table at the top of the report.
  const note = extra.replace(/^· /, "");
  const fill = (tr: Element, w: string, cls: string, p: number, f: number, n: string) => {
    const [res, passed, failed, last] = [...tr.querySelectorAll("td")];
    res.textContent = w;
    res.className = cls;
    passed.textContent = String(p);
    failed.textContent = String(f);
    failed.className = f ? "num FAIL" : "num";
    last.textContent = n;
  };
  const row = document.querySelector(`#totals tr[data-sum="${id}"]`);
  if (!row) return;
  fill(row, word, verdict, pass, fail, note);
  totals.set(id, { pass, fail });
  const all = [...totals.values()];
  const tp = all.reduce((a, r) => a + r.pass, 0);
  const tf = all.reduce((a, r) => a + r.fail, 0);
  const tv = tf ? "FAIL" : tp ? "PASS" : "INFO";
  fill($("total-row"), tp + tf ? tv : "not measured", tv, tp, tf, `${all.filter((r) => r.pass + r.fail).length} of ${document.querySelectorAll("#totals tbody tr").length} sections measured`);
}
const totals = new Map<string, { pass: number; fail: number }>();

const check = (name: string, expected: string | number, actual: string | number, input?: string): Row => ({
  name,
  input,
  expected: String(expected),
  actual: String(actual),
  status: String(expected) === String(actual) ? "PASS" : "FAIL",
});
const info = (name: string, actual: string | number): Row => ({ name, expected: "", actual: String(actual), status: "INFO" });
/** A check whose verdict is a condition rather than string equality; both sides are still printed. */
const verify = (name: string, expected: string, actual: string | number, ok: boolean, input?: string): Row => ({
  name,
  input,
  expected,
  actual: String(actual),
  status: ok ? "PASS" : "FAIL",
});

/** Deterministic 1-minute bars ending just before `end`. */
function makeBars(n: number, end: number, start = 100): Bar[] {
  const out: Bar[] = [];
  let p = start;
  for (let i = n; i > 0; i--) {
    const o = p;
    const c = o * (1 + Math.sin(i * 1.7) * 0.002);
    out.push({ time: end - i * 60, open: o, high: Math.max(o, c) * 1.001, low: Math.min(o, c) * 0.999, close: c, volume: 10 + (i % 7) });
    p = c;
  }
  return out;
}

// ---------------------------------------------------------------- independent audit

/**
 * Wraps the browser APIs a chart could leak through and counts what is still live at the end.
 * Only resources created while the audit is running are counted.
 */
function startAudit() {
  const listeners = new Map<string, { target: EventTarget }>();
  const ids = new WeakMap<object, number>();
  let nextId = 1;
  const idOf = (o: object) => ids.get(o) ?? (ids.set(o, nextId++), nextId - 1);
  const keyOf = (t: EventTarget, type: string, l: unknown, o?: boolean | AddEventListenerOptions) =>
    `${idOf(t)}|${type}|${l && typeof l === "object" ? idOf(l) : typeof l === "function" ? idOf(l) : "null"}|${typeof o === "boolean" ? o : !!o?.capture}`;
  const proto = EventTarget.prototype;
  const add = proto.addEventListener;
  const remove = proto.removeEventListener;
  proto.addEventListener = function (this: EventTarget, type: string, l: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
    if (l) {
      const k = keyOf(this, type, l, o);
      listeners.set(k, { target: this });
      if (typeof o === "object" && o.signal) add.call(o.signal, "abort", () => listeners.delete(k), { once: true });
    }
    return add.call(this, type, l, o);
  };
  proto.removeEventListener = function (this: EventTarget, type: string, l: EventListenerOrEventListenerObject | null, o?: boolean | EventListenerOptions) {
    if (l) listeners.delete(keyOf(this, type, l, o));
    return remove.call(this, type, l, o);
  };

  const rafs = new Set<number>();
  const raf = window.requestAnimationFrame;
  const caf = window.cancelAnimationFrame;
  window.requestAnimationFrame = (cb) => {
    const id = raf.call(window, (t) => {
      rafs.delete(id);
      cb(t);
    });
    rafs.add(id);
    return id;
  };
  window.cancelAnimationFrame = (id) => {
    rafs.delete(id);
    caf.call(window, id);
  };

  /** Live timers with the call site that created them, to point at a leak. */
  const timers = new Map<number, string>();
  const origin = () => (new Error().stack ?? "").split("\n").slice(3, 4).join("").trim();
  // DOM timer signatures (the project also loads Node typings, which differ).
  type AnyFn = (...a: any[]) => any;
  const st = window.setTimeout as unknown as AnyFn;
  const ct = window.clearTimeout as unknown as AnyFn;
  const si = window.setInterval as unknown as AnyFn;
  const ci = window.clearInterval as unknown as AnyFn;
  (window as any).setTimeout = (cb: unknown, ms?: number, ...a: unknown[]) => {
    const id: number = st.call(window, (...args: unknown[]) => {
      timers.delete(id);
      if (typeof cb === "function") cb(...args);
    }, ms, ...a);
    timers.set(id, origin());
    return id;
  };
  (window as any).clearTimeout = (id?: number) => {
    if (id != null) timers.delete(id);
    ct.call(window, id);
  };
  (window as any).setInterval = (cb: unknown, ms?: number, ...a: unknown[]) => {
    const id: number = si.call(window, cb, ms, ...a);
    timers.set(id, origin());
    return id;
  };
  (window as any).clearInterval = (id?: number) => {
    if (id != null) timers.delete(id);
    ci.call(window, id);
  };

  const RO = window.ResizeObserver;
  const observing = new Map<ResizeObserver, Set<Element>>();
  window.ResizeObserver = class extends RO {
    constructor(cb: ResizeObserverCallback) {
      super(cb);
      observing.set(this, new Set());
    }
    observe(t: Element, o?: ResizeObserverOptions) {
      observing.get(this)?.add(t);
      super.observe(t, o);
    }
    unobserve(t: Element) {
      observing.get(this)?.delete(t);
      super.unobserve(t);
    }
    disconnect() {
      observing.get(this)?.clear();
      super.disconnect();
    }
  };

  return {
    counts() {
      const onGlobal = [...listeners.values()].filter((l) => l.target === window || l.target === document).length;
      return { listeners: listeners.size, onGlobal, rafs: rafs.size, timers: timers.size, timerOrigins: [...timers.values()], observers: [...observing.values()].filter((s) => s.size > 0).length };
    },
    stop() {
      proto.addEventListener = add;
      proto.removeEventListener = remove;
      window.requestAnimationFrame = raf;
      window.cancelAnimationFrame = caf;
      Object.assign(window, { setTimeout: st, clearTimeout: ct, setInterval: si, clearInterval: ci, ResizeObserver: RO });
    },
  };
}

// ---------------------------------------------------------------- 1. lifecycle

async function runLifecycle() {
  const N = 50;
  const sandbox = $("sandbox");
  sandbox.replaceChildren();
  const heap0 = (performance as any).memory?.usedJSHeapSize as number | undefined;
  const audit = startAudit();
  const sum = { listeners: 0, frames: 0, timers: 0, dom: 0, report: 0 };
  let aliveListeners = 0;
  let secondDestroyOk = true;
  let afterDestroy: UpdateResult | null = null;
  let leaks: ReturnType<ReturnType<typeof startAudit>["counts"]>;
  const t0 = performance.now();
  try {
    for (let i = 0; i < N; i++) {
      const div = document.createElement("div");
      sandbox.append(div);
      const c = createChart(div, { interval: 60, timeframes: [60, 300], theme });
      const bars = makeBars(500, 1_700_000_040, 100 + i);
      c.setHistory(bars);
      for (let k = 0; k < 20; k++) c.pushTick({ time: 1_700_000_040 + k * 2, price: 100 + i + k * 0.01, seq: k + 1 });
      c.setTimeframe(300);
      c.resize(160, 70);
      await frame();
      aliveListeners += c.debug.activeListeners();
      const rep = c.destroy();
      sum.report += Object.values(rep).reduce((a, b) => a + b, 0);
      sum.listeners += c.debug.activeListeners();
      sum.frames += c.debug.pendingFrames();
      sum.timers += c.debug.timers();
      sum.dom += div.childElementCount;
      try {
        c.destroy();
      } catch {
        secondDestroyOk = false;
      }
      if (i === N - 1) afterDestroy = c.pushTick({ time: 1_700_000_100, price: 1, seq: 999 });
      div.remove();
    }
    await frame();
    await frame();
  } finally {
    leaks = audit.counts();
    audit.stop();
  }
  const ms = performance.now() - t0;
  const heap1 = (performance as any).memory?.usedJSHeapSize as number | undefined;
  const rows: Row[] = [
    check("debug.activeListeners() after destroy (sum of 50)", 0, sum.listeners),
    check("debug.pendingFrames() after destroy", 0, sum.frames),
    check("debug.timers() after destroy", 0, sum.timers),
    check("destroy() resource report, all fields summed", 0, sum.report),
    check("DOM nodes left in the container", 0, sum.dom),
    check("destroy() twice does not throw", "ok", secondDestroyOk ? "ok" : "threw"),
    check("pushTick after destroy is rejected, not thrown", "rejected", afterDestroy ? (afterDestroy as UpdateResult).kind : "none"),
    check("Audit: event listeners still attached", 0, leaks.listeners),
    check("Audit: listeners on window or document", 0, leaks.onGlobal),
    check("Audit: animation frames pending", 0, leaks.rafs),
    { ...check("Audit: timers and intervals pending", 0, leaks.timers), ...(leaks.timers ? { actual: `${leaks.timers} (${leaks.timerOrigins.join("; ")})` } : {}) },
    check("Audit: ResizeObservers still observing", 0, leaks.observers),
    info("Listeners per live chart (avg)", (aliveListeners / N).toFixed(1)),
    info("Time per create, render, destroy", `${(ms / N).toFixed(1)} ms`),
    info("JS heap delta (Chrome only, GC-dependent)", heap0 != null && heap1 != null ? `${((heap1 - heap0) / 1048576).toFixed(2)} MB` : "n/a"),
  ];
  table("life-table", rows);
  summary("life-summary", rows, `· ${N} charts in ${Math.round(ms)} ms`);
}

// ---------------------------------------------------------------- 2. deterministic script

const fmt = (r: UpdateResult) =>
  r.kind === "rejected" ? `rejected:${r.reason}` : r.kind === "appended" ? `appended gap=${r.gapBars}` : r.kind;

let scriptChart: Chart | null = null;

async function runScript() {
  scriptChart?.destroy();
  const c = createChart($("script-chart"), { interval: 60, timeframes: [60, 300], theme });
  scriptChart = c;
  const T = 1_700_000_040; // aligned to the minute
  const gapEvents: Gap[] = [];
  c.on("gap", (g) => gapEvents.push(g));
  const rows: Row[] = [];
  const tick = (name: string, time: number, price: number, seq: number | undefined, expected: string) => {
    const r = c.pushTick({ time, price, seq });
    rows.push(check(name, expected, fmt(r), `tick t=T+${+(time - T).toFixed(2)} p=${price}${seq != null ? ` seq=${seq}` : ""}`));
  };
  const bar = (name: string, b: Bar, expected: string) => rows.push(check(name, expected, fmt(c.pushBar(b)), `bar t=T+${b.time - T} o${b.open} h${b.high} l${b.low} c${b.close}`));

  c.setHistory(makeBars(10, T));
  rows.push(check("setHistory: 10 bars, no gaps", "0 gaps", `${c.gaps().length} gaps`, "10 bars T-600 … T-60"));
  tick("First live tick opens a new bar", T + 1, 100, 1, "appended gap=0");
  tick("Tick in the same bar", T + 5, 101, 2, "updated");
  tick("Exact duplicate (same seq)", T + 5, 101, 2, "rejected:duplicate");
  tick("Out of order inside the bar (older time)", T + 3, 99, 3, "updated");
  tick("Next minute", T + 61, 102, 4, "appended gap=0");
  tick("Late tick for a closed, still provisional bar", T + 30, 98, 5, "revised");
  tick("Late tick for a bar that history made final", T - 110, 98, 50, "rejected:late");
  tick("Replayed seq with another price", T + 65, 103, 4, "rejected:duplicate");
  tick("Missing interval: jumps 2 bars", T + 242, 104, 6, "appended gap=2");
  rows.push(check("'gap' event fired for the hole", "1 event, 2 bars", `${gapEvents.length} event, ${gapEvents[0]?.bars ?? 0} bars`));
  rows.push(check("gaps() lists the hole", `T+120 … T+180`, c.gaps().map((g) => `T+${g.from - T} … T+${g.to - T}`).join(", ") || "none"));
  tick("Late tick inside the hole: provisional bar", T + 125, 103, 51, "inserted");
  rows.push(check("gaps() after the insert", `T+180 … T+180`, c.gaps().map((g) => `T+${g.from - T} … T+${g.to - T}`).join(", ") || "none"));
  tick("Invalid: NaN price", T + 243, Number.NaN, 7, "rejected:invalid");
  tick("Invalid: negative price", T + 244, -5, 8, "rejected:invalid");
  bar("Live bar for the newest minute", { time: T + 240, open: 104, high: 106, low: 103, close: 105, volume: 10 }, "replaced");
  bar("Live bar for an old minute", { time: T + 60, open: 1, high: 2, low: 1, close: 2, volume: 1 }, "rejected:late");
  bar("Inconsistent bar (high < low)", { time: T + 240, open: 104, high: 100, low: 103, close: 105, volume: 1 }, "rejected:invalid");
  const filled = c.mergeHistory([
    { time: T + 120, open: 102, high: 103, low: 101, close: 102.5, volume: 5 },
    { time: T + 180, open: 102.5, high: 104, low: 102, close: 103.5, volume: 5 },
  ]);
  rows.push(check("Backfill with mergeHistory closes the gap", "0 gaps", `${c.gaps().length} gaps`, `2 bars (replaces the provisional one), returned ${filled}`));
  tick("No seq: first copy", T + 250, 105.5, undefined, "updated");
  tick("No seq: same time and price again", T + 250, 105.5, undefined, "rejected:duplicate");

  // Burst: 200 ticks inside one minute.
  const kinds: Record<string, number> = {};
  for (let i = 0; i < 200; i++) {
    const k = fmt(c.pushTick({ time: T + 300 + i * 0.25, price: 105 + Math.sin(i) * 0.5, seq: 100 + i }));
    kinds[k] = (kinds[k] ?? 0) + 1;
  }
  rows.push(check("Burst of 200 ticks in one minute", "appended gap=0×1, updated×199", Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join(", "), "seq 100…299"));
  const replay: Record<string, number> = {};
  for (let i = 199; i >= 190; i--) {
    const k = fmt(c.pushTick({ time: T + 300 + i * 0.25, price: 105 + Math.sin(i) * 0.5, seq: 100 + i }));
    replay[k] = (replay[k] ?? 0) + 1;
  }
  rows.push(check("Replay of the last 10 burst ticks, reversed", "rejected:duplicate×10", Object.entries(replay).map(([k, n]) => `${k}×${n}`).join(", "), "seq 299…290"));

  c.setTimeframe(300);
  tick("Tick while showing 5m (data stays at 1m)", T + 351, 106, 400, "updated");
  rows.push(check("getTimeframe() after switch", 300, c.getTimeframe()));
  c.setTimeframe(60);
  const s = c.stats();
  rows.push(check("stats() duplicates / late / invalid / revised", "13 / 2 / 3 / 1", `${s.duplicates} / ${s.late} / ${s.invalid} / ${s.revised}`));
  const path = [110, 106, 99, 104, 111].map((close, i) => ({
    time: T + i * 60, open: close, high: close, low: close, close, volume: 0,
  }));
  c.setHistory(path.filter((_, i) => i !== 2), T + 180);
  const beforeRepair = c.drawdown();
  rows.push(check("Drawdown stops at a gap", "-3.64", beforeRepair?.changePct.toFixed(2) ?? "missing"));
  rows.push(check("Only the tail is provisional", 1, beforeRepair?.provisional ?? "missing"));
  c.mergeHistory([path[2]]);
  c.setTimeframe(300);
  const afterRepair = c.drawdown();
  rows.push(check("Backfill reveals the drop even at 5m", -10, afterRepair?.changePct ?? "missing"));
  rows.push(check("Recovery is a base close", T + 240, afterRepair?.recovery?.time ?? "missing"));
  c.setTimeframe(60);
  c.fitContent();
  table("script-table", rows, true);
  summary("script-summary", rows);
}

// ---------------------------------------------------------------- 3. throughput

let fpsChart: Chart | null = null;

async function runFps() {
  fpsChart?.destroy();
  const c = createChart($("fps-chart"), { interval: 60, timeframes: [60, 300], theme });
  fpsChart = c;
  const now = Math.floor(Date.now() / 1000 / 60) * 60;
  const hist = makeBars(2000, now, 50_000);
  c.setHistory(hist);
  let price = hist[hist.length - 1].close;
  let seq = 0;
  let pushMs = 0;
  const kinds: Record<string, number> = {};
  const frames: number[] = [];
  const DURATION = 5000;
  const pusher = setInterval(() => {
    price *= 1 + (Math.random() - 0.5) * 0.0006;
    const t0 = performance.now();
    const r = c.pushTick({ time: Date.now() / 1000, price, seq: ++seq, volume: Math.random() });
    pushMs += performance.now() - t0;
    kinds[r.kind] = (kinds[r.kind] ?? 0) + 1;
  }, 16);
  await new Promise<void>((done) => {
    let id = 0;
    const loop = (t: number) => {
      frames.push(t);
      id = requestAnimationFrame(loop);
    };
    id = requestAnimationFrame(loop);
    setTimeout(() => {
      cancelAnimationFrame(id);
      done();
    }, DURATION);
  });
  clearInterval(pusher);
  const dts = frames.slice(1).map((t, i) => t - frames[i]).sort((a, b) => a - b);
  const fps = (dts.length / (frames[frames.length - 1] - frames[0])) * 1000;
  const p = (q: number) => dts[Math.min(dts.length - 1, Math.floor(q * dts.length))] ?? 0;
  if (frames.length < 10) {
    const rows = [info("Frames painted", frames.length), info("Note", "the browser is not painting this tab (hidden or background); run it in a visible tab")];
    table("fps-table", rows);
    summary("fps-summary", rows);
    return;
  }
  const rows: Row[] = [
    { ...check("Average frame rate", "≥ 50 fps", `${fps.toFixed(1)} fps`), status: fps >= 50 ? "PASS" : "FAIL" },
    { ...check("95th percentile frame time", "≤ 25 ms", `${p(0.95).toFixed(1)} ms`), status: p(0.95) <= 25 ? "PASS" : "FAIL" },
    info("Worst frame", `${dts[dts.length - 1]?.toFixed(1) ?? 0} ms`),
    info("Frames over 33 ms", dts.filter((d) => d > 33).length),
    info("Ticks pushed", seq),
    info("Results", Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join(", ")),
    info("Average pushTick cost", `${((pushMs / seq) * 1000).toFixed(1)} µs`),
    info("Bars in the series", hist.length + (kinds.appended ?? 0)),
  ];
  table("fps-table", rows);
  summary("fps-summary", rows, document.hidden ? "· tab was hidden, browsers throttle frames" : "");
}

// ---------------------------------------------------------------- shared by sections 4 and 5

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
/** Poll until `cond` holds or `timeout` ms pass. Background tabs throttle timers, hence the slack. */
async function waitFor(cond: () => boolean, timeout: number): Promise<boolean> {
  const t0 = performance.now();
  while (!cond() && performance.now() - t0 < timeout) await sleep(25);
  return cond();
}

/** A fixed-size container appended to a stage element; the stage is emptied when the section ends. */
function stage(id: string, width: number, height: number): HTMLDivElement {
  const div = document.createElement("div");
  div.style.width = `${width}px`;
  div.style.height = `${height}px`;
  $(id).append(div);
  return div;
}

const MOUSE = 9001; // pointer ids no real device uses, so a real mouse over the page cannot interfere

/**
 * Synthetic input for one chart. Events go to the element the library put in the container
 * (`container.firstElementChild`), with client coordinates computed from its bounding box, the
 * way the browser would deliver them. Nothing inside the library is touched.
 */
function driver(container: HTMLElement) {
  const el = container.firstElementChild as HTMLElement;
  // Observe setPointerCapture: a synthetic pointer id is not an active pointer, so the browser
  // rejects it. The wrapper rethrows, so the library sees exactly what the browser did.
  const capture = { calls: 0, threw: 0, error: "" };
  const native = el.setPointerCapture;
  el.setPointerCapture = function (this: HTMLElement, id: number) {
    capture.calls++;
    try {
      native.call(this, id);
    } catch (e) {
      capture.threw++;
      capture.error = (e as Error).name;
      throw e;
    }
  };
  const at = (x: number, y: number) => {
    const r = el.getBoundingClientRect();
    return { clientX: r.left + x, clientY: r.top + y };
  };
  const base = { bubbles: true, cancelable: true, composed: true, view: window };
  const touching = new Set<number>();
  type Kind = "mouse" | "touch";
  const pointer = (type: string, id: number, kind: Kind, x: number, y: number, buttons: number) => {
    const isPrimary = kind === "mouse" || touching.size === 0 || [...touching][0] === id;
    if (kind === "touch" && type === "pointerdown") touching.add(id);
    if (kind === "touch" && type === "pointerup") touching.delete(id);
    return el.dispatchEvent(
      new PointerEvent(type, {
        ...base,
        ...at(x, y),
        pointerId: id,
        pointerType: kind,
        isPrimary,
        button: type === "pointermove" || type === "pointerleave" ? -1 : 0,
        buttons,
        pressure: buttons ? 0.5 : 0,
        width: kind === "touch" ? 24 : 1,
        height: kind === "touch" ? 24 : 1,
      }),
    );
  };
  const api = {
    capture,
    down: (id: number, kind: Kind, x: number, y: number) => pointer("pointerdown", id, kind, x, y, 1),
    move: (id: number, kind: Kind, x: number, y: number, buttons = 1) => pointer("pointermove", id, kind, x, y, buttons),
    up: (id: number, kind: Kind, x: number, y: number) => pointer("pointerup", id, kind, x, y, 0),
    leave: (x: number, y: number) => pointer("pointerleave", MOUSE, "mouse", x, y, 0),
    /** Press, move in `steps` equal moves, release. */
    drag(id: number, kind: Kind, x0: number, y0: number, x1: number, y1: number, steps = 10) {
      api.down(id, kind, x0, y0);
      for (let i = 1; i <= steps; i++) api.move(id, kind, x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps);
      api.up(id, kind, x1, y1);
    },
    /** Press and release on the same spot: a click (mouse) or a tap (touch). */
    click(id: number, kind: Kind, x: number, y: number) {
      api.down(id, kind, x, y);
      api.up(id, kind, x, y);
    },
    /** Returns true when the library called preventDefault(). */
    wheel: (x: number, y: number, deltaX: number, deltaY: number) => !el.dispatchEvent(new WheelEvent("wheel", { ...base, ...at(x, y), deltaX, deltaY, deltaMode: 0 })),
    key: (key: string) => el.dispatchEvent(new KeyboardEvent("keydown", { ...base, key })),
    dblclick: (x: number, y: number) => el.dispatchEvent(new MouseEvent("dblclick", { ...base, ...at(x, y), button: 0, detail: 2 })),
  };
  return api;
}

/** Bar times printed relative to T, in minutes. */
const relTo = (T: number) => (t: number) => {
  const m = (t - T) / 60;
  return m === 0 ? "T" : `T${m > 0 ? "+" : "-"}${+Math.abs(m).toFixed(1)}m`;
};

const aborted = (e: unknown): Row => ({ name: "Section aborted by an exception", expected: "no exception", actual: String((e as Error)?.message ?? e), status: "FAIL" });

// ---------------------------------------------------------------- 4. gestures

async function runGestures() {
  const rows: Row[] = [];
  $("gest-stage").replaceChildren();
  const charts: Chart[] = [];
  const uncaught: string[] = [];
  const onError = (e: ErrorEvent) => uncaught.push(e.message);
  window.addEventListener("error", onError);
  const T = 1_700_000_040; // aligned to the minute
  const rel = relTo(T);
  const opts = { interval: 60, timeframes: [60, 300], theme };
  const t0 = performance.now();
  try {
    const box = stage("gest-stage", 800, 400);
    const c = createChart(box, opts);
    charts.push(c);
    c.setHistory(makeBars(600, T));
    await frame();
    const d = driver(box);
    const xh: (CrosshairInfo | null)[] = [];
    c.on("crosshair", (i) => xh.push(i));
    const vis = () => {
      const v = c.describe().visible;
      if (!v) throw new Error("describe().visible is null: the chart has no size or no data");
      return v;
    };
    const live = () => c.describe().followingLive;
    const anchorText = () => {
      const a = c.getAnchor();
      return a === null ? "null" : rel(a);
    };

    // ---- mouse
    let a = vis();
    rows.push(verify("Chart starts following live", "followingLive=true", `followingLive=${live()}, ${a.bars} bars visible`, live(), "createChart in 800×400, setHistory(600 bars)"));
    const initialDrop = c.drawdown();
    c.fitContent();
    c.fitContent();
    rows.push(verify("Fit widens the measured range", "more visible bars", `${a.bars} → ${vis().bars}`, c.describe().viewMode === "fit" && vis().bars > a.bars));
    c.scrollToLive();
    rows.push(check("Live restores pre-fit zoom", a.bars, vis().bars));
    rows.push(check("Live restores the drawdown period", initialDrop?.from ?? "missing", c.drawdown()?.from ?? "missing"));
    d.key("Home");
    d.key("End");
    rows.push(check("Home and End restore the same view", a.from, vis().from));
    d.drag(MOUSE, "mouse", 300, 150, 500, 150);
    let b = vis();
    rows.push(verify("Mouse: drag to the right shows older bars", "followingLive=false, from earlier", `followingLive=${live()}, from ${rel(a.from)} → ${rel(b.from)}`, !live() && b.from < a.from, "pointerdown (300,150), 10 moves to (500,150), pointerup"));

    a = vis();
    const consumed = d.wheel(400, 150, 0, -300);
    b = vis();
    rows.push(verify("Wheel: negative deltaY zooms in", "fewer bars visible", `${a.bars} → ${b.bars} bars`, b.bars < a.bars, "wheel deltaY=-300 at (400,150)"));
    rows.push(check("Wheel: the event is consumed, the page does not scroll", "defaultPrevented", consumed ? "defaultPrevented" : "not prevented", "same event"));
    a = vis();
    d.wheel(400, 150, -160, 0);
    b = vis();
    rows.push(verify("Wheel: deltaX pans without zooming", "from moves, bar count within 1", `from ${rel(a.from)} → ${rel(b.from)}, ${a.bars} → ${b.bars} bars`, b.from !== a.from && Math.abs(b.bars - a.bars) <= 1, "wheel deltaX=-160"));

    // ---- keyboard
    a = vis();
    d.key("ArrowLeft");
    b = vis();
    rows.push(verify("Keyboard: ArrowLeft pans back", "from and to earlier", `from ${rel(a.from)} → ${rel(b.from)}, to ${rel(a.to)} → ${rel(b.to)}`, b.from < a.from && b.to < a.to, 'keydown "ArrowLeft"'));
    d.key("End");
    rows.push(check("Keyboard: End returns to live", "followingLive=true", `followingLive=${live()}`, 'keydown "End"'));
    a = vis();
    d.key("+");
    b = vis();
    rows.push(verify("Keyboard: plus zooms in", "fewer bars visible", `${a.bars} → ${b.bars} bars`, b.bars < a.bars, 'keydown "+"'));

    // ---- click, anchor, double click
    c.setAnchor(null);
    d.click(MOUSE, "mouse", 300, 150);
    rows.push(verify("Mouse: click on a candle sets the anchor", "getAnchor() is a bar time", `getAnchor() = ${anchorText()}`, c.getAnchor() !== null, "pointerdown + pointerup at (300,150)"));
    d.key("Escape");
    rows.push(check("Keyboard: Escape clears the anchor", "getAnchor() = null", `getAnchor() = ${anchorText()}`, 'keydown "Escape"'));
    d.drag(MOUSE, "mouse", 300, 150, 520, 150);
    const wasPast = !live();
    d.click(MOUSE, "mouse", 300, 150);
    d.click(MOUSE, "mouse", 300, 150);
    d.dblclick(300, 150);
    rows.push(verify("Mouse: double click with no anchor, in the past, returns to live", "followingLive=true", `before: followingLive=${!wasPast}; after: followingLive=${live()}`, wasPast && live(), "drag to the past, then click, click, dblclick at (300,150)"));
    rows.push(check("Mouse: that double click leaves no anchor behind", "getAnchor() = null", `getAnchor() = ${anchorText()}`, "same gesture"));

    // ---- touch
    d.key("End");
    c.setAnchor(null);
    a = vis();
    let mark = xh.length;
    d.drag(9101, "touch", 300, 150, 460, 150, 8);
    b = vis();
    const during = xh.slice(mark);
    rows.push(verify("Touch: one-finger drag pans", "followingLive=false, from earlier", `followingLive=${live()}, from ${rel(a.from)} → ${rel(b.from)}`, !live() && b.from < a.from, "touch pointerdown (300,150), 8 moves to (460,150), pointerup"));
    rows.push(verify("Touch: a panning finger shows no crosshair", "no 'crosshair' event with a bar", `${during.length} events, ${during.filter((i) => i?.bar).length} with a bar`, during.every((i) => !i?.bar), "same gesture"));

    const pinch = (from: number, to: number) => {
      const cx = 400;
      d.down(9102, "touch", cx - from / 2, 150);
      d.down(9103, "touch", cx + from / 2, 150);
      for (let i = 1; i <= 5; i++) {
        const w = from + ((to - from) * i) / 5;
        d.move(9102, "touch", cx - w / 2, 150);
        d.move(9103, "touch", cx + w / 2, 150);
      }
      d.up(9102, "touch", cx - to / 2, 150);
      d.up(9103, "touch", cx + to / 2, 150);
    };
    a = vis();
    pinch(200, 400);
    b = vis();
    rows.push(verify("Touch: two-finger spread zooms in", "fewer bars visible", `${a.bars} → ${b.bars} bars`, b.bars < a.bars, "two touch pointers, 200 px apart → 400 px apart"));
    a = vis();
    pinch(400, 200);
    b = vis();
    rows.push(verify("Touch: two-finger pinch zooms out", "more bars visible", `${a.bars} → ${b.bars} bars`, b.bars > a.bars, "two touch pointers, 400 px apart → 200 px apart"));

    c.setAnchor(null);
    mark = xh.length;
    d.click(9104, "touch", 260, 120);
    const parked = xh[xh.length - 1];
    rows.push(verify("Touch: short tap sets the anchor", "getAnchor() is a bar time", `getAnchor() = ${anchorText()}`, c.getAnchor() !== null, "touch pointerdown + pointerup at (260,120)"));
    rows.push(verify("Touch: the tap parks the crosshair on that candle", "'crosshair' event with the anchored bar", xh.length > mark && parked?.bar ? `bar ${rel(parked.bar.time)}` : "no event with a bar", xh.length > mark && parked?.bar?.time === c.getAnchor(), "same gesture"));

    const anchorBefore = anchorText();
    mark = xh.length;
    let barAt = 0;
    const off = c.on("crosshair", (i) => {
      if (i?.bar && !barAt) barAt = performance.now();
    });
    const downAt = performance.now();
    d.down(9105, "touch", 420, 180);
    const early = xh.slice(mark).some((i) => i?.bar);
    await waitFor(() => barAt > 0, 3000);
    off();
    const held = xh.length > mark ? xh[xh.length - 1] : null;
    d.up(9105, "touch", 420, 180);
    const lifted = xh[xh.length - 1];
    rows.push(verify("Touch: long press shows the crosshair", "no bar at touch down, a bar after the hold", `at touch down: ${early ? "bar" : "none"}; ${barAt ? `after ${Math.round(barAt - downAt)} ms: bar ${held?.bar ? rel(held.bar.time) : "?"}` : "after 3000 ms: none"}`, !early && barAt > 0 && !!held?.bar, "touch pointerdown at (420,180), held still (the library waits 350 ms)"));
    rows.push(check("Touch: lifting the finger hides it", "'crosshair' event with null", lifted === null && barAt > 0 ? "'crosshair' event with null" : `last event: ${lifted?.bar ? "bar" : lifted === null ? "null, but no bar before it" : "no bar"}`, "pointerup"));
    rows.push(check("Touch: a long press is not a tap", `getAnchor() = ${anchorBefore}`, `getAnchor() = ${anchorText()}`, "same gesture"));

    // ---- view kept across data and timeframe changes
    c.setAnchor(null);
    d.key("End");
    const centre1m = (v: { from: number; to: number }) => (v.from + v.to + 60) / 2;
    for (let i = 0; i < 300 && centre1m(vis()) > T - 300 * 60; i++) d.wheel(400, 150, -120, 0);
    const pastBefore = !live();
    a = vis();
    c.setTimeframe(300);
    b = vis();
    const ca = centre1m(a);
    const cb = (b.from + b.to + 300) / 2;
    rows.push(verify("Timeframe switch in the past keeps the centre time", "centre moves ≤ 300 s (one 5m bar), followingLive=false", `centre ${rel(ca)} → ${rel(cb)}: ${Math.abs(cb - ca)} s; followingLive=${live()}`, pastBefore && Math.abs(cb - ca) <= 300 && !live(), "pan to about T-300m, setTimeframe(300)"));
    c.setTimeframe(60);
    a = vis();
    const stillPast = !live();
    const merged = c.mergeHistory(makeBars(300, T - 600 * 60));
    b = vis();
    rows.push(verify("mergeHistory with older bars does not move the view", "from and to unchanged, 300 bars merged", `from ${rel(a.from)} → ${rel(b.from)}, to ${rel(a.to)} → ${rel(b.to)}, ${merged} merged`, stillPast && merged === 300 && a.from === b.from && a.to === b.to, "in the past at 1m, mergeHistory(300 bars before the oldest)"));

    // ---- resize
    d.key("End");
    box.style.width = "640px";
    box.style.height = "320px";
    await frame();
    await frame();
    const delivered = box.querySelector("canvas")?.style.width === "640px";
    if (delivered) rows.push(check("Resize: container shrinks while live (ResizeObserver)", "followingLive=true", `followingLive=${live()}`, "container 800×400 → 640×320, two frames"));
    else rows.push({ ...info("Resize: container shrinks while live (ResizeObserver)", "not measured: the browser did not deliver the observer callback (tab not painting)"), input: "container 800×400 → 640×320, two frames" });

    const box2 = stage("gest-stage", 800, 400);
    const r = createChart(box2, { ...opts, autoSize: false });
    charts.push(r);
    r.setHistory(makeBars(600, T));
    const before2 = r.describe();
    let resizeError = "";
    try {
      r.resize(520, 300);
    } catch (e) {
      resizeError = (e as Error).message;
    }
    const after2 = r.describe();
    rows.push(verify("Resize: resize() with autoSize:false keeps following live", "no throw, followingLive=true", resizeError ? `threw: ${resizeError}` : `no throw, followingLive=${after2.followingLive}, ${before2.visible?.bars ?? 0} → ${after2.visible?.bars ?? 0} bars`, !resizeError && before2.followingLive && after2.followingLive, "live at 800×400, resize(520, 300)"));
    try {
      r.resize(0, 0);
      r.resize(520, 300);
    } catch (e) {
      resizeError = (e as Error).message;
    }
    rows.push(verify("Resize: to 0×0 and back (hidden container)", "no throw, followingLive=true", resizeError ? `threw: ${resizeError}` : `no throw, followingLive=${r.describe().followingLive}`, !resizeError && r.describe().followingLive, "resize(0, 0), resize(520, 300)"));

    // ---- two charts driving each other's crosshair
    const pair = [stage("gest-stage", 396, 200), stage("gest-stage", 396, 200)];
    const [p, q] = pair.map((div) => {
      const ch = createChart(div, opts);
      charts.push(ch);
      ch.setHistory(makeBars(200, T));
      return ch;
    });
    let np = 0;
    let nq = 0;
    p.on("crosshair", (i) => (np++, q.setCrosshair(i?.time ?? null, i?.price)));
    q.on("crosshair", (i) => (nq++, p.setCrosshair(i?.time ?? null, i?.price)));
    const [dp, dq] = pair.map(driver);
    let linkError = "";
    const errorsBefore = uncaught.length;
    let onA = [0, 0];
    let onB = [0, 0];
    try {
      for (let i = 0; i < 20; i++) dp.move(MOUSE, "mouse", 60 + i * 10, 100, 0);
      dp.leave(260, 100);
      onA = [np, nq];
      for (let i = 0; i < 20; i++) dq.move(MOUSE, "mouse", 60 + i * 10, 100, 0);
      dq.leave(260, 100);
      onB = [np - onA[0], nq - onA[1]];
      p.setCrosshair(T - 600);
      q.setCrosshair(null);
    } catch (e) {
      linkError = (e as Error).message;
    }
    rows.push(verify("Linked crosshairs: hover on A", "A emits, B emits nothing", `A ${onA[0]} events, B ${onA[1]} events`, onA[0] > 0 && onA[1] === 0, "A.on('crosshair') → B.setCrosshair and back; 20 mouse moves and a leave over A"));
    rows.push(verify("Linked crosshairs: hover on B", "B emits, A emits nothing", `A ${onB[0]} events, B ${onB[1]} events`, onB[1] > 0 && onB[0] === 0, "20 mouse moves and a leave over B"));
    rows.push(check("Linked crosshairs: no loop, nothing thrown", "ok", linkError ? `threw: ${linkError}` : uncaught.length > errorsBefore ? `uncaught: ${uncaught[errorsBefore]}` : "ok", "both gestures, then setCrosshair(time) and setCrosshair(null) from the host"));

    rows.push({ ...info("setPointerCapture on synthetic pointers", `${d.capture.calls} calls, ${d.capture.threw} threw${d.capture.error ? ` (${d.capture.error})` : ""}; the library catches it and tracks the pointer itself`), input: "every pointerdown above" });
  } catch (e) {
    rows.push(aborted(e));
  } finally {
    window.removeEventListener("error", onError);
  }
  let left = 0;
  for (const ch of charts) left += Object.values(ch.destroy()).reduce((x, y) => x + y, 0);
  rows.push(check("Uncaught errors while events were dispatched", 0, uncaught.length ? `${uncaught.length} (${uncaught[0]})` : 0));
  rows.push(check(`destroy() resource report of the ${charts.length} charts, summed`, 0, left));
  $("gest-stage").replaceChildren();
  table("gest-table", rows, true);
  summary("gest-summary", rows, `· ${charts.length} charts, ${Math.round(performance.now() - t0)} ms`);
}

// ---------------------------------------------------------------- 5. data hygiene

async function runHygiene() {
  const rows: Row[] = [];
  $("hyg-stage").replaceChildren();
  const T = 1_700_000_040;
  let c: Chart | null = null;
  try {
    const globalsBefore = new Set(Object.getOwnPropertyNames(window));
    const box = stage("hyg-stage", 800, 400);
    c = createChart(box, { interval: 60, timeframes: [60, 300], theme });
    c.setHistory(makeBars(500, T));
    await frame();
    const added = Object.getOwnPropertyNames(window).filter((n) => !globalsBefore.has(n));
    rows.push(check("Properties added to window by a chart (ESM build)", "none", added.join(", ") || "none"));
    const small = JSON.stringify(c.describe());

    // One hover: what a host listening to 'crosshair' receives.
    const seen: (CrosshairInfo | null)[] = [];
    const off = c.on("crosshair", (i) => seen.push(i));
    driver(box).move(MOUSE, "mouse", 400, 150, 0);
    off();
    const payload = seen[seen.length - 1];
    const payloadJson = JSON.stringify(payload ?? null);
    const arrays = payload ? Object.values(payload).filter(Array.isArray).length : 0;
    rows.push(verify("'crosshair' event carries one bar, not the series", "bar is one object, 0 arrays, < 500 chars", payload?.bar ? `bar is ${Array.isArray(payload.bar) ? "an array" : "one object"} (${Object.keys(payload.bar).join(", ")}), ${arrays} arrays, ${payloadJson.length} chars` : "no bar in the event", !!payload?.bar && !Array.isArray(payload.bar) && arrays === 0 && payloadJson.length < 500));

    const bars = makeBars(50_000, T);
    let t0 = performance.now();
    c.setHistory(bars);
    const setMs = performance.now() - t0;
    const lastClose = bars[bars.length - 1].close;
    const kinds: Record<string, number> = {};
    t0 = performance.now();
    for (let i = 0; i < 200; i++) {
      const k = c.pushTick({ time: T + i * 0.25, price: lastClose * (1 + Math.sin(i) * 0.0005), seq: i + 1 }).kind;
      kinds[k] = (kinds[k] ?? 0) + 1;
    }
    const tickUs = ((performance.now() - t0) / 200) * 1000;
    await frame();
    // The status region is filled by the chart's one-second clock, which a hidden tab pauses.
    const status = box.querySelector('[role="status"]');
    if (!document.hidden) await waitFor(() => !!status?.textContent, 1500);

    const nodes = [...box.querySelectorAll("*")];
    const tag = (e: Element) => e.tagName.toLowerCase() + (e.getAttribute("role") ? `[role=${e.getAttribute("role")}]` : "");
    const root = box.firstElementChild;
    const shape = `${nodes.length} elements: ${root ? `${tag(root)} > ${[...root.children].map(tag).join(", ")}` : "none"}`;
    rows.push(check("Nodes in the container", "4 elements: div[role=application] > canvas, canvas, div[role=status]", box.childElementCount === 1 ? shape : `${box.childElementCount} children; ${shape}`));
    rows.push(check("canvas elements", 2, box.querySelectorAll("canvas").length));
    const dataAttrs = nodes.flatMap((e) => e.getAttributeNames().filter((n) => n.startsWith("data-")));
    rows.push(check("data-* attributes on any node", "none", dataAttrs.join(", ") || "none"));
    let outside = 0;
    const walker = document.createTreeWalker(box, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) if (!status?.contains(n)) outside += (n.textContent ?? "").length;
    const total = (box.textContent ?? "").length;
    rows.push(verify("Text in the container with 50,000 bars loaded", "< 1000 chars", `${total} chars`, total < 1000));
    rows.push(check("Text outside the role=status region", "0 chars", `${outside} chars`));
    const chartJson = JSON.stringify(c);
    rows.push(verify("JSON.stringify(chart) holds no bars", '< 200 chars, no "open"', `${chartJson.length} chars: ${chartJson.slice(0, 60)}`, chartJson.length < 200 && !chartJson.includes("open")));
    const d = c.describe();
    const large = JSON.stringify(d);
    rows.push(verify("JSON.stringify(describe()) with 500 bars", "< 3000 chars", `${small.length} chars`, small.length < 3000));
    rows.push(verify("JSON.stringify(describe()) with 50,000 bars", "< 3000 chars, within 500 of the above", `${large.length} chars`, large.length < 3000 && Math.abs(large.length - small.length) < 500));
    let longest = 0;
    const walk = (o: unknown) => {
      if (Array.isArray(o)) longest = Math.max(longest, o.length);
      if (o && typeof o === "object") Object.values(o).forEach(walk);
    };
    walk(d);
    const barKeys = ["open", "volume"].filter((k) => large.includes(`"${k}"`));
    rows.push(verify("describe() does not include the series", 'no "open" or "volume" key, no array over 10 items', `keys: ${barKeys.join(", ") || "none"}; longest array: ${longest}`, barKeys.length === 0 && longest <= 10));

    c.destroy();
    rows.push(check("Container after destroy()", "0 nodes", `${box.childNodes.length} nodes`));
    let after = "ok";
    let afterLen = 0;
    let afterGaps = 0;
    try {
      afterLen = JSON.stringify(c.describe()).length;
      afterGaps = c.gaps().length;
      c.stats();
    } catch (e) {
      after = `threw: ${(e as Error).message}`;
    }
    rows.push(check("describe(), gaps() and stats() after destroy() do not throw", "ok", after));
    rows.push(check("drawdown() releases the visible path on destroy", "null", String(c.drawdown())));
    rows.push(verify("What they return after destroy() stays small", "describe() < 3000 chars, 0 gaps", `describe() ${afterLen} chars, ${afterGaps} gaps`, after === "ok" && afterLen > 0 && afterLen < 3000 && afterGaps === 0));

    rows.push(info("role=status text (the describe() summary)", `${(status?.textContent ?? "").length} chars${status?.textContent ? "" : document.hidden ? " (not announced: tab hidden, clock paused)" : " (not announced yet)"}`));
    rows.push(info("setHistory with 50,000 bars", `${setMs.toFixed(1)} ms`));
    rows.push(info("pushTick after it (avg of 200)", `${tickUs.toFixed(1)} µs · ${Object.entries(kinds).map(([k, n]) => `${k}×${n}`).join(", ")}`));
  } catch (e) {
    rows.push(aborted(e));
  } finally {
    c?.destroy();
    $("hyg-stage").replaceChildren();
  }
  table("hyg-table", rows);
  summary("hyg-summary", rows, "· 500 and 50,000 bars");
}

// ---------------------------------------------------------------- wiring

const TITLE = document.title;
const buttons = [...document.querySelectorAll("button")];
async function guard(fn: () => Promise<void>) {
  buttons.forEach((b) => (b.disabled = true));
  try {
    await fn();
  } catch (e) {
    console.error(e);
    alert(`Harness error: ${(e as Error).message}`);
  } finally {
    buttons.forEach((b) => (b.disabled = false));
  }
}
$("run-life").addEventListener("click", () => guard(runLifecycle));
$("run-script").addEventListener("click", () => guard(runScript));
$("run-fps").addEventListener("click", () => guard(runFps));
$("run-gest").addEventListener("click", () => guard(runGestures));
$("run-hyg").addEventListener("click", () => guard(runHygiene));
$("run-all").addEventListener("click", () =>
  guard(async () => {
    // Machine-readable verdict: the title starts with "PASS n/n" or "FAIL n/m" (passed/checked).
    document.title = `RUNNING · ${TITLE}`;
    totals.clear();
    let crashed = false;
    try {
      await runLifecycle();
      await runScript();
      await runFps();
      await runGestures();
      await runHygiene();
    } catch (e) {
      crashed = true;
      throw e;
    } finally {
      const all = [...totals.values()];
      const pass = all.reduce((a, r) => a + r.pass, 0);
      const fail = all.reduce((a, r) => a + r.fail, 0);
      document.title = `${fail || crashed || !pass ? "FAIL" : "PASS"} ${pass}/${pass + fail}${crashed ? " (harness error)" : ""} · ${TITLE}`;
    }
  }),
);
if (new URLSearchParams(location.search).has("run")) $("run-all").click();
