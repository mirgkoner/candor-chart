// The overlay layer: legend values, measurement and crosshair. Repainted on every pointer move,
// so it holds only what follows the pointer and stays cheap. Pure functions, like draw.ts.

import type { Measurement } from "./api.js";
import type { AggregatedBar } from "./aggregate.js";
import type { OverlayContext } from "./overlay.js";
import type { Prim } from "./scene.js";
import { LEGEND_H, TIME_AXIS_H } from "./layout.js";
import { formatPrice } from "./pricescale.js";
import { fullTime, intervalLabel } from "./timefmt.js";

/**
 * OHLC and change of one bar (the hovered one, or the newest), right of the timeframe label.
 * Narrow plots drop detail rather than let the legend run under the price axis.
 */
export function drawLegendValues(ctx: OverlayContext, out: Prim[], bar: AggregatedBar) {
  const th = ctx.theme;
  const fs = th.fontSize;
  const col = bar.close >= bar.open ? th.up : th.down;
  const chg = ((bar.close - bar.open) / bar.open) * 100;
  const f = (v: number) => formatPrice(v, ctx.decimals);
  const ohl = [`O ${f(bar.open)}`, `H ${f(bar.high)}`, `L ${f(bar.low)}`];
  const close = `C ${f(bar.close)}`;
  const pct = `${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%`;
  const tag = bar.confirmed ? [] : ["unconfirmed"];
  // From most to least detail; the first layout that fits the plot width wins.
  const layouts = [[...ohl, close, pct, ...(bar.confirmed ? [] : ["live · unconfirmed"])], [...ohl, close, pct, ...tag], [close, pct, ...tag], [close, ...tag], [close]];
  const x0 = 8 + ctx.measure(intervalLabel(ctx.interval), fs + 1, 600) + 12;
  const widthOf = (parts: string[]) => parts.reduce((sum, s) => sum + ctx.measure(s, fs) + 10, 0);
  const parts = layouts.find((l) => x0 + widthOf(l) <= ctx.width) ?? [];
  let x = x0;
  for (const s of parts) {
    out.push({ t: "text", x, y: 11, text: s, color: s.includes("unconfirmed") ? th.textMuted : col, size: fs, align: "left", baseline: "middle" });
    x += ctx.measure(s, fs) + 10;
  }
}

/**
 * Persistent measurement from the anchor to a target bar: shaded box, anchor lines, a readout
 * next to the target and the % change on the price axis. It updates with every tick, unlike a
 * drag-to-measure that disappears on release.
 */
export function drawMeasurement(ctx: OverlayContext, out: Prim[], m: Measurement) {
  const th = ctx.theme;
  const fs = th.fontSize;
  const w = ctx.width;
  const ph = ctx.plotHeight;
  const xa = ctx.x(m.fromIndex);
  const xb = ctx.x(m.toIndex);
  const ya = ctx.y(m.fromPrice);
  const yb = ctx.y(m.toPrice);
  const col = m.change >= 0 ? th.up : th.down;
  out.push({ t: "clip", x: 0, y: 0, w, h: ph });
  out.push({ t: "rect", x: Math.min(xa, xb), y: Math.min(ya, yb), w: Math.max(1, Math.abs(xb - xa)), h: Math.max(1, Math.abs(yb - ya)), fill: col, fillAlpha: 0.13 });
  out.push({ t: "segments", stroke: th.accent, width: 1, data: [Math.round(xa) + 0.5, 0, Math.round(xa) + 0.5, ph] });
  out.push({ t: "segments", stroke: th.accent, width: 1, dash: [6, 4], data: [0, Math.round(ya) + 0.5, w, Math.round(ya) + 0.5] });
  out.push({ t: "polyline", stroke: col, width: 1.5, data: [xa, ya, xb, yb] });
  out.push({ t: "text", x: xa + 4, y: ph - 8, text: `anchor ${fullTime(m.fromTime, ctx.interval)}`, color: th.accent, size: fs - 1, align: "left", baseline: "bottom", bg: th.background, pad: 2 });
  const sign = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2) + "%";
  const dur = m.seconds >= 86400 ? `${(m.seconds / 86400).toFixed(1)}d` : m.seconds >= 3600 ? `${(m.seconds / 3600).toFixed(1)}h` : `${Math.round(m.seconds / 60)}m`;
  const lines = [
    `${sign(m.changePct)}   ${m.change >= 0 ? "+" : ""}${formatPrice(m.change, ctx.decimals)}`,
    `${m.bars} bars · ${dur}`,
    ...(w < 215 ? [`best ${sign(m.maxUpPct)}`, `worst ${sign(m.maxDownPct)}`] :
      [`best ${sign(m.maxUpPct)} · worst ${sign(m.maxDownPct)}`]),
    ...(m.missing ? [`${m.missing} missing · partial`] : []),
  ];
  // Readout box: right of the target bar, flipped to its left when it would leave the plot.
  const bw = Math.max(...lines.map((l) => ctx.measure(l, fs))) + 16;
  const bh = lines.length * (fs + 6) + 8;
  let bx = xb + 12;
  if (bx + bw > w - 4) bx = xb - bw - 12;
  bx = Math.max(4, Math.min(w - bw - 4, bx));
  const by = Math.max(LEGEND_H + 4, Math.min(ph - bh - 4, yb - bh / 2));
  out.push({ t: "rect", x: bx, y: by, w: bw, h: bh, fill: th.background, fillAlpha: 0.93, stroke: col, radius: 2 });
  lines.forEach((l, i) => out.push({ t: "text", x: bx + 8, y: by + 6 + i * (fs + 6), text: l, color: i === 0 ? col : th.text, size: fs, weight: i === 0 ? 700 : 400, align: "left", baseline: "top" }));
  out.push({ t: "unclip" });
  // % from the anchor on the price axis at the target level. Only when that level is on screen:
  // at the edges the last-price label lives there.
  if (yb > 24 && yb < ph - 24) out.push({ t: "text", x: w + 4, y: yb + fs + 9, text: sign(m.changePct), color: th.onAccent, size: fs, align: "left", baseline: "middle", bg: col, pad: 4 });
}

/**
 * Crosshair at the pointer, with its price on the price axis and the bar's time on the time
 * axis. The vertical line snaps to the centre of bar `index`; the horizontal one stays on the
 * pointer. Past the ends of the data there is no bar: the line follows the pointer, no time.
 */
export function drawCrosshair(ctx: OverlayContext, out: Prim[], pointer: { x: number; y: number }, index: number) {
  const { width: w, plotHeight: ph, theme: th } = ctx;
  const fs = th.fontSize;
  const bar = ctx.bars[index];
  const cx = bar ? Math.round(ctx.x(index)) + 0.5 : pointer.x;
  const cy = Math.round(pointer.y) + 0.5;
  out.push({ t: "segments", stroke: th.crosshair, width: 1, dash: [4, 4], data: [cx, 0, cx, ph, 0, cy, w, cy] });
  out.push({ t: "text", x: w + 4, y: cy, text: formatPrice(ctx.price(pointer.y), ctx.decimals), color: th.onAccent, size: fs, align: "left", baseline: "middle", bg: th.labelBg, pad: 4 });
  if (bar) {
    const text = fullTime(bar.time, ctx.interval);
    const half = ctx.measure(text, fs) / 2 + 4;
    const x = Math.max(half, Math.min(cx, w - half));
    out.push({ t: "text", x, y: ph + TIME_AXIS_H / 2, text, color: th.onAccent, size: fs, align: "center", baseline: "middle", bg: th.labelBg, pad: 4 });
  }
}
