// History for /api/history. 1-minute bars live in the shared BarStore: one Twelve Data
// time_series call (outputsize 5000, 1 credit) seeds a symbol, live ticks extend it, reconcile()
// overwrites what the stream built with Twelve Data's closed bars, and older pages are fetched
// once and kept. Coarser intervals are always rolled up from the stored 1-minute bars.
import { aggregate, alignTo, BarStore, MAX_BARS, MINUTE, type Bar } from "./store.js";
import { mockBarsBefore, timeSeries } from "./feed.js";

export const INTERVALS: Record<string, number> = {
  "1min": 60,
  "5min": 300,
  "15min": 900,
  "30min": 1800,
  "1h": 3600,
  "2h": 7200,
  "4h": 14400,
  "1day": 86400,
};

const SEED_SIZE = 5000;
/** Twelve Data may still touch a bar for a few seconds after its minute ends. */
const SETTLE_S = 5;

export type HistoryQuery = { symbol: string; interval: string; outputsize: number; start?: number; end?: number };
export type HistoryResult = { bars: Bar[]; more: boolean };

export class History {
  private seeded = new Map<string, Promise<void>>();
  private exhausted = new Set<string>();
  private inflightLeft = new Map<string, Promise<void>>();
  /** Open time of the newest closed 1-minute bar that came from Twelve Data REST. */
  private reconciled = new Map<string, number>();
  /** Symbols whose stored bars are simulated end to end (Twelve Data never gave us any). */
  private simulated = new Set<string>();
  /** Twelve Data is unusable right now: serve what the store has and call nothing. */
  upstreamDown = false;

  constructor(
    readonly store: BarStore,
    private apiKey: string | null,
    private log: (m: string) => void,
    /** Replaceable in tests. */
    private fetchBars: typeof timeSeries = timeSeries,
  ) {}

  get mock() {
    return !this.apiKey;
  }

  private isSim(symbol: string) {
    return this.mock || this.simulated.has(symbol);
  }

  /**
   * 1-minute bars up to this open time (inclusive) are final. Mock mode: every closed bar, since
   * there is nothing to reconcile against. Live mode: the newest closed bar Twelve Data REST gave
   * us. It stops advancing while a symbol runs on simulated prices, so a client never shows a
   * simulated bar as confirmed.
   */
  reconciledThrough(symbol: string): number | null {
    if (!this.mock) return this.reconciled.get(symbol) ?? null;
    const forming = alignTo(Date.now() / 1000, MINUTE);
    return this.store.range(symbol, -Infinity, forming - 1, 1)[0]?.time ?? null;
  }

  /** Make sure a symbol has its initial 1-minute history. Safe to call concurrently. */
  ensureSeeded(symbol: string): Promise<void> {
    let p = this.seeded.get(symbol);
    if (!p) {
      p = this.seed(symbol);
      this.seeded.set(symbol, p);
      // Let a later request retry (e.g. after a rate limit), unless something reseeded meanwhile.
      p.catch(() => setTimeout(() => this.seeded.get(symbol) === p && this.seeded.delete(symbol), 15_000).unref());
    }
    return p;
  }

  private async seed(symbol: string) {
    if (this.isSim(symbol)) return this.seedMock(symbol);
    const bars = await this.fetchBars(this.apiKey!, { symbol, interval: "1min", outputsize: SEED_SIZE });
    this.absorb(symbol, bars);
    this.log(`[history] seeded ${symbol} with ${bars.length} 1min bars`);
  }

  /** Simulated bars ending where the store begins (or now), so they join what the feed builds. */
  private seedMock(symbol: string) {
    const first = this.store.first(symbol);
    this.store.merge(symbol, mockBarsBefore(symbol, first?.time ?? alignTo(Date.now() / 1000, MINUTE), first?.open, SEED_SIZE));
  }

  /**
   * Fallback for a symbol Twelve Data never gave us history for: simulated bars walking back from
   * the first price we have. A symbol that has real history keeps it and gets no simulated pages.
   */
  seedSimulated(symbol: string) {
    if (this.reconciled.has(symbol) || this.simulated.has(symbol)) return;
    this.simulated.add(symbol);
    this.seedMock(symbol);
    this.seeded.set(symbol, Promise.resolve());
  }

  /** Real data is back: forget what the simulator wrote, so reconcile() refills that span from REST. */
  dropSimulated(symbol: string) {
    const through = this.reconciled.get(symbol);
    this.store.dropAfter(symbol, through ?? -Infinity);
    if (through == null) {
      this.simulated.delete(symbol);
      this.seeded.delete(symbol);
      this.exhausted.delete(symbol);
    }
  }

  /**
   * Ask Twelve Data for everything since the last reconciled bar (1 credit) and let it overwrite
   * what the stream built. Run after an upstream reconnect, it also fills the minutes we missed.
   */
  async reconcile(symbol: string) {
    if (this.isSim(symbol)) return;
    const from = this.reconciled.get(symbol);
    if (from == null) return this.ensureSeeded(symbol); // seeding is the first reconciliation
    const bars = await this.fetchBars(this.apiKey!, { symbol, interval: "1min", outputsize: SEED_SIZE, start: from });
    // A full page means the backlog may not fit in it. Drop our own bars for that span so nothing
    // unconfirmed can sit below reconciledThrough; a gap is honest, a stale bar is not.
    if (from != null && bars.length >= SEED_SIZE) this.store.dropAfter(symbol, from);
    this.absorb(symbol, bars);
  }

  /** Merge REST bars and advance reconciledThrough to the newest one that is safely closed. */
  private absorb(symbol: string, bars: Bar[]) {
    this.store.merge(symbol, bars);
    const now = Date.now() / 1000;
    for (let i = bars.length - 1; i >= 0; i--) {
      if (bars[i].time + MINUTE + SETTLE_S > now) continue;
      this.reconciled.set(symbol, Math.max(bars[i].time, this.reconciled.get(symbol) ?? 0));
      break;
    }
  }

  async get(q: HistoryQuery): Promise<HistoryResult> {
    await this.ensureSeeded(q.symbol);
    const sec = INTERVALS[q.interval];
    const per = sec / MINUTE;
    // Every interval is served from 1-minute bars, so a coarser bar needs `per` of them.
    const need = q.outputsize * per;
    const lo = q.start != null ? alignTo(q.start, sec) : -Infinity;
    const hi = q.end != null ? alignTo(q.end, sec) + sec - 1 : Infinity;
    if (lo < (this.store.first(q.symbol)?.time ?? Infinity)) await this.extendLeft(q.symbol, hi, need);
    const raw = this.store.range(q.symbol, lo, hi, need + per);
    const bars = aggregate(raw, sec).filter((b) => (q.start == null || b.time >= q.start) && (q.end == null || b.time <= q.end));
    // `more`: older bars may exist (the client can page left with end_date).
    const page = bars.slice(-q.outputsize);
    const olderStored = !!page.length && (this.store.first(q.symbol)?.time ?? Infinity) < page[0].time;
    const more = olderStored || (!this.exhausted.has(q.symbol) && this.canExtend(q.symbol));
    return { bars: page, more };
  }

  private canExtend(symbol: string) {
    return this.store.size(symbol) < MAX_BARS && (this.isSim(symbol) || !this.upstreamDown);
  }

  /** Load one older page if fewer than `need` bars exist at or before `end`. At most one upstream call per request. */
  private async extendLeft(symbol: string, end: number, need: number) {
    if (this.exhausted.has(symbol) || !this.canExtend(symbol)) return;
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
    const older = this.isSim(symbol)
      ? mockBarsBefore(symbol, first.time, first.open, n)
      : await this.fetchBars(this.apiKey!, { symbol, interval: "1min", outputsize: n, end: first.time - MINUTE });
    const fresh = older.filter((b) => b.time < first.time);
    if (!fresh.length) this.exhausted.add(symbol);
    else this.store.merge(symbol, fresh);
    this.log(`[history] ${symbol}: +${fresh.length} older 1min bars (store ${this.store.size(symbol)})`);
  }
}
