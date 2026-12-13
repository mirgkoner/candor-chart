// The main layer: grid, gaps, volume, candles, axes and the status marks drawn over them.
// Pure functions. Each reads the frame's OverlayContext, plus the few pieces of engine state it
// is handed as arguments, and appends primitives to `out`. The engine decides the paint order.

import type { OverlayContext } from "./overlay.js";
import type { Prim } from "./scene.js";
import { LEGEND_H, TIME_AXIS_H } from "./layout.js";
import { decimalsFor, formatPrice, ticks } from "./pricescale.js";
import { intervalLabel, pickTimeStep, stepBucket, timeLabel } from "./timefmt.js";

/** Rectangle of something clickable, for hit-testing taps. */
export interface HitRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Price ticks of a frame, the decimals their labels need, and the axis width that fits them. */
export interface PriceAxis {
  values: number[];
  decimals: number;
  width: number;
}

/**
 * Picks the price ticks and measures their labels. Done before anything is drawn because the
 * widest label decides the axis width, and with it the width of the plot.
 */
export function layoutPriceAxis(ctx: OverlayContext): PriceAxis {
  const fs = ctx.theme.fontSize;
  const tk = ticks(ctx.range, Math.max(2, Math.floor(ctx.priceHeight / 48)));
  const decimals = Math.max(decimalsFor(tk.step), Math.min(ctx.decimals, 8));
  const labelW = Math.max(...tk.values.map((v) => ctx.measure(formatPrice(v, decimals), fs)), ctx.measure(formatPrice(ctx.range.max, ctx.decimals), fs));
  return { values: tk.values, decimals, width: Math.ceil(labelW + 18) };
}

/**
 * Where the last-price label sits on the axis: at the last close, held inside the plot when the
 * close is off screen. NaN without data.
 */
function lastPriceLabelY(ctx: OverlayContext): number {
  const last = ctx.bars[ctx.bars.length - 1];
  return last ? Math.max(11, Math.min(ctx.plotHeight - 11, ctx.y(last.close))) : NaN;
}

/**
 * Grid lines of both axes, as one batch under everything else. Returns the axis labels: they
 * are laid out here, with their grid lines, but painted later by drawAxes(), over the candles.
 */
export function drawGrid(ctx: OverlayContext, out: Prim[], axis: PriceAxis): Prim[] {
  const grid: number[] = [];
  const labels = [...priceGrid(ctx, axis, grid), ...timeGrid(ctx, grid)];
  out.push({ t: "segments", stroke: ctx.theme.grid, width: 1, data: grid });
  return labels;
}

/** One horizontal line and one label per price tick inside the price pane. */
function priceGrid(ctx: OverlayContext, axis: PriceAxis, grid: number[]): Prim[] {
  const { theme: th, width: w } = ctx;
  const fs = th.fontSize;
  const labels: Prim[] = [];
  // The last-price label and the countdown under it own their strip of the axis: a tick label
  // that would sit behind them is left out (its grid line stays).
  const lastY = lastPriceLabelY(ctx);
  for (const v of axis.values) {
    const y = Math.round(ctx.y(v));
    if (y < ctx.priceTop - 4 || y > ctx.priceTop + ctx.priceHeight + 4) continue;
    grid.push(0, y, w, y);
    if (y > lastY - fs - 6 && y < lastY + 2 * fs + 12) continue;
    labels.push({ t: "text", x: w + 8, y, text: formatPrice(v, axis.decimals), color: th.textMuted, size: fs, align: "left", baseline: "middle" });
  }
  return labels;
}

/**
 * One vertical line and one label where a bar starts a new time step (hour, day, month...).
 * The step follows the zoom; labels too close to the previous one or to the edges are skipped.
 */
function timeGrid(ctx: OverlayContext, grid: number[]): Prim[] {
  const { bars, from, to, width: w, plotHeight: ph, theme: th } = ctx;
  const labels: Prim[] = [];
  if (from > to) return labels;
  const secPerPx = ctx.interval / ctx.spacing;
  const step = pickTimeStep(secPerPx, 90, ctx.interval);
  let prevBucket = from > 0 ? stepBucket(bars[from - 1].time, step) : NaN;
  let lastX = -Infinity;
  for (let i = from; i <= to; i++) {
    const b = stepBucket(bars[i].time, step);
    if (b !== prevBucket) {
      const x = Math.round(ctx.x(i));
      if (x - lastX > 60 && x > 20 && x < w - 20) {
        const lab = timeLabel(bars[i].time);
        grid.push(x, 0, x, ph);
        labels.push({ t: "text", x, y: ph + TIME_AXIS_H / 2, text: lab.text, color: lab.strong ? th.text : th.textMuted, size: th.fontSize, weight: lab.strong ? 600 : 400, align: "center", baseline: "middle" });
        lastX = x;
      }
    }
    prevBucket = b;
  }
  return labels;
}

/**
 * Hatched band where bars are missing between two neighbours, with the count. A gap must look
 * like a gap: candles drawn side by side would hide that time is missing between them.
 */
export function drawGaps(ctx: OverlayContext, out: Prim[]) {
  const { bars, from, to, theme: th } = ctx;
  for (let i = Math.max(1, from); i <= to; i++) {
    const missing = Math.round((bars[i].time - bars[i - 1].time) / ctx.interval) - 1;
    if (missing <= 0) continue;
    const x = ctx.x(i - 0.5);
    const bw = Math.max(6, ctx.spacing * 0.8);
    out.push({ t: "hatch", x: x - bw / 2, y: 0, w: bw, h: ctx.plotHeight, stroke: th.warn, alpha: 0.33, step: 5 });
    out.push({ t: "text", x, y: ctx.plotHeight - 6, text: `${missing} missing`, color: th.warn, size: th.fontSize - 1, align: "center", baseline: "bottom", bg: th.background, pad: 2 });
  }
}

/**
 * Volume bars in the bottom `fraction` of the plot, scaled to the tallest visible one.
 * `fraction` is 0 for feeds without volume: then nothing is drawn.
 */
export function drawVolume(ctx: OverlayContext, out: Prim[], fraction: number) {
  const { bars, from, to, theme: th } = ctx;
  let max = 0;
  for (let i = from; i <= to; i++) max = Math.max(max, bars[i].volume);
  if (max <= 0 || !fraction) return;
  const top = ctx.plotHeight * (1 - fraction);
  const hgt = ctx.plotHeight - top - 2;
  const bw = Math.max(1, Math.floor(ctx.spacing * 0.7));
  const up: number[] = [];
  const down: number[] = [];
  for (let i = from; i <= to; i++) {
    const b = bars[i];
    const h = (b.volume / max) * hgt;
    (b.close >= b.open ? up : down).push(Math.round(ctx.x(i) - bw / 2), ctx.plotHeight - 2 - h, bw, h);
  }
  out.push({ t: "rects", fill: th.up, alpha: 0.25, data: up });
  out.push({ t: "rects", fill: th.down, alpha: 0.25, data: down });
}

/**
 * The candles, batched by direction and by confirmed / provisional so thousands of bars cost a
 * handful of draw calls. Below 3px per bar the wicks are dropped and the body spans high to low.
 */
export function drawCandles(ctx: OverlayContext, out: Prim[]) {
  const { bars, from, to, theme: th } = ctx;
  const bw = Math.max(1, Math.floor(ctx.spacing * 0.7) | 1);
  // Four buckets: up/down × confirmed/provisional. Each becomes one batched draw.
  const bodies: number[][] = [[], [], [], []];
  const wicks: number[][] = [[], [], [], []];
  // Rising candles are hollow: the body is repainted with the background, 1px inset.
  const hollow: number[] = [];
  const partial: number[] = [];
  for (let i = from; i <= to; i++) {
    const b = bars[i];
    const k = (b.close >= b.open ? 0 : 1) + (b.confirmed ? 0 : 2);
    const x = Math.round(ctx.x(i));
    const yo = ctx.y(b.open);
    const yc = ctx.y(b.close);
    const top = Math.round(Math.min(yo, yc));
    const h = Math.max(1, Math.round(Math.abs(yc - yo)));
    if (ctx.spacing >= 3) wicks[k].push(x, Math.round(ctx.y(b.high)), x, Math.round(ctx.y(b.low)));
    const y = ctx.spacing >= 3 ? top : Math.round(ctx.y(b.high));
    bodies[k].push(x - (bw >> 1), y, bw, ctx.spacing >= 3 ? h : Math.max(1, Math.round(ctx.y(b.low)) - y));
    if (th.hollowUp && b.close >= b.open && bw >= 3 && h >= 3) hollow.push(x - (bw >> 1) + 1, top + 1, bw - 2, h - 2);
    // A bucket built from fewer base bars than it should hold: flag it, the candle is partial.
    if (b.coverage < 1) partial.push(x - 3, Math.round(ctx.y(b.high)) - 5, x + 3, Math.round(ctx.y(b.high)) - 5);
  }
  for (let k = 0; k < 4; k++) {
    const colour = k % 2 === 0 ? th.up : th.down;
    const alpha = k < 2 ? 1 : th.provisionalAlpha;
    if (wicks[k].length) out.push({ t: "segments", stroke: colour, alpha, width: 1, data: wicks[k] });
    if (bodies[k].length) out.push({ t: "rects", fill: colour, alpha, data: bodies[k] });
  }
  if (hollow.length) out.push({ t: "rects", fill: th.background, data: hollow });
  if (partial.length) out.push({ t: "segments", stroke: th.warn, width: 2, data: partial });
}

/**
 * The frame of the plot (right and bottom edges), the tick labels laid out by drawGrid() and
 * the "UTC" note in the corner: every time on the chart is UTC, and the chart says so.
 */
export function drawAxes(ctx: OverlayContext, out: Prim[], labels: readonly Prim[]) {
  const { width: w, plotHeight: ph, theme: th } = ctx;
  out.push({ t: "segments", stroke: th.grid, width: 1, data: [w, 0, w, ph, 0, ph, w, ph] });
  out.push(...labels);
  out.push({ t: "text", x: w + 6, y: ph + TIME_AXIS_H / 2, text: "UTC", color: th.textMuted, size: th.fontSize - 1, align: "left", baseline: "middle" });
}

/**
 * Last-price marker: a dashed line across the plot, the price on the axis and, under it, the
 * time left in the forming bar. Grey when the feed is stale, because the number may be old;
 * an arrow instead of the line when the price is above or below the visible range.
 */
export function drawLastPrice(ctx: OverlayContext, out: Prim[], stale: boolean, countdown: string) {
  const { bars, width: w, plotHeight: ph, theme: th } = ctx;
  const fs = th.fontSize;
  const last = bars[bars.length - 1];
  if (!last) return;
  const y = ctx.y(last.close);
  const labelY = lastPriceLabelY(ctx);
  const col = stale ? th.textMuted : last.close >= last.open ? th.up : th.down;
  if (y >= 0 && y <= ph) out.push({ t: "segments", stroke: col, width: 1, dash: [2, 3], data: [0, Math.round(y), w, Math.round(y)] });
  const arrow = y < 0 ? "▲ " : y > ph ? "▼ " : "";
  out.push({ t: "text", x: w + 4, y: labelY, text: arrow + formatPrice(last.close, ctx.decimals), color: th.onAccent, size: fs, weight: 600, align: "left", baseline: "middle", bg: col, pad: 4 });
  if (countdown && !stale && y >= 0 && y <= ph) out.push({ t: "text", x: w + 4, y: labelY + fs + 8, text: countdown, color: th.textMuted, size: fs - 1, align: "left", baseline: "middle", bg: th.axisBg, pad: 3 });
}

/** "no data for Ns" in the top right corner: a frozen chart must not pass for a quiet market. */
export function drawStaleNote(ctx: OverlayContext, out: Prim[], seconds: number) {
  const th = ctx.theme;
  out.push({ t: "text", x: ctx.width - 8, y: LEGEND_H + 12, text: `no data for ${seconds}s`, color: th.warn, size: th.fontSize, weight: 600, align: "right", baseline: "middle", bg: th.background, pad: 4 });
}

/**
 * The "N new bars · back to live" pill, shown while the user looks at the past and bars keep
 * arriving. Returns its rectangle so a tap on it can be recognised.
 */
export function drawBackToLive(ctx: OverlayContext, out: Prim[], newBars: number): HitRect {
  const th = ctx.theme;
  const fs = th.fontSize;
  const text = `${newBars} new bar${newBars > 1 ? "s" : ""} · back to live`;
  const tw = ctx.measure(text, fs, 600) + 20;
  const pill = { x: ctx.width - tw - 10, y: ctx.plotHeight - 34, w: tw, h: 24 };
  out.push({ t: "rect", ...pill, fill: th.accent, radius: 12 });
  out.push({ t: "text", x: pill.x + tw / 2, y: pill.y + 12, text, color: th.onAccent, size: fs, weight: 600, align: "center", baseline: "middle" });
  return pill;
}

/**
 * The fixed part of the legend: the timeframe and, when the price scale is manual, how to get
 * back to auto. The symbol is the host's to show; the OHLC values are on the overlay layer.
 */
export function drawLegendTitle(ctx: OverlayContext, out: Prim[], manualScale: boolean) {
  const th = ctx.theme;
  const fs = th.fontSize;
  out.push({ t: "text", x: 8, y: 11, text: intervalLabel(ctx.interval), color: th.text, size: fs + 1, weight: 600, align: "left", baseline: "middle" });
  if (manualScale) out.push({ t: "text", x: ctx.width - 8, y: 11, text: "manual scale · double-click the price axis for auto", color: th.textMuted, size: fs, align: "right", baseline: "middle" });
}
