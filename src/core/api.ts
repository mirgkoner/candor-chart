// Contracts between layers. The core engine implements `Engine`; the platform layer
// (src/dom for browsers, a Flutter widget later) feeds it sizes and gestures and paints its Scene.

import type { Bar, FeedStats, Gap, Tick, UpdateResult } from "./types.js";
import type { MeasureText, Scene, Prim } from "./scene.js";
import type { AggregatedBar } from "./aggregate.js";
import type { Overlay } from "./overlay.js";
import type { Drawdown } from "./drawdown.js";

export interface Theme {
  background: string;
  grid: string;
  text: string;
  textMuted: string;
  up: string;
  down: string;
  /** Draw rising candles hollow, so direction doesn't depend on telling red from green. */
  hollowUp: boolean;
  /** Bars built from the live stream and not yet confirmed by history. */
  provisionalAlpha: number;
  crosshair: string;
  axisBg: string;
  accent: string;
  warn: string;
  /** Text on top of `up`, `down`, `accent` and `labelBg` fills. */
  onAccent: string;
  /** Background of crosshair labels. */
  labelBg: string;
  fontSize: number;
}

export type ThemeName = "paper" | "ink";
/** A built-in theme by name, or overrides on top of the default ("paper"). */
export type ThemeInput = ThemeName | Partial<Theme>;

export interface EngineOptions {
  /** Base interval of the data you push, in seconds (60 for 1-minute bars). */
  interval: number;
  /** Timeframes offered for switching, in seconds. Each must be a multiple of `interval`. */
  timeframes?: number[];
  theme?: ThemeInput;
  /** Decimals for prices; auto from tick size if omitted. */
  priceDecimals?: number;
  /** Seconds without live updates before the chart shows the feed as stale. Default 5. */
  staleAfterSeconds?: number;
  measureText: MeasureText;
}

export interface CrosshairInfo {
  x: number;
  y: number;
  /** Bar under the pointer at the current timeframe, if any. */
  bar?: Bar;
  confirmed?: boolean;
  price: number;
  time?: number;
}

/** What happened between the anchor bar and a target bar. Indexes are at the current timeframe. */
export interface Measurement {
  fromIndex: number;
  toIndex: number;
  fromTime: number;
  toTime: number;
  /** Close of the anchored base bar: the reference every percentage is relative to. */
  fromPrice: number;
  toPrice: number;
  change: number;
  changePct: number;
  bars: number;
  seconds: number;
  /** Missing base intervals between the two closes. */
  missing: number;
  /** Best and worst excursion inside the window, relative to the anchor price (MFE / MAE). */
  maxUpPct: number;
  maxDownPct: number;
}

/** What describe() returns: the visible window in numbers and in one paragraph of plain text. */
export interface Description {
  /** One sentence per fact, for screen readers, logs and language models. */
  summary: string;
  timeframe: number;
  /** Fit also tracks new bars, but uses an overview zoom until Live restores the previous scale. */
  viewMode: "live" | "fit" | "custom";
  followingLive: boolean;
  visible: {
    from: number;
    to: number;
    bars: number;
    high: number;
    low: number;
    changePct: number;
    provisionalBars: number;
    gaps: Gap[];
  } | null;
  last: { time: number; close: number; confirmed: boolean } | null;
  feed: FeedStats & { stale: boolean; secondsSinceUpdate: number | null };
  anchor: Measurement | null;
  newBarsWhileAway: number;
}

export interface ChartEvents {
  /** Every applied or rejected live update. Rejections carry a reason; nothing is dropped silently. */
  update: UpdateResult;
  crosshair: CrosshairInfo | null;
  /** A new gap appeared at the base interval; the host can backfill it with mergeHistory(). */
  gap: Gap;
  /** The user scrolled near the oldest loaded bar; the host can load older bars with mergeHistory(). */
  needHistory: { before: number };
  timeframe: { seconds: number };
}

export type Listener<T> = (payload: T) => void;

/** Gesture input in CSS pixels relative to the chart's top-left corner. */
export interface GestureInput {
  pointerDown(x: number, y: number): void;
  /** `crosshair: false` moves without showing the crosshair (a finger that is panning). */
  pointerMove(x: number, y: number, buttons: number, crosshair?: boolean): void;
  pointerUp(): void;
  pointerLeave(): void;
  /** deltaY > 0 zooms out. deltaX pans. */
  wheel(x: number, y: number, deltaX: number, deltaY: number, ctrl: boolean): void;
  /** Two-finger pinch: scale > 1 zooms in, centred at x. */
  pinch(x: number, scale: number): void;
  doubleClick(x: number, y: number): void;
  /** Click or tap without movement. */
  tap(x: number, y: number): void;
  key(key: string, shift: boolean): boolean;
}

export interface Engine extends GestureInput {
  setSize(width: number, height: number): void;
  /** Wall clock in UTC seconds. The core never reads the time itself. */
  setNow(seconds: number): void;
  setTheme(theme: ThemeInput): void;
  setAnchor(time: number | null): void;
  getAnchor(): number | null;
  setCrosshair(time: number | null, price?: number): void;
  setHistory(bars: readonly Bar[], confirmedThrough?: number | null): void;
  mergeHistory(bars: readonly Bar[], confirmedThrough?: number | null): number;
  pushTick(tick: Tick): UpdateResult;
  pushBar(bar: Bar): UpdateResult;
  setTimeframe(seconds: number): void;
  getTimeframe(): number;
  fitContent(): void;
  scrollToLive(): void;
  stats(): FeedStats;
  gaps(): Gap[];
  /** Bars at the current timeframe. Read-only: the platform layer never edits them. */
  bars(): readonly AggregatedBar[];
  isStale(): boolean;
  getTheme(): Theme;
  describe(): Description;
  drawdown(): Drawdown | null;
  /** Adds a drawing hook; returns its remover. */
  addOverlay(overlay: Overlay): () => void;
  /** True when something changed since the last render. */
  needsRender(): { main: boolean; overlay: boolean };
  render(): Scene;
  renderOverlay(): Prim[];
  on<K extends keyof ChartEvents>(event: K, cb: Listener<ChartEvents[K]>): () => void;
  destroy(): void;
}

export type { MeasureText };
