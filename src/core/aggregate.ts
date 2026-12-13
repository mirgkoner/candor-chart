// Timeframe switching: higher timeframes are derived from the base series, never fetched
// separately. One source of truth means a live tick moves the 1m and the 1h candle consistently,
// and switching timeframe needs no network round trip.

import type { Bar } from "./types.js";
import { align, type Series } from "./series.js";

export interface AggregatedBar extends Bar {
  /** True when every base bar inside it is confirmed by history. */
  confirmed: boolean;
  /** Base bars expected vs present: < 1 means the bucket has missing data. */
  coverage: number;
}

/** Aggregate base bars [from, to] into `interval` buckets. */
export function aggregate(series: Series, interval: number, from = 0, to = series.length - 1): AggregatedBar[] {
  const ratio = interval / series.interval;
  const out: AggregatedBar[] = [];
  let cur: AggregatedBar | null = null;
  let count = 0;
  for (let i = from; i <= to; i++) {
    const b = series.at(i)!;
    const t = align(b.time, interval);
    if (!cur || cur.time !== t) {
      if (cur) cur.coverage = Math.min(1, count / ratio);
      cur = { time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume, confirmed: series.isConfirmed(i), coverage: 1 };
      count = 1;
      out.push(cur);
    } else {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
      cur.confirmed = cur.confirmed && series.isConfirmed(i);
      count++;
    }
  }
  if (cur) {
    // The newest bucket may legitimately be incomplete because it is still forming.
    const isNewest = to === series.length - 1;
    const expected = isNewest ? 1 + (series.at(to)!.time - cur.time) / series.interval : ratio;
    cur.coverage = Math.min(1, count / expected);
  }
  return out;
}

/**
 * Cached view of a Series at a timeframe. Rebuilds fully when history changes (also when a late
 * tick revises an older bar) and re-aggregates only the newest bucket when live data arrives.
 * That path still makes a shallow copy of the array, so readers of the previous one keep a
 * consistent snapshot: about 0.3 ms per tick at 20,000 bars, which one tick a second can afford.
 */
export class TimeframeView {
  bars: AggregatedBar[] = [];
  private builtVersion = -1;
  private builtLength = 0;
  private builtHistory = -1;

  constructor(readonly series: Series, readonly interval: number) {}

  sync(): AggregatedBar[] {
    const s = this.series;
    if (s.version === this.builtVersion) return this.bars;
    const lastTime = s.last()?.time;
    const lastBucket = this.bars[this.bars.length - 1];
    // Incremental path: history unchanged, only appends/updates at the end.
    const incremental =
      this.bars.length > 0 &&
      s.historyVersion === this.builtHistory &&
      s.length >= this.builtLength &&
      lastTime !== undefined &&
      align(lastTime, this.interval) >= lastBucket.time &&
      s.length - this.builtLength <= this.interval / s.interval + 1;
    if (incremental) {
      const from = s.lowerBound(lastBucket.time);
      const tail = aggregate(s, this.interval, from);
      // New array on every change: callers holding the previous one keep a consistent snapshot.
      this.bars = this.bars.slice(0, -1).concat(tail);
    } else {
      this.bars = aggregate(s, this.interval);
    }
    this.builtVersion = s.version;
    this.builtLength = s.length;
    this.builtHistory = s.historyVersion;
    return this.bars;
  }
}
