import "dotenv/config";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Fastify from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import type { WebSocket } from "ws";
import { Store, INTERVALS, type Candle } from "./store.js";
import { fetchHistory, mockFeed, twelveDataFeed } from "./feed.js";
import { openapi, llmsTxt } from "./agent-docs.js";

const PORT = Number(process.env.PORT ?? 3000);
const KEY = process.env.TWELVEDATA_API_KEY ?? "";
const MOCK = !KEY || process.env.MOCK_FEED === "1";
const SYMBOLS = (process.env.SYMBOLS ?? "BTC/USD,ETH/USD").split(",").map((s) => s.trim()).filter(Boolean);

const app = Fastify({ logger: { level: "info" } });
await app.register(cors);
await app.register(websocket);

const store = new Store();

// Suscriptores: navegadores por WebSocket y agentes por SSE.
type Sub = { symbol: string; interval: string; send: (msg: unknown) => void };
const subs = new Set<Sub>();

const feed = MOCK
  ? mockFeed(SYMBOLS, onTick)
  : twelveDataFeed(KEY, SYMBOLS, onTick, (...a) => app.log.info(a.map(String).join(" ")));
app.log.info(MOCK ? "Feed SIMULADO (sin TWELVEDATA_API_KEY o MOCK_FEED=1)" : "Feed Twelve Data en vivo");

function onTick(t: { symbol: string; price: number; ts: number; volume?: number }) {
  const updated = store.add(t);
  for (const s of subs) {
    if (s.symbol !== t.symbol) continue;
    const candle = updated[s.interval];
    if (candle) s.send({ type: "candle", symbol: t.symbol, interval: s.interval, price: t.price, ts: t.ts, candle });
  }
}

async function ensureSymbol(symbol: string) {
  feed.subscribe(symbol);
  if (MOCK || store.candles(symbol, "1m", 1).length) return;
  for (const iv of ["1m", "5m", "15m", "1h"]) {
    try {
      store.seed(symbol, iv, await fetchHistory(KEY, symbol, iv));
    } catch (e) {
      app.log.warn((e as Error).message);
    }
  }
}
await Promise.all(SYMBOLS.map(ensureSymbol));

function checkInterval(interval: string) {
  if (!INTERVALS[interval]) throw Object.assign(new Error(`interval debe ser uno de ${Object.keys(INTERVALS).join(", ")}`), { statusCode: 400 });
}

// ---------- API REST (para la web y para agentes) ----------
app.get("/api/health", async () => ({ ok: true, feed: MOCK ? "mock" : "twelvedata", symbols: store.symbols() }));

app.get("/api/symbols", async () =>
  store.symbols().map((symbol) => {
    const t = store.lastTick(symbol);
    return { symbol, price: t?.price ?? null, ts: t?.ts ?? null };
  }),
);

app.get<{ Querystring: { symbol: string } }>("/api/quote", async (req, reply) => {
  const t = store.lastTick(req.query.symbol);
  if (!t) return reply.code(404).send({ error: "símbolo sin datos", symbols: store.symbols() });
  const day = store.candles(req.query.symbol, "1h", 24);
  const open = day[0]?.open ?? t.price;
  return { symbol: t.symbol, price: t.price, ts: t.ts, change_24h_pct: ((t.price - open) / open) * 100 };
});

app.get<{ Querystring: { symbol: string; interval?: string; limit?: string } }>("/api/candles", async (req) => {
  const interval = req.query.interval ?? "1m";
  checkInterval(interval);
  await ensureSymbol(req.query.symbol);
  const candles: Candle[] = store.candles(req.query.symbol, interval, Math.min(Number(req.query.limit ?? 500), 2000));
  return { symbol: req.query.symbol, interval, candles };
});

// Streaming para agentes: Server-Sent Events, fácil de consumir con curl.
app.get<{ Querystring: { symbol: string; interval?: string } }>("/api/stream", async (req, reply) => {
  const interval = req.query.interval ?? "1m";
  checkInterval(interval);
  await ensureSymbol(req.query.symbol);
  reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", Connection: "keep-alive" });
  const sub: Sub = { symbol: req.query.symbol, interval, send: (m) => reply.raw.write(`data: ${JSON.stringify(m)}\n\n`) };
  subs.add(sub);
  req.raw.on("close", () => subs.delete(sub));
});

// WebSocket para la web: el cliente manda {symbol, interval} y recibe velas en vivo.
app.register(async (f) => {
  f.get("/ws", { websocket: true }, (socket: WebSocket) => {
    let sub: Sub | null = null;
    socket.on("message", async (raw) => {
      const { symbol, interval } = JSON.parse(raw.toString());
      if (!symbol || !INTERVALS[interval]) return;
      if (sub) subs.delete(sub);
      await ensureSymbol(symbol);
      sub = { symbol, interval, send: (m) => socket.readyState === 1 && socket.send(JSON.stringify(m)) };
      subs.add(sub);
      socket.send(JSON.stringify({ type: "snapshot", symbol, interval, candles: store.candles(symbol, interval) }));
    });
    socket.on("close", () => sub && subs.delete(sub));
  });
});

// Descubrimiento para agentes de IA.
app.get("/openapi.json", async () => openapi);
app.get("/llms.txt", async (_req, reply) => reply.type("text/plain; charset=utf-8").send(llmsTxt));

// En producción sirve la web compilada.
const dist = resolve("dist");
if (existsSync(dist)) {
  await app.register(fastifyStatic, { root: dist });
  app.setNotFoundHandler((req, reply) => (req.url.startsWith("/api") ? reply.code(404).send({ error: "not found" }) : reply.sendFile("index.html")));
}

await app.listen({ port: PORT, host: "0.0.0.0" });
