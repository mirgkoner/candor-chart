// Discovery for AI agents and API clients: /llms.txt and /openapi.json.
export const llmsTxt = `# Live Market Charts API

> Live crypto prices from Twelve Data, fanned out from a single upstream WebSocket, plus 1-minute
> OHLC history served from memory. JSON, no auth. Times are Unix seconds, UTC.

Symbols use a slash: BTC/USD, ETH/USD, SOL/USD. List them with /api/symbols.

## Endpoints
- GET /api/symbols : symbols with their last price, seq and source (twelvedata | mock)
- GET /api/quote?symbol=BTC/USD : last live price
- GET /api/history?symbol=BTC/USD&interval=1min&outputsize=500 : {bars:[{time,open,high,low,close,volume}], more}
  - interval: 1min, 5min, 15min, 30min, 1h, 4h, 1day. time is the bar open.
  - end_date / start_date (inclusive): Unix seconds or "YYYY-MM-DD HH:mm:ss" UTC. Page left with end_date = oldest time - 1.
- GET /api/stream?symbol=BTC/USD : Server-Sent Events, one {type:"tick",symbol,seq,time,price} per price
- GET /api/health : feed status and upstream usage
- WS /ws : send {"op":"sub","symbol":"BTC/USD"}; receive ticks. seq is per symbol and monotonic;
  time is the server arrival time (fractional seconds). Add ?chaos=1 to get duplicates, reordering,
  drops and forced disconnects on your own connection (for testing clients).
- GET /openapi.json : OpenAPI 3.1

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
const symbol = { name: "symbol", in: "query", required: true, schema: { type: "string", example: "BTC/USD" } };
const date = (name: string) => ({ name, in: "query", schema: { type: "string" }, description: "Unix seconds or 'YYYY-MM-DD HH:mm:ss' (UTC), inclusive" });

export const openapi = {
  openapi: "3.1.0",
  info: { title: "Live Market Charts API", version: "0.2.0", description: "Live prices and OHLC history for people and AI agents." },
  paths: {
    "/api/symbols": { get: { operationId: "listSymbols", summary: "Symbols with last price", responses: { "200": { description: "OK" } } } },
    "/api/quote": { get: { operationId: "getQuote", summary: "Last live price", parameters: [symbol], responses: { "200": { description: "OK" }, "404": { description: "No price yet" } } } },
    "/api/history": {
      get: {
        operationId: "getHistory",
        summary: "OHLC bars, oldest first",
        parameters: [
          symbol,
          { name: "interval", in: "query", schema: { type: "string", enum: ["1min", "5min", "15min", "30min", "1h", "4h", "1day"], default: "1min" } },
          { name: "outputsize", in: "query", schema: { type: "integer", default: 1000, minimum: 1, maximum: 5000 } },
          date("start_date"),
          date("end_date"),
        ],
        responses: {
          "200": {
            description: "OK",
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    symbol: { type: "string" },
                    interval: { type: "string" },
                    source: { type: "string" },
                    more: { type: "boolean", description: "Older bars may exist (page with end_date)" },
                    bars: { type: "array", items: bar },
                  },
                },
              },
            },
          },
          "400": { description: "Bad parameters" },
          "429": { description: "Upstream rate limit" },
        },
      },
    },
    "/api/stream": {
      get: {
        operationId: "streamTicks",
        summary: "Server-Sent Events, one tick per event",
        parameters: [symbol],
        responses: { "200": { description: "text/event-stream", content: { "text/event-stream": { schema: tick } } } },
      },
    },
    "/api/health": { get: { operationId: "health", summary: "Feed status", responses: { "200": { description: "OK" } } } },
  },
};
