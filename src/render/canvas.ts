// Canvas2D renderer for the core's display list. Stateless: everything it needs comes in
// as arguments, so one function serves both layers (main and overlay) of every chart.
//
// Pixel strategy: geometry (rects, segments, hatch, polylines) is drawn in *device* pixels with
// an identity transform. Rect edges are rounded to whole device pixels and odd-width lines are
// centred on pixel centres (+0.5), so 1px grid lines and candle wicks stay crisp at any DPR
// instead of smearing across two pixel rows. Text is drawn with a dpr-scaled transform.

import type { MeasureText, Prim } from "../core/scene.js";

const SANS = "ui-sans-serif, system-ui, -apple-system, 'Segoe UI', Roboto, sans-serif";
// Canvas has no font-variant-numeric, and system-ui digits are proportional on some platforms
// (San Francisco), which makes a right-aligned live price wobble on every tick. Purely numeric
// labels (prices, times, percentages) therefore use a monospace stack: fixed digit advance on
// every platform, no font loading.
const MONO = "ui-monospace, 'SF Mono', 'Cascadia Mono', 'Segoe UI Mono', Menlo, Consolas, 'Roboto Mono', monospace";
const NUMERIC = /^[\d\s.,:;+\-−%/()$€£¥kKMBT]*\d[\d\s.,:;+\-−%/()$€£¥kKMBT]*$/;

/** The exact CSS font string used for a label. Shared by paint() and measureText so layout matches. */
export function fontFor(text: string, size: number, weight = 400): string {
  return `${weight} ${size}px ${NUMERIC.test(text) ? MONO : SANS}`;
}

/** Default padding around a text label that has a `bg`. */
const DEFAULT_PAD = 4;

/**
 * Clear the canvas and paint `prims`. `width`/`height` are in CSS px; the backing store is
 * expected to be `round(width * dpr)` x `round(height * dpr)`.
 */
export function paint(
  ctx: CanvasRenderingContext2D,
  prims: readonly Prim[],
  dpr: number,
  width: number,
  height: number,
  background?: string,
): void {
  const W = Math.round(width * dpr);
  const H = Math.round(height * dpr);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  if (background) {
    ctx.fillStyle = background;
    ctx.fillRect(0, 0, W, H);
  } else {
    ctx.clearRect(0, 0, W, H);
  }
  ctx.lineCap = "butt";
  ctx.lineJoin = "round";

  // clip/unclip map to save/restore; whatever is left open is closed at the end so the
  // context never leaks state into the next frame.
  let depth = 0;
  for (const p of prims) {
    switch (p.t) {
      case "rects":
        ctx.globalAlpha = p.alpha ?? 1;
        drawRects(ctx, p.data, p.fill, dpr);
        ctx.globalAlpha = 1;
        break;
      case "segments":
        ctx.globalAlpha = p.alpha ?? 1;
        drawSegments(ctx, p.data, p.stroke, p.width, p.dash, dpr);
        ctx.globalAlpha = 1;
        break;
      case "polyline":
        drawPolyline(ctx, p, dpr);
        break;
      case "rect":
        drawRect(ctx, p.x, p.y, p.w, p.h, p.fill, p.fillAlpha ?? 1, p.stroke, p.radius ?? 0, dpr);
        break;
      case "text":
        drawText(ctx, p, dpr);
        break;
      case "hatch":
        ctx.globalAlpha = p.alpha ?? 1;
        drawHatch(ctx, p.x, p.y, p.w, p.h, p.stroke, p.step, dpr);
        ctx.globalAlpha = 1;
        break;
      case "clip": {
        ctx.save();
        const x0 = Math.round(p.x * dpr), y0 = Math.round(p.y * dpr);
        ctx.beginPath();
        ctx.rect(x0, y0, Math.round((p.x + p.w) * dpr) - x0, Math.round((p.y + p.h) * dpr) - y0);
        ctx.clip();
        depth++;
        break;
      }
      case "unclip":
        if (depth > 0) {
          ctx.restore();
          depth--;
        }
        break;
    }
  }
  while (depth-- > 0) ctx.restore();
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

type Data = Float32Array | number[];

/** Snap a CSS-px span to whole device pixels; zero-width spans that should be visible keep 1px. */
function snapSpan(a: number, size: number, dpr: number): [number, number] {
  let s0 = Math.round(a * dpr);
  let s1 = Math.round((a + size) * dpr);
  if (s1 < s0) [s0, s1] = [s1, s0];
  if (s1 === s0 && size !== 0) s1 = s0 + 1;
  return [s0, s1 - s0];
}

function drawRects(ctx: CanvasRenderingContext2D, d: Data, fill: string, dpr: number): void {
  if (d.length < 4) return;
  ctx.fillStyle = fill;
  ctx.beginPath();
  for (let i = 0; i + 3 < d.length; i += 4) {
    const [x, w] = snapSpan(d[i], d[i + 2], dpr);
    const [y, h] = snapSpan(d[i + 1], d[i + 3], dpr);
    if (w > 0 && h > 0) ctx.rect(x, y, w, h);
  }
  ctx.fill();
}

/** Device line width and the offset that puts an odd-width line on pixel centres. */
function lineMetrics(width: number, dpr: number): [number, number] {
  const lw = Math.max(1, Math.round(width * dpr));
  return [lw, lw % 2 === 1 ? 0.5 : 0];
}

function drawSegments(
  ctx: CanvasRenderingContext2D,
  d: Data,
  stroke: string,
  width: number,
  dash: number[] | undefined,
  dpr: number,
): void {
  if (d.length < 4) return;
  const [lw, off] = lineMetrics(width, dpr);
  ctx.strokeStyle = stroke;
  ctx.lineWidth = lw;
  ctx.setLineDash(dash ? dash.map((v) => v * dpr) : []);
  ctx.beginPath();
  for (let i = 0; i + 3 < d.length; i += 4) {
    let x1 = d[i] * dpr, y1 = d[i + 1] * dpr, x2 = d[i + 2] * dpr, y2 = d[i + 3] * dpr;
    // Only axis-aligned segments are snapped; diagonals would just get jaggier.
    if (x1 === x2) x1 = x2 = Math.round(x1) + off;
    if (y1 === y2) y1 = y2 = Math.round(y1) + off;
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
  }
  ctx.stroke();
  if (dash) ctx.setLineDash([]);
}

function drawPolyline(ctx: CanvasRenderingContext2D, p: Extract<Prim, { t: "polyline" }>, dpr: number): void {
  const d = p.data;
  if (d.length < 4) return;
  ctx.beginPath();
  ctx.moveTo(d[0] * dpr, d[1] * dpr);
  for (let i = 2; i + 1 < d.length; i += 2) ctx.lineTo(d[i] * dpr, d[i + 1] * dpr);
  if (p.fill && p.fillTo !== undefined) {
    // Close down to the baseline for the area fill, then stroke only the line itself.
    const lastX = d[d.length - 2] * dpr;
    ctx.lineTo(lastX, p.fillTo * dpr);
    ctx.lineTo(d[0] * dpr, p.fillTo * dpr);
    ctx.closePath();
    ctx.fillStyle = p.fill;
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(d[0] * dpr, d[1] * dpr);
    for (let i = 2; i + 1 < d.length; i += 2) ctx.lineTo(d[i] * dpr, d[i + 1] * dpr);
  }
  ctx.strokeStyle = p.stroke;
  ctx.lineWidth = Math.max(1, p.width * dpr);
  ctx.setLineDash([]);
  ctx.stroke();
}

/** Rounded-rect path in device px. Manual arcs instead of ctx.roundRect for older WebViews. */
function roundRectPath(ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number): void {
  r = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  if (r === 0) {
    ctx.rect(x, y, w, h);
    return;
  }
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + w, y, x + w, y + h, r);
  ctx.arcTo(x + w, y + h, x, y + h, r);
  ctx.arcTo(x, y + h, x, y, r);
  ctx.arcTo(x, y, x + w, y, r);
  ctx.closePath();
}

function drawRect(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  cw: number,
  ch: number,
  fill: string | undefined,
  fillAlpha: number,
  stroke: string | undefined,
  radius: number,
  dpr: number,
): void {
  const [x, w] = snapSpan(cx, cw, dpr);
  const [y, h] = snapSpan(cy, ch, dpr);
  if (w <= 0 || h <= 0) return;
  const r = radius * dpr;
  if (fill) {
    ctx.fillStyle = fill;
    ctx.globalAlpha = fillAlpha;
    roundRectPath(ctx, x, y, w, h, r);
    ctx.fill();
    ctx.globalAlpha = 1;
  }
  if (stroke) {
    // A 1-device-px border inset by half a pixel lands exactly on the fill's edge pixels.
    ctx.strokeStyle = stroke;
    ctx.lineWidth = 1;
    ctx.setLineDash([]);
    roundRectPath(ctx, x + 0.5, y + 0.5, w - 1, h - 1, r);
    ctx.stroke();
  }
}

function drawText(ctx: CanvasRenderingContext2D, p: Extract<Prim, { t: "text" }>, dpr: number): void {
  if (!p.text) return;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.font = fontFor(p.text, p.size, p.weight);
  ctx.textAlign = p.align;
  ctx.textBaseline = p.baseline;
  if (p.bg) {
    // Label box: text width + pad on each side, font size + pad above and below, positioned
    // so the box surrounds the text for the given align/baseline.
    const pad = p.pad ?? DEFAULT_PAD;
    const tw = ctx.measureText(p.text).width;
    const bw = tw + pad * 2;
    const bh = p.size + pad * 2;
    const bx = p.align === "left" ? p.x - pad : p.align === "right" ? p.x - tw - pad : p.x - bw / 2;
    const by = p.baseline === "top" ? p.y - pad : p.baseline === "bottom" ? p.y - p.size - pad : p.y - bh / 2;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    drawRect(ctx, bx, by, bw, bh, p.bg, 1, undefined, 2, dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }
  ctx.fillStyle = p.color;
  ctx.fillText(p.text, p.x, p.y);
  ctx.setTransform(1, 0, 0, 1, 0, 0);
}

function drawHatch(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  cw: number,
  ch: number,
  stroke: string,
  step: number,
  dpr: number,
): void {
  const [x, w] = snapSpan(cx, cw, dpr);
  const [y, h] = snapSpan(cy, ch, dpr);
  if (w <= 0 || h <= 0) return;
  const s = Math.max(2, step * dpr);
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.strokeStyle = stroke;
  ctx.lineWidth = Math.max(1, Math.round(dpr));
  ctx.setLineDash([]);
  ctx.beginPath();
  // 45-degree lines on a grid anchored to the canvas origin, so adjacent hatched areas join
  // seamlessly and the pattern does not crawl when only the rect's width changes.
  const start = Math.floor((x - h) / s) * s;
  for (let a = start; a < x + w; a += s) {
    ctx.moveTo(a, y + h);
    ctx.lineTo(a + h, y);
  }
  ctx.stroke();
  ctx.restore();
}

/**
 * Text measurer for the core (`EngineOptions.measureText`). Uses an OffscreenCanvas when
 * available, otherwise a detached <canvas> that is never attached to the document.
 * Widths are cached per (text, size, weight); the cache is capped and evicts the least recently
 * used entry, so a live price that changes every second cannot grow it without bound.
 */
export function createMeasureText(maxEntries = 2000): MeasureText {
  let ctx: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
  if (typeof OffscreenCanvas !== "undefined") ctx = new OffscreenCanvas(1, 1).getContext("2d");
  if (!ctx && typeof document !== "undefined") ctx = document.createElement("canvas").getContext("2d");
  const cache = new Map<string, number>();
  let lastFont = "";
  return (text: string, size: number, weight = 400): number => {
    const key = `${weight}|${size}|${text}`;
    const hit = cache.get(key);
    if (hit !== undefined) {
      // Map keeps insertion order: re-inserting moves the key to the "most recent" end.
      cache.delete(key);
      cache.set(key, hit);
      return hit;
    }
    let w: number;
    if (ctx) {
      const font = fontFor(text, size, weight);
      if (font !== lastFont) ctx.font = lastFont = font;
      w = ctx.measureText(text).width;
    } else {
      w = text.length * size * 0.6; // no canvas at all (SSR, tests): rough but deterministic
    }
    cache.set(key, w);
    if (cache.size > maxEntries) cache.delete(cache.keys().next().value as string);
    return w;
  };
}
