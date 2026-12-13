// Exponential moving average of the close. Each contiguous run has its own line.

import type { Overlay } from "../core/overlay.js";

/**
 * Bars read before the visible range to warm the average up, in periods. After five periods the
 * starting value weighs under 0.01 % and the
 * cost per frame depends on what is on screen, not on how much history is loaded.
 */
const WARMUP_PERIODS = 5;

export interface EmaOptions {
  color: string;
  /** Line width in CSS px. Default 1.5. */
  width?: number;
}

/** Value of the EMA at every index in [start, to], seeded with the close at `start`. */
export function emaValues(closes: ArrayLike<number>, period: number, start: number, to: number): number[] {
  if (!Number.isSafeInteger(period) || period < 1) throw new RangeError("EMA period must be a positive integer");
  if (!Number.isInteger(start) || !Number.isInteger(to) || start < 0 || to >= closes.length)
    throw new RangeError("EMA indices outside the series");
  const k = 2 / (period + 1);
  const out: number[] = [];
  let v = closes[start];
  for (let i = start; i <= to; i++) {
    v += (closes[i] - v) * k;
    out.push(v);
  }
  return out;
}

export function ema(period: number, opts: EmaOptions): Overlay {
  if (!Number.isSafeInteger(period) || period < 1) throw new RangeError("EMA period must be a positive integer");
  const k = 2 / (period + 1);
  return {
    above(ctx, out) {
      const { bars, from, to } = ctx;
      if (from > to || to < period - 1) return;
      const start = Math.max(0, from - period * WARMUP_PERIODS);
      let data: number[] = [];
      let count = 0;
      let value = 0;
      const flush = () => {
        if (data.length >= 4) out.push({ t: "polyline", stroke: opts.color, width: opts.width ?? 1.5, data });
        data = [];
        count = 0;
      };
      // Stream through the warmup without allocating arrays indexed by the full history.
      for (let i = start; i <= to; i++) {
        const bar = bars[i];
        if (i > start && bar.time - bars[i - 1].time > ctx.interval) flush();
        if (bar.coverage < 1) { flush(); continue; }
        value = count ? value + (bar.close - value) * k : bar.close;
        if (++count >= period && i >= from - 1) data.push(ctx.x(i), ctx.y(value));
      }
      flush();
    },
  };
}
