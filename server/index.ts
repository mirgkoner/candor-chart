// Single Fastify process: one upstream Twelve Data WebSocket fanned out to browsers on /ws,
// REST history from a shared in-memory store, per-client chaos mode, and the static demo.
import "dotenv/config";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import Fastify, { type FastifyReply } from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import type { WebSocket } from "ws";
import { BarStore } from "./store.js";
import { mockFeed, restStats, twelveDataFeed, UpstreamError } from "./feed.js";
import { History, INTERVALS } from "./history.js";
import { parseChaos, Session } from "./session.js";
import { llmsTxt, openapi } from "./agent-docs.js";

const PORT = Number(process.env.PORT ?? 3000);
const KEY = process.env.TWELVEDATA_API_KEY?.trim() || "";
const MOCK = !KEY || process.env.MOCK_FEED === "1";
// Crypto trades 24/7; anything listed in SYMBOLS is appended (e.g. forex for weekdays).
const DEFAULT_SYMBOLS = ["BTC/USD", "ETH/USD", "SOL/USD", "XRP/USD", "DOGE/USD", "ADA/USD", "LTC/USD", "AVAX/USD"];
const SYMBOLS = [...new Set([...DEFAULT_SYMBOLS, ...(process.env.SYMBOLS ?? "").split(",").map((s) => s.trim()).filter(Boolean)])];
const MAX_SUBS_PER_CLIENT = 20;

const app = Fastify({ logger: { level: "info" }, disableRequestLogging: true });
const log = (m: string) => app.log.info(m);
await app.register(cors);
await app.register(websocket, { options: { maxPayload: 4096 } });

const store = new BarStore();
const history = new History(store, MOCK ? null : KEY, log);

// ---------------------------------------------------------------- live fan-out

type TickMsg = { type: "tick"; symbol: string; seq: number; time: number; price: number; volume?: number };
const seqs = new Map<string, number>();
const lastTick = new Map<string, TickMsg>();
const sessions = new Set<Session>();
const sse = new Map<string, Set<FastifyReply>>();
/** Where each symbol's live prices come from. A symbol the TD plan rejects falls back to mock. */
const source = new Map<string, "twelvedata" | "mock">();

function publish(symbol: string, price: number, volume?: number) {
  // Arrival time: the TD timestamp is only the bar minute, so this is the best "when" we have.
  const time = Date.now() / 1000;
  const seq = (seqs.get(symbol) ?? 0) + 1;
  seqs.set(symbol, seq);
  store.applyTick(symbol, time, price, volume);
  const msg: TickMsg = { type: "tick", symbol, seq, time: Math.round(time * 1000) / 1000, price };
  if (volume != null) msg.volume = volume;
  lastTick.set(symbol, msg);
  const json = JSON.stringify(msg);
  for (const s of sessions) if (s.subs.has(symbol)) s.deliverTick(symbol, json);
  for (const r of sse.get(symbol) ?? []) r.raw.write(`data: ${json}\n\n`);
}

const mock = mockFeed(publish);
const td = MOCK ? null : twelveDataFeed(KEY, publish, (fails) => fails.forEach((s) => startMock(s, "rejected by Twelve Data plan")), log);
log(MOCK ? "Feed: SIMULATED (no TWELVEDATA_API_KEY or MOCK_FEED=1)" : "Feed: Twelve Data live");

async function startMock(symbol: string, why: string) {
  if (mock.has(symbol)) return;
  source.set(symbol, "mock");
  if (!MOCK) log(`[feed] ${symbol}: simulated prices (${why})`);
  await history.ensureSeeded(symbol).catch(() => {});
  mock.start(symbol, store.last(symbol)?.close ?? 100);
}

/** Start the live feed for a symbol (idempotent). */
function activate(symbol: string) {
  if (source.has(symbol)) return;
  if (MOCK) return void startMock(symbol, "mock mode");
  source.set(symbol, "twelvedata");
  td!.subscribe(symbol);
  history.ensureSeeded(symbol).catch((e) => log(`[history] seed ${symbol} failed: ${(e as Error).message}`));
}

// Mock mode is free: warm every symbol so history and ticks line up from the first request.
if (MOCK) await Promise.all(SYMBOLS.map((s) => history.ensureSeeded(s).then(() => activate(s))));

// ---------------------------------------------------------------- REST

const badRequest = (message: string) => Object.assign(new Error(message), { statusCode: 400 });

function checkSymbol(symbol: string | undefined) {
  if (!symbol || !SYMBOLS.includes(symbol)) throw badRequest(`unknown symbol "${symbol ?? ""}"; one of ${SYMBOLS.join(", ")}`);
  return symbol;
}

/** Unix seconds, or "YYYY-MM-DD[ HH:mm[:ss]]" in UTC. */
function parseDate(v: string | undefined, name: string): number | undefined {
  if (v == null || v === "") return undefined;
  const n = /^\d+(\.\d+)?$/.test(v) ? Number(v) : Date.parse(`${v.replace(" ", "T")}${v.length <= 10 ? "T00:00:00" : ""}Z`) / 1000;
  if (!Number.isFinite(n)) throw badRequest(`${name} must be unix seconds or "YYYY-MM-DD HH:mm:ss" (UTC)`);
  return n;
}

app.get("/api/health", async () => ({
  ok: true,
  feed: MOCK ? "mock" : "twelvedata",
  upstream: td?.status() ?? null,
  rest: { ...restStats },
  clients: sessions.size,
  uptime: Math.round(process.uptime()),
}));

app.get("/api/symbols", async () => ({
  symbols: SYMBOLS.map((symbol) => {
    const t = lastTick.get(symbol);
    return { symbol, source: source.get(symbol) ?? (MOCK ? "mock" : "twelvedata"), price: t?.price ?? null, time: t?.time ?? null, seq: t?.seq ?? null };
  }),
}));

app.get<{ Querystring: { symbol?: string } }>("/api/quote", async (req, reply) => {
  const symbol = checkSymbol(req.query.symbol);
  activate(symbol);
  const t = lastTick.get(symbol);
  if (!t) return reply.code(404).send({ error: "no live price yet, retry in a few seconds" });
  return { symbol, price: t.price, time: t.time, seq: t.seq, source: source.get(symbol) };
});

app.get<{ Querystring: Record<string, string | undefined> }>("/api/history", async (req, reply) => {
  const symbol = checkSymbol(req.query.symbol);
  const interval = req.query.interval ?? "1min";
  if (!INTERVALS[interval]) throw badRequest(`interval must be one of ${Object.keys(INTERVALS).join(", ")}`);
  const outputsize = Math.min(5000, Math.max(1, Math.floor(Number(req.query.outputsize ?? 1000)) || 1000));
  const start = parseDate(req.query.start_date, "start_date");
  const end = parseDate(req.query.end_date, "end_date");
  activate(symbol);
  try {
    const { bars, more } = await history.get({ symbol, interval, outputsize, start, end });
    // Old pages never change; the live edge does.
    const old = end != null && end < Date.now() / 1000 - 3600;
    reply.header("Cache-Control", old ? "public, max-age=300" : "no-store");
    return { symbol, interval, source: source.get(symbol), more, bars };
  } catch (e) {
    if (e instanceof UpstreamError) return reply.code(e.code === 429 ? 429 : 502).send({ error: e.message });
    throw e;
  }
});

// Server-Sent Events for agents and curl: one JSON tick per event.
app.get<{ Querystring: { symbol?: string } }>("/api/stream", (req, reply) => {
  const symbol = checkSymbol(req.query.symbol);
  activate(symbol);
  reply.hijack();
  reply.raw.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", "X-Accel-Buffering": "no", Connection: "keep-alive" });
  reply.raw.write(": connected\n\n");
  let set = sse.get(symbol);
  if (!set) sse.set(symbol, (set = new Set()));
  set.add(reply);
  const keepAlive = setInterval(() => reply.raw.write(": keep-alive\n\n"), 15_000);
  req.raw.on("close", () => {
    clearInterval(keepAlive);
    set.delete(reply);
  });
});

app.get("/openapi.json", async () => openapi);
app.get("/llms.txt", async (_req, reply) => reply.type("text/plain; charset=utf-8").send(llmsTxt));
app.get("/favicon.ico", async (_req, reply) => reply.code(204).send());

// ---------------------------------------------------------------- browser WebSocket

// Protocol (JSON text frames):
//   client -> {op:'sub', symbol} | {op:'unsub', symbol} | {op:'chaos', dup, reorder, drop, disconnectEvery, blackout} | {op:'ping', t}
//   server -> {type:'hello'} | {type:'subscribed', symbol, seq, source} | {type:'tick', symbol, seq, time, price, volume?}
//             | {type:'pong', t, srv, chaos} | {type:'chaos', ...} | {type:'error', message}
app.register(async (f) => {
  f.get<{ Querystring: { chaos?: string } }>("/ws", { websocket: true }, (socket: WebSocket, req) => {
    const s = new Session(socket);
    sessions.add(s);
    if (req.query.chaos) s.setChaos(parseChaos(req.query.chaos));
    s.send({ type: "hello", feed: MOCK ? "mock" : "twelvedata", symbols: SYMBOLS, chaos: s.chaosState() });

    socket.on("message", (raw) => {
      let m: any;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return s.send({ type: "error", message: "invalid JSON" });
      }
      switch (m?.op) {
        case "sub": {
          if (!SYMBOLS.includes(m.symbol)) return s.send({ type: "error", message: `unknown symbol ${m.symbol}` });
          if (s.subs.size >= MAX_SUBS_PER_CLIENT && !s.subs.has(m.symbol)) return s.send({ type: "error", message: "too many subscriptions" });
          s.subs.add(m.symbol);
          activate(m.symbol);
          return s.send({ type: "subscribed", symbol: m.symbol, seq: seqs.get(m.symbol) ?? 0, source: source.get(m.symbol) });
        }
        case "unsub":
          s.subs.delete(m.symbol);
          return s.send({ type: "unsubscribed", symbol: m.symbol });
        case "chaos":
          s.setChaos(parseChaos(m, s.chaos));
          return s.send({ type: "chaos", ...s.chaosState() });
        case "ping":
          return s.send({ type: "pong", t: m.t, srv: Date.now(), chaos: { ...s.chaosState(), ...s.counters } });
        default:
          return s.send({ type: "error", message: `unknown op ${m?.op}` });
      }
    });
    socket.on("close", () => {
      s.dispose();
      sessions.delete(s);
    });
    socket.on("error", () => {});
  });
});

// ---------------------------------------------------------------- static files

// Files are not content-hashed, so let the browser revalidate (ETag) instead of caching blindly.
const revalidate = (reply: FastifyReply) => void reply.header("Cache-Control", "no-cache");
const demoDir = resolve("demo");
const distDir = resolve("dist");
await app.register(fastifyStatic, {
  root: demoDir,
  prefix: "/",
  index: "index.html",
  cacheControl: false,
  setHeaders: revalidate,
  // Only the HTML pages; the .ts sources are bundled into /dist/demo.
  allowedPath: (p) => p === "/" || /^\/[\w-]+\.html$/.test(p),
});
if (existsSync(distDir)) {
  await app.register(fastifyStatic, { root: distDir, prefix: "/dist/", decorateReply: false, cacheControl: false, setHeaders: revalidate });
} else {
  log("dist/ not found: run `npm run build` (or `npm run dev`) to build the library and demo bundles");
}

// ---------------------------------------------------------------- lifecycle

const shutdown = async () => {
  td?.close();
  mock.close();
  for (const set of sse.values()) for (const r of set) r.raw.end();
  await app.close();
  process.exit(0);
};
process.once("SIGINT", shutdown);
process.once("SIGTERM", shutdown);

await app.listen({ port: PORT, host: "0.0.0.0" });
