// Bar storage plus the update rules. This file is the contract the brief asks about:
// what happens to duplicates, out-of-order events, late events, gaps and backfill.
// Pure logic: no DOM, no timers, no clock. Everything is driven by the data itself.

import type { Bar, FeedStats, Gap, Tick, Time, UpdateResult } from "./types.js";

export const align = (t: number, interval: number): Time => Math.floor(t / interval) * interval;

const RECENT_TICKS = 64;

/**
 * One symbol at one base interval.
 *
 * Update rules (also in DECISIONS.md). The goal: the same set of events, in any order and with
 * any repetition, produces the same bars (merge is commutative and idempotent).
 * 1. History (`setHistory`, `mergeHistory`) is authoritative ("final"). It replaces whatever the
 *    live stream built for those bar times.
 * 2. A tick for a provisional bar (built by the stream, not confirmed by history) is merged:
 *    high = max, low = min, close moves only if the tick is the latest in time seen for that bar,
 *    open only if it is the earliest. So out-of-order ticks inside a bar, and late ticks for a
 *    bar that already closed but is still provisional, end up in the same place.
 * 3. A tick for a final bar is rejected as `late`: history is the truth for that bar.
 *    Exception: the newest bar. History often includes the bar that is still forming, so ticks
 *    keep updating it and it goes back to provisional.
 * 4. A tick identical to a recent one (same seq, or same time and price) is rejected as `duplicate`.
 * 5. A tick that opens a bar more than one interval after the last bar records a gap. Gaps stay
 *    as explicit missing slots (`gaps()`), never filled with invented flat bars, until history
 *    fills them.
 */
export class Series {
  readonly interval: number;
  private bars: Bar[] = [];
  /** Bars with time <= confirmedUntil came from authoritative history. */
  private confirmedUntil: Time = -Infinity;
  /** Earliest and latest tick time merged into each provisional bar. */
  private tickSpan = new Map<Time, { first: number; last: number }>();
  private recent: string[] = [];
  private recentSet = new Set<string>();
  private _version = 0;
  private _historyVersion = 0;
  readonly stats: FeedStats = { applied: 0, duplicates: 0, late: 0, invalid: 0, revised: 0, gapsDetected: 0, gapsFilled: 0 };

  constructor(interval: number) {
    if (!(interval > 0)) throw new Error(`interval must be > 0 seconds, got ${interval}`);
    this.interval = interval;
  }

  /** Increments on every change; renderers use it to skip work. */
  get version() {
    return this._version;
  }
  /** Increments only when history is set or merged (bars may change anywhere, not just at the end). */
  get historyVersion() {
    return this._historyVersion;
  }
  get length() {
    return this.bars.length;
  }
  at(i: number): Bar | undefined {
    return this.bars[i];
  }
  last(): Bar | undefined {
    return this.bars[this.bars.length - 1];
  }
  /** Read-only view. Callers must not mutate. */
  all(): readonly Bar[] {
    return this.bars;
  }
  isConfirmed(i: number) {
    const b = this.bars[i];
    return !!b && b.time <= this.confirmedUntil;
  }

  /** Index of the bar with this exact time, or -1. */
  indexOf(time: Time): number {
    const i = this.lowerBound(time);
    return this.bars[i]?.time === time ? i : -1;
  }

  /** First index whose time >= t. */
  lowerBound(t: Time): number {
    let lo = 0;
    let hi = this.bars.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.bars[mid].time < t) lo = mid + 1;
      else hi = mid;
    }
    return lo;
  }

  /** Replace everything with history. Bars are sorted, aligned and de-duplicated (last wins). */
  setHistory(history: readonly Bar[]) {
    this.bars = normalize(history, this.interval);
    this.confirmedUntil = this.bars.length ? this.bars[this.bars.length - 1].time : -Infinity;
    this.tickSpan.clear();
    this.recent = [];
    this.recentSet.clear();
    this._version++;
    this._historyVersion++;
  }

  /**
   * Merge authoritative bars (backfill after a reconnect, or older pages when scrolling left).
   * Returns how many bars were inserted into missing slots.
   */
  mergeHistory(history: readonly Bar[]): number {
    const incoming = normalize(history, this.interval);
    if (!incoming.length) return 0;
    const gapsBefore = this.gaps().length;
    const byTime = new Map(this.bars.map((b) => [b.time, b]));
    let inserted = 0;
    for (const b of incoming) {
      if (!byTime.has(b.time)) inserted++;
      byTime.set(b.time, b);
    }
    this.bars = [...byTime.values()].sort((a, b) => a.time - b.time);
    const newestIncoming = incoming[incoming.length - 1].time;
    // The newest bar may still be forming; history only confirms bars it fully covers.
    this.confirmedUntil = Math.max(this.confirmedUntil, newestIncoming);
    const filled = gapsBefore - this.gaps().length;
    if (filled > 0) this.stats.gapsFilled += filled;
    for (const b of incoming) this.tickSpan.delete(b.time);
    this._version++;
    this._historyVersion++;
    return inserted;
  }

  /** Apply a full bar from a live source (some feeds push bars, not ticks). */
  applyBar(bar: Bar): UpdateResult {
    if (!validBar(bar)) return this.reject("invalid", `bad bar at ${bar?.time}`);
    const t = align(bar.time, this.interval);
    const last = this.last();
    if (!last || t > last.time) return this.append({ ...bar, time: t });
    if (t === last.time) {
      this.bars[this.bars.length - 1] = { ...bar, time: t };
      return this.applied({ kind: "replaced", index: this.bars.length - 1 });
    }
    return this.reject("late", `bar ${t} is older than the newest bar ${last.time}`);
  }

  applyTick(tick: Tick): UpdateResult {
    if (!Number.isFinite(tick?.price) || !Number.isFinite(tick?.time) || tick.price <= 0)
      return this.reject("invalid", `bad tick ${JSON.stringify(tick)}`);

    const key = tick.seq != null ? `s${tick.seq}` : `t${tick.time}:${tick.price}`;
    if (this.recentSet.has(key)) return this.reject("duplicate", key);

    const t = align(tick.time, this.interval);
    const last = this.last();
    const vol = tick.volume ?? 0;

    if (!last || t > last.time) {
      this.remember(key);
      this.tickSpan.set(t, { first: tick.time, last: tick.time });
      this.prune();
      return this.append({ time: t, open: tick.price, high: tick.price, low: tick.price, close: tick.price, volume: vol });
    }

    const i = this.indexOf(t);
    const isNewest = i === this.bars.length - 1;
    if (i < 0) {
      // A late tick for a slot inside a gap: we never saw that bar, so we don't invent it from one price.
      return this.reject("late", `tick at ${tick.time} falls in a missing bar ${t}; waiting for history`);
    }
    if (!isNewest && this.isConfirmed(i)) {
      return this.reject("late", `tick at ${tick.time} belongs to bar ${t}, already final from history`);
    }
    this.remember(key);
    // Bars from history have no tick span: their open stays, and any tick may move close.
    const span = this.tickSpan.get(t) ?? { first: -Infinity, last: -Infinity };
    // Copy-on-write so anyone holding the old object sees a consistent snapshot.
    const b = { ...this.bars[i] };
    b.high = Math.max(b.high, tick.price);
    b.low = Math.min(b.low, tick.price);
    b.volume += vol;
    if (tick.time >= span.last) {
      b.close = tick.price;
      span.last = tick.time;
    }
    if (tick.time < span.first) {
      b.open = tick.price;
      span.first = tick.time;
    }
    this.tickSpan.set(t, span);
    this.bars[i] = b;
    // A tick touching the newest confirmed bar means it is still forming: back to provisional.
    if (b.time <= this.confirmedUntil) this.confirmedUntil = b.time - this.interval;
    if (!isNewest) this.stats.revised++;
    return this.applied({ kind: isNewest ? "updated" : "revised", index: i });
  }

  /** Tick spans are only needed for provisional bars; drop the rest to bound memory. */
  private prune() {
    if (this.tickSpan.size < 512) return;
    for (const t of this.tickSpan.keys()) if (t <= this.confirmedUntil || this.tickSpan.size > 256) this.tickSpan.delete(t);
  }

  /** Missing bar slots between consecutive bars. */
  gaps(from = 0, to = this.bars.length - 1): Gap[] {
    const out: Gap[] = [];
    for (let i = Math.max(1, from); i <= to && i < this.bars.length; i++) {
      const missing = Math.round((this.bars[i].time - this.bars[i - 1].time) / this.interval) - 1;
      if (missing > 0) out.push({ from: this.bars[i - 1].time + this.interval, to: this.bars[i].time - this.interval, bars: missing });
    }
    return out;
  }

  private append(b: Bar): UpdateResult {
    const last = this.last();
    const gapBars = last ? Math.round((b.time - last.time) / this.interval) - 1 : 0;
    if (gapBars > 0) this.stats.gapsDetected++;
    this.bars.push(b);
    return this.applied({ kind: "appended", index: this.bars.length - 1, gapBars });
  }

  private applied<T extends UpdateResult>(r: T): T {
    this.stats.applied++;
    this._version++;
    return r;
  }

  private reject(reason: "duplicate" | "late" | "invalid", detail: string): UpdateResult {
    this.stats[reason === "duplicate" ? "duplicates" : reason]++;
    return { kind: "rejected", reason, detail };
  }

  private remember(key: string) {
    this.recent.push(key);
    this.recentSet.add(key);
    if (this.recent.length > RECENT_TICKS) this.recentSet.delete(this.recent.shift()!);
  }
}

function validBar(b: Bar) {
  return (
    !!b &&
    [b.time, b.open, b.high, b.low, b.close].every(Number.isFinite) &&
    b.high >= Math.max(b.open, b.close, b.low) &&
    b.low <= Math.min(b.open, b.close)
  );
}

function normalize(bars: readonly Bar[], interval: number): Bar[] {
  const m = new Map<Time, Bar>();
  for (const b of bars) {
    if (!validBar(b)) continue;
    const t = align(b.time, interval);
    m.set(t, { time: t, open: b.open, high: b.high, low: b.low, close: b.close, volume: b.volume ?? 0 });
  }
  return [...m.values()].sort((a, b) => a.time - b.time);
}
