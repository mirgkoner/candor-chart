import { useEffect, useRef, useState } from "react";
import {
  CandlestickSeries,
  HistogramSeries,
  createChart,
  type IChartApi,
  type ISeriesApi,
  type UTCTimestamp,
} from "lightweight-charts";

type Candle = { time: number; open: number; high: number; low: number; close: number; volume: number };
const INTERVALS = ["1s", "5s", "1m", "5m", "15m", "1h"];

export default function App() {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi>(undefined);
  const candles = useRef<ISeriesApi<"Candlestick">>(undefined);
  const volume = useRef<ISeriesApi<"Histogram">>(undefined);
  const [symbols, setSymbols] = useState<string[]>([]);
  const [symbol, setSymbol] = useState("BTC/USD");
  const [interval, setIv] = useState("1s");
  const [price, setPrice] = useState<number | null>(null);
  const [dir, setDir] = useState<"up" | "down">("up");
  const [status, setStatus] = useState("conectando…");

  // Crear el gráfico una vez.
  useEffect(() => {
    const c = createChart(box.current!, {
      autoSize: true,
      layout: { background: { color: "#0b0e14" }, textColor: "#d1d4dc" },
      grid: { vertLines: { color: "#1e222d" }, horzLines: { color: "#1e222d" } },
      timeScale: { timeVisible: true, secondsVisible: true },
      crosshair: { mode: 0 },
    });
    candles.current = c.addSeries(CandlestickSeries, { upColor: "#26a69a", downColor: "#ef5350", borderVisible: false, wickUpColor: "#26a69a", wickDownColor: "#ef5350" });
    volume.current = c.addSeries(HistogramSeries, { priceFormat: { type: "volume" }, priceScaleId: "" });
    volume.current.priceScale().applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
    chart.current = c;
    fetch("/api/symbols").then((r) => r.json()).then((s) => setSymbols(s.map((x: any) => x.symbol)));
    return () => c.remove();
  }, []);

  // Conexión en vivo; se rehace al cambiar símbolo o intervalo.
  useEffect(() => {
    let ws: WebSocket;
    let closed = false;
    let last = 0;
    const toBar = (c: Candle) => ({ ...c, time: c.time as UTCTimestamp });
    const toVol = (c: Candle) => ({ time: c.time as UTCTimestamp, value: c.volume, color: c.close >= c.open ? "#26a69a55" : "#ef535055" });

    const connect = () => {
      ws = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
      ws.onopen = () => {
        setStatus("en vivo");
        ws.send(JSON.stringify({ symbol, interval }));
      };
      ws.onmessage = (e) => {
        const m = JSON.parse(e.data);
        if (m.type === "snapshot") {
          candles.current!.setData(m.candles.map(toBar));
          volume.current!.setData(m.candles.map(toVol));
          chart.current!.timeScale().scrollToRealTime();
        } else if (m.type === "candle") {
          candles.current!.update(toBar(m.candle));
          volume.current!.update(toVol(m.candle));
          setDir(m.price >= last ? "up" : "down");
          last = m.price;
          setPrice(m.price);
        }
      };
      ws.onclose = () => {
        if (closed) return;
        setStatus("reconectando…");
        setTimeout(connect, 1000);
      };
    };
    connect();
    return () => {
      closed = true;
      ws.close();
    };
  }, [symbol, interval]);

  return (
    <div className="app">
      <div className="bar">
        <select value={symbol} onChange={(e) => setSymbol(e.target.value)}>
          {[...new Set([symbol, ...symbols])].map((s) => (
            <option key={s}>{s}</option>
          ))}
        </select>
        <input
          placeholder="Otro símbolo (Enter)"
          onKeyDown={(e) => {
            if (e.key === "Enter" && e.currentTarget.value) setSymbol(e.currentTarget.value.toUpperCase());
          }}
        />
        {INTERVALS.map((iv) => (
          <button key={iv} className={iv === interval ? "on" : ""} onClick={() => setIv(iv)}>
            {iv}
          </button>
        ))}
        <span className={`price ${dir}`}>{price?.toLocaleString(undefined, { maximumFractionDigits: 5 }) ?? "—"}</span>
        <span className="status">
          {status} · <a href="/llms.txt">API para agentes</a>
        </span>
      </div>
      <div className="chart" ref={box} />
    </div>
  );
}
