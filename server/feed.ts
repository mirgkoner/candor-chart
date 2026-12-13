// Upstream data sources: the Twelve Data WebSocket (one connection for the whole server),
// Twelve Data REST time_series, and a simulated feed for working without a key.
import WebSocket from "ws";
import { alignTo, MINUTE, type Bar } from "./store.js";

const REST = "https://api.twelvedata.com";
const WS_URL = "wss://ws.twelvedata.com/v1/quotes/price";

export type PriceHandler = (symbol: string, price: number, volume?: number) => void;

export interface FeedStatus {
  connected: boolean;
  reconnects: number;
  lastEventAt: number | null;
  subscribed: string[];
  failed: string[];
}

/**
 * One WebSocket to Twelve Data for every browser. Symbols are added on demand and kept.
 * The `timestamp` in TD price events is the bar minute, not the trade instant, so the caller
 * stamps each tick with its arrival time.
 */
export function twelveDataFeed(
  apiKey: string,
  h: {
    onPrice: PriceHandler;
    /** Symbols the plan refused to stream. */
    onFail: (symbols: string[]) => void;
    /** The socket came back after a drop: whatever happened meanwhile is missing from the stream. */
    onReconnect: () => void;
    log: (m: string) => void;
  },
) {
  const { onPrice, onFail, log } = h;
  let ws: WebSocket | null = null;
  let heartbeat: NodeJS.Timeout | undefined;
  let retry: NodeJS.Timeout | undefined;
  let attempt = 0;
  let closed = false;
  let everOpen = false;
  const st: FeedStatus = { connected: false, reconnects: 0, lastEventAt: null, subscribed: [], failed: [] };
  const wanted = new Set<string>();
  const failed = new Set<string>();

  const send = (m: unknown) => ws?.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
  const subscribe = (symbols: string[]) => symbols.length && send({ action: "subscribe", params: { symbols: symbols.join(",") } });

  const connect = () => {
    // Key in a header, never in the URL, so it can't leak into logs.
    ws = new WebSocket(WS_URL, { headers: { "X-TD-APIKEY": apiKey } });
    ws.on("open", () => {
      attempt = 0;
      st.connected = true;
      log(`[td] connected, subscribing ${[...wanted].join(",") || "(none yet)"}`);
      subscribe([...wanted]);
      if (everOpen) h.onReconnect();
      everOpen = true;
      heartbeat = setInterval(() => send({ action: "heartbeat" }), 10_000);
    });
    ws.on("message", (raw) => {
      // A frame already in flight when we closed must not count as a live price.
      if (closed) return;
      let m: any;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      st.lastEventAt = Date.now();
      if (m.event === "price" && Number.isFinite(+m.price)) {
        onPrice(m.symbol, +m.price);
      } else if (m.event === "subscribe-status") {
        const fails: string[] = (m.fails ?? []).map((f: any) => f.symbol ?? String(f));
        log(`[td] subscribe-status ${m.status}: ok=${(m.success ?? []).map((s: any) => s.symbol).join(",")} fails=${fails.join(",")}`);
        if (fails.length) {
          fails.forEach((s) => failed.add(s));
          onFail(fails);
        }
      } else if (m.event !== "heartbeat") {
        log(`[td] ${JSON.stringify(m).slice(0, 300)}`);
      }
    });
    ws.on("close", (code) => {
      clearInterval(heartbeat);
      st.connected = false;
      if (closed) return;
      // Exponential backoff with full jitter, capped at 30 s.
      const delay = Math.random() * Math.min(30_000, 1000 * 2 ** attempt++);
      st.reconnects++;
      log(`[td] closed (${code}), reconnecting in ${Math.round(delay)} ms`);
      retry = setTimeout(connect, delay);
    });
    ws.on("error", (e) => log(`[td] error ${e.message}`));
  };
  connect();

  return {
    subscribe(symbol: string) {
      if (wanted.has(symbol)) return;
      wanted.add(symbol);
      subscribe([symbol]);
    },
    status(): FeedStatus {
      return { ...st, subscribed: [...wanted].filter((s) => !failed.has(s)), failed: [...failed] };
    },
    close() {
      closed = true;
      clearInterval(heartbeat);
      clearTimeout(retry);
      ws?.close();
    },
  };
}

// ---------------------------------------------------------------- REST

export class UpstreamError extends Error {
  constructor(message: string, readonly code: number) {
    super(message);
  }
}

export const restStats = { calls: 0, errors: 0, lastError: "" as string };

/** Twelve Data time_series in UTC, oldest first. Dates are UTC seconds. One API credit per call. */
export async function timeSeries(
  apiKey: string,
  q: { symbol: string; interval: string; outputsize: number; start?: number; end?: number },
): Promise<Bar[]> {
  const p = new URLSearchParams({
    symbol: q.symbol,
    interval: q.interval,
    outputsize: String(q.outputsize),
    timezone: "UTC",
    order: "asc",
  });
  if (q.start != null) p.set("start_date", tdDate(q.start));
  if (q.end != null) p.set("end_date", tdDate(q.end));
  restStats.calls++;
  const res = await fetch(`${REST}/time_series?${p}`, { headers: { Authorization: `apikey ${apiKey}` }, signal: AbortSignal.timeout(15_000) });
  const j: any = await res.json().catch(() => ({}));
  if (j.status !== "ok") {
    // "No data is available" is not an error for us: it means we reached the start of history.
    if (j.code === 400 && /no data/i.test(j.message ?? "")) return [];
    restStats.errors++;
    restStats.lastError = `${j.code ?? res.status} ${j.message ?? ""}`.trim();
    throw new UpstreamError(`time_series ${q.symbol} ${q.interval}: ${restStats.lastError}`, j.code ?? res.status);
  }
  return (j.values ?? []).map((v: any) => ({
    time: parseUtc(v.datetime),
    open: +v.open,
    high: +v.high,
    low: +v.low,
    close: +v.close,
    volume: v.volume != null ? +v.volume : 0,
  }));
}

const pad = (n: number) => String(n).padStart(2, "0");
function tdDate(sec: number) {
  const d = new Date(sec * 1000);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())} ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())}`;
}
const parseUtc = (s: string) => Math.floor(Date.parse(s.length <= 10 ? `${s}T00:00:00Z` : `${s.replace(" ", "T")}Z`) / 1000);

// ---------------------------------------------------------------- mock

// Ballpark levels (December 2026) so a simulated chart has a believable scale. Only used when no
// real price was ever seen: after a fallback the simulator continues from the last real price.
const BASE: Record<string, number> = {
  "BTC/USD": 48000,
  "ETH/USD": 1500,
  "SOL/USD": 58,
  "XRP/USD": 0.79,
  "DOGE/USD": 0.049,
  "ADA/USD": 0.125,
  "LTC/USD": 40,
  "AVAX/USD": 5.8,
  "LINK/USD": 7.2,
  "BNB/USD": 450,
  "EUR/USD": 1.08,
};
/** Per-minute volatility (log return std dev). */
const volOf = (symbol: string) => (symbol.includes("/USD") && !symbol.startsWith("EUR") ? 0.0009 : 0.00012);

/** Small seeded PRNG so mock history is reproducible per symbol. */
function rng(seed: string) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return () => {
    h = (h + 0x6d2b79f5) | 0;
    let t = Math.imul(h ^ (h >>> 15), 1 | h);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** Round like a real quote: 2 decimals above 100, more for cheaper coins. */
const roundPx = (p: number) => {
  const d = p >= 100 ? 2 : p >= 1 ? 4 : 6;
  return Math.round(p * 10 ** d) / 10 ** d;
};
const gauss = (r: () => number) => Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());

/**
 * Mock history ending just before `untilTime` (exclusive), walking backwards from `openAt` so it
 * joins seamlessly with what comes after (the live feed or the newer page).
 */
export function mockBarsBefore(symbol: string, untilTime: number, openAt: number | undefined, n: number): Bar[] {
  const r = rng(`${symbol}:${untilTime}`);
  const vol = volOf(symbol);
  let price = openAt ?? BASE[symbol] ?? 100;
  const out: Bar[] = new Array(n);
  for (let i = n - 1; i >= 0; i--) {
    const close = price;
    const open = close * Math.exp(-gauss(r) * vol);
    const wick = () => Math.abs(gauss(r)) * vol * 0.6;
    const high = Math.max(open, close) * (1 + wick());
    const low = Math.min(open, close) * (1 - wick());
    const volume = Math.round(Math.exp(gauss(r) * 0.6) * 40 * 100) / 100;
    out[i] = { time: alignTo(untilTime, MINUTE) - (n - i) * MINUTE, open: roundPx(open), high: roundPx(high), low: roundPx(low), close: roundPx(close), volume };
    price = open;
  }
  return out;
}

/** Random walk, about one price per second per symbol with jitter, like the real crypto feed. */
export function mockFeed(onPrice: PriceHandler) {
  const timers = new Map<string, NodeJS.Timeout>();
  const prices = new Map<string, number>();
  const r = rng("live");
  const step = (symbol: string) => {
    const p = prices.get(symbol)! * Math.exp((gauss(r) * volOf(symbol)) / Math.sqrt(60));
    prices.set(symbol, p);
    onPrice(symbol, roundPx(p), Math.round(Math.exp(gauss(r)) * 0.4 * 100) / 100);
    timers.set(symbol, setTimeout(() => step(symbol), 600 + r() * 800));
  };
  return {
    start(symbol: string, lastPrice: number) {
      if (timers.has(symbol)) return;
      prices.set(symbol, lastPrice);
      timers.set(symbol, setTimeout(() => step(symbol), r() * 1000));
    },
    has: (symbol: string) => timers.has(symbol),
    stop(symbol: string) {
      clearTimeout(timers.get(symbol));
      timers.delete(symbol);
    },
    close() {
      timers.forEach(clearTimeout);
      timers.clear();
    },
  };
}
