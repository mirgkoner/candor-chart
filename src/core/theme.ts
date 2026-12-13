// Built-in themes. A theme is plain data: colours as CSS strings, opacities as numbers.

import type { Theme, ThemeInput } from "./api.js";

/**
 * "paper": the default. A light, print-like chart, because an embedded chart usually sits on a
 * light page. Direction is encoded by fill (rising hollow, falling solid) as well as hue, so
 * the chart reads in greyscale, in print, and for red-green colour-blind users.
 */
export const PAPER: Theme = {
  background: "#f6f3ea",
  grid: "#e6e0d0",
  text: "#1c1b18",
  textMuted: "#7d776a",
  up: "#1f7a4d",
  down: "#c0341d",
  hollowUp: true,
  provisionalAlpha: 0.45,
  crosshair: "#55504a",
  axisBg: "#f6f3ea",
  accent: "#1d3fbf",
  warn: "#a66a00",
  onAccent: "#fffdf7",
  labelBg: "#1c1b18",
  fontSize: 11,
};

/** "ink": the dark counterpart, for terminals and dark pages. */
export const INK: Theme = {
  background: "#14130f",
  grid: "#24221c",
  text: "#e8e3d6",
  textMuted: "#8a8475",
  up: "#5fbf8f",
  down: "#e8674f",
  hollowUp: true,
  provisionalAlpha: 0.5,
  crosshair: "#a39d8e",
  axisBg: "#14130f",
  accent: "#8fa8ff",
  warn: "#e0a83a",
  onAccent: "#14130f",
  labelBg: "#e8e3d6",
  fontSize: 11,
};

export const THEMES = { paper: PAPER, ink: INK } as const;
export const DEFAULT_THEME = PAPER;

/** Always a fresh object: a name picks a built-in theme, an object overrides the default. */
export function resolveTheme(t?: ThemeInput): Theme {
  if (!t) return { ...DEFAULT_THEME };
  if (typeof t === "string") return { ...THEMES[t] };
  return { ...DEFAULT_THEME, ...t };
}
