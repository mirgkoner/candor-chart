import type { Series } from "./series.js";

export interface DrawdownPoint {
  /** Open time of the base bar whose close was observed. */
  time: number;
  close: number;
}

/** Largest decline between successive running peaks and later closes in the visible window. */
export interface Drawdown {
  from: number;
  to: number;
  interval: number;
  peak: DrawdownPoint;
  trough: DrawdownPoint;
  /** Non-positive, measured from peak.close. Zero means no observed decline. */
  changePct: number;
  recovery: DrawdownPoint | null;
  /** A gap ended the winning run before recovery could be observed. */
  interrupted: boolean;
  missing: number;
  provisional: number;
  /** Worst drawdown per equal time bin, at most 96 bins. Null marks missing time. */
  profile: (number | null)[];
}

/** Inclusive base indices. Only closes have a known order inside an OHLC candle. */
export function drawdown(series: Series, from: number, to: number): Drawdown | null {
  const first = series.at(from);
  const last = series.at(to);
  if (!first || !last || to < from) return null;
  const interval = series.interval;
  const slots = Math.round((last.time - first.time) / interval) + 1;
  const columns = Math.min(96, slots);
  const profile = new Array<number | null>(columns).fill(null);
  let high = first;
  let peak = first;
  let trough = first;
  let recovery: DrawdownPoint | null = null;
  let changePct = 0;
  let interrupted = false;
  let provisional = 0;
  let previous = first.time;
  for (let i = from; i <= to; i++) {
    const b = series.at(i)!;
    if (!series.isConfirmed(i)) provisional++;
    if (b.time - previous > interval) {
      if (changePct < 0 && !recovery) interrupted = true;
      high = b;
    }
    previous = b.time;
    if (b.close >= high.close) high = b;
    const pct = 100 * (b.close - high.close) / high.close;
    const column = Math.floor(Math.round((b.time - first.time) / interval) * columns / slots);
    profile[column] = Math.min(profile[column] ?? 0, pct);
    if (pct < changePct) {
      changePct = pct;
      peak = high;
      trough = b;
      recovery = null;
      interrupted = false;
    } else if (changePct < 0 && !interrupted && !recovery && b.close >= peak.close) {
      recovery = { time: b.time, close: b.close };
    }
  }
  return {
    from: first.time, to: last.time, interval, profile, changePct, recovery, interrupted, provisional,
    peak: { time: peak.time, close: peak.close }, trough: { time: trough.time, close: trough.close },
    missing: slots - (to - from + 1),
  };
}
