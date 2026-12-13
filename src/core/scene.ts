// The display list: what the core asks a renderer to draw, already in CSS pixels.
// A renderer (Canvas2D today, Flutter CustomPainter tomorrow) only paints these.
// Batched primitives keep thousands of candles to a handful of draw calls.

export type Align = "left" | "center" | "right";
export type Baseline = "top" | "middle" | "bottom";

// Opacity is a separate number (`alpha`, 0..1, default 1) so theme colours can be any CSS colour
// and a port does not have to parse colour strings.
export type Prim =
  /** Many axis-aligned rectangles with one fill: [x, y, w, h, x, y, w, h, ...]. */
  | { t: "rects"; fill: string; alpha?: number; data: Float32Array | number[] }
  /** Many straight segments with one stroke: [x1, y1, x2, y2, ...]. */
  | { t: "segments"; stroke: string; alpha?: number; width: number; dash?: number[]; data: Float32Array | number[] }
  /** A polyline: [x, y, x, y, ...]. Optional fill down to `fillTo` (a y). */
  | { t: "polyline"; stroke: string; width: number; data: Float32Array | number[]; fill?: string; fillTo?: number }
  | { t: "rect"; x: number; y: number; w: number; h: number; fill?: string; fillAlpha?: number; stroke?: string; radius?: number }
  | { t: "text"; x: number; y: number; text: string; color: string; size: number; weight?: number; align: Align; baseline: Baseline; bg?: string; pad?: number }
  /** Diagonal hatch inside a rect: marks missing or untrusted data. */
  | { t: "hatch"; x: number; y: number; w: number; h: number; stroke: string; alpha?: number; step: number }
  /** Restrict following prims to a rect until `unclip`. */
  | { t: "clip"; x: number; y: number; w: number; h: number }
  | { t: "unclip" };

export interface Scene {
  /** Repainted when data, view or size change. */
  main: Prim[];
  /** Repainted on pointer moves only (crosshair, tooltip). Cheap. */
  overlay: Prim[];
}

/** Text width in CSS px. Injected by the platform so the core never touches a DOM or canvas. */
export type MeasureText = (text: string, size: number, weight?: number) => number;
