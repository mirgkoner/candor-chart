// History for /api/history. 1-minute bars come from the shared BarStore: one Twelve Data
// time_series call (outputsize 5000, 1 credit) seeds a symbol, live ticks extend it, and older
// pages are fetched once and kept. Coarser intervals are rolled up from 1-minute bars in mock
// mode, and passed through to Twelve Data (with a cache) in live mode.
import { aggregate, alignTo, BarStore, MAX_BARS, MINUTE, type Bar } from "./store.js";
import { mockBarsBefore, timeSeries } from "./feed.js";

export const INTERVALS: Record<string, number> = {
  "1min": 60,
  "5min": 300,
  "15min": 900,
  "30min": 1800,
  "1h": 3600,
  "4h": 14400,
  "1day": 86400,
};

const SEED_SIZE = 5000;
const TAIL_REFRESH_MS = 60_000;

export type HistoryQuery = { symbol: string; interval: string; outputsize: number; start?: number; end?: number };
export type HistoryResult = { bars: Bar[]; more: boolean; cached?: boolean };

export class History {
  private seeded = new Map<string, Promise<void>>();
  private lastTailRefresh = new Map<string, number>();
  private exhausted = new Set<string>();
  private inflightLeft = new Map<string, Promise<void>>();
  private cache = new Map<string, { at: number; ttl: number; p: Promise<Bar[]> }>();

  constructor(
    readonly store: BarStore,
    private apiKey: string | null,
    private log: (m: string) => void,
  ) {}

  get mock() {
    return !this.apiKey;
  }

  /** Make sure a symbol has its initial 1-minute history. Safe to call concurrently. */
  ensureSeeded(symbol: string): Promise<void> {
    let p = this.seeded.get(symbol);
    if (!p) {
      p = this.seed(symbol).catch((e) => {
        // Let a later request retry (e.g. after a rate limit).
        setTimeout(() => this.seeded.delete(symbol), 15_000);
        throw e;
      });
      this.seeded.set(symbol, p);
    }
    return p;
  }

  private async seed(symbol: string) {
    if (this.mock) {
      // Ends at the current minute; the live mock feed continues from the last close.
      const now = alignTo(Date.now() / 1000, MINUTE);
      const first = this.store.first(symbol);
      this.store.merge(symbol, mockBarsBefore(symbol, first?.time ?? now, first?.open, SEED_SIZE));
      return;
    }
    const bars = await timeSeries(this.apiKey!, { symbol, interval: "1min", outputsize: SEED_SIZE });
    this.store.merge(symbol, bars);
    this.lastTailRefresh.set(symbol, Date.now());
    this.log(`[history] seeded ${symbol} with ${bars.length} 1min bars`);
  }

  async get(q: HistoryQuery): Promise<HistoryResult> {
    await this.ensureSeeded(q.symbol);
    const sec = INTERVALS[q.interval];
    if (sec === MINUTE) return this.minute(q);
    if (this.mock) {
      // Roll up from 1-minute bars; load older 1-minute pages if the range needs them.
      const need = q.outputsize * (sec / MINUTE);
      await this.extendLeft(q.symbol, q.end ?? Infinity, need);
      const raw = this.store.range(q.symbol, q.start != null ? alignTo(q.start, sec) : -Infinity, q.end != null ? alignTo(q.end, sec) + sec - 1 : Infinity, need + sec / MINUTE);
      const bars = aggregate(raw, sec).filter((b) => (q.start == null || b.time >= q.start) && (q.end == null || b.time <= q.end));
      return { bars: bars.slice(-q.outputsize), more: !this.exhausted.has(q.symbol) };
    }
    return { bars: await this.passthrough(q), more: true };
  }

  private async minute(q: HistoryQuery): Promise<HistoryResult> {
    const end = q.end ?? Infinity;
    // Asking for the newest bars: fold in Twelve Data's view of the last minutes now and then.
    if (end >= Date.now() / 1000 - 120) await this.refreshTail(q.symbol);
    const startsBeforeStore = q.start == null || q.start < (this.store.first(q.symbol)?.time ?? Infinity);
    if (startsBeforeStore) await this.extendLeft(q.symbol, end, q.outputsize);
    const bars = this.store.range(q.symbol, q.start ?? -Infinity, end, q.outputsize);
    // `more`: older bars may exist upstream (the client can page left with end_date).
    const atOldest = !bars.length || bars[0].time <= (this.store.first(q.symbol)?.time ?? 0);
    const more = !this.exhausted.has(q.symbol) && !(atOldest && this.store.size(q.symbol) >= MAX_BARS);
    return { bars, more };
  }

  private async refreshTail(symbol: string) {
    if (this.mock) return;
    const last = this.lastTailRefresh.get(symbol) ?? 0;
    if (Date.now() - last < TAIL_REFRESH_MS) return;
    this.lastTailRefresh.set(symbol, Date.now());
    try {
      this.store.merge(symbol, await timeSeries(this.apiKey!, { symbol, interval: "1min", outputsize: 30 }));
    } catch (e) {
      this.log(`[history] tail refresh ${symbol} failed: ${(e as Error).message}`);
    }
  }

  /** Load one older page if fewer than `need` bars exist at or before `end`. At most one upstream call per request. */
  private async extendLeft(symbol: string, end: number, need: number) {
    if (this.exhausted.has(symbol) || this.store.size(symbol) >= MAX_BARS) return;
    if (this.store.countUntil(symbol, end) >= need) return;
    let p = this.inflightLeft.get(symbol);
    if (!p) {
      p = this.loadOlder(symbol, need).finally(() => this.inflightLeft.delete(symbol));
      this.inflightLeft.set(symbol, p);
    }
    await p;
  }

  private async loadOlder(symbol: string, need: number) {
    const first = this.store.first(symbol);
    if (!first) return;
    const n = Math.min(SEED_SIZE, Math.max(1000, need), MAX_BARS - this.store.size(symbol));
    const older = this.mock
      ? mockBarsBefore(symbol, first.time, first.open, n)
      : await timeSeries(this.apiKey!, { symbol, interval: "1min", outputsize: n, end: first.time - MINUTE });
    const fresh = older.filter((b) => b.time < first.time);
    if (!fresh.length) this.exhausted.add(symbol);
    else this.store.merge(symbol, fresh);
    this.log(`[history] ${symbol}: +${fresh.length} older 1min bars (store ${this.store.size(symbol)})`);
  }

  /** Live mode, interval above 1min: Twelve Data directly, cached (short for the live edge). */
  private passthrough(q: HistoryQuery): Promise<Bar[]> {
    const key = JSON.stringify(q);
    const hit = this.cache.get(key);
    if (hit && Date.now() - hit.at < hit.ttl) return hit.p;
    const live = q.end == null || q.end > Date.now() / 1000 - 3600;
    const p = timeSeries(this.apiKey!, q);
    p.catch(() => this.cache.delete(key));
    this.cache.set(key, { at: Date.now(), ttl: live ? 30_000 : 600_000, p });
    if (this.cache.size > 300) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }
}
