// The chart engine: state + layout. Takes data and gestures, produces a Scene.
// No DOM, no timers, no globals; the platform layer decides when to call render().
// What a frame looks like lives in draw.ts and draw-overlay.ts; this file decides what to show.

import type { ChartEvents, CrosshairInfo, Description, Engine, EngineOptions, Listener, Measurement, Theme, ThemeInput } from "./api.js";
import type { Bar, FeedStats, Gap, Tick, UpdateResult } from "./types.js";
import type { MeasureText, Prim, Scene } from "./scene.js";
import { Series, align } from "./series.js";
import { drawdown } from "./drawdown.js";
import { TimeframeView, type AggregatedBar } from "./aggregate.js";
import * as ts from "./timescale.js";
import { formatPrice, padRange, priceDecimals, priceToY, yToPrice, type PriceRange } from "./pricescale.js";
import { fullTime, intervalLabel } from "./timefmt.js";
import type { Overlay, OverlayContext } from "./overlay.js";
import { resolveTheme } from "./theme.js";
import { LEGEND_H, TIME_AXIS_H } from "./layout.js";
import { drawAxes, drawBackToLive, drawCandles, drawGaps, drawGrid, drawLastPrice, drawLegendTitle, drawStaleNote, drawVolume, layoutPriceAxis, type HitRect } from "./draw.js";
import { drawCrosshair, drawLegendValues, drawMeasurement } from "./draw-overlay.js";

export { PAPER, INK, THEMES, DEFAULT_THEME, resolveTheme } from "./theme.js";

/** Share of the plot height given to the volume pane, when the feed has volume. */
const VOLUME_FRACTION = 0.16;
/** Ask for older history when fewer than this many bars remain to the left of the plot. */
const NEED_HISTORY_BARS = 20;
/** Pixels of drag on the price axis before the scale becomes manual. */
const PRICE_DRAG_SLOP = 3;
/** Width of the price axis before any label has been measured. It only grows from here. */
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
  private fitting = false;
  /** Retained across repeated Fit, panning and resizes until the user returns to live. */
  private beforeFit: number | null = null;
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
  private pill: HitRect | null = null;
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
    this.refit();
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
  isStale(): boolean {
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

  setHistory(bars: readonly Bar[], confirmedThrough?: number | null) {
    if (this.destroyed) return;
    this.base.setHistory(bars, confirmedThrough);
    // New data, usually a new symbol: nothing tied to the old prices or the old feed survives.
    this.requestedHistoryBefore = Infinity;
    this.manualRange = null;
    this.newBarsWhileAway = 0;
    this.pointer = null;
    this.drag = null;
    this.anchor = null;
    this.anchorBeforeTaps = [];
    this.lastLiveAt = 0;
    this.wasStale = false;
    this.axisW = MIN_AXIS_W;
    this.restoreLive();
    this.invalidate();
  }

  mergeHistory(bars: readonly Bar[], confirmedThrough?: number | null): number {
    if (this.destroyed) return 0;
    let n = 0;
    this.keepAnchor(() => (n = this.base.mergeHistory(bars, confirmedThrough)));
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
    const following = !this.sized || ts.isFollowingLive(this.view, this.plotW(), before.length);
    const anchorIdx = Math.max(0, Math.min(before.length - 1, Math.round(this.view.rightIndex)));
    const anchorTime = before[anchorIdx]?.time;
    const frac = this.view.rightIndex - anchorIdx;
    const countBefore = before.length;
    const lastBefore = before[countBefore - 1]?.time ?? -Infinity;
    change();
    const after = this.bars();
    if (this.fitting) {
      if (after.length !== countBefore) this.refit();
    } else if (following) {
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
    if (following || centreTime === undefined) this.restoreLive();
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
    this.refit();
    this.invalidate();
  }

  private refit() {
    if (!this.fitting) return;
    const n = this.bars().length;
    const w = this.plotW();
    if (!n || !w) return;
    this.view = ts.clampView(ts.liveView(n, w / (n + ts.LIVE_RIGHT_MARGIN)), w, n);
  }

  fitContent() {
    if (!this.bars().length || !this.plotW()) return;
    this.beforeFit ??= this.view.spacing;
    this.fitting = true;
    this.refit();
    this.newBarsWhileAway = 0;
    this.pointer = null;
    this.manualRange = null;
    this.invalidate();
  }

  private restoreLive() {
    this.newBarsWhileAway = 0;
    this.view = ts.liveView(this.bars().length, this.beforeFit ?? this.view.spacing);
    this.beforeFit = null;
    this.fitting = false;
    this.pointer = null;
    this.manualRange = null;
  }

  scrollToLive() {
    this.restoreLive();
    this.invalidate();
  }

  private setView(v: ts.TimeView) {
    const n = this.bars().length;
    this.fitting = false;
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
    // Fit is an overview of loaded data. It must not recursively fetch all available history.
    if (this.fitting) return;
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
    else if (r === "plot") {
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
    // Pin the actual close the user clicked, including a partially formed higher timeframe.
    this.anchor = this.base.at(this.base.lowerBound(bars[i].time + this.tf) - 1)!.time;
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
  measureFrom(to: number): Measurement | null {
    const bars = this.bars();
    if (this.anchor === null || !bars.length) return null;
    const a = indexAtOrAfter(bars, Math.floor(this.anchor / this.tf) * this.tf);
    const b = Math.max(0, Math.min(bars.length - 1, to));
    const start = this.base.indexOf(this.anchor);
    const end = this.base.lowerBound(bars[b].time + this.tf) - 1;
    const ref = this.base.at(start)!.close;
    const targetTime = this.base.at(end)!.time;
    const seconds = Math.abs(targetTime - this.anchor);
    // Close to close: the earlier candle's wick happened before the measured interval.
    let best = Math.max(ref, bars[b].close);
    let worst = Math.min(ref, bars[b].close);
    for (let i = Math.min(start, end) + 1; i <= Math.max(start, end); i++) {
      const bar = this.base.at(i)!;
      best = Math.max(best, bar.high);
      worst = Math.min(worst, bar.low);
    }
    const target = bars[b].close;
    return {
      fromIndex: a,
      toIndex: b,
      fromTime: this.anchor,
      toTime: targetTime,
      fromPrice: ref,
      toPrice: target,
      change: target - ref,
      changePct: ((target - ref) / ref) * 100,
      bars: Math.abs(b - a),
      seconds,
      missing: Math.round(seconds / this.base.interval) - Math.abs(end - start),
      maxUpPct: ((best - ref) / ref) * 100,
      maxDownPct: ((worst - ref) / ref) * 100,
    };
  }

  /** One window for the summary and drawdown. The painter also needs the neighbouring candles. */
  private analysisRange(count: number) {
    const w = this.plotW();
    if (!w || !this.height) return { from: 0, to: -1 };
    return {
      from: Math.max(0, Math.ceil(ts.xToIndex(0, this.view, w))),
      to: Math.min(count - 1, Math.floor(this.view.rightIndex)),
    };
  }

  drawdown() {
    const bars = this.bars();
    const { from, to } = this.analysisRange(bars.length);
    if (from > to) return null;
    const first = bars[from];
    const last = bars[to];
    return drawdown(this.base, this.base.lowerBound(first.time), this.base.lowerBound(last.time + this.tf) - 1);
  }

  /**
   * A structured summary of what the chart shows right now: for test harnesses (assert without
   * reading pixels), screen readers and AI agents. Only the visible window, never the raw series.
   */
  describe(): Description {
    const bars = this.bars();
    const { from, to } = this.analysisRange(bars.length);
    let hi = -Infinity;
    let lo = Infinity;
    let provisional = 0;
    for (let i = from; i <= to; i++) {
      hi = Math.max(hi, bars[i].high);
      lo = Math.min(lo, bars[i].low);
      if (!bars[i].confirmed) provisional++;
    }
    const first = from <= to ? bars[from] : undefined;
    const last = from <= to ? bars[to] : undefined;
    const newest = bars[bars.length - 1];
    // Only the base bars under the visible window are scanned, however long the series is.
    const gapsVisible = first && last ? this.base.gaps(this.base.lowerBound(first.time) + 1, this.base.lowerBound(last.time + this.tf) - 1) : [];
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
      if (provisional) text.push(`${provisional} visible bar${provisional === 1 ? " is" : "s are"} awaiting confirmation.`);
      if (stale) text.push(`The feed is stale: no update for ${Math.floor(this.now - this.lastLiveAt)} seconds.`);
      if (anchor) text.push(`Since the anchor at ${fullTime(anchor.fromTime, this.tf)}: ${anchor.changePct >= 0 ? "+" : ""}${anchor.changePct.toFixed(2)}%, best ${anchor.maxUpPct.toFixed(2)}%, worst ${anchor.maxDownPct.toFixed(2)}%.`);
      if (anchor?.missing) text.push(`Partial measurement. ${anchor.missing} missing base intervals.`);
    } else text.push(bars.length ? "Data is loaded but nothing is visible: the chart has no size." : "No data loaded.");
    const followingLive = ts.isFollowingLive(this.view, this.plotW(), bars.length);
    return {
      summary: text.join(" "),
      timeframe: this.tf,
      viewMode: this.fitting ? "fit" : followingLive && this.beforeFit === null && !this.manualRange ? "live" : "custom",
      followingLive,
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
    if (!this.width || !this.height) return { main, overlay: [] };

    let ctx = this.context();
    // Price axis width: grow immediately, never shrink while the user is looking (no layout jumps).
    let axis = layoutPriceAxis(ctx);
    if (axis.width > this.axisW) {
      // A wider axis means a narrower plot, so fewer visible bars and maybe another range.
      this.axisW = axis.width;
      this.refit();
      ctx = this.context();
      axis = layoutPriceAxis(ctx);
    }
    const { bars, width: w, plotHeight: ph } = ctx;

    const axisLabels = drawGrid(ctx, main, axis);
    main.push({ t: "clip", x: 0, y: 0, w, h: ph });
    drawGaps(ctx, main);
    for (const o of this.overlays) o.below?.(ctx, main);
    drawVolume(ctx, main, this.volumeFraction());
    drawCandles(ctx, main);
    for (const o of this.overlays) o.above?.(ctx, main);
    main.push({ t: "unclip" });
    drawAxes(ctx, main, axisLabels);

    const stale = this.isStale();
    drawLastPrice(ctx, main, stale, this.countdown());
    if (stale) drawStaleNote(ctx, main, Math.floor(this.now - this.lastLiveAt));
    const away = this.newBarsWhileAway > 0 && !ts.isFollowingLive(this.view, w, bars.length);
    this.pill = away ? drawBackToLive(ctx, main, this.newBarsWhileAway) : null;
    drawLegendTitle(ctx, main, this.manualRange !== null);

    this.dirtyMain = false;
    return { main, overlay: this.renderOverlay(ctx) };
  }

  renderOverlay(ctxIn?: OverlayContext): Prim[] {
    this.dirtyOverlay = false;
    const out: Prim[] = [];
    if (!this.width || !this.height) return out;
    const ctx = ctxIn ?? this.context();
    const { bars, width: w, plotHeight: ph } = ctx;

    // Legend values: hovered bar, else the newest one.
    const p = this.pointer;
    const hover = p && p.x >= 0 && p.x < w && p.y >= 0 && p.y < ph ? p : null;
    const idx = hover ? Math.round(ts.xToIndex(hover.x, this.view, w)) : bars.length - 1;
    const bar = bars[idx];
    if (bar) drawLegendValues(ctx, out, bar);

    for (const o of this.overlays) o.overlay?.(ctx, out);
    // Measure to the hovered bar; when the pointer rests on the anchor itself, to the live bar.
    const anchorIdx = this.anchor === null ? -1 : indexAtOrAfter(bars, Math.floor(this.anchor / this.tf) * this.tf);
    const m = this.measureFrom(hover && idx !== anchorIdx ? idx : bars.length - 1);
    if (m) drawMeasurement(ctx, out, m);

    if (hover) drawCrosshair(ctx, out, hover, idx);
    return out;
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
