// The chart engine: state + layout. Takes data and gestures, produces a Scene.
// No DOM, no timers, no globals; the platform layer decides when to call render().

import type { ChartEvents, CrosshairInfo, Engine, EngineOptions, Listener, Theme, ThemeInput } from "./api.js";
import type { Bar, FeedStats, Gap, Tick, UpdateResult } from "./types.js";
import type { MeasureText, Prim, Scene } from "./scene.js";
import { Series, align } from "./series.js";
import { TimeframeView, type AggregatedBar } from "./aggregate.js";
import * as ts from "./timescale.js";
import { decimalsFor, formatPrice, padRange, priceDecimals, priceToY, ticks, yToPrice, type PriceRange } from "./pricescale.js";
import { fullTime, intervalLabel, pickTimeStep, stepBucket, timeLabel } from "./timefmt.js";
import type { Overlay, OverlayContext } from "./overlay.js";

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

export function resolveTheme(t?: ThemeInput): Theme {
  if (!t) return { ...DEFAULT_THEME };
  if (typeof t === "string") return { ...THEMES[t] };
  return { ...DEFAULT_THEME, ...t };
}

const TIME_AXIS_H = 26;
const VOLUME_FRACTION = 0.16;
/** Ask for older history when fewer than this many bars remain to the left of the plot. */
const NEED_HISTORY_BARS = 20;
/** Pixels of drag on the price axis before the scale becomes manual. */
const PRICE_DRAG_SLOP = 3;
const LEGEND_H = 22;
const MIN_AXIS_W = 56;

type Region = "plot" | "price" | "time" | "none";

export class ChartEngine implements Engine {
  private readonly base: Series;
  private readonly views = new Map<number, TimeframeView>();
  private tf: number;
  private readonly timeframes: number[];
  private theme: Theme;
  private readonly measure: MeasureText;
  private readonly fixedDecimals?: number;
  private overlays: Overlay[] = [];

  private width = 0;
  private height = 0;
  private view: ts.TimeView = { spacing: 8, rightIndex: ts.LIVE_RIGHT_MARGIN };
  private axisW = MIN_AXIS_W;
  /** null = auto scale over visible bars. */
  private manualRange: PriceRange | null = null;
  private lastRange: PriceRange = { min: 0, max: 1 };

  private pointer: { x: number; y: number } | null = null;
  private drag: { region: Region; lastX: number; lastY: number; travel: number } | null = null;
  private dirtyMain = true;
  private dirtyOverlay = true;
  private requestedHistoryBefore = Infinity;
  /** Wall clock in UTC seconds, injected by the platform (the core never reads the time). */
  private now = 0;
  /** Clock time of the last applied live update; drives the stale-feed state. */
  private lastLiveAt = 0;
  private wasStale = false;
  private lastCountdown = "";
  /** Bars that arrived while the user was looking at the past. */
  private newBarsWhileAway = 0;
  private pill: { x: number; y: number; w: number; h: number } | null = null;
  /** Measurement anchor: bar open time at the current base data, or null. */
  private anchor: number | null = null;
  /** Anchor value before each of the last two taps, to undo them when they turn out to be a double-click. */
  private anchorBeforeTaps: (number | null)[] = [];
  /** Taps that did not touch the anchor since the last one that did. */
  private tapsSinceRecord = 0;
  /** False until the first non-empty size: only that one resets the view to live. */
  private sized = false;
  readonly staleAfter: number;
  private listeners = new Map<keyof ChartEvents, Set<Listener<never>>>();
  private destroyed = false;

  constructor(opts: EngineOptions) {
    this.base = new Series(opts.interval);
    this.tf = opts.interval;
    this.timeframes = [...(opts.timeframes ?? [opts.interval])];
    const bad = this.timeframes.find((t) => !(t > 0) || t % opts.interval !== 0);
    if (bad !== undefined) throw new Error(`timeframe ${bad}s is not a multiple of the base interval ${opts.interval}s`);
    if (!this.timeframes.includes(opts.interval)) this.timeframes.unshift(opts.interval);
    this.theme = resolveTheme(opts.theme);
    this.measure = opts.measureText;
    this.fixedDecimals = opts.priceDecimals;
    this.staleAfter = opts.staleAfterSeconds ?? 5;
  }

  setTheme(theme: ThemeInput) {
    this.theme = resolveTheme(theme);
    this.axisW = MIN_AXIS_W;
    this.invalidate();
  }
  getTheme(): Theme {
    return { ...this.theme };
  }

  // ---------------------------------------------------------------- clock

  /** Platform passes the wall clock (UTC seconds) once a second and before live updates. */
  setNow(seconds: number) {
    this.now = seconds;
    const stale = this.isStale();
    if (stale !== this.wasStale) {
      this.wasStale = stale;
      this.invalidate();
    }
    // "no data for Ns" counts up every second, also after the bar countdown has run out.
    if (stale) this.dirtyMain = true;
    const cd = this.countdown();
    if (cd !== this.lastCountdown) {
      this.lastCountdown = cd;
      this.dirtyMain = true;
    }
  }

  /** Live data was flowing and has stopped for longer than `staleAfter`. */
  isStale() {
    return this.lastLiveAt > 0 && this.now - this.lastLiveAt > this.staleAfter;
  }

  private countdown(): string {
    const bars = this.bars();
    const last = bars[bars.length - 1];
    if (!last || !this.now) return "";
    const left = Math.ceil(last.time + this.tf - this.now);
    if (left <= 0 || left > this.tf) return "";
    const h = Math.floor(left / 3600);
    const m = Math.floor((left % 3600) / 60);
    const sec = left % 60;
    const p = (n: number) => String(n).padStart(2, "0");
    return h ? `${h}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`;
  }

  // ---------------------------------------------------------------- data

  setHistory(bars: readonly Bar[]) {
    if (this.destroyed) return;
    this.base.setHistory(bars);
    // New data, usually a new symbol: nothing tied to the old prices or the old feed survives.
    this.requestedHistoryBefore = Infinity;
    this.manualRange = null;
    this.newBarsWhileAway = 0;
    this.anchor = null;
    this.anchorBeforeTaps = [];
    this.lastLiveAt = 0;
    this.wasStale = false;
    this.axisW = MIN_AXIS_W;
    this.view = ts.liveView(this.bars().length, this.view.spacing);
    this.invalidate();
  }

  mergeHistory(bars: readonly Bar[]): number {
    if (this.destroyed) return 0;
    let n = 0;
    this.keepAnchor(() => (n = this.base.mergeHistory(bars)));
    this.invalidate();
    return n;
  }

  pushTick(tick: Tick): UpdateResult {
    return this.live(() => this.base.applyTick(tick));
  }

  pushBar(bar: Bar): UpdateResult {
    return this.live(() => this.base.applyBar(bar));
  }

  private live(apply: () => UpdateResult): UpdateResult {
    if (this.destroyed) return { kind: "rejected", reason: "invalid", detail: "chart destroyed" };
    let r!: UpdateResult;
    this.keepAnchor(() => (r = apply()));
    if (r.kind !== "rejected") {
      this.lastLiveAt = this.now;
      if (this.wasStale) this.wasStale = false;
      this.invalidate();
    }
    // Build the gap before any listener runs: a listener may destroy the chart.
    let gap: Gap | null = null;
    if (r.kind === "appended" && r.gapBars > 0) {
      const t = this.base.at(r.index)!.time;
      const i = this.base.interval;
      gap = { from: t - r.gapBars * i, to: t - i, bars: r.gapBars };
    }
    this.emit("update", r);
    if (gap) this.emit("gap", gap);
    return r;
  }

  /**
   * Run a data change without moving what the user is looking at.
   * Following live: stay pinned to the newest bar. Looking at the past: keep the same bar under
   * the right edge even if bars were inserted before it (backfill, older pages).
   */
  private keepAnchor(change: () => void) {
    const before = this.bars();
    const following = this.width === 0 || ts.isFollowingLive(this.view, this.plotW(), before.length);
    const anchorIdx = Math.max(0, Math.min(before.length - 1, Math.round(this.view.rightIndex)));
    const anchorTime = before[anchorIdx]?.time;
    const frac = this.view.rightIndex - anchorIdx;
    const countBefore = before.length;
    const lastBefore = before[countBefore - 1]?.time ?? -Infinity;
    change();
    const after = this.bars();
    if (following) {
      const offset = this.view.rightIndex - (countBefore - 1);
      this.view = { ...this.view, rightIndex: after.length - 1 + offset };
      this.newBarsWhileAway = 0;
    } else if (anchorTime !== undefined) {
      this.view = { ...this.view, rightIndex: indexAtOrAfter(after, anchorTime) + frac };
      if (after.length && after[after.length - 1].time > lastBefore) this.newBarsWhileAway += after.length - indexAtOrAfter(after, lastBefore) - 1;
    }
  }

  setTimeframe(seconds: number) {
    if (seconds === this.tf) return;
    if (!this.timeframes.includes(seconds)) throw new Error(`timeframe ${seconds}s is not one of ${this.timeframes.join(", ")}`);
    // Keep the time under the centre of the plot in the centre after switching.
    const w = this.plotW();
    const before = this.bars();
    const centreIdx = Math.round(ts.xToIndex(w / 2, this.view, w));
    const following = ts.isFollowingLive(this.view, w, before.length);
    const centreTime = before[Math.max(0, Math.min(before.length - 1, centreIdx))]?.time;
    this.tf = seconds;
    const after = this.bars();
    if (following || centreTime === undefined) this.view = ts.liveView(after.length, this.view.spacing);
    else {
      const i = indexAtOrAfter(after, Math.floor(centreTime / seconds) * seconds);
      this.view = { ...this.view, rightIndex: i + (w / 2) / this.view.spacing };
    }
    this.manualRange = null;
    this.axisW = MIN_AXIS_W;
    this.invalidate();
    this.emit("timeframe", { seconds });
  }

  getTimeframe() {
    return this.tf;
  }
  getTimeframes() {
    return [...this.timeframes];
  }
  stats(): FeedStats {
    return { ...this.base.stats };
  }
  gaps(): Gap[] {
    return this.base.gaps();
  }
  /** Bars at the current timeframe (read-only). */
  bars(): readonly AggregatedBar[] {
    let v = this.views.get(this.tf);
    if (!v) this.views.set(this.tf, (v = new TimeframeView(this.base, this.tf)));
    return v.sync();
  }

  addOverlay(o: Overlay): () => void {
    this.overlays.push(o);
    this.invalidate();
    return () => {
      this.overlays = this.overlays.filter((x) => x !== o);
      this.invalidate();
    };
  }

  // ---------------------------------------------------------------- view

  setSize(width: number, height: number) {
    if (width === this.width && height === this.height) return;
    this.width = Math.max(0, width);
    this.height = Math.max(0, height);
    // A container that is hidden (0 x 0) and shown again keeps the place the user was looking at.
    if (!this.sized && this.width > 0 && this.height > 0) {
      this.sized = true;
      this.view = ts.liveView(this.bars().length, this.view.spacing);
    }
    this.invalidate();
  }

  fitContent() {
    const n = this.bars().length;
    const w = this.plotW();
    if (!n || !w) return;
    this.view = ts.clampView({ spacing: w / (n + ts.LIVE_RIGHT_MARGIN), rightIndex: n - 1 + ts.LIVE_RIGHT_MARGIN }, w, n);
    this.manualRange = null;
    this.invalidate();
  }

  scrollToLive() {
    this.newBarsWhileAway = 0;
    this.view = ts.liveView(this.bars().length, this.view.spacing);
    this.manualRange = null;
    this.invalidate();
  }

  private setView(v: ts.TimeView) {
    const n = this.bars().length;
    this.view = ts.clampView(v, this.plotW(), n);
    if (ts.isFollowingLive(this.view, this.plotW(), n)) this.newBarsWhileAway = 0;
    this.invalidate();
  }

  /**
   * Ask the host for older bars when the oldest loaded bar is on screen or close to it, whatever
   * put it there (drag, zoom, a coarser timeframe, a bigger container, a short first page).
   * Once per oldest bar: the next request needs mergeHistory() to have moved that bar back.
   */
  private maybeNeedHistory() {
    const oldest = this.base.at(0);
    if (!oldest || !this.width || oldest.time >= this.requestedHistoryBefore) return;
    if (ts.xToIndex(0, this.view, this.plotW()) >= NEED_HISTORY_BARS) return;
    this.requestedHistoryBefore = oldest.time;
    this.emit("needHistory", { before: oldest.time });
  }

  // ---------------------------------------------------------------- gestures

  private region(x: number, y: number): Region {
    if (x < 0 || y < 0 || x > this.width || y > this.height) return "none";
    if (y > this.height - TIME_AXIS_H) return x < this.plotW() ? "time" : "none";
    return x >= this.plotW() ? "price" : "plot";
  }

  pointerDown(x: number, y: number) {
    this.drag = { region: this.region(x, y), lastX: x, lastY: y, travel: 0 };
  }

  pointerMove(x: number, y: number, buttons: number, crosshair = true) {
    if (this.drag && buttons) {
      const dx = x - this.drag.lastX;
      const dy = y - this.drag.lastY;
      this.drag.lastX = x;
      this.drag.lastY = y;
      this.drag.travel += Math.abs(dx) + Math.abs(dy);
      if (this.drag.region === "plot") {
        this.setView(ts.pan(this.view, dx));
        if (this.manualRange && dy) this.shiftPrice(dy);
      } else if (this.drag.region === "time") {
        this.setView(ts.zoomAt(this.view, this.plotW(), Math.exp(dx * 0.01), this.plotW()));
      } else if (this.drag.region === "price" && this.drag.travel > PRICE_DRAG_SLOP) {
        // A click on the axis that slips a pixel must not switch the scale to manual.
        this.scalePrice(Math.exp(dy * 0.008));
      }
    }
    this.pointer = crosshair ? { x, y } : null;
    this.dirtyOverlay = true;
    if (this.listeners.get("crosshair")?.size) this.emit("crosshair", this.crosshairInfo());
  }

  /** What is under the pointer, or null when it is outside the plot. */
  private crosshairInfo(): CrosshairInfo | null {
    const p = this.pointer;
    const w = this.plotW();
    if (!p || p.x < 0 || p.x >= w || p.y < 0 || p.y >= this.plotH()) return null;
    const bar = this.bars()[Math.round(ts.xToIndex(p.x, this.view, w))];
    return { x: p.x, y: p.y, price: this.context().price(p.y), bar, confirmed: bar?.confirmed, time: bar?.time };
  }

  pointerUp() {
    this.drag = null;
  }

  pointerLeave() {
    const had = this.pointer !== null;
    this.pointer = null;
    this.drag = null;
    this.dirtyOverlay = true;
    if (had) this.emit("crosshair", null);
  }

  wheel(x: number, _y: number, deltaX: number, deltaY: number, ctrl: boolean) {
    const w = this.plotW();
    // Trackpads send horizontal deltas for two-finger swipes: pan. Vertical / ctrl: zoom.
    if (Math.abs(deltaX) > Math.abs(deltaY) && !ctrl) return this.setView(ts.pan(this.view, -deltaX));
    const factor = Math.exp(-deltaY * (ctrl ? 0.01 : 0.002));
    // Zoom around the pointer, except when following live: then anchor the newest bar.
    const anchor = ts.isFollowingLive(this.view, w, this.bars().length) ? w : Math.min(x, w);
    this.setView(ts.zoomAt(this.view, anchor, factor, w));
  }

  pinch(x: number, scale: number) {
    const w = this.plotW();
    this.setView(ts.zoomAt(this.view, Math.min(x, w), scale, w));
  }

  doubleClick(x: number, y: number) {
    const r = this.region(x, y);
    if (r === "price") this.manualRange = null;
    else {
      // The platform reports both clicks of a double-click as taps first. Undo what those taps
      // did to the anchor, then: clear an existing anchor, or jump back to live.
      // Only if both clicks landed on candles; otherwise the record belongs to older taps.
      const before = this.anchorBeforeTaps.length === 2 && this.tapsSinceRecord === 0 ? this.anchorBeforeTaps[0] : this.anchor;
      this.anchorBeforeTaps = [];
      if (before !== null) this.anchor = null;
      else {
        this.anchor = null;
        this.scrollToLive();
      }
    }
    this.invalidate();
  }

  /** A click or tap without movement. Sets the measurement anchor, or jumps to live from the pill. */
  tap(x: number, y: number) {
    this.tapsSinceRecord++;
    const p = this.pill;
    if (p && x >= p.x && x <= p.x + p.w && y >= p.y && y <= p.y + p.h) return this.scrollToLive();
    if (this.region(x, y) !== "plot") return;
    const bars = this.bars();
    const i = Math.round(ts.xToIndex(x, this.view, this.plotW()));
    if (i < 0 || i >= bars.length) return;
    this.anchorBeforeTaps = [...this.anchorBeforeTaps.slice(-1), this.anchor];
    this.tapsSinceRecord = 0;
    this.anchor = bars[i].time;
    this.invalidate();
  }

  /**
   * Show the crosshair at a bar time, at `price` or at that bar's close. null hides it.
   * Never emits `crosshair`: that event reports the user's pointer, so two charts can drive each
   * other with on("crosshair") + setCrosshair() without feeding back.
   */
  setCrosshair(time: number | null, price?: number) {
    const bars = this.bars();
    this.dirtyOverlay = true;
    if (time === null || !bars.length) {
      this.pointer = null;
      return;
    }
    const i = indexAtOrAfter(bars, Math.floor(time / this.tf) * this.tf);
    const ctx = this.context();
    this.pointer = { x: ctx.x(i), y: ctx.y(price ?? bars[i].close) };
  }

  /**
   * Pin a measurement anchor at a bar time, or clear it with null. A time outside the loaded
   * data snaps to the nearest bar; getAnchor() returns the bar actually used.
   */
  setAnchor(time: number | null) {
    this.anchorBeforeTaps = [];
    const n = this.base.length;
    if (time === null || !n) this.anchor = null;
    else this.anchor = this.base.at(Math.min(n - 1, this.base.lowerBound(align(time, this.base.interval))))!.time;
    this.invalidate();
  }
  getAnchor() {
    return this.anchor;
  }

  /** Measurement from the anchor bar to bar `to` (index at the current timeframe). */
  measureFrom(to: number) {
    const bars = this.bars();
    if (this.anchor === null || !bars.length) return null;
    const a = indexAtOrAfter(bars, Math.floor(this.anchor / this.tf) * this.tf);
    const b = Math.max(0, Math.min(bars.length - 1, to));
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    // The reference is the close of the anchored base bar, so the reading does not change with
    // the timeframe: on 1h the anchor sits in a bucket, but still means that minute's close.
    const ref = this.base.at(this.base.indexOf(this.anchor))?.close ?? bars[a].close;
    let best = -Infinity;
    let worst = Infinity;
    for (let i = lo; i <= hi; i++) {
      best = Math.max(best, bars[i].high);
      worst = Math.min(worst, bars[i].low);
    }
    const target = bars[b].close;
    return {
      fromIndex: a,
      toIndex: b,
      fromTime: bars[a].time,
      toTime: bars[b].time,
      fromPrice: ref,
      toPrice: target,
      change: target - ref,
      changePct: ((target - ref) / ref) * 100,
      bars: hi - lo,
      seconds: Math.abs(bars[b].time - bars[a].time),
      /** Best and worst excursion inside the window, relative to the anchor price (MFE / MAE). */
      maxUpPct: ((best - ref) / ref) * 100,
      maxDownPct: ((worst - ref) / ref) * 100,
    };
  }

  /**
   * A structured summary of what the chart shows right now: for test harnesses (assert without
   * reading pixels), screen readers and AI agents. Only the visible window, never the raw series.
   */
  describe() {
    const bars = this.bars();
    const { from, to } = ts.visibleRange(this.view, this.plotW(), bars.length);
    let hi = -Infinity;
    let lo = Infinity;
    let provisional = 0;
    for (let i = from; i <= to; i++) {
      hi = Math.max(hi, bars[i].high);
      lo = Math.min(lo, bars[i].low);
      if (!bars[i].confirmed) provisional++;
    }
    const first = bars[from];
    const last = bars[to];
    const newest = bars[bars.length - 1];
    // Only the base bars under the visible window are scanned, however long the series is.
    const gapsVisible = first && last ? this.base.gaps(this.base.lowerBound(first.time), this.base.lowerBound(last.time + this.tf)) : [];
    const anchor = this.anchor === null ? null : this.measureFrom(bars.length - 1);
    const stale = this.isStale();
    // One plain sentence per fact, for screen readers and language models.
    const text: string[] = [];
    if (first && last && newest) {
      const d = this.decimals(newest.close);
      const pct = ((last.close - first.open) / first.open) * 100;
      const missing = gapsVisible.reduce((n, g) => n + g.bars, 0);
      text.push(`${intervalLabel(this.tf)} candles, ${to - from + 1} visible, from ${fullTime(first.time, this.tf)} to ${fullTime(last.time, this.tf)} UTC.`);
      text.push(`Visible range ${formatPrice(lo, d)} to ${formatPrice(hi, d)}, ${pct >= 0 ? "up" : "down"} ${Math.abs(pct).toFixed(2)}% across them.`);
      text.push(`Last price ${formatPrice(newest.close, d)}${newest.confirmed ? "" : ", bar still forming"}.`);
      if (missing) text.push(`${missing} bar${missing > 1 ? "s" : ""} missing in ${gapsVisible.length} gap${gapsVisible.length > 1 ? "s" : ""}.`);
      if (provisional > 1) text.push(`${provisional} visible bars are built from the live stream and not yet confirmed by history.`);
      if (stale) text.push(`The feed is stale: no update for ${Math.floor(this.now - this.lastLiveAt)} seconds.`);
      if (anchor) text.push(`Since the anchor at ${fullTime(anchor.fromTime, this.tf)}: ${anchor.changePct >= 0 ? "+" : ""}${anchor.changePct.toFixed(2)}%, best ${anchor.maxUpPct.toFixed(2)}%, worst ${anchor.maxDownPct.toFixed(2)}%.`);
    } else text.push(bars.length ? "Data is loaded but nothing is visible: the chart has no size." : "No data loaded.");
    return {
      summary: text.join(" "),
      timeframe: this.tf,
      followingLive: ts.isFollowingLive(this.view, this.plotW(), bars.length),
      visible: first && last ? { from: first.time, to: last.time, bars: to - from + 1, high: hi, low: lo, changePct: ((last.close - first.open) / first.open) * 100, provisionalBars: provisional, gaps: gapsVisible } : null,
      last: newest ? { time: newest.time, close: newest.close, confirmed: newest.confirmed } : null,
      feed: { stale, secondsSinceUpdate: this.lastLiveAt ? Math.max(0, this.now - this.lastLiveAt) : null, ...this.base.stats },
      anchor,
      newBarsWhileAway: this.newBarsWhileAway,
    };
  }

  key(key: string, shift: boolean): boolean {
    const w = this.plotW();
    const step = (shift ? 10 : 1) * this.view.spacing;
    switch (key) {
      case "ArrowLeft": this.setView(ts.pan(this.view, step)); return true;
      case "ArrowRight": this.setView(ts.pan(this.view, -step)); return true;
      case "+": case "=": case "ArrowUp": this.setView(ts.zoomAt(this.view, w, 1.25, w)); return true;
      case "-": case "ArrowDown": this.setView(ts.zoomAt(this.view, w, 0.8, w)); return true;
      case "End": this.scrollToLive(); return true;
      case "Home": this.fitContent(); return true;
      case "a": case "A": this.manualRange = null; this.invalidate(); return true;
      case "Escape": if (this.anchor === null) return false; this.setAnchor(null); return true;
    }
    return false;
  }

  private scalePrice(factor: number) {
    const r = this.manualRange ?? this.lastRange;
    const mid = (r.min + r.max) / 2;
    // Never tighter than a ten-millionth of the price: below that, floats cannot tell ticks apart.
    const half = Math.max(((r.max - r.min) / 2) * factor, Math.abs(mid) * 1e-7, Number.MIN_VALUE);
    this.manualRange = { min: mid - half, max: mid + half };
    this.invalidate();
  }

  private shiftPrice(dy: number) {
    const r = this.manualRange!;
    const d = (dy / this.priceH()) * (r.max - r.min);
    this.manualRange = { min: r.min + d, max: r.max + d };
  }

  // ---------------------------------------------------------------- render

  needsRender() {
    return { main: this.dirtyMain, overlay: this.dirtyOverlay };
  }

  /** Every state change ends here: mark both layers dirty and check the left edge. */
  private invalidate() {
    this.dirtyMain = true;
    this.dirtyOverlay = true;
    this.maybeNeedHistory();
  }

  private plotW() {
    return Math.max(0, this.width - this.axisW);
  }
  private plotH() {
    return Math.max(0, this.height - TIME_AXIS_H);
  }
  /** Price area: below the legend, above the volume pane. */
  private priceTop() {
    return LEGEND_H;
  }
  private priceH() {
    return Math.max(1, this.plotH() * (1 - this.volumeFraction()) - LEGEND_H);
  }

  /** Feeds without volume (crypto over this WebSocket) give that space back to the price pane. */
  private volumeFraction() {
    return this.base.hasVolume ? VOLUME_FRACTION : 0;
  }

  private decimals(sample: number) {
    return this.fixedDecimals ?? priceDecimals(sample);
  }

  /** Everything both the main layer and overlays need, computed once per frame. */
  context(): OverlayContext {
    const bars = this.bars();
    const w = this.plotW();
    const { from, to } = ts.visibleRange(this.view, w, bars.length);
    let lo = Infinity;
    let hi = -Infinity;
    for (let i = from; i <= to; i++) {
      if (bars[i].low < lo) lo = bars[i].low;
      if (bars[i].high > hi) hi = bars[i].high;
    }
    const range = this.manualRange ?? (from <= to ? padRange(lo, hi) : this.lastRange);
    this.lastRange = range;
    const top = this.priceTop();
    const h = this.priceH();
    const view = this.view;
    return {
      bars,
      from,
      to,
      interval: this.tf,
      baseInterval: this.base.interval,
      width: w,
      plotHeight: this.plotH(),
      priceTop: top,
      priceHeight: h,
      range,
      theme: this.theme,
      x: (i) => ts.indexToX(i, view, w),
      y: (p) => priceToY(p, range, top, h),
      price: (y) => yToPrice(y, range, top, h),
      spacing: view.spacing,
      measure: this.measure,
      // From the newest close, not the visible one: labels keep their precision while scrolling.
      decimals: this.decimals(bars[bars.length - 1]?.close ?? range.max),
      pointer: this.pointer,
    };
  }

  render(): Scene {
    const main: Prim[] = [];
    const th = this.theme;
    const fs = th.fontSize;
    if (!this.width || !this.height) return { main, overlay: [] };

    let ctx = this.context();
    // Price axis width: grow immediately, never shrink while the user is looking (no layout jumps).
    const tk = ticks(ctx.range, Math.max(2, Math.floor(ctx.priceHeight / 48)));
    const tickDec = Math.max(decimalsFor(tk.step), Math.min(ctx.decimals, 8));
    const labelW = Math.max(...tk.values.map((v) => this.measure(formatPrice(v, tickDec), fs)), this.measure(formatPrice(ctx.range.max, ctx.decimals), fs));
    const need = Math.ceil(labelW + 18);
    if (need > this.axisW) {
      this.axisW = need;
      ctx = this.context();
    }
    const { bars, from, to, width: w } = ctx;
    const ph = ctx.plotHeight;

    // Grid + price labels.
    const grid: number[] = [];
    const priceLabels: Prim[] = [];
    // The last-price label and the countdown under it own their strip of the axis: a tick label
    // that would sit behind them is left out (its grid line stays).
    const last = bars[bars.length - 1];
    const lastY = last ? Math.max(11, Math.min(ph - 11, ctx.y(last.close))) : NaN;
    for (const v of tk.values) {
      const y = Math.round(ctx.y(v));
      if (y < ctx.priceTop - 4 || y > ctx.priceTop + ctx.priceHeight + 4) continue;
      grid.push(0, y, w, y);
      if (y > lastY - fs - 6 && y < lastY + 2 * fs + 12) continue;
      priceLabels.push({ t: "text", x: w + 8, y, text: formatPrice(v, tickDec), color: th.textMuted, size: fs, align: "left", baseline: "middle" });
    }

    // Time labels at step boundaries.
    const timeLabels: Prim[] = [];
    if (from <= to) {
      const secPerPx = this.tf / ctx.spacing;
      const step = pickTimeStep(secPerPx, 90, this.tf);
      let prevBucket = from > 0 ? stepBucket(bars[from - 1].time, step) : NaN;
      let lastX = -Infinity;
      for (let i = from; i <= to; i++) {
        const b = stepBucket(bars[i].time, step);
        if (b !== prevBucket) {
          const x = Math.round(ctx.x(i));
          if (x - lastX > 60 && x > 20 && x < w - 20) {
            const lab = timeLabel(bars[i].time);
            grid.push(x, 0, x, ph);
            timeLabels.push({ t: "text", x, y: ph + TIME_AXIS_H / 2, text: lab.text, color: lab.strong ? th.text : th.textMuted, size: fs, weight: lab.strong ? 600 : 400, align: "center", baseline: "middle" });
            lastX = x;
          }
        }
        prevBucket = b;
      }
    }
    main.push({ t: "segments", stroke: th.grid, width: 1, data: grid });

    main.push({ t: "clip", x: 0, y: 0, w, h: ph });
    this.drawGaps(ctx, main);
    for (const o of this.overlays) o.below?.(ctx, main);
    this.drawVolume(ctx, main);
    this.drawCandles(ctx, main);
    for (const o of this.overlays) o.above?.(ctx, main);
    main.push({ t: "unclip" });

    // Axes.
    main.push({ t: "segments", stroke: th.grid, width: 1, data: [w, 0, w, ph, 0, ph, w, ph] });
    main.push(...priceLabels, ...timeLabels);
    main.push({ t: "text", x: w + 6, y: ph + TIME_AXIS_H / 2, text: "UTC", color: th.textMuted, size: fs - 1, align: "left", baseline: "middle" });

    // Last price marker on the axis. Grey when the feed is stale: the number may be old.
    const stale = this.isStale();
    if (last) {
      const y = ctx.y(last.close);
      const col = stale ? th.textMuted : last.close >= last.open ? th.up : th.down;
      const yy = lastY;
      if (y >= 0 && y <= ph) main.push({ t: "segments", stroke: col, width: 1, dash: [2, 3], data: [0, Math.round(y), w, Math.round(y)] });
      const arrow = y < 0 ? "▲ " : y > ph ? "▼ " : "";
      main.push({ t: "text", x: w + 4, y: yy, text: arrow + formatPrice(last.close, ctx.decimals), color: th.onAccent, size: fs, weight: 600, align: "left", baseline: "middle", bg: col, pad: 4 });
      const cd = this.countdown();
      if (cd && !stale && y >= 0 && y <= ph) main.push({ t: "text", x: w + 4, y: yy + fs + 8, text: cd, color: th.textMuted, size: fs - 1, align: "left", baseline: "middle", bg: th.axisBg, pad: 3 });
    }
    if (stale) {
      const secs = Math.floor(this.now - this.lastLiveAt);
      main.push({ t: "text", x: w - 8, y: LEGEND_H + 12, text: `no data for ${secs}s`, color: th.warn, size: fs, weight: 600, align: "right", baseline: "middle", bg: th.background, pad: 4 });
    }
    this.pill = null;
    if (this.newBarsWhileAway > 0 && !ts.isFollowingLive(this.view, w, bars.length)) {
      const text = `${this.newBarsWhileAway} new bar${this.newBarsWhileAway > 1 ? "s" : ""} · back to live`;
      const tw = this.measure(text, fs, 600) + 20;
      this.pill = { x: w - tw - 10, y: ph - 34, w: tw, h: 24 };
      main.push({ t: "rect", ...this.pill, fill: th.accent, radius: 12 });
      main.push({ t: "text", x: this.pill.x + tw / 2, y: this.pill.y + 12, text, color: th.onAccent, size: fs, weight: 600, align: "center", baseline: "middle" });
    }

    // Legend: symbol-agnostic; the host shows the symbol. Timeframe + OHLC of hovered or last bar.
    main.push({ t: "text", x: 8, y: 11, text: intervalLabel(this.tf), color: th.text, size: fs + 1, weight: 600, align: "left", baseline: "middle" });
    if (this.manualRange) main.push({ t: "text", x: w - 8, y: 11, text: "manual scale · double-click the price axis for auto", color: th.textMuted, size: fs, align: "right", baseline: "middle" });

    this.dirtyMain = false;
    return { main, overlay: this.renderOverlay(ctx) };
  }

  private drawGaps(ctx: OverlayContext, out: Prim[]) {
    const { bars, from, to } = ctx;
    for (let i = Math.max(1, from); i <= to; i++) {
      const missing = Math.round((bars[i].time - bars[i - 1].time) / ctx.interval) - 1;
      if (missing <= 0) continue;
      const x = ctx.x(i - 0.5);
      const bw = Math.max(6, ctx.spacing * 0.8);
      out.push({ t: "hatch", x: x - bw / 2, y: 0, w: bw, h: ctx.plotHeight, stroke: this.theme.warn, alpha: 0.33, step: 5 });
      out.push({ t: "text", x, y: ctx.plotHeight - 6, text: `${missing} missing`, color: this.theme.warn, size: this.theme.fontSize - 1, align: "center", baseline: "bottom", bg: this.theme.background, pad: 2 });
    }
  }

  private drawVolume(ctx: OverlayContext, out: Prim[]) {
    const { bars, from, to } = ctx;
    let max = 0;
    for (let i = from; i <= to; i++) max = Math.max(max, bars[i].volume);
    if (max <= 0 || !this.base.hasVolume) return;
    const top = ctx.plotHeight * (1 - this.volumeFraction());
    const hgt = ctx.plotHeight - top - 2;
    const bw = Math.max(1, Math.floor(ctx.spacing * 0.7));
    const up: number[] = [];
    const down: number[] = [];
    for (let i = from; i <= to; i++) {
      const b = bars[i];
      const h = (b.volume / max) * hgt;
      (b.close >= b.open ? up : down).push(Math.round(ctx.x(i) - bw / 2), ctx.plotHeight - 2 - h, bw, h);
    }
    out.push({ t: "rects", fill: this.theme.up, alpha: 0.25, data: up });
    out.push({ t: "rects", fill: this.theme.down, alpha: 0.25, data: down });
  }

  private drawCandles(ctx: OverlayContext, out: Prim[]) {
    const { bars, from, to, theme: th } = ctx;
    const bw = Math.max(1, Math.floor(ctx.spacing * 0.7) | 1);
    // Four buckets: up/down × confirmed/provisional. Each becomes one batched draw.
    const bodies: number[][] = [[], [], [], []];
    const wicks: number[][] = [[], [], [], []];
    // Rising candles are hollow: the body is repainted with the background, 1px inset.
    const hollow: number[] = [];
    const partial: number[] = [];
    for (let i = from; i <= to; i++) {
      const b = bars[i];
      const k = (b.close >= b.open ? 0 : 1) + (b.confirmed ? 0 : 2);
      const x = Math.round(ctx.x(i));
      const yo = ctx.y(b.open);
      const yc = ctx.y(b.close);
      const top = Math.round(Math.min(yo, yc));
      const h = Math.max(1, Math.round(Math.abs(yc - yo)));
      if (ctx.spacing >= 3) wicks[k].push(x, Math.round(ctx.y(b.high)), x, Math.round(ctx.y(b.low)));
      bodies[k].push(x - (bw >> 1), top, bw, ctx.spacing >= 3 ? h : Math.max(1, Math.round(ctx.y(b.low) - ctx.y(b.high))));
      if (th.hollowUp && b.close >= b.open && bw >= 3 && h >= 3) hollow.push(x - (bw >> 1) + 1, top + 1, bw - 2, h - 2);
      // A bucket built from fewer base bars than it should hold: flag it, the candle is partial.
      if (b.coverage < 1) partial.push(x - 3, Math.round(ctx.y(b.high)) - 5, x + 3, Math.round(ctx.y(b.high)) - 5);
    }
    for (let k = 0; k < 4; k++) {
      const colour = k % 2 === 0 ? th.up : th.down;
      const alpha = k < 2 ? 1 : th.provisionalAlpha;
      if (wicks[k].length) out.push({ t: "segments", stroke: colour, alpha, width: 1, data: wicks[k] });
      if (bodies[k].length) out.push({ t: "rects", fill: colour, alpha, data: bodies[k] });
    }
    if (hollow.length) out.push({ t: "rects", fill: th.background, data: hollow });
    if (partial.length) out.push({ t: "segments", stroke: th.warn, width: 2, data: partial });
  }

  renderOverlay(ctxIn?: OverlayContext): Prim[] {
    this.dirtyOverlay = false;
    const out: Prim[] = [];
    if (!this.width || !this.height) return out;
    const ctx = ctxIn ?? this.context();
    const th = this.theme;
    const fs = th.fontSize;
    const { bars, width: w, plotHeight: ph } = ctx;

    // Legend values: hovered bar, else the newest one.
    const p = this.pointer;
    const inPlot = !!p && p.x >= 0 && p.x < w && p.y >= 0 && p.y < ph;
    const idx = inPlot ? Math.round(ts.xToIndex(p!.x, this.view, w)) : bars.length - 1;
    const bar = bars[idx];
    if (bar) {
      const col = bar.close >= bar.open ? th.up : th.down;
      const chg = ((bar.close - bar.open) / bar.open) * 100;
      const f = (v: number) => formatPrice(v, ctx.decimals);
      const ohl = [`O ${f(bar.open)}`, `H ${f(bar.high)}`, `L ${f(bar.low)}`];
      const close = `C ${f(bar.close)}`;
      const pct = `${chg >= 0 ? "+" : ""}${chg.toFixed(2)}%`;
      const tag = bar.confirmed ? [] : ["unconfirmed"];
      // Narrow plots drop detail before they let the legend run under the price axis.
      const layouts = [[...ohl, close, pct, ...(bar.confirmed ? [] : ["live · unconfirmed"])], [...ohl, close, pct, ...tag], [close, pct, ...tag], [close, ...tag], [close]];
      const x0 = 8 + this.measure(intervalLabel(this.tf), fs + 1, 600) + 12;
      const widthOf = (parts: string[]) => parts.reduce((sum, s) => sum + this.measure(s, fs) + 10, 0);
      const parts = layouts.find((l) => x0 + widthOf(l) <= w) ?? [];
      let x = x0;
      for (const s of parts) {
        out.push({ t: "text", x, y: 11, text: s, color: s.includes("unconfirmed") ? th.textMuted : col, size: fs, align: "left", baseline: "middle" });
        x += this.measure(s, fs) + 10;
      }
    }

    for (const o of this.overlays) o.overlay?.(ctx, out);
    // Measure to the hovered bar; when the pointer rests on the anchor itself, to the live bar.
    const anchorIdx = this.anchor === null ? -1 : indexAtOrAfter(bars, Math.floor(this.anchor / this.tf) * this.tf);
    this.drawAnchor(ctx, out, inPlot && idx !== anchorIdx ? idx : bars.length - 1);

    if (inPlot && p) {
      // Snap the vertical line to the bar centre; keep the horizontal line on the pointer.
      const cx = bar ? Math.round(ctx.x(idx)) + 0.5 : p.x;
      const cy = Math.round(p.y) + 0.5;
      out.push({ t: "segments", stroke: th.crosshair, width: 1, dash: [4, 4], data: [cx, 0, cx, ph, 0, cy, w, cy] });
      const price = ctx.price(p.y);
      out.push({ t: "text", x: w + 4, y: cy, text: formatPrice(price, ctx.decimals), color: th.onAccent, size: fs, align: "left", baseline: "middle", bg: th.labelBg, pad: 4 });
      if (bar) out.push({ t: "text", x: cx, y: ph + TIME_AXIS_H / 2, text: fullTime(bar.time, this.tf), color: th.onAccent, size: fs, align: "center", baseline: "middle", bg: th.labelBg, pad: 4 });
    }
    return out;
  }

  /**
   * Persistent measurement from the anchor to the hovered bar (or to the live bar when not
   * hovering). Updates with every tick, unlike a drag-to-measure that disappears on release.
   */
  private drawAnchor(ctx: OverlayContext, out: Prim[], toIdx: number) {
    const m = this.measureFrom(toIdx);
    if (!m) return;
    const th = this.theme;
    const fs = th.fontSize;
    const w = ctx.width;
    const ph = ctx.plotHeight;
    const xa = ctx.x(m.fromIndex);
    const xb = ctx.x(m.toIndex);
    const ya = ctx.y(m.fromPrice);
    const yb = ctx.y(m.toPrice);
    const col = m.change >= 0 ? th.up : th.down;
    out.push({ t: "clip", x: 0, y: 0, w, h: ph });
    out.push({ t: "rect", x: Math.min(xa, xb), y: Math.min(ya, yb), w: Math.max(1, Math.abs(xb - xa)), h: Math.max(1, Math.abs(yb - ya)), fill: col, fillAlpha: 0.13 });
    out.push({ t: "segments", stroke: th.accent, width: 1, data: [Math.round(xa) + 0.5, 0, Math.round(xa) + 0.5, ph] });
    out.push({ t: "segments", stroke: th.accent, width: 1, dash: [6, 4], data: [0, Math.round(ya) + 0.5, w, Math.round(ya) + 0.5] });
    out.push({ t: "polyline", stroke: col, width: 1.5, data: [xa, ya, xb, yb] });
    out.push({ t: "text", x: xa + 4, y: ph - 8, text: `anchor ${fullTime(m.fromTime, this.tf)}`, color: th.accent, size: fs - 1, align: "left", baseline: "bottom", bg: th.background, pad: 2 });
    const sign = (v: number) => (v >= 0 ? "+" : "") + v.toFixed(2) + "%";
    const dur = m.seconds >= 86400 ? `${(m.seconds / 86400).toFixed(1)}d` : m.seconds >= 3600 ? `${(m.seconds / 3600).toFixed(1)}h` : `${Math.round(m.seconds / 60)}m`;
    const lines = [
      `${sign(m.changePct)}   ${m.change >= 0 ? "+" : ""}${formatPrice(m.change, ctx.decimals)}`,
      `${m.bars} bars · ${dur}`,
      `best ${sign(m.maxUpPct)} · worst ${sign(m.maxDownPct)}`,
    ];
    const bw = Math.max(...lines.map((l) => this.measure(l, fs))) + 16;
    const bh = lines.length * (fs + 6) + 8;
    let bx = xb + 12;
    if (bx + bw > w - 4) bx = xb - bw - 12;
    const by = Math.max(LEGEND_H + 4, Math.min(ph - bh - 4, yb - bh / 2));
    out.push({ t: "rect", x: bx, y: by, w: bw, h: bh, fill: th.background, fillAlpha: 0.93, stroke: col, radius: 2 });
    lines.forEach((l, i) => out.push({ t: "text", x: bx + 8, y: by + 6 + i * (fs + 6), text: l, color: i === 0 ? col : th.text, size: fs, weight: i === 0 ? 700 : 400, align: "left", baseline: "top" }));
    // % from anchor on the price axis at the pointer / target level.
    out.push({ t: "unclip" });
    // Only when the target level is on screen: at the edges the last-price label lives there.
    if (yb > 24 && yb < ph - 24) out.push({ t: "text", x: w + 4, y: yb + fs + 9, text: sign(m.changePct), color: th.onAccent, size: fs, align: "left", baseline: "middle", bg: col, pad: 4 });
  }

  // ---------------------------------------------------------------- events

  on<K extends keyof ChartEvents>(event: K, cb: Listener<ChartEvents[K]>): () => void {
    if (this.destroyed) return () => {};
    let set = this.listeners.get(event);
    if (!set) this.listeners.set(event, (set = new Set()));
    const s = set as Set<Listener<ChartEvents[K]>>;
    s.add(cb);
    return () => void s.delete(cb);
  }

  private emit<K extends keyof ChartEvents>(event: K, payload: ChartEvents[K]) {
    const set = this.listeners.get(event) as Set<Listener<ChartEvents[K]>> | undefined;
    if (set) for (const cb of [...set]) cb(payload);
  }

  listenerCount() {
    let n = 0;
    for (const s of this.listeners.values()) n += s.size;
    return n;
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    // Drop the data too, so a host that keeps a reference to the engine doesn't keep the bars alive.
    this.base.setHistory([]);
    this.listeners.clear();
    this.overlays = [];
    this.views.clear();
  }
}

/**
 * Index of the first bar at or after `t`, clamped to the last bar. For placing things on screen;
 * `Series.lowerBound` is the unclamped one, for insert positions.
 */
function indexAtOrAfter(bars: readonly { time: number }[], t: number) {
  let lo = 0;
  let hi = bars.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (bars[mid].time < t) lo = mid + 1;
    else hi = mid;
  }
  return Math.min(lo, Math.max(0, bars.length - 1));
}
