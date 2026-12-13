// Time axis math. Index-based (bar slots), like trading charts: every bar gets the same width
// whatever the wall-clock distance, so weekends and gaps don't leave empty canvas. Gaps are
// drawn explicitly instead (see layout), which keeps them honest without wasting space.
//
// Coordinates: bar i occupies the logical range [i - 0.5, i + 0.5].
// `rightIndex` is the logical coordinate at the right edge of the plot.
//   x(i) = width + (i - rightIndex) * spacing
//   i(x) = rightIndex + (x - width) / spacing

export interface TimeView {
  /** Pixels per bar. */
  spacing: number;
  /** Logical index at the right edge of the plot area. */
  rightIndex: number;
}

export const MIN_SPACING = 1.5;
export const MAX_SPACING = 60;
/** Empty bars kept to the right of the newest bar when following live data. */
export const LIVE_RIGHT_MARGIN = 4;

export const indexToX = (i: number, v: TimeView, width: number) => width + (i - v.rightIndex) * v.spacing;
export const xToIndex = (x: number, v: TimeView, width: number) => v.rightIndex + (x - width) / v.spacing;

/** Integer bar range that intersects the plot, clamped to [0, count - 1]. Empty when from > to. */
export function visibleRange(v: TimeView, width: number, count: number) {
  const from = Math.max(0, Math.floor(xToIndex(0, v, width) - 0.5));
  const to = Math.min(count - 1, Math.ceil(xToIndex(width, v, width) + 0.5));
  return { from, to };
}

export function clampView(v: TimeView, width: number, count: number): TimeView {
  const spacing = Math.min(MAX_SPACING, Math.max(MIN_SPACING, v.spacing));
  const barsOnScreen = width / spacing;
  // Keep at least a few bars on screen at either end.
  const minRight = Math.min(count - 1, 2) + 0.5;
  const maxRight = count - 1 + Math.max(LIVE_RIGHT_MARGIN, barsOnScreen * 0.5);
  return { spacing, rightIndex: Math.min(maxRight, Math.max(minRight, v.rightIndex)) };
}

export const pan = (v: TimeView, dx: number): TimeView => ({ ...v, rightIndex: v.rightIndex - dx / v.spacing });

/** Zoom keeping the bar under `x` fixed on screen. factor > 1 zooms in. */
export function zoomAt(v: TimeView, x: number, factor: number, width: number): TimeView {
  const anchor = xToIndex(x, v, width);
  const spacing = Math.min(MAX_SPACING, Math.max(MIN_SPACING, v.spacing * factor));
  return { spacing, rightIndex: anchor - (x - width) / spacing };
}

/** The view that shows the newest bars with the standard live margin. */
export const liveView = (count: number, spacing: number): TimeView => ({ spacing, rightIndex: count - 1 + LIVE_RIGHT_MARGIN });

/** True when the newest bar is on screen: then new bars scroll the view; otherwise the view stays put. */
export const isFollowingLive = (v: TimeView, width: number, count: number) => xToIndex(width, v, width) >= count - 1 + 0.5;
