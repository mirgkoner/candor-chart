// Browser binding: DOM, input, clock and frame scheduling around the pure core engine.
// Everything that touches `window`, `document`, timers or a canvas lives here (and in
// src/render); the engine only receives sizes, gestures and the current time, and hands back
// a display list.

import type { ChartEvents, Description, EngineOptions, Listener, ThemeInput } from "../core/api.js";
import { ChartEngine, resolveTheme } from "../core/engine.js";
import type { Overlay } from "../core/overlay.js";
import type { Drawdown } from "../core/drawdown.js";
import type { Bar, FeedStats, Gap, Tick, UpdateResult } from "../core/types.js";
import { createMeasureText, paint } from "../render/canvas.js";

export type ChartOptions = Omit<EngineOptions, "measureText"> & {
  /** Follow the container's size with a ResizeObserver. Default true. Set false and call resize(). */
  autoSize?: boolean;
  /**
   * Who gets a vertical swipe or a plain mouse wheel.
   * "chart" (default): the chart handles every gesture. Right for a full-screen chart.
   * "page": vertical swipes and the wheel scroll the page; horizontal ones pan the chart, and
   * ctrl + wheel or a pinch zooms. Right for a chart embedded in an article, where a chart that
   * swallows the scroll traps the reader.
   */
  touchScroll?: "chart" | "page";
};

/** Live resources held by a chart. Every field is 0 after destroy(). */
export interface ResourceReport {
  /** DOM, document and media-query event listeners. */
  listeners: number;
  /** ResizeObserver instances. */
  observers: number;
  /** Animation frames requested and not yet run. */
  rafs: number;
  /** Intervals and timeouts (clock tick, long-press detection). */
  timers: number;
  /** Canvases attached to the document. */
  canvases: number;
}

export interface ChartDebug {
  activeListeners(): number;
  pendingFrames(): number;
  timers(): number;
  /** Snapshot of every resource the chart holds. */
  resources(): ResourceReport;
  readonly destroyed: boolean;
}

export type Integrity = FeedStats & { gaps: Gap[] };
export type { Description };

export interface Chart {
  /** An optional inclusive cutoff marks the provisional tail. Null means no settled bars. */
  setHistory(bars: readonly Bar[], confirmedThrough?: number | null): void;
  /** Merge older or backfilled bars; returns how many bars filled a slot that had none. */
  mergeHistory(bars: readonly Bar[], confirmedThrough?: number | null): number;
  pushTick(tick: Tick): UpdateResult;
  pushBar(bar: Bar): UpdateResult;
  setTimeframe(seconds: number): void;
  getTimeframe(): number;
  /** Fit as many loaded candles as possible while retaining the previous zoom. */
  fitContent(): void;
  /** Return to the latest candle, undoing Fit and manual price scaling. */
  scrollToLive(): void;
  stats(): FeedStats;
  gaps(): Gap[];
  /** Feed counters plus the open gaps, in one object. */
  integrity(): Integrity;
  /** Switch theme at runtime: "paper", "ink" or partial overrides. */
  setTheme(theme: ThemeInput): void;
  /** Measurement anchor (bar time, UTC seconds), or null to clear it. */
  setAnchor(time: number | null): void;
  getAnchor(): number | null;
  /** Show the crosshair at a bar time (and price), or hide it with null. For syncing charts. */
  setCrosshair(time: number | null, price?: number): void;
  /**
   * Draw your own layer (an indicator, a marker) from the visible bars. The overlay appends
   * display-list primitives; it gets no access to the store. Returns a function that removes it.
   */
  addOverlay(overlay: Overlay): () => void;
  /** Plain-data description of what the chart currently shows (see the engine). */
  describe(): Description;
  /** Worst peak-to-trough decline in visible base closes, stopping at each missing interval. */
  drawdown(): Drawdown | null;
  on<K extends keyof ChartEvents>(event: K, cb: Listener<ChartEvents[K]>): () => void;
  /** Set the size in CSS px. Needed only with autoSize: false. */
  resize(width: number, height: number): void;
  /** Release every listener, observer, frame, timer, canvas and DOM node. Idempotent. */
  destroy(): ResourceReport;
  readonly debug: ChartDebug;
}

/** Touch: hold this long without moving to switch from panning to the crosshair. */
const LONG_PRESS_MS = 350;
/** Touch movement (CSS px) that cancels the long press. */
const TOUCH_SLOP = 8;
/** Movement (CSS px) under which a press counts as a tap/click rather than a drag. */
const TAP_SLOP = 4;
const DOUBLE_TAP_MS = 300;
const DOUBLE_TAP_DIST = 24;
/** The core has no clock; we tell it the time at this cadence (bar countdown, staleness). */
const CLOCK_MS = 1000;

type Disposer = () => void;

interface TrackedPointer {
  x: number;
  y: number;
}

export function createChart(container: HTMLElement, options: ChartOptions): Chart {
  const { autoSize = true, touchScroll = "chart", ...engineOpts } = options;
  // `let` only so destroy() can drop the reference: a host that keeps the Chart object around
  // after destroy() must not keep the bar series alive through it.
  let engine = new ChartEngine({ ...engineOpts, measureText: createMeasureText() });
  // Painted under the main layer and on the wrapper, so a resize never shows a transparent frame.
  let background = resolveTheme(options.theme).background;

  // ---- DOM ---------------------------------------------------------------------------------
  // Two stacked canvases: `main` (candles, axes; repainted on data/view changes) and `overlay`
  // (crosshair, tooltip; repainted on every pointer move). A hover never repaints the candles.
  // Both are absolutely positioned so their size never feeds back into the wrapper's layout.
  const wrapper = document.createElement("div");
  wrapper.tabIndex = 0;
  wrapper.setAttribute("role", "application");
  wrapper.setAttribute("aria-label", "Price chart. Arrow keys pan, plus and minus zoom, End returns to live.");
  // A canvas is opaque to assistive tech. This visually hidden live region carries the same
  // summary `describe()` returns, refreshed when the visible bar closes, not on every tick.
  const liveRegion = document.createElement("div");
  liveRegion.setAttribute("role", "status");
  liveRegion.setAttribute("aria-live", "polite");
  setStyle(liveRegion, { position: "absolute", width: "1px", height: "1px", overflow: "hidden", clipPath: "inset(50%)", whiteSpace: "nowrap" });
  setStyle(wrapper, {
    position: "relative",
    width: "100%",
    height: "100%",
    overflow: "hidden",
    touchAction: touchScroll === "page" ? "pan-y" : "none",
    userSelect: "none",
    webkitUserSelect: "none",
    webkitTapHighlightColor: "transparent",
    cursor: "crosshair",
    background,
  });
  const mainCanvas = makeCanvas();
  const overlayCanvas = makeCanvas();
  overlayCanvas.style.pointerEvents = "none";
  wrapper.append(mainCanvas, overlayCanvas, liveRegion);
  container.appendChild(wrapper);
  const mainCtx = mainCanvas.getContext("2d")!;
  const overlayCtx = overlayCanvas.getContext("2d")!;

  // ---- Bookkeeping for destroy() -------------------------------------------------------------
  // Every resource is acquired through a helper that records how to release it, so destroy()
  // is a loop over these sets and debug can count what is still alive.
  const listeners = new Set<Disposer>();
  /** Attach a listener and get back its remover. Every registration goes through here. */
  function listen<E extends Event>(target: EventTarget, type: string, fn: (e: E) => void, opts?: AddEventListenerOptions): Disposer {
    const handler = fn as EventListener; // the DOM types cannot tie the event name to its class here
    target.addEventListener(type, handler, opts);
    const off = () => {
      if (listeners.delete(off)) target.removeEventListener(type, handler, opts);
    };
    listeners.add(off);
    return off;
  }

  let destroyed = false;
  let raf = 0;
  let clock: ReturnType<typeof setInterval> | 0 = 0;
  let longPressTimer: ReturnType<typeof setTimeout> | 0 = 0;
  let ro: ResizeObserver | null = null;
  let cssW = 0;
  let cssH = 0;
  let dpr = currentDpr();
  let lastTimeframe = engine.getTimeframe();
  // Last answers kept by destroy() so read-only calls after it stay well-defined (and small).
  let finalStats: FeedStats | null = null;
  let finalDescription: Description | null = null;

  const resources = (): ResourceReport => ({
    listeners: listeners.size,
    observers: ro ? 1 : 0,
    rafs: raf ? 1 : 0,
    timers: (clock ? 1 : 0) + (longPressTimer ? 1 : 0),
    canvases: [mainCanvas, overlayCanvas].filter((c) => c.isConnected).length,
  });

  // ---- Rendering -----------------------------------------------------------------------------
  // Frames are on demand: every engine call requests one, and the frame asks the engine what is
  // dirty. No continuous loop, so an idle chart costs nothing.
  function schedule(): void {
    if (destroyed || raf) return;
    raf = requestAnimationFrame(frame);
  }

  function frame(): void {
    raf = 0;
    if (destroyed || cssW <= 0 || cssH <= 0) return;
    const need = engine.needsRender();
    if (need.main) {
      const scene = engine.render();
      paint(mainCtx, scene.main, dpr, cssW, cssH, background);
      paint(overlayCtx, scene.overlay, dpr, cssW, cssH);
    } else if (need.overlay) {
      paint(overlayCtx, engine.renderOverlay(), dpr, cssW, cssH);
    }
  }

  /**
   * Apply a size synchronously and repaint in the same task. Changing canvas.width clears the
   * bitmap, so waiting for the next rAF would show one blank frame (flicker) on every resize.
   */
  function applySize(width: number, height: number, force = false): void {
    width = Math.max(0, Math.floor(width));
    height = Math.max(0, Math.floor(height));
    if (!force && width === cssW && height === cssH) return;
    cssW = width;
    cssH = height;
    const bw = Math.round(width * dpr);
    const bh = Math.round(height * dpr);
    for (const c of [mainCanvas, overlayCanvas]) {
      if (c.width !== bw) c.width = bw;
      if (c.height !== bh) c.height = bh;
      c.style.width = `${width}px`;
      c.style.height = `${height}px`;
    }
    engine.setSize(width, height);
    if (width > 0 && height > 0) {
      if (raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
      const scene = engine.render();
      paint(mainCtx, scene.main, dpr, cssW, cssH, background);
      paint(overlayCtx, scene.overlay, dpr, cssW, cssH);
    }
  }

  // ---- Clock ---------------------------------------------------------------------------------
  // The core never reads the time (portable, testable). We set it before every live update and
  // once a second for time-driven visuals. Paused while the tab is hidden: nothing is visible
  // and background tabs would throttle the interval anyway.
  const tellTime = () => engine.setNow(Date.now() / 1000);
  // Screen readers get a new summary when the newest bar changes or the feed goes stale or
  // recovers: often enough to be useful, rarely enough not to be noise.
  let announced = "";
  function announce(): void {
    const bars = engine.bars();
    const st = engine.stats();
    // Also when a gap opens or closes: "1 bar missing" must not outlive the backfill.
    const key = `${bars[bars.length - 1]?.time}|${engine.isStale()}|${engine.getTimeframe()}|${st.gapsDetected - st.gapsFilled}`;
    if (key === announced) return;
    announced = key;
    liveRegion.textContent = engine.describe().summary;
  }
  function startClock(): void {
    if (clock || destroyed) return;
    tellTime();
    schedule();
    clock = setInterval(() => {
      tellTime();
      schedule();
      announce();
    }, CLOCK_MS);
  }
  function stopClock(): void {
    if (clock) clearInterval(clock);
    clock = 0;
  }
  const hidden = () => typeof document !== "undefined" && document.visibilityState === "hidden";
  if (typeof document !== "undefined") {
    listen(document, "visibilitychange", () => (hidden() ? stopClock() : startClock()));
  }
  tellTime();
  if (!hidden()) startClock();

  // ---- Size and DPR --------------------------------------------------------------------------
  if (autoSize && typeof ResizeObserver !== "undefined") {
    ro = new ResizeObserver((entries) => {
      const box = entries[entries.length - 1].contentRect;
      applySize(box.width, box.height);
    });
    ro.observe(wrapper);
  }

  // A media query on the current resolution fires once when DPR changes (browser zoom, moving
  // the window to another monitor). It then has to be re-armed for the new value.
  let offDpr: Disposer | null = null;
  function watchDpr(): void {
    offDpr?.();
    offDpr = null;
    if (typeof matchMedia !== "function") return;
    const mq = matchMedia(`(resolution: ${dpr}dppx)`);
    offDpr = listen(mq, "change", () => {
      dpr = currentDpr();
      watchDpr();
      applySize(cssW, cssH, true);
    });
  }
  watchDpr();

  // Measure once synchronously so the very first frame is painted at the right size.
  {
    const r = wrapper.getBoundingClientRect();
    applySize(r.width, r.height, true);
  }

  // ---- Input ---------------------------------------------------------------------------------
  // Pointer Events cover mouse, pen and touch with one code path.
  //  - one pointer: drag pans (engine.pointerDown/Move/Up)
  //  - press and release without moving more than 4 px: engine.tap (sets the measure anchor);
  //    on touch the crosshair also parks on the tapped candle
  //  - two touch pointers: pinch zoom around their midpoint; cancels the drag
  //  - touch long press (350 ms without moving): crosshair mode. Touch has no hover, so the
  //    finger becomes the hover pointer: moves are sent with buttons = 0 (inspect, not pan) until
  //    the finger lifts, which hides the crosshair. This is the convention of mobile trading apps
  //    and keeps a plain swipe for panning. A long press is never a tap.
  const pointers = new Map<number, TrackedPointer>();
  let dragging = false;
  let crosshairMode = false;
  let pinchDist = 0;
  /** The current gesture: where it started, how far it travelled, whether it can still be a tap. */
  let gesture = { x: 0, y: 0, t: 0, maxDist: 0, tapCandidate: false };
  let lastTap = { x: 0, y: 0, t: 0 };
  let suppressDblClickUntil = 0;

  const local = (e: { clientX: number; clientY: number }) => {
    const r = wrapper.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };

  function clearLongPress(): void {
    if (longPressTimer) clearTimeout(longPressTimer);
    longPressTimer = 0;
  }

  function twoPointers(): [TrackedPointer, TrackedPointer] {
    const it = pointers.values();
    return [it.next().value!, it.next().value!];
  }

  listen(wrapper, "pointerdown", (e: PointerEvent) => {
    if (destroyed) return;
    if (e.pointerType === "mouse" && e.button !== 0) return;
    if (pointers.size >= 2) return; // a third finger is ignored
    const p = local(e);
    pointers.set(e.pointerId, { ...p });
    try {
      wrapper.setPointerCapture(e.pointerId);
    } catch {
      /* pointer already gone */
    }
    if (e.pointerType !== "touch") wrapper.focus({ preventScroll: true });

    if (pointers.size === 1) {
      gesture = { ...p, t: e.timeStamp, maxDist: 0, tapCandidate: true };
      dragging = true;
      engine.pointerDown(p.x, p.y);
      if (e.pointerType === "touch") {
        clearLongPress();
        longPressTimer = setTimeout(() => {
          longPressTimer = 0;
          if (destroyed || pointers.size !== 1) return;
          const cur = pointers.values().next().value!;
          dragging = false;
          crosshairMode = true;
          gesture.tapCandidate = false;
          engine.pointerUp();
          engine.pointerMove(cur.x, cur.y, 0);
          schedule();
        }, LONG_PRESS_MS);
      }
    } else {
      // Second finger: end the drag (or crosshair) and start a pinch.
      clearLongPress();
      if (dragging) engine.pointerUp();
      if (crosshairMode) engine.pointerLeave();
      dragging = false;
      crosshairMode = false;
      gesture.tapCandidate = false;
      const [a, b] = twoPointers();
      pinchDist = Math.hypot(a.x - b.x, a.y - b.y);
    }
    schedule();
  });

  listen(wrapper, "pointermove", (e: PointerEvent) => {
    if (destroyed) return;
    const p = local(e);
    const tracked = pointers.get(e.pointerId);
    if (!tracked) {
      // Hover of a mouse or pen with no button down: drive the crosshair.
      if (e.pointerType !== "touch") {
        engine.pointerMove(p.x, p.y, 0);
        schedule();
      }
      return;
    }
    // The button went up somewhere we did not see (another window, a dialog): end the drag.
    if (e.pointerType === "mouse" && e.buttons === 0) return release(e, true);
    tracked.x = p.x;
    tracked.y = p.y;
    if (pointers.size === 2) {
      const [a, b] = twoPointers();
      const dist = Math.hypot(a.x - b.x, a.y - b.y);
      if (pinchDist > 10 && dist > 10) engine.pinch((a.x + b.x) / 2, dist / pinchDist);
      pinchDist = dist;
    } else if (crosshairMode) {
      engine.pointerMove(p.x, p.y, 0);
    } else {
      const d = Math.hypot(p.x - gesture.x, p.y - gesture.y);
      gesture.maxDist = Math.max(gesture.maxDist, d);
      if (gesture.maxDist > TAP_SLOP) gesture.tapCandidate = false;
      if (longPressTimer && d > TOUCH_SLOP) clearLongPress();
      // A finger that pans is not inspecting: no crosshair under it (that is the long press).
      engine.pointerMove(p.x, p.y, e.buttons || 1, e.pointerType !== "touch");
    }
    schedule();
  });

  function release(e: PointerEvent, cancelled: boolean): void {
    if (destroyed || !pointers.has(e.pointerId)) return;
    const p = local(e);
    pointers.delete(e.pointerId);
    clearLongPress();
    if (pointers.size === 1) {
      // Pinch ended with one finger still down: restart the drag from that finger so the
      // view does not jump when it moves.
      const rest = pointers.values().next().value!;
      dragging = true;
      engine.pointerDown(rest.x, rest.y);
    } else if (pointers.size === 0) {
      if (dragging) engine.pointerUp();
      dragging = false;
      const isTap = !cancelled && gesture.tapCandidate && Math.hypot(p.x - gesture.x, p.y - gesture.y) <= TAP_SLOP;
      if (isTap) engine.tap(gesture.x, gesture.y);
      if (e.pointerType === "touch") {
        crosshairMode = false;
        if (isTap) {
          // There is no hover on touch, so a tap parks the crosshair on that candle: inspecting
          // a bar must not require a long press. It stays until the next gesture.
          engine.pointerMove(gesture.x, gesture.y, 0);
          detectDoubleTap(p, e.timeStamp);
        } else {
          engine.pointerLeave();
          lastTap.t = 0;
        }
      }
    }
    schedule();
  }

  /** Touch browsers do not reliably emit dblclick with touch-action:none, so detect it here. */
  function detectDoubleTap(p: { x: number; y: number }, t: number): void {
    if (t - gesture.t > 250) {
      lastTap.t = 0;
      return;
    }
    if (t - lastTap.t < DOUBLE_TAP_MS && Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < DOUBLE_TAP_DIST) {
      lastTap.t = 0;
      suppressDblClickUntil = performance.now() + 600;
      engine.doubleClick(p.x, p.y);
    } else {
      lastTap = { ...p, t };
    }
  }

  listen(wrapper, "pointerup", (e: PointerEvent) => release(e, false));
  listen(wrapper, "pointercancel", (e: PointerEvent) => release(e, true));
  listen(wrapper, "lostpointercapture", (e: PointerEvent) => release(e, true));
  listen(wrapper, "pointerleave", (e: PointerEvent) => {
    if (destroyed || e.pointerType === "touch" || pointers.size > 0) return;
    engine.pointerLeave();
    schedule();
  });

  // passive:false is required to preventDefault, which stops the page from scrolling/zooming.
  listen(
    wrapper,
    "wheel",
    (e: WheelEvent) => {
      if (destroyed) return;
      // Embedded in a scrolling page, a plain vertical wheel belongs to the page: zoom needs
      // ctrl (also what a trackpad pinch sends), and horizontal scroll still pans.
      if (touchScroll === "page" && !e.ctrlKey && Math.abs(e.deltaY) >= Math.abs(e.deltaX)) return;
      e.preventDefault();
      // Normalise line/page deltas (Firefox) to pixels.
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? cssH || 800 : 1;
      const p = local(e);
      engine.wheel(p.x, p.y, e.deltaX * k, e.deltaY * k, e.ctrlKey);
      schedule();
    },
    { passive: false },
  );

  listen(wrapper, "dblclick", (e: MouseEvent) => {
    if (destroyed || performance.now() < suppressDblClickUntil) return;
    const p = local(e);
    engine.doubleClick(p.x, p.y);
    schedule();
  });

  listen(wrapper, "keydown", (e: KeyboardEvent) => {
    // Leave browser/OS shortcuts (Ctrl+R, Cmd+F, ...) alone.
    if (destroyed || e.ctrlKey || e.metaKey || e.altKey) return;
    if (engine.key(e.key, e.shiftKey)) {
      if (e.key === "Home" || e.key === "End") announced = "";
      e.preventDefault();
      schedule();
    }
  });

  // Long press on touch would otherwise open the context menu / text selection callout.
  listen(wrapper, "contextmenu", (e: Event) => {
    if (pointers.size > 0 || crosshairMode) e.preventDefault();
  });

  // ---- Public API ----------------------------------------------------------------------------
  // After destroy() every method is a safe no-op rather than a throw: WebSocket callbacks and
  // fetches that resolve after a component unmounts are normal, and must not crash the host.
  // Mutations return a "rejected" result so the caller can still see nothing was applied.
  const DESTROYED: UpdateResult = { kind: "rejected", reason: "invalid", detail: "chart destroyed" };

  /** Run an engine call, then request a frame. */
  function act<T>(fn: () => T, fallback: T): T {
    if (destroyed) return fallback;
    const out = fn();
    schedule();
    return out;
  }

  /** Live updates carry the wall clock with them, so time-driven visuals never lag a tick. */
  function live(fn: () => UpdateResult): UpdateResult {
    return act(() => {
      tellTime();
      return fn();
    }, DESTROYED);
  }

  const debug: ChartDebug = {
    activeListeners: () => listeners.size,
    pendingFrames: () => (raf ? 1 : 0),
    timers: () => resources().timers,
    resources,
    get destroyed() {
      return destroyed;
    },
  };

  const chart: Chart = {
    setHistory: (bars, through) => act(() => { announced = ""; engine.setHistory(bars, through); }, undefined),
    mergeHistory: (bars, through) => act(() => engine.mergeHistory(bars, through), 0),
    pushTick: (tick) => live(() => engine.pushTick(tick)),
    pushBar: (bar) => live(() => engine.pushBar(bar)),
    setTimeframe: (seconds) =>
      act(() => {
        engine.setTimeframe(seconds);
        lastTimeframe = engine.getTimeframe();
      }, undefined),
    getTimeframe: () => (destroyed ? lastTimeframe : engine.getTimeframe()),
    fitContent: () => act(() => { engine.fitContent(); announced = ""; }, undefined),
    scrollToLive: () => act(() => { engine.scrollToLive(); announced = ""; }, undefined),
    stats: () => (destroyed ? { ...finalStats! } : engine.stats()),
    gaps: () => (destroyed ? [] : engine.gaps()),
    integrity: () => (destroyed ? { ...finalStats!, gaps: [] } : { ...engine.stats(), gaps: engine.gaps() }),
    setTheme: (theme) =>
      act(() => {
        engine.setTheme(theme);
        background = engine.getTheme().background;
        wrapper.style.background = background;
      }, undefined),
    addOverlay: (overlay) => {
      if (destroyed) return () => {};
      const remove = engine.addOverlay(overlay);
      schedule();
      return () => act(remove, undefined);
    },
    setAnchor: (time) => act(() => engine.setAnchor(time), undefined),
    setCrosshair: (time, price) => act(() => engine.setCrosshair(time, price), undefined),
    getAnchor: () => (destroyed ? null : engine.getAnchor()),
    describe: () => (destroyed ? finalDescription! : engine.describe()),
    drawdown: () => (destroyed ? null : engine.drawdown()),
    on: (event, cb) => (destroyed ? () => {} : engine.on(event, cb)),
    resize: (width, height) => {
      if (destroyed) return;
      if (!autoSize) {
        wrapper.style.width = `${Math.max(0, width)}px`;
        wrapper.style.height = `${Math.max(0, height)}px`;
      }
      applySize(width, height);
    },
    destroy: () => {
      if (destroyed) return resources();
      finalStats = { ...engine.stats() };
      finalDescription = engine.describe();
      lastTimeframe = engine.getTimeframe();
      destroyed = true;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      stopClock();
      clearLongPress();
      for (const off of [...listeners]) off();
      offDpr = null;
      ro?.disconnect();
      ro = null;
      pointers.clear();
      engine.destroy();
      engine = null as unknown as ChartEngine; // every path that reads it checks `destroyed` first
      // Release the canvases' backing stores now instead of waiting for GC (matters on iOS,
      // which caps total canvas memory per page).
      for (const c of [mainCanvas, overlayCanvas]) {
        c.width = 0;
        c.height = 0;
      }
      wrapper.remove();
      return resources();
    },
    debug,
  };
  return chart;
}

function currentDpr(): number {
  return typeof devicePixelRatio === "number" && devicePixelRatio > 0 ? devicePixelRatio : 1;
}

function makeCanvas(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  setStyle(c, { position: "absolute", left: "0", top: "0", display: "block" });
  return c;
}

function setStyle(el: HTMLElement, style: Record<string, string>): void {
  Object.assign(el.style, style);
}
