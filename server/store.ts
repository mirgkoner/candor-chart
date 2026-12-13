// Guarda ticks en memoria y los agrega en velas OHLC por intervalo.
export type Tick = { symbol: string; price: number; ts: number; volume?: number }; // ts en segundos
export type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number };

export const INTERVALS: Record<string, number> = { "1s": 1, "5s": 5, "1m": 60, "5m": 300, "15m": 900, "1h": 3600 };
const MAX_CANDLES = 2000;

type Series = Map<string, Candle[]>; // intervalo -> velas ordenadas

export class Store {
  private data = new Map<string, Series>();
  private last = new Map<string, Tick>();

  symbols() {
    return [...this.data.keys()];
  }

  lastTick(symbol: string) {
    return this.last.get(symbol);
  }

  private series(symbol: string) {
    let s = this.data.get(symbol);
    if (!s) {
      s = new Map(Object.keys(INTERVALS).map((k) => [k, [] as Candle[]]));
      this.data.set(symbol, s);
    }
    return s;
  }

  /** Mete velas históricas (de la API REST) para un intervalo. */
  seed(symbol: string, interval: string, candles: Candle[]) {
    const arr = this.series(symbol).get(interval);
    if (!arr) return;
    const merged = new Map(arr.map((c) => [c.time, c]));
    for (const c of candles) if (!merged.has(c.time)) merged.set(c.time, c);
    const sorted = [...merged.values()].sort((a, b) => a.time - b.time).slice(-MAX_CANDLES);
    arr.splice(0, arr.length, ...sorted);
  }

  /** Aplica un tick a todas las velas; devuelve la vela actualizada de cada intervalo. */
  add(t: Tick) {
    this.last.set(t.symbol, t);
    const out: Record<string, Candle> = {};
    for (const [interval, secs] of Object.entries(INTERVALS)) {
      const arr = this.series(t.symbol).get(interval)!;
      const bucket = Math.floor(t.ts / secs) * secs;
      const cur = arr[arr.length - 1];
      if (cur && cur.time === bucket) {
        cur.high = Math.max(cur.high, t.price);
        cur.low = Math.min(cur.low, t.price);
        cur.close = t.price;
        cur.volume += t.volume ?? 0;
        out[interval] = cur;
      } else if (!cur || bucket > cur.time) {
        const c = { time: bucket, open: t.price, high: t.price, low: t.price, close: t.price, volume: t.volume ?? 0 };
        arr.push(c);
        if (arr.length > MAX_CANDLES) arr.shift();
        out[interval] = c;
      }
    }
    return out;
  }

  candles(symbol: string, interval: string, limit = 500) {
    return (this.data.get(symbol)?.get(interval) ?? []).slice(-limit);
  }
}
