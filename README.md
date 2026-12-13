# Twelve Data Hackathon: domingo 13, full stack

Reto: **gráficos de mercado en vivo** que se sientan fluidos para las personas y que los **agentes de IA puedan leer por API**. Se compara con TradingView. Individual, stack libre, IA permitida.

| Hora (GMT+4) | Hora España | Qué pasa |
|---|---|---|
| 12:12 | 09:12 | Dan el enunciado en el chat del evento |
| 19:12 | 16:12 | **Entrega: código en un repo público de GitHub** |
| 19:12–20:12 | 16:12–17:12 | Vídeo de demo de 2 minutos explicando el código, por el formulario que compartan |

Ganadores en una semana como máximo. Piden **acceso completo para probar la solución**: URL desplegada que siga viva esa semana y README con instrucciones para levantarlo en local.

## Arrancar

```powershell
npm install
copy .env.example .env   # y pon TWELVEDATA_API_KEY
npm run dev              # web en http://localhost:5173, API en :3000
```

Sin clave arranca con un feed simulado. En producción: `npm run build` y `npm start` (sirve la web y la API en el mismo puerto), o el `Dockerfile`.

## Arquitectura

- `server/feed.ts`: WebSocket de Twelve Data (`price` events), histórico REST (`time_series`) y feed simulado. **Si dan un feed propio, el adaptador nuevo va aquí.**
- `server/store.ts`: agrega los ticks en velas OHLC (1s, 5s, 1m, 5m, 15m, 1h) en memoria.
- `server/index.ts`: Fastify. REST, WebSocket `/ws` para la web y SSE `/api/stream` para agentes.
- `server/agent-docs.ts`: `/llms.txt` y `/openapi.json` para que un agente descubra la API.
- `web/src/App.tsx`: React + lightweight-charts. Recibe un snapshot y luego actualiza vela a vela.

## API para agentes

- `GET /api/symbols`
- `GET /api/quote?symbol=BTC/USD`
- `GET /api/candles?symbol=BTC/USD&interval=1m&limit=200`
- `GET /api/stream?symbol=BTC/USD&interval=1s` (SSE)
- `GET /llms.txt`, `GET /openapi.json`

## Ideas si sobra tiempo (por orden)

1. Servidor MCP (`/mcp`) con las mismas herramientas: es lo que más se nota en "legible por agentes".
2. Varios gráficos a la vez y lista de símbolos con precio en vivo.
3. Indicadores (SMA/EMA, VWAP) calculados en el servidor y expuestos también por API.
4. Throttle con `requestAnimationFrame` en el cliente si el feed va muy rápido.
