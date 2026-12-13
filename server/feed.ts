// Fuentes de datos: WebSocket de Twelve Data, histórico REST y un feed simulado para desarrollar sin clave.
// Si a las 12:12 dan un feed propio, se añade aquí otro adaptador que llame a onTick().
import WebSocket from "ws";
import type { Candle, Tick } from "./store.js";

const API = "https://api.twelvedata.com";

export function twelveDataFeed(apiKey: string, symbols: string[], onTick: (t: Tick) => void, log = console.log) {
  let ws: WebSocket | null = null;
  let heartbeat: NodeJS.Timeout | undefined;
  let subscribed = new Set(symbols);

  const connect = () => {
    ws = new WebSocket(`wss://ws.twelvedata.com/v1/quotes/price?apikey=${apiKey}`);
    ws.on("open", () => {
      log(`[feed] conectado a Twelve Data, suscribiendo ${[...subscribed].join(",")}`);
      ws!.send(JSON.stringify({ action: "subscribe", params: { symbols: [...subscribed].join(",") } }));
      heartbeat = setInterval(() => ws?.send(JSON.stringify({ action: "heartbeat" })), 10_000);
    });
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.event === "price") {
        onTick({ symbol: m.symbol, price: Number(m.price), ts: Number(m.timestamp) });
      } else if (m.event === "subscribe-status") {
        log(`[feed] suscripción: ok=${JSON.stringify(m.success)} fallos=${JSON.stringify(m.fails)}`);
      } else if (m.event !== "heartbeat") {
        log("[feed]", m);
      }
    });
    ws.on("close", () => {
      clearInterval(heartbeat);
      log("[feed] cerrado, reconectando en 2 s");
      setTimeout(connect, 2000);
    });
    ws.on("error", (e) => log("[feed] error", e.message));
  };
  connect();

  return {
    subscribe(symbol: string) {
      if (subscribed.has(symbol)) return;
      subscribed.add(symbol);
      ws?.send(JSON.stringify({ action: "subscribe", params: { symbols: symbol } }));
    },
  };
}

const TD_INTERVAL: Record<string, string> = { "1m": "1min", "5m": "5min", "15m": "15min", "1h": "1h" };

/** Histórico por REST para rellenar el gráfico al arrancar. */
export async function fetchHistory(apiKey: string, symbol: string, interval: string, outputsize = 500): Promise<Candle[]> {
  const tdInterval = TD_INTERVAL[interval];
  if (!tdInterval) return [];
  const url = `${API}/time_series?symbol=${encodeURIComponent(symbol)}&interval=${tdInterval}&outputsize=${outputsize}&timezone=UTC&apikey=${apiKey}`;
  const res = await fetch(url);
  const j: any = await res.json();
  if (j.status !== "ok") throw new Error(`time_series ${symbol} ${interval}: ${j.message ?? res.status}`);
  return j.values
    .map((v: any) => ({
      time: Math.floor(Date.parse(v.datetime.replace(" ", "T") + "Z") / 1000),
      open: +v.open,
      high: +v.high,
      low: +v.low,
      close: +v.close,
      volume: v.volume ? +v.volume : 0,
    }))
    .reverse();
}

/** Paseo aleatorio con varios ticks por segundo. */
export function mockFeed(symbols: string[], onTick: (t: Tick) => void) {
  const base: Record<string, number> = { "BTC/USD": 98000, "ETH/USD": 3600, "EUR/USD": 1.08 };
  const px = new Map(symbols.map((s) => [s, base[s] ?? 100]));
  setInterval(() => {
    for (const s of px.keys()) {
      const p = px.get(s)! * (1 + (Math.random() - 0.5) * 0.0008);
      px.set(s, p);
      onTick({ symbol: s, price: p, ts: Date.now() / 1000, volume: Math.random() * 3 });
    }
  }, 200);
  return {
    subscribe(symbol: string) {
      if (!px.has(symbol)) px.set(symbol, 100);
    },
  };
}
