// Test harness: integrates the chart through its public API only, the way a host app would.
import { createChart, type Bar, type Chart, type Gap, type ThemeName, type UpdateResult } from "../src/index.js";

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
  fill($("total-row"), tp + tf ? tv : "not measured", tv, tp, tf, `${all.length} of 3 sections run`);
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

// ---------------------------------------------------------------- wiring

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
$("run-all").addEventListener("click", () =>
  guard(async () => {
    await runLifecycle();
    await runScript();
    await runFps();
  }),
);
if (new URLSearchParams(location.search).has("run")) $("run-all").click();
