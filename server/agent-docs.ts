// Lo que lee un agente de IA para descubrir y usar la API.
export const llmsTxt = `# Live Market Charts API

> Velas OHLC en vivo (crypto, forex, acciones) agregadas desde el feed de Twelve Data. Todo JSON, sin autenticación.

Intervalos: 1s, 5s, 1m, 5m, 15m, 1h. Tiempos en segundos Unix (UTC). Los símbolos llevan barra: BTC/USD, EUR/USD; las acciones van sin ella: AAPL.

## Endpoints
- GET /api/symbols : símbolos activos con su último precio
- GET /api/quote?symbol=BTC/USD : último precio y variación en 24 h
- GET /api/candles?symbol=BTC/USD&interval=1m&limit=200 : velas {time, open, high, low, close, volume}
- GET /api/stream?symbol=BTC/USD&interval=1s : Server-Sent Events, un evento por tick con la vela actual
- GET /openapi.json : especificación OpenAPI 3.1
`;

const candle = {
  type: "object",
  properties: {
    time: { type: "integer", description: "Inicio de la vela, segundos Unix UTC" },
    open: { type: "number" },
    high: { type: "number" },
    low: { type: "number" },
    close: { type: "number" },
    volume: { type: "number" },
  },
};
const symbol = { name: "symbol", in: "query", required: true, schema: { type: "string", example: "BTC/USD" } };
const interval = { name: "interval", in: "query", schema: { type: "string", enum: ["1s", "5s", "1m", "5m", "15m", "1h"], default: "1m" } };

export const openapi = {
  openapi: "3.1.0",
  info: { title: "Live Market Charts API", version: "0.1.0", description: "Velas OHLC en vivo para personas y agentes de IA." },
  paths: {
    "/api/symbols": { get: { operationId: "listSymbols", summary: "Símbolos activos y último precio", responses: { "200": { description: "OK" } } } },
    "/api/quote": { get: { operationId: "getQuote", summary: "Último precio de un símbolo", parameters: [symbol], responses: { "200": { description: "OK" } } } },
    "/api/candles": {
      get: {
        operationId: "getCandles",
        summary: "Velas OHLC recientes",
        parameters: [symbol, interval, { name: "limit", in: "query", schema: { type: "integer", default: 500, maximum: 2000 } }],
        responses: {
          "200": {
            description: "OK",
            content: { "application/json": { schema: { type: "object", properties: { symbol: { type: "string" }, interval: { type: "string" }, candles: { type: "array", items: candle } } } } },
          },
        },
      },
    },
    "/api/stream": { get: { operationId: "streamCandles", summary: "Stream SSE de la vela actual en cada tick", parameters: [symbol, interval], responses: { "200": { description: "text/event-stream" } } } },
  },
};
