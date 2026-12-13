// Discovery for AI agents and API clients: /llms.txt and /openapi.json.
export const llmsTxt = `# Live Market Charts API

> Live crypto prices from Twelve Data, fanned out from a single upstream WebSocket, plus OHLC
> history served from an in-memory store of 1-minute bars. JSON, no auth. Times are Unix seconds, UTC.

Symbols use a slash: BTC/USD, ETH/USD, SOL/USD. List them with /api/symbols.

## Real or simulated
Every symbol has a source: "twelvedata" (real) or "mock" (a simulated random walk, not market data).
The relay falls back to "mock" by itself if Twelve Data stops answering (for example an expired
key) and goes back when it returns. Check source before trusting a price: /api/symbols, /api/quote
and /api/history all carry it, and notice is "SIMULATED DATA: ..." whenever any symbol is simulated.

## Endpoints
- GET /api/symbols : {feed, degraded, degradedReason, notice, symbols:[{symbol, source, price, time, seq, reconciledThrough}]}
- GET /api/quote?symbol=BTC/USD : {symbol, price, time, seq, source}, the last live price
- GET /api/history?symbol=BTC/USD&interval=1min&outputsize=500 : {symbol, interval, source, snapshotSeq, reconciledThrough, more, bars:[{time,open,high,low,close,volume}]}
  - snapshotSeq: latest sequence seen by the relay. When loading the live edge, replay only newer buffered ticks.
  - interval: 1min, 5min, 15min, 30min, 1h, 2h, 4h, 1day. time is the bar open. Coarser intervals are
    rolled up from the stored 1-minute bars (about 41 days at most), so they reach less far back.
  - end_date / start_date (inclusive): Unix seconds or "YYYY-MM-DD HH:mm:ss" UTC. Page left with end_date = oldest time - 1.
  - reconciledThrough: open time of the newest closed 1-minute bar confirmed against Twelve Data
    REST (null if none). Bars at or before it are final; newer ones were built from the live stream
    and can still change by a few ticks. It normally trails the last closed minute by 10 to 80 s,
    and it does not advance while source is "mock".
- GET /api/stream?symbol=BTC/USD : Server-Sent Events, one {type:"tick",symbol,seq,time,price} per price
  (plus a named event "source" if the symbol switches between real and simulated)
- GET /api/health : {ok, feed, degraded, degradedReason, degradedSince, notice, commit, upstream, rest, clients, uptime}
  - degraded is true while the relay is on simulated prices because Twelve Data failed.
- WS /ws : send {"op":"sub","symbol":"BTC/USD"}; receive ticks. seq is per symbol and monotonic;
  time is the server arrival time (fractional seconds). The first message is
  {type:"hello", feed, degraded, notice, symbols, sources}; {type:"source", symbol, source} follows
  whenever a subscribed symbol changes source (reload its history then). Add ?chaos=1 to get
  duplicates, reordering, drops and forced disconnects on your own connection (for testing clients).
- GET /openapi.json : OpenAPI 3.1

## Errors
Every error is {"error": "<what to fix>"}: 400 bad parameter, 404 unknown route or no price yet,
429 upstream rate limit (retry when the next minute starts), 502 Twelve Data did not answer.

## Examples
curl -s "$HOST/api/history?symbol=BTC/USD&outputsize=60"
curl -N "$HOST/api/stream?symbol=ETH/USD"
`;

const bar = {
  type: "object",
  properties: {
    time: { type: "integer", description: "Bar open, Unix seconds UTC" },
    open: { type: "number" },
    high: { type: "number" },
    low: { type: "number" },
    close: { type: "number" },
    volume: { type: "number" },
  },
};
const tick = {
  type: "object",
  properties: {
    type: { const: "tick" },
    symbol: { type: "string" },
    seq: { type: "integer", description: "Monotonic per symbol" },
    time: { type: "number", description: "Server arrival time, Unix seconds with decimals" },
    price: { type: "number" },
  },
};
const source = { type: "string", enum: ["twelvedata", "mock"], description: "twelvedata = real market data; mock = simulated random walk" };
const reconciledThrough = {
  type: ["integer", "null"],
  description: "Open time of the newest closed 1-minute bar confirmed against Twelve Data REST. Bars at or before it are final. Does not advance while source is mock.",
};
const feedState = {
  feed: { ...source, description: "What the relay is serving right now" },
  degraded: { type: "boolean", description: "True while on simulated prices because Twelve Data failed" },
  degradedReason: { type: ["string", "null"] },
  notice: { type: ["string", "null"], description: "'SIMULATED DATA: ...' whenever any symbol is simulated" },
};
const error = (description: string) => ({
  description,
  content: { "application/json": { schema: { type: "object", properties: { error: { type: "string", description: "What to fix" } }, required: ["error"] } } },
});
const json = (properties: Record<string, unknown>) => ({ description: "OK", content: { "application/json": { schema: { type: "object", properties } } } });
const symbol = { name: "symbol", in: "query", required: true, schema: { type: "string", example: "BTC/USD" } };
const date = (name: string) => ({ name, in: "query", schema: { type: "string" }, description: "Unix seconds or 'YYYY-MM-DD HH:mm:ss' (UTC), inclusive" });

export const openapi = {
  openapi: "3.1.0",
  info: { title: "Live Market Charts API", version: "0.3.0", description: "Live prices and OHLC history for people and AI agents." },
  paths: {
    "/api/symbols": {
      get: {
        operationId: "listSymbols",
        summary: "Symbols with last price and source (real or simulated)",
        responses: {
          "200": json({
            ...feedState,
            symbols: {
              type: "array",
              items: {
                type: "object",
                properties: { symbol: { type: "string" }, source, price: { type: ["number", "null"] }, time: { type: ["number", "null"] }, seq: { type: ["integer", "null"] }, reconciledThrough },
              },
            },
          }),
        },
      },
    },
    "/api/quote": {
      get: {
        operationId: "getQuote",
        summary: "Last live price",
        parameters: [symbol],
        responses: {
          "200": json({ symbol: { type: "string" }, price: { type: "number" }, time: { type: "number" }, seq: { type: "integer" }, source }),
          "400": error("Bad parameters"),
          "404": error("No price yet"),
        },
      },
    },
    "/api/history": {
      get: {
        operationId: "getHistory",
        summary: "OHLC bars, oldest first. Every interval is rolled up from stored 1-minute bars",
        parameters: [
          symbol,
          { name: "interval", in: "query", schema: { type: "string", enum: ["1min", "5min", "15min", "30min", "1h", "2h", "4h", "1day"], default: "1min" } },
          { name: "outputsize", in: "query", schema: { type: "integer", default: 1000, minimum: 1, maximum: 5000 } },
          date("start_date"),
          date("end_date"),
        ],
        responses: {
          "200": json({
            symbol: { type: "string" },
            interval: { type: "string" },
            snapshotSeq: { type: "integer", description: "Latest tick sequence at snapshot time" },
            source,
            reconciledThrough,
            more: { type: "boolean", description: "Older bars may exist (page with end_date)" },
            bars: { type: "array", items: bar },
          }),
          "400": error("Bad parameters"),
          "429": error("Upstream rate limit; retry when the next minute starts"),
          "502": error("Twelve Data did not answer"),
        },
      },
    },
    "/api/stream": {
      get: {
        operationId: "streamTicks",
        summary: "Server-Sent Events, one tick per event",
        parameters: [symbol],
        responses: { "200": { description: "text/event-stream", content: { "text/event-stream": { schema: tick } } }, "400": error("Bad parameters") },
      },
    },
    "/api/health": {
      get: {
        operationId: "health",
        summary: "Feed status",
        responses: {
          "200": json({
            ok: { type: "boolean" },
            ...feedState,
            degradedSince: { type: ["integer", "null"], description: "Unix seconds" },
            commit: { type: ["string", "null"], description: "Deployed git commit" },
            upstream: { type: ["object", "null"], description: "Twelve Data WebSocket status; null while it is not in use" },
            rest: { type: "object", description: "Twelve Data REST usage: calls, errors, lastError" },
            clients: { type: "integer" },
            uptime: { type: "integer", description: "Seconds" },
          }),
        },
      },
    },
  },
};
