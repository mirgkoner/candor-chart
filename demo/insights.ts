import { createChart, type Chart, type Drawdown, type OverlayContext, type Prim, type Theme } from "../src/index.js";

const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const percent = (v: number) => v === 0 ? "0.00%" : v > -0.005 ? "<0.01% drop" : "−" + Math.abs(v).toFixed(2) + "%";
const when = (t: number, date: boolean) => {
  const iso = new Date(t * 1000).toISOString();
  return (date ? iso.slice(5, 10) + " " : "") + iso.slice(11, 16);
};
const duration = (s: number) => {
  const m = Math.round(s / 60);
  if (m >= 1440) return `${Math.floor(m / 1440)}d ${Math.floor(m % 1440 / 60)}h`;
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h ${m % 60}m`;
};

// Map minute closes back onto the current candles. Both endpoints can sit in a single candle.
export function markDrawdown(ctx: OverlayContext, out: Prim[], d: Drawdown) {
  if (d.changePct === 0) return;
  const xAt = (time: number) => {
    const t = Math.floor(time / ctx.interval) * ctx.interval;
    for (let i = ctx.from; i <= ctx.to; i++) if (ctx.bars[i].time === t) return ctx.x(i);
    return NaN;
  };
  const x1 = xAt(d.peak.time), x2 = xAt(d.trough.time);
  const y1 = ctx.y(d.peak.close), y2 = ctx.y(d.trough.close);
  if (!Number.isFinite(x1 + x2)) return;
  const { accent, background, onAccent } = ctx.theme;
  out.push({ t: "clip", x: 0, y: ctx.priceTop, w: ctx.width, h: ctx.priceHeight });
  out.push({ t: "rect", x: x1 - 4, y: y1, w: x2 - x1 + 8, h: y2 - y1, fill: accent, fillAlpha: 0.09 });
  out.push({ t: "segments", stroke: accent, width: 1.5, dash: [4, 3], data: [x1, y1, x2, y2] });
  for (const [x, y, name, dy] of [[x1, y1, "Peak", -17], [x2, y2, "Trough", 17]] as const) {
    out.push({ t: "rect", x: x - 4, y: y - 4, w: 8, h: 8, radius: 4, fill: accent, stroke: background });
    if (y < ctx.priceTop || y > ctx.priceTop + ctx.priceHeight) continue;
    out.push({ t: "text", x: Math.min(ctx.width - 23, Math.max(23, x)), y: Math.max(ctx.priceTop + 10, Math.min(ctx.priceTop + ctx.priceHeight - 10, y + dy)),
      text: name, color: onAccent, bg: accent, pad: 3, size: 11, weight: 600, align: "center", baseline: "middle" });
  }
  out.push({ t: "unclip" });
}

/** A compressed underwater chart. Blank bins have no observations. The deepest bin is red. */
function profile(canvas: HTMLCanvasElement, d: Drawdown) {
  const ctx = canvas.getContext("2d")!;
  const style = getComputedStyle(canvas);
  const { width, height } = canvas;
  const step = width / d.profile.length;
  ctx.clearRect(0, 0, width, height);
  const ink = style.getPropertyValue("--accent");
  const low = style.getPropertyValue("--down");
  d.profile.forEach((v, i) => {
    if (v === null) return;
    ctx.fillStyle = v === d.changePct && v < 0 ? low : ink;
    const depth = d.changePct ? v / d.changePct : 0;
    ctx.globalAlpha = depth === 1 ? 1 : 0.38 + 0.48 * depth;
    ctx.fillRect(i * step, 0, Math.max(1, step - 2), 3 + depth * (height - 3));
  });
  ctx.globalAlpha = 1;
}

export function installInspector(chart: Chart, format: (price: number) => string) {
  const toggle = el<HTMLButtonElement>("locate");
  let marked = false;
  const overlay = {
    above(ctx: OverlayContext, out: Prim[]) {
      const d = chart.drawdown();
      el("window-duration").textContent = d ? duration(d.to - d.from + d.interval) : "";
      toggle.disabled = !d?.changePct;
      el("inspection").hidden = !d;
      if (!d) return;
      if (marked) markDrawdown(ctx, out, d);
      const date = Math.floor(d.from / 86400) !== Math.floor(d.to / 86400);
      el("depth").textContent = percent(d.changePct);
      el("descent").textContent = d.changePct ? "in " + duration(d.trough.time - d.peak.time) : "No decline";
      el("peak").textContent = d.changePct ? format(d.peak.close) : "—";
      el("trough").textContent = d.changePct ? format(d.trough.close) : "—";
      el("peak-time").textContent = d.changePct ? when(d.peak.time, date) : "";
      el("trough-time").textContent = d.changePct ? when(d.trough.time, date) : "";
      el("recovery").textContent = d.recovery ? duration(d.recovery.time - d.trough.time) : d.interrupted ? "Unknown" : d.changePct ? "Pending" : "—";
      el("recovery-time").textContent = d.recovery ? when(d.recovery.time, date) : "";
      el("window-start").textContent = when(d.from, date);
      el("window-end").textContent = when(d.to, date);
      el("coverage").textContent = d.missing ? `${d.missing}m missing · reset at gaps` : d.provisional ? `${d.provisional}m provisional` : "All confirmed";
      el("coverage").classList.toggle("warning", d.missing > 0);
      profile(el("underwater"), d);
    },
  };
  let remove = chart.addOverlay(overlay);
  toggle.addEventListener("click", () => {
    marked = !marked;
    toggle.setAttribute("aria-pressed", String(marked));
    el("locate-text").textContent = marked ? "Hide markers" : "Show on chart";
    remove();
    remove = chart.addOverlay(overlay);
  });
}

// Independent fixture for a live walkthrough. No connection, timers or mutations of the host chart.
export function installReplay(theme: () => Theme) {
  const dialog = el<HTMLDialogElement>("replay");
  const action = el<HTMLButtonElement>("repair");
  const closes = [96, 97, 96, 98, 99, 100, 102, 101, 100, 102, 103, 105, 106, 108, 110,
    108, 107, 106, 99, 104, 106, 105, 108, 109, 111, 110, 112, 113, 112, 114];
  const bars = closes.map((close, i) => {
    const open = closes[i - 1] ?? close;
    return { time: Date.UTC(2026, 11, 13, 12, i) / 1000, open, close, high: Math.max(open, close) + 0.6, low: Math.min(open, close) - 0.6, volume: 0 };
  });
  // The next minute opens at 103. No wick or open gives away the missing close.
  bars[19] = { ...bars[19], open: 103, low: 102.4 };
  const partial = bars.filter((_, i) => i !== 18);
  let sample: Chart | null = null;
  const resize = new ResizeObserver(() => sample?.fitContent());
  function step(repair: boolean) {
    if (!sample) return;
    if (repair) sample.mergeHistory([bars[18]]);
    else sample.setHistory(partial);
    sample.fitContent();
    const d = sample.drawdown()!;
    el("example-result").textContent = percent(d.changePct);
    el("example-status").textContent = repair
      ? "12:18 restored from history. The close at 99 reveals the full drop from 110. Price recovered at 12:24 UTC."
      : "12:18 is missing. Candor measures each side separately. The largest observed drop is from 110 to 106.";
    action.textContent = repair ? "Replay gap" : "Restore missing minute";
  }
  el("open-replay").addEventListener("click", () => {
    dialog.showModal();
    sample = createChart(el("example-chart"), { interval: 60, theme: theme() });
    resize.observe(el("example-chart"));
    sample.addOverlay({ above(ctx, out) {
      const d = sample?.drawdown();
      if (d) markDrawdown(ctx, out, d);
    } });
    step(false);
    action.focus();
  });
  action.addEventListener("click", () => step(!!sample?.gaps().length));
  dialog.addEventListener("close", () => {
    resize.disconnect();
    sample?.destroy();
    sample = null;
  });
}
