// Time axis labels. UTC only and no Intl: the output is identical in every runtime,
// which matters for tests and for a Dart port.

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const pad = (n: number) => (n < 10 ? "0" : "") + n;

/** Candidate label steps in seconds. Months and years are handled as calendar boundaries. */
const STEPS = [60, 300, 900, 1800, 3600, 7200, 14400, 21600, 43200, 86400, 172800, 604800];
export const MONTH = -1;
export const YEAR = -2;

/** Smallest step whose labels are at least `minPx` apart at this zoom. */
export function pickTimeStep(secondsPerPx: number, minPx: number, barInterval: number): number {
  const need = secondsPerPx * minPx;
  for (const s of STEPS) if (s >= need && s >= barInterval) return s;
  return need < 86400 * 60 ? MONTH : YEAR;
}

/** Bucket id used to place a label at the first bar of each step. */
export function stepBucket(t: number, step: number): number {
  if (step === MONTH || step === YEAR) {
    const d = new Date(t * 1000);
    return step === YEAR ? d.getUTCFullYear() : d.getUTCFullYear() * 12 + d.getUTCMonth();
  }
  return Math.floor(t / step);
}

/** Label with the most significant boundary it crosses: year > month > day > time. */
export function timeLabel(t: number): { text: string; strong: boolean } {
  const d = new Date(t * 1000);
  const h = d.getUTCHours();
  const m = d.getUTCMinutes();
  if (h === 0 && m === 0) {
    if (d.getUTCDate() === 1) {
      return d.getUTCMonth() === 0 ? { text: String(d.getUTCFullYear()), strong: true } : { text: MONTHS[d.getUTCMonth()], strong: true };
    }
    return { text: `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}`, strong: true };
  }
  return { text: `${pad(h)}:${pad(m)}`, strong: false };
}

/** Full timestamp for the crosshair label. */
export function fullTime(t: number, interval: number): string {
  const d = new Date(t * 1000);
  const date = `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`;
  return interval >= 86400 ? date : `${date}  ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
}

export function intervalLabel(sec: number): string {
  if (sec % 86400 === 0) return `${sec / 86400}D`;
  if (sec % 3600 === 0) return `${sec / 3600}h`;
  if (sec % 60 === 0) return `${sec / 60}m`;
  return `${sec}s`;
}
