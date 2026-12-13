// Single Fastify process: one upstream Twelve Data WebSocket fanned out to browsers on /ws,
// REST history from a shared in-memory store, per-client chaos mode, and the static demo.
import "dotenv/config";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import Fastify, { LogController, type FastifyError, type FastifyReply } from "fastify";
import cors from "@fastify/cors";
import websocket from "@fastify/websocket";
import fastifyStatic from "@fastify/static";
import type { WebSocket } from "ws";
import { alignTo, BarStore } from "./store.js";
import { mockFeed, restStats, timeSeries, twelveDataFeed, UpstreamError } from "./feed.js";
import { History, INTERVALS } from "./history.js";
import { parseChaos, Session } from "./session.js";
import { llmsTxt, openapi } from "./agent-docs.js";

const PORT = Number(process.env.PORT ?? 3000);
const KEY = process.env.TWELVEDATA_API_KEY?.trim() || "";
const MOCK = !KEY || process.env.MOCK_FEED === "1";
// The deploy script writes the commit into a COMMIT file next to package.json; changing an app
// setting instead would restart the host in the middle of a deployment.
const COMMIT = (existsSync("COMMIT") ? readFileSync("COMMIT", "utf8").trim() : "") || process.env.GIT_SHA?.trim() || null;
// Crypto trades 24/7; anything listed in SYMBOLS is appended (e.g. forex for weekdays).
const DEFAULT_SYMBOLS = ["BTC/USD", "ETH/USD", "SOL/USD", "XRP/USD", "DOGE/USD", "ADA/USD", "LTC/USD", "AVAX/USD"];
const SYMBOLS = [...new Set([...DEFAULT_SYMBOLS, ...(process.env.SYMBOLS ?? "").split(",").map((s) => s.trim()).filter(Boolean)])];
const MAX_SUBS_PER_CLIENT = 20;

/** Background REST calls go out one at a time, this far apart, so a burst can't trip the per-minute limit. */
const REST_SPACING_MS = 300;
/** How far into each minute the reconciliation round starts. */
const ROUND_OFFSET_MS = 40_000;
/** Symbols nobody is watching are reconciled every this many one-minute rounds. */
const IDLE_ROUNDS = 5;
/** No real price for this long means the feed is gone (crypto ticks about once a second). */
const SILENCE_MS = 60_000;
const RETRY_REAL_MS = 5 * 60_000;
const SIM_NOTICE = "SIMULATED DATA: random-walk prices, not market data";

const app = Fastify({ logger: { level: "info" }, logController: new LogController({ disableRequestLogging: true }) });
const log = (m: string) => app.log.info(m);

// One error shape for every status: { "error": "<what to fix>" }.
app.setErrorHandler((err: FastifyError, _req, reply) => {
  const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
  if (status >= 500) app.log.error(err);
  reply.code(status).send({ error: status >= 500 ? "internal error, retry in a few seconds" : err.message });
});
app.setNotFoundHandler((req, reply) => {
  reply.code(404).send({ error: `no route ${req.method} ${req.url.slice(0, 120)}; the API is described in /llms.txt and /openapi.json` });
});

await app.register(cors);
await app.register(websocket, { options: { maxPayload: 4096 } });

const store = new BarStore();
const history = new History(store, MOCK ? null : KEY, log);

// ---------------------------------------------------------------- live fan-out

type TickMsg = { type: "tick"; symbol: string; seq: number; time: number; price: number; volume?: number };
type Source = "twelvedata" | "mock";
const seqs = new Map<string, number>();
/**
 * Sequence numbers start at the boot time in centiseconds, not at 1, so they keep growing across
 * a restart (the counter is in memory) as long as a symbol averages under 100 ticks a second.
 * A client that reconnects after a deploy must not see old numbers again and take fresh ticks
 * for replays.
 */
const SEQ_BASE = Math.floor(Date.now() / 10);
const lastTick = new Map<string, TickMsg>();
const sessions = new Set<Session>();
const sse = new Map<string, Set<FastifyReply>>();
/** Where each symbol's live prices come from right now. */
const source = new Map<string, Source>();
/** Symbols the Twelve Data plan refuses: simulated for good, not part of a fallback. */
const rejected = new Set<string>();
/** Set while Twelve Data is unusable and every symbol runs on labelled simulated prices. */
let degraded: { reason: string; since: number } | null = null;

function publish(symbol: string, price: number, volume?: number) {
  // Arrival time: the TD timestamp is only the bar minute, so this is the best "when" we have.
  const time = Date.now() / 1000;
  const seq = (seqs.get(symbol) ?? SEQ_BASE) + 1;
  seqs.set(symbol, seq);
  store.applyTick(symbol, time, price, volume);
  const msg: TickMsg = { type: "tick", symbol, seq, time: Math.round(time * 1000) / 1000, price };
  if (volume != null) msg.volume = volume;
  lastTick.set(symbol, msg);
  const json = JSON.stringify(msg);
  for (const s of sessions) if (s.subs.has(symbol)) s.deliverTick(symbol, json);
  for (const r of sse.get(symbol) ?? []) r.raw.write(`data: ${json}\n\n`);
}

/** Record a symbol's source and tell whoever is watching it when it changes under them. */
function setSource(symbol: string, to: Source) {
  const from = source.get(symbol);
  source.set(symbol, to);
  if (from === undefined || from === to) return;
  const json = JSON.stringify({ type: "source", symbol, source: to });
  for (const s of sessions) if (s.subs.has(symbol)) s.send(json);
  // A named event, so SSE clients that only read ticks with onmessage are not disturbed.
  for (const r of sse.get(symbol) ?? []) r.raw.write(`event: source\ndata: ${json}\n\n`);
}

const mock = mockFeed(publish);

/**
 * Run a symbol on simulated prices. The walk continues from the last price we saw, so the chart
 * does not jump. Simulated bars do land in the store (history and stream must agree for backfill),
 * but they are never passed off as real: reconciledThrough stops advancing for the symbol, so
 * clients keep them unconfirmed, and recover() deletes them once Twelve Data is back.
 */
function startMock(symbol: string, why: string) {
  if (mock.has(symbol)) return;
  if (!MOCK && !degraded) log(`[feed] ${symbol}: SIMULATED prices (${why})`);
  setSource(symbol, "mock");
  history.seedSimulated(symbol);
  mock.start(symbol, store.last(symbol)?.close ?? 100);
}

// ---------------------------------------------------------------- Twelve Data: feed, fallback, reconciliation

let td: ReturnType<typeof twelveDataFeed> | null = null;
let tdOpenedAt = 0;
let lastRealAt = Date.now();

function openTd() {
  tdOpenedAt = Date.now();
  td = twelveDataFeed(KEY, {
    onPrice(symbol, price) {
      if (!source.has(symbol) || rejected.has(symbol)) return;
      lastRealAt = Date.now();
      if (degraded) recover();
      publish(symbol, price);
    },
    onFail(symbols) {
      for (const s of symbols) {
        rejected.add(s);
        startMock(s, "rejected by the Twelve Data plan");
      }
    },
    onReconnect() {
      // Whatever traded while the socket was down is missing from the stream; REST has it.
      for (const s of SYMBOLS) if (source.get(s) === "twelvedata") background("reconcile after reconnect", s, () => history.reconcile(s));
    },
    log,
  });
  for (const s of SYMBOLS) if (!rejected.has(s)) td.subscribe(s);
}

function closeTd() {
  td?.close();
  td = null;
}

/** Twelve Data is unusable (dead key, outage): switch every symbol to labelled simulated prices. */
function degrade(reason: string) {
  if (MOCK || degraded) return;
  degraded = { reason, since: Math.round(Date.now() / 1000) };
  app.log.warn(`[feed] DEGRADED: ${reason}. Serving SIMULATED prices, retrying Twelve Data every ${RETRY_REAL_MS / 60_000} min`);
  history.upstreamDown = true;
  closeTd();
  for (const s of SYMBOLS) startMock(s, reason);
}

/** First real price after a fallback: back to Twelve Data for every symbol the plan allows. */
function recover() {
  log(`[feed] Twelve Data is back after ${Math.round(Date.now() / 1000 - degraded!.since)} s of simulated prices`);
  degraded = null;
  history.upstreamDown = false;
  for (const s of SYMBOLS) {
    if (rejected.has(s)) continue;
    mock.stop(s);
    history.dropSimulated(s);
    // The last tick was simulated; show no price rather than a made-up one under a real label.
    lastTick.delete(s);
    setSource(s, "twelvedata");
    background("reconcile after recovery", s, () => history.reconcile(s));
  }
}

let restPausedUntil = 0;
let restQueue: Promise<void> = Promise.resolve();

/** Queue a background REST job (seed or reconcile) behind the others. */
function background(what: string, symbol: string, job: () => Promise<void>) {
  restQueue = restQueue.then(async () => {
    if (degraded || Date.now() < restPausedUntil) return;
    try {
      await job();
    } catch (e) {
      log(`[rest] ${what} ${symbol} failed: ${(e as Error).message}`);
      restFailed(symbol, e);
    }
    await new Promise((r) => setTimeout(r, REST_SPACING_MS));
  });
}

function restFailed(symbol: string, e: unknown) {
  const code = e instanceof UpstreamError ? e.code : 0;
  if (code === 429) {
    // The credit window is the clock minute: stay quiet until the next one instead of retrying hot.
    restPausedUntil = alignTo(Date.now(), 60_000) + 61_000;
  } else if (code === 401 || (code === 403 && DEFAULT_SYMBOLS.includes(symbol))) {
    // The default symbols are known to be in the plan, so a refusal for one means the key is gone.
    degrade(`Twelve Data REST rejected the API key (${code})`);
  } else if (code === 403) {
    rejected.add(symbol);
    startMock(symbol, "not in the Twelve Data plan");
  }
}

const lastHistoryAt = new Map<string, number>();
const watched = (symbol: string) =>
  (sse.get(symbol)?.size ?? 0) > 0 || Date.now() - (lastHistoryAt.get(symbol) ?? 0) < 120_000 || [...sessions].some((s) => s.subs.has(symbol));

let round = 0;
let roundRunning = false;
/** Once a minute: reconcile the symbols somebody is watching, and every IDLE_ROUNDS all of them. 1 credit each. */
function reconcileRound() {
  if (degraded || roundRunning) return;
  round++;
  const due = SYMBOLS.filter((s) => source.get(s) === "twelvedata" && (round % IDLE_ROUNDS === 0 || watched(s)));
  if (!due.length) return;
  roundRunning = true;
  for (const s of due) background("reconcile", s, () => history.reconcile(s));
  restQueue = restQueue.then(() => void (roundRunning = false));
}

async function retryReal() {
  if (!degraded || td) return;
  try {
    await timeSeries(KEY, { symbol: SYMBOLS[0], interval: "1min", outputsize: 1 });
  } catch (e) {
    return log(`[feed] retry: Twelve Data still unavailable (${(e as Error).message})`);
  }
  if (!degraded || td) return;
  log("[feed] retry: REST answers again, reopening the WebSocket");
  // Start from a clean slate; the plan's refusals are reported again on subscribe.
  rejected.clear();
  openTd();
}

if (MOCK) {
  log("Feed: SIMULATED (no TWELVEDATA_API_KEY or MOCK_FEED=1)");
  for (const s of SYMBOLS) startMock(s, "mock mode");
} else {
  log("Feed: Twelve Data live");
  // Every symbol streams and is seeded from boot, so the store stays continuous with no visitors.
  for (const s of SYMBOLS) {
    source.set(s, "twelvedata");
    background("seed", s, () => history.reconcile(s));
  }
  openTd();

  // Rounds start 40 s into each minute. Measured on the day: time_series shows a 1-minute bar
  // between 20 and 40 s after it closes, so a round at :10 always confirmed the bar before it.
  const nextRound = () =>
    setTimeout(() => {
      reconcileRound();
      nextRound();
    }, 60_000 - ((Date.now() - ROUND_OFFSET_MS) % 60_000));
  nextRound();
  setInterval(retryReal, RETRY_REAL_MS);
  setInterval(() => {
    const now = Date.now();
    if (!degraded) {
      if (now - lastRealAt > SILENCE_MS) degrade(`no price from the Twelve Data WebSocket for ${SILENCE_MS / 1000} s`);
    } else if (td && now - tdOpenedAt > SILENCE_MS) {
      log("[feed] retry: still no prices from Twelve Data, staying on simulated");
      closeTd();
    }
  }, 5000);
}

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

/** What the relay is serving right now. `feed` is "mock" both when configured so and after a fallback. */
const feedState = () => ({
  feed: (MOCK || degraded ? "mock" : "twelvedata") as Source,
  degraded: degraded != null,
  degradedReason: degraded?.reason ?? null,
  notice: [...source.values()].includes("mock") ? SIM_NOTICE : null,
});

app.get("/api/health", async () => ({
  ok: true,
  ...feedState(),
  degradedSince: degraded?.since ?? null,
  commit: COMMIT,
  upstream: td?.status() ?? null,
  rest: { ...restStats },
  clients: sessions.size,
  uptime: Math.round(process.uptime()),
}));

app.get("/api/symbols", async () => ({
  ...feedState(),
  symbols: SYMBOLS.map((symbol) => {
    const t = lastTick.get(symbol);
    return { symbol, source: source.get(symbol), price: t?.price ?? null, time: t?.time ?? null, seq: t?.seq ?? null, reconciledThrough: history.reconciledThrough(symbol) };
  }),
}));

app.get<{ Querystring: { symbol?: string } }>("/api/quote", async (req, reply) => {
  const symbol = checkSymbol(req.query.symbol);
  const t = lastTick.get(symbol);
  if (!t) return reply.code(404).send({ error: "no live price yet, retry in a few seconds" });
  return { symbol, price: t.price, time: t.time, seq: t.seq, source: source.get(symbol) };
});

app.get<{ Querystring: Record<string, string | undefined> }>("/api/history", async (req, reply) => {
  const symbol = checkSymbol(req.query.symbol);
  const interval = req.query.interval ?? "1min";
  if (!Object.hasOwn(INTERVALS, interval)) throw badRequest(`interval must be one of ${Object.keys(INTERVALS).join(", ")}`);
  const outputsize = Math.min(5000, Math.max(1, Math.floor(Number(req.query.outputsize ?? 1000)) || 1000));
  const start = parseDate(req.query.start_date, "start_date");
  const end = parseDate(req.query.end_date, "end_date");
  lastHistoryAt.set(symbol, Date.now());
  try {
    const { bars, more } = await history.get({ symbol, interval, outputsize, start, end });
    // Old pages never change; the live edge does.
    const old = end != null && end < Date.now() / 1000 - 3600 && source.get(symbol) === "twelvedata";
    reply.header("Cache-Control", old ? "public, max-age=300" : "no-store");
    return { symbol, interval, source: source.get(symbol), snapshotSeq: seqs.get(symbol) ?? 0, reconciledThrough: history.reconciledThrough(symbol), more, bars };
  } catch (e) {
    if (!(e instanceof UpstreamError)) throw e;
    log(`[rest] history ${symbol} failed: ${e.message}`);
    restFailed(symbol, e);
    if (e.code === 429) return reply.code(429).header("Retry-After", "60").send({ error: "upstream rate limit reached; retry when the next minute starts" });
    return reply.code(502).send({ error: `Twelve Data did not answer (upstream code ${e.code}); retry in a few seconds` });
  }
});

// Server-Sent Events for agents and curl: one JSON tick per event.
app.get<{ Querystring: { symbol?: string } }>("/api/stream", (req, reply) => {
  const symbol = checkSymbol(req.query.symbol);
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
//   server -> {type:'hello', feed, degraded, degradedReason, notice, symbols, sources, chaos}
//             | {type:'subscribed', symbol, seq, source} | {type:'tick', symbol, seq, time, price, volume?}
//             | {type:'source', symbol, source}   (the symbol switched between twelvedata and mock: reload its history)
//             | {type:'pong', t, srv, chaos} | {type:'chaos', ...} | {type:'error', message}
app.register(async (f) => {
  f.get<{ Querystring: { chaos?: string } }>("/ws", { websocket: true }, (socket: WebSocket, req) => {
    const s = new Session(socket);
    sessions.add(s);
    if (req.query.chaos) s.setChaos(parseChaos(req.query.chaos));
    s.send({ type: "hello", ...feedState(), symbols: SYMBOLS, sources: Object.fromEntries(source), chaos: s.chaosState() });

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

await app.listen({ port: PORT, host: process.env.HOST ?? "0.0.0.0" });
