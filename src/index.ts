// Public entry point (ESM build). The browser chart is `createChart`; `ChartEngine` is the
// DOM-free core for hosts that bring their own renderer or run headless (tests, workers).
export { createChart } from "./dom/chart.js";
export type { Chart, ChartOptions, ChartDebug, ResourceReport, Integrity, Description } from "./dom/chart.js";
export { ChartEngine } from "./core/engine.js";
export type { Bar, Tick, UpdateResult, Gap, FeedStats, RejectReason } from "./core/types.js";
export type { Theme, ThemeName, ThemeInput, ChartEvents, CrosshairInfo, EngineOptions } from "./core/api.js";
export type { Overlay, OverlayContext } from "./core/overlay.js";
export type { Prim, Scene, MeasureText } from "./core/scene.js";
export { paint, createMeasureText } from "./render/canvas.js";
export { ema, emaValues } from "./overlays/ema.js";
export type { EmaOptions } from "./overlays/ema.js";
export type { Drawdown, DrawdownPoint } from "./core/drawdown.js";
