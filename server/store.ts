// In-memory 1-minute bars per symbol. REST history and the live feed share this store, so a
// browser that backfills after a reconnect gets exactly the bars the stream was building.
export type Bar = { time: number; open: number; high: number; low: number; close: number; volume: number };

export const MINUTE = 60;
/** ~41 days of 1-minute bars per symbol. Bounds memory and upstream credits. */
export const MAX_BARS = 60_000;

export const alignTo = (t: number, sec: number) => Math.floor(t / sec) * sec;

export class BarStore {
  private data = new Map<string, Bar[]>();

  bars(symbol: string): readonly Bar[] {
    return this.data.get(symbol) ?? [];
  }

  first(symbol: string): Bar | undefined {
    return this.data.get(symbol)?.[0];
  }

  last(symbol: string): Bar | undefined {
    const a = this.data.get(symbol);
    return a?.[a.length - 1];
  }

  size(symbol: string) {
    return this.data.get(symbol)?.length ?? 0;
  }

  /**
   * Merge authoritative bars (Twelve Data REST or the mock generator). Incoming wins for closed
   * bars; for the bar still forming we keep the widest range and our latest close.
   * Returns how many new bar slots were added.
   */
  merge(symbol: string, incoming: Bar[], formingTime = alignTo(Date.now() / 1000, MINUTE)): number {
    if (!incoming.length) return 0;
    const cur = this.data.get(symbol) ?? [];
    // Fast path: a page of strictly older bars (scrolling left).
    if (!cur.length || incoming[incoming.length - 1].time < cur[0].time) {
      const room = Math.max(0, MAX_BARS - cur.length);
      const add = incoming.slice(Math.max(0, incoming.length - room));
      this.data.set(symbol, add.concat(cur));
      return add.length;
    }
    const byTime = new Map(cur.map((b) => [b.time, b]));
    let added = 0;
    for (const b of incoming) {
      const old = byTime.get(b.time);
      if (!old) added++;
      if (old && b.time >= formingTime) {
        byTime.set(b.time, { ...b, high: Math.max(b.high, old.high), low: Math.min(b.low, old.low), close: old.close });
      } else byTime.set(b.time, b);
    }
    const merged = [...byTime.values()].sort((a, b) => a.time - b.time);
    this.data.set(symbol, merged.slice(-MAX_BARS));
    return added;
  }

  /** Remove every bar newer than `time` (all of them for -Infinity). */
  dropAfter(symbol: string, time: number) {
    const a = this.data.get(symbol);
    if (a) a.length = upperBound(a, time);
  }

  /** Apply a live price to the forming bar. Ticks for already closed bars are ignored. */
  applyTick(symbol: string, time: number, price: number, volume = 0) {
    let a = this.data.get(symbol);
    if (!a) this.data.set(symbol, (a = []));
    const t = alignTo(time, MINUTE);
    const last = a[a.length - 1];
    if (last && last.time === t) {
      last.high = Math.max(last.high, price);
      last.low = Math.min(last.low, price);
      last.close = price;
      last.volume = Math.round((last.volume + volume) * 1e6) / 1e6;
    } else if (!last || t > last.time) {
      a.push({ time: t, open: price, high: price, low: price, close: price, volume });
      if (a.length > MAX_BARS) a.shift();
    }
  }

  /** Bars with start <= time <= end, newest `limit` of them. Copies, so callers can't mutate the store. */
  range(symbol: string, start = -Infinity, end = Infinity, limit = 1000): Bar[] {
    const a = this.data.get(symbol) ?? [];
    const hi = upperBound(a, end);
    const lo = Math.max(lowerBound(a, start), hi - limit);
    return a.slice(lo, hi).map((b) => ({ ...b }));
  }

  /** How many stored bars have time <= end. */
  countUntil(symbol: string, end: number) {
    return upperBound(this.data.get(symbol) ?? [], end);
  }
}

/** First index with time >= t. */
function lowerBound(a: readonly Bar[], t: number) {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (a[m].time < t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** First index with time > t. */
function upperBound(a: readonly Bar[], t: number) {
  let lo = 0;
  let hi = a.length;
  while (lo < hi) {
    const m = (lo + hi) >>> 1;
    if (a[m].time <= t) lo = m + 1;
    else hi = m;
  }
  return lo;
}

/** Roll 1-minute bars up to a coarser interval (seconds, UTC-aligned). */
export function aggregate(bars: readonly Bar[], sec: number): Bar[] {
  if (sec <= MINUTE) return bars.map((b) => ({ ...b }));
  const out: Bar[] = [];
  for (const b of bars) {
    const t = alignTo(b.time, sec);
    const cur = out[out.length - 1];
    if (cur && cur.time === t) {
      cur.high = Math.max(cur.high, b.high);
      cur.low = Math.min(cur.low, b.low);
      cur.close = b.close;
      cur.volume += b.volume;
    } else out.push({ ...b, time: t });
  }
  return out;
}
