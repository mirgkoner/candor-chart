// Exponential moving average of the close, drawn as one polyline over the candles.
// It is an ordinary overlay: it reads the context the engine hands out and appends one primitive,
// so it is also the worked example of how an indicator is added without touching the core.

import type { Overlay } from "../core/overlay.js";

/**
 * Bars read before the visible range to warm the average up, in periods. After five periods the
 * starting value weighs under 0.01 %, so the line does not move when the view is panned, and the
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
  return {
    above(ctx, out) {
      const { bars, from, to } = ctx;
      if (from > to || period < 1) return;
      const start = Math.max(0, from - period * WARMUP_PERIODS);
      const closes = new Float64Array(to + 1);
      for (let i = start; i <= to; i++) closes[i] = bars[i].close;
      const values = emaValues(closes, period, start, to);
      const data: number[] = [];
      // Nothing is drawn for the first period-1 bars of the series: the average is not formed yet.
      for (let i = Math.max(start, period - 1, from - 1); i <= to; i++) data.push(ctx.x(i), ctx.y(values[i - start]));
      if (data.length >= 4) out.push({ t: "polyline", stroke: opts.color, width: opts.width ?? 1.5, data });
    },
  };
}
