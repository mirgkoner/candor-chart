// Price axis math: auto range over the visible bars, "nice" ticks and formatting.

export interface PriceRange {
  min: number;
  max: number;
}

/** Fraction of the plot height kept free above and below the data. */
export const PRICE_MARGIN = 0.08;

export const priceToY = (p: number, r: PriceRange, top: number, height: number) =>
  top + (1 - (p - r.min) / (r.max - r.min || 1)) * height;
export const yToPrice = (y: number, r: PriceRange, top: number, height: number) =>
  r.min + (1 - (y - top) / height) * (r.max - r.min || 1);

/** Pads a data range and guards against a flat series (min == max). */
export function padRange(lo: number, hi: number): PriceRange {
  if (!Number.isFinite(lo) || !Number.isFinite(hi)) return { min: 0, max: 1 };
  if (hi - lo < Math.abs(hi) * 1e-9 || hi === lo) {
    const d = Math.abs(hi) * 0.001 || 1;
    lo -= d;
    hi += d;
  }
  const pad = (hi - lo) * PRICE_MARGIN;
  return { min: lo - pad, max: hi + pad };
}

/** Tick step from 1, 2, 2.5, 5 × 10^k so that roughly `target` labels fit. */
export function niceStep(range: number, target: number): number {
  const raw = range / Math.max(1, target);
  const mag = Math.pow(10, Math.floor(Math.log10(raw)));
  const n = raw / mag;
  const nice = n <= 1 ? 1 : n <= 2 ? 2 : n <= 2.5 ? 2.5 : n <= 5 ? 5 : 10;
  return nice * mag;
}

export function ticks(r: PriceRange, target: number): { step: number; values: number[] } {
  const step = niceStep(r.max - r.min, target);
  const values: number[] = [];
  // By index, with a hard cap: `v += step` stops advancing once step is below the float
  // resolution of v, and a loop that never ends freezes the page.
  const start = Math.ceil(r.min / step) * step;
  for (let i = 0; i <= target * 4; i++) {
    const v = start + i * step;
    if (!(v <= r.max)) break;
    values.push(+v.toPrecision(12));
  }
  return { step, values };
}

/** Keep the half step in the 2.5 family: a 0.025 tick needs three decimals. */
export function decimalsFor(step: number) {
  if (!(step > 0) || !Number.isFinite(step)) return 0;
  const exponent = Math.floor(Math.log10(step));
  const halfStep = Math.abs(step / 10 ** exponent - 2.5) < 1e-8;
  return Math.max(0, Math.min(8, Number(halfStep) - exponent));
}

/** Decimals for a price itself: enough for ~5 significant digits, at least 2 below 1000. */
export function priceDecimals(p: number): number {
  const a = Math.abs(p);
  if (a >= 1000) return 2;
  if (a >= 1) return a >= 100 ? 2 : 4;
  return Math.min(8, Math.max(4, Math.ceil(-Math.log10(a)) + 4));
}

export function formatPrice(p: number, decimals: number): string {
  const s = p.toFixed(decimals);
  // Thousands separators with plain string ops: identical on every platform (no Intl differences).
  const [int, frac] = s.split(".");
  const sign = int.startsWith("-") ? "-" : "";
  const digits = sign ? int.slice(1) : int;
  const grouped = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  return sign + grouped + (frac ? "." + frac : "");
}
