// Bar storage plus the update rules. This file is the contract the brief asks about:
// what happens to duplicates, out-of-order events, late events, gaps and backfill.
// Pure logic: no DOM, no timers, no clock. Everything is driven by the data itself.

import type { Bar, FeedStats, Gap, Tick, Time, UpdateResult } from "./types.js";

export const align = (t: number, interval: number): Time => Math.floor(t / interval) * interval;

/** How many recent tick ids we remember for duplicate detection (~17 min at 1 event/s). */
const RECENT_TICKS = 1024;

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
 *    A late tick for a slot with no bar inserts a provisional bar (drawn as unconfirmed), so the
 *    result never depends on which bar received ticks first.
 *    Exception: the newest bar. History often includes the bar that is still forming, so ticks
 *    keep updating it and it goes back to provisional.
 * 4. A tick identical to a recent one (same seq, or same time and price) is rejected as `duplicate`.
 * 5. A tick that opens a bar more than one interval after the last bar records a gap. Gaps stay
 *    as explicit missing slots (`gaps()`), never filled with invented flat bars, until history
 *    fills them.
 */
/** Order of ticks inside a bar: time, then seq, then price (so even exact ties are deterministic). */
type TickKey = { t: number; s: number; p: number };
const before = (a: TickKey, b: TickKey) => a.t !== b.t ? a.t < b.t : a.s !== b.s ? a.s < b.s : a.p < b.p;

/** Bars whose tick span we keep. Older provisional bars beyond this are forgotten oldest first. */
const MAX_SPANS = 5000;

export class Series {
  readonly interval: number;
  private bars: Bar[] = [];
  /** Times of bars that came from authoritative history and have not been touched by ticks since. */
  private confirmed = new Set<Time>();
  /** Earliest and latest tick merged into each provisional bar (open and close owners). */
  private spans = new Map<Time, { first: TickKey; last: TickKey }>();
  private recent: string[] = [];
  private recentSet = new Set<string>();
  private _version = 0;
  private _structVersion = 0;
  readonly stats: FeedStats = { applied: 0, duplicates: 0, late: 0, invalid: 0, revised: 0, gapsDetected: 0, gapsFilled: 0 };

  constructor(interval: number) {
    if (!(interval > 0)) throw new Error(`interval must be > 0 seconds, got ${interval}`);
    this.interval = interval;
  }

  /** Increments on every change; renderers use it to skip work. */
  get version() {
    return this._version;
  }
  /**
   * Increments when anything other than the newest bar changes (history, backfill, revisions,
   * inserted bars). Derived views use it to decide between a full and an incremental rebuild.
   */
  get historyVersion() {
    return this._structVersion;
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
    return !!b && this.confirmed.has(b.time);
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

  /**
   * True once any bar carried volume. Sticky until the next setHistory(), so a layout that
   * depends on it (the volume pane) changes at most once and never while scrolling.
   */
  hasVolume = false;

  /** Replace everything with history. Bars are sorted, aligned and de-duplicated (last wins). */
  setHistory(history: readonly Bar[]) {
    this.bars = normalize(history, this.interval);
    this.hasVolume = this.bars.some((b) => b.volume > 0);
    this.confirmed = new Set(this.bars.map((b) => b.time));
    this.spans.clear();
    this.recent = [];
    this.recentSet.clear();
    this._version++;
    this._structVersion++;
  }

  /**
   * Merge authoritative bars (backfill after a reconnect, or older pages when scrolling left).
   * Only the bars actually received become final; stream-built bars around them stay provisional.
   * Returns how many bars were inserted into missing slots.
   */
  mergeHistory(history: readonly Bar[]): number {
    const incoming = normalize(history, this.interval);
    if (!incoming.length) return 0;
    const gapsBefore = this.gaps().length;
    // Both lists are sorted and unique: one linear pass, the incoming bar wins on equal times.
    const old = this.bars;
    const merged: Bar[] = [];
    let inserted = 0;
    let i = 0;
    for (const b of incoming) {
      while (i < old.length && old[i].time < b.time) merged.push(old[i++]);
      if (i < old.length && old[i].time === b.time) i++;
      else inserted++;
      merged.push(b);
      this.confirmed.add(b.time);
      this.spans.delete(b.time);
      if (b.volume > 0) this.hasVolume = true;
    }
    while (i < old.length) merged.push(old[i++]);
    this.bars = merged;
    const filled = gapsBefore - this.gaps().length;
    if (filled > 0) this.stats.gapsFilled += filled;
    this._version++;
    this._structVersion++;
    return inserted;
  }

  /** Apply a full bar from a live source (some feeds push bars, not ticks). */
  applyBar(bar: Bar): UpdateResult {
    if (!validBar(bar)) return this.reject("invalid", `bad bar at ${bar?.time}`);
    const t = align(bar.time, this.interval);
    const last = this.last();
    if (bar.volume > 0) this.hasVolume = true;
    if (!last || t > last.time) return this.append({ ...bar, time: t });
    if (t === last.time) {
      this.bars[this.bars.length - 1] = { ...bar, time: t };
      this.confirmed.delete(t);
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
    const k: TickKey = { t: tick.time, s: tick.seq ?? 0, p: tick.price };
    const last = this.last();
    const vol = tick.volume ?? 0;
    if (vol > 0) this.hasVolume = true;
    const fresh = (): Bar => ({ time: t, open: tick.price, high: tick.price, low: tick.price, close: tick.price, volume: vol });

    if (!last || t > last.time) {
      this.remember(key);
      this.setSpan(t, { first: k, last: k });
      return this.append(fresh());
    }

    let i = this.indexOf(t);
    if (i < 0) {
      // A late tick for a slot with no bar (inside a gap, or before the first bar). We insert a
      // provisional bar so the result doesn't depend on arrival order; it is drawn as unconfirmed
      // and history replaces it when it arrives.
      this.remember(key);
      i = this.lowerBound(t);
      this.bars.splice(i, 0, fresh());
      this.setSpan(t, { first: k, last: k });
      this._structVersion++;
      return this.applied({ kind: "inserted", index: i });
    }
    const isNewest = i === this.bars.length - 1;
    if (!isNewest && this.confirmed.has(t)) {
      return this.reject("late", `tick at ${tick.time} belongs to bar ${t}, already final from history`);
    }
    this.remember(key);
    // A bar from history has no span: its open stays and any tick may move its close.
    const span = this.spans.get(t) ?? { first: { t: -Infinity, s: 0, p: 0 }, last: { t: -Infinity, s: 0, p: 0 } };
    // Copy-on-write so anyone holding the old object sees a consistent snapshot.
    const b = { ...this.bars[i] };
    b.high = Math.max(b.high, tick.price);
    b.low = Math.min(b.low, tick.price);
    b.volume += vol;
    if (!before(k, span.last)) {
      b.close = tick.price;
      span.last = k;
    }
    if (before(k, span.first)) {
      b.open = tick.price;
      span.first = k;
    }
    this.setSpan(t, span);
    this.bars[i] = b;
    // A tick touching a confirmed newest bar means it is still forming: back to provisional.
    this.confirmed.delete(t);
    if (isNewest) return this.applied({ kind: "updated", index: i });
    this.stats.revised++;
    this._structVersion++;
    return this.applied({ kind: "revised", index: i });
  }

  /** Spans are only needed for provisional bars; bound them, forgetting the oldest first. */
  private setSpan(t: Time, span: { first: TickKey; last: TickKey }) {
    this.spans.set(t, span);
    if (this.spans.size > MAX_SPANS) {
      const oldest = [...this.spans.keys()].sort((a, b) => a - b).slice(0, this.spans.size - MAX_SPANS);
      for (const o of oldest) this.spans.delete(o);
    }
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
