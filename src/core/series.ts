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
 *    Exception: the forming bar. The newest bar a history load brings is usually still open, so
 *    ticks keep updating it (also after newer bars exist) until a later load confirms it closed.
 *    A tick older than the first bar of loaded history is `late`: history marks where data starts.
 * 4. A tick identical to a recent one (same seq, or same time and price) is rejected as `duplicate`.
 *    Without `seq`, two real trades at the same time and price count once: send a seq if you can.
 *    A seq that goes back while time goes forward means the source restarted its counter; the
 *    duplicate window is cleared instead of rejecting fresh ticks.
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
  /** Bar that the latest history load left open (see rule 3), or -1. */
  private formingTime: Time = -1;
  /** Tick with the greatest time seen, to notice a source that restarted its sequence. */
  private newestTick: { time: number; seq: number } | null = null;
  private _hasVolume = false;
  private _version = 0;
  private _structVersion = 0;
  readonly stats: FeedStats = { applied: 0, duplicates: 0, late: 0, invalid: 0, revised: 0, gapsDetected: 0, gapsFilled: 0 };

  constructor(interval: number) {
    if (!Number.isFinite(interval) || !(interval > 0)) throw new Error(`interval must be > 0 seconds, got ${interval}`);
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
  /**
   * True once any bar carried volume. Sticky until the next setHistory(), so a layout that
   * depends on it (the volume pane) changes at most once and never while scrolling.
   */
  get hasVolume() {
    return this._hasVolume;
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
   * Replace everything with history. Bars are sorted, aligned and de-duplicated (last wins);
   * malformed ones are dropped and counted in `stats.invalid`.
   */
  setHistory(history: readonly Bar[], confirmedThrough?: Time | null) {
    this.bars = this.normalize(history);
    this._hasVolume = this.bars.some((b) => b.volume > 0);
    this.confirmed.clear();
    for (const b of this.bars) this.markHistory(b.time, confirmedThrough);
    this.formingTime = confirmedThrough === undefined ? this.last()?.time ?? -1 : -1;
    this.spans.clear();
    this.recent = [];
    this.recentSet.clear();
    this.newestTick = null;
    // Gap counts belong to the current dataset. Switching symbols cannot fill a previous gap.
    this.stats.gapsDetected = this.gaps().length;
    this.stats.gapsFilled = 0;
    this._version++;
    this._structVersion++;
  }

  // Explicit cutoffs distinguish a relay's provisional tail from its settled history.
  // Omitting the cutoff retains the traditional "last bar may still be open" API.
  private markHistory(time: Time, through?: Time | null) {
    if (through === undefined || (through !== null && time <= through)) this.confirmed.add(time);
    else this.confirmed.delete(time);
  }

  /**
   * Merge authoritative bars (backfill after a reconnect, or older pages when scrolling left).
   * Only the bars actually received become final; stream-built bars around them stay provisional.
   * Returns how many bars were inserted into missing slots.
   */
  mergeHistory(history: readonly Bar[], confirmedThrough?: Time | null): number {
    const incoming = this.normalize(history);
    if (!incoming.length) return 0;
    const gapsBefore = this.gaps();
    const newestBefore = this.last()?.time ?? -Infinity;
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
      this.markHistory(b.time, confirmedThrough);
      this.spans.delete(b.time);
      if (b.volume > 0) this._hasVolume = true;
    }
    while (i < old.length) merged.push(old[i++]);
    this.bars = merged;
    // A load that reaches the newest bar leaves that bar open; one that covers the previously
    // open bar and stops short of the newest has confirmed it closed.
    const newestIn = incoming[incoming.length - 1].time;
    if (newestIn >= newestBefore) this.formingTime = confirmedThrough === undefined ? newestIn : -1;
    else if (incoming.some((b) => b.time === this.formingTime)) this.formingTime = -1;
    // A gap counts as filled only when every slot of it now has a bar.
    const gapsAfter = this.gaps();
    // Both lists are ordered. Walk them once even for a very sparse feed.
    let j = 0;
    let filled = 0;
    for (const g of gapsBefore) {
      while (j < gapsAfter.length && gapsAfter[j].to < g.from) j++;
      if (j === gapsAfter.length || gapsAfter[j].from > g.to) filled++;
    }
    this.stats.gapsFilled += filled;
    this.stats.gapsDetected += Math.max(0, gapsAfter.length - (gapsBefore.length - filled));
    this._version++;
    this._structVersion++;
    return inserted;
  }

  /** Apply a full bar from a live source (some feeds push bars, not ticks). */
  applyBar(bar: Bar): UpdateResult {
    if (!validBar(bar)) return this.reject("invalid", `bad bar at ${bar?.time}`);
    const b = clean(bar, align(bar.time, this.interval));
    const t = b.time;
    const last = this.last();
    if (!last || t > last.time) return this.append(b);
    if (t === last.time) {
      if (sameBar(last, b)) return this.reject("duplicate", `bar ${t} repeated`);
      this.bars[this.bars.length - 1] = b;
      this.confirmed.delete(t);
      this.spans.delete(t); // the bar replaces whatever ticks had built
      return this.applied({ kind: "replaced", index: this.bars.length - 1 });
    }
    return this.reject("late", `bar ${t} is older than the newest bar ${last.time}`);
  }

  applyTick(tick: Tick): UpdateResult {
    if (!Number.isFinite(tick?.price) || !Number.isFinite(tick?.time) || tick.price <= 0 ||
        (tick.seq != null && !Number.isFinite(tick.seq)))
      return this.reject("invalid", `bad tick: time ${tick?.time}, price ${tick?.price}`);

    if (tick.seq != null) {
      const n = this.newestTick;
      if (n && tick.time > n.time && tick.seq < n.seq) {
        this.recent = [];
        this.recentSet.clear();
      }
      if (!n || tick.time >= n.time) this.newestTick = { time: tick.time, seq: tick.seq };
    }
    const key = tick.seq != null ? `s${tick.seq}` : `t${tick.time}:${tick.price}`;
    if (this.recentSet.has(key)) return this.reject("duplicate", key);

    const t = align(tick.time, this.interval);
    const k: TickKey = { t: tick.time, s: tick.seq ?? 0, p: tick.price };
    const last = this.last();
    const vol = volumeOf(tick.volume);
    const fresh = (): Bar => ({ time: t, open: tick.price, high: tick.price, low: tick.price, close: tick.price, volume: vol });

    if (!last || t > last.time) {
      this.remember(key);
      this.setSpan(t, { first: k, last: k });
      return this.append(fresh());
    }

    let i = this.indexOf(t);
    if (i < 0) {
      if (t < this.bars[0].time && this.confirmed.has(this.bars[0].time)) {
        return this.reject("late", `tick at ${tick.time} is older than the loaded history`);
      }
      // A late tick for a slot with no bar (inside a gap, or before the first tick-built bar).
      // We insert a provisional bar so the result doesn't depend on arrival order; it is drawn
      // as unconfirmed and history replaces it when it arrives.
      this.remember(key);
      i = this.lowerBound(t);
      // Replacing one gap with zero, one or two shorter gaps also changes the counters.
      const left = i > 0 && t - this.bars[i - 1].time > this.interval;
      const right = this.bars[i].time - t > this.interval;
      const delta = Number(left) + Number(right) - Number(i > 0);
      if (delta > 0) this.stats.gapsDetected++;
      if (delta < 0) this.stats.gapsFilled++;
      this.bars.splice(i, 0, fresh());
      this.setSpan(t, { first: k, last: k });
      this._structVersion++;
      return this.applied({ kind: "inserted", index: i });
    }
    const isNewest = i === this.bars.length - 1;
    if (this.confirmed.has(t) && t !== this.formingTime) {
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
    // A tick touching the bar history left open means it is still forming: back to provisional.
    this.confirmed.delete(t);
    if (isNewest) return this.applied({ kind: "updated", index: i });
    this.stats.revised++;
    this._structVersion++;
    return this.applied({ kind: "revised", index: i });
  }

  /** Spans are only needed for provisional bars; bound them, forgetting the oldest first. */
  private setSpan(t: Time, span: { first: TickKey; last: TickKey }) {
    this.spans.set(t, span);
    // A Map iterates in insertion order, which for a live stream is oldest bar first.
    if (this.spans.size > MAX_SPANS) this.spans.delete(this.spans.keys().next().value!);
  }

  /** Sorted, aligned, unique (last wins). Malformed bars are dropped and counted, not hidden. */
  private normalize(bars: readonly Bar[]): Bar[] {
    const byTime = new Map<Time, Bar>();
    for (const b of bars) {
      if (!validBar(b)) {
        this.stats.invalid++;
        continue;
      }
      const t = align(b.time, this.interval);
      byTime.set(t, clean(b, t));
    }
    return [...byTime.values()].sort((a, b) => a.time - b.time);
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

  private applied<T extends Exclude<UpdateResult, { kind: "rejected" }>>(r: T): T {
    if (this.bars[r.index].volume > 0) this._hasVolume = true;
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
    b.low > 0 &&
    b.high >= Math.max(b.open, b.close, b.low) &&
    b.low <= Math.min(b.open, b.close)
  );
}

/** Missing, NaN or negative volume is zero: one bad field must not poison the bar. */
const volumeOf = (v: number | undefined) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);

const clean = (b: Bar, time: Time): Bar => ({ time, open: b.open, high: b.high, low: b.low, close: b.close, volume: volumeOf(b.volume) });

const sameBar = (a: Bar, b: Bar) => a.open === b.open && a.high === b.high && a.low === b.low && a.close === b.close && a.volume === b.volume;
