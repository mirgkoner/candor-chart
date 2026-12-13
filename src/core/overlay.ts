// Extension point for features drawn on top of the core engine (indicators, analysis tools).
// An overlay gets a read-only context with the visible range and coordinate mappers and
// appends primitives. It never touches the data store or the platform.

import type { Theme } from "./api.js";
import type { AggregatedBar } from "./aggregate.js";
import type { MeasureText, Prim } from "./scene.js";
import type { PriceRange } from "./pricescale.js";
import type { Gap } from "./types.js";

export interface OverlayContext {
  bars: readonly AggregatedBar[];
  /** Visible bar range (inclusive). Empty when from > to. Overlays should only touch these. */
  from: number;
  to: number;
  /** Current timeframe and base interval, in seconds. */
  interval: number;
  baseInterval: number;
  width: number;
  plotHeight: number;
  priceTop: number;
  priceHeight: number;
  range: PriceRange;
  theme: Theme;
  spacing: number;
  decimals: number;
  x(i: number): number;
  y(price: number): number;
  price(y: number): number;
  measure: MeasureText;
  pointer: { x: number; y: number } | null;
  gaps: Gap[];
}

export interface Overlay {
  /** Drawn under the candles. */
  below?(ctx: OverlayContext, out: Prim[]): void;
  /** Drawn over the candles. */
  above?(ctx: OverlayContext, out: Prim[]): void;
  /** Drawn on the overlay layer (repainted on every pointer move: keep it cheap). */
  overlay?(ctx: OverlayContext, out: Prim[]): void;
}
