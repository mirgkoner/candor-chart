# Decisions

What I built, what I tried, what I rejected, and why. Ordered roughly by how much each choice shapes the library.

## 1. Architecture

**Three layers, one direction of dependency.**

```
src/core    data + update rules + scales + layout  →  a display list (Scene)
src/render  paints a display list on Canvas2D
src/dom     browser glue: canvases, DPR, ResizeObserver, pointer/touch/wheel/keys, rAF, clock, destroy()
```

- **The core has no DOM, no timers and no clock.** `npm run typecheck:core` compiles `src/core` with `lib: ["ES2022"]` and no `@types/*`. If core code touches `window`, `document` or `setTimeout`, the build fails. That is the portability guarantee in a form you can check, not a promise.
- **Time is injected.** The core never reads the clock; the platform calls `setNow(seconds)` once a second and before each live update. That keeps the core deterministic (tests replay exact scenarios) and makes the stale-feed logic portable.
- **Text measurement is injected.** `measureText(text, size, weight)` is passed in; Canvas measures in the browser, a Flutter port would use `TextPainter`.
- **The core outputs a display list, not draw calls.** `Scene = { main: Prim[], overlay: Prim[] }`, with batched primitives (`rects`, `segments`, `polyline`, `text`, `hatch`, `clip`). The Canvas painter is ~150 lines and is the only thing a Flutter port rewrites (`CustomPainter.paint` walking the same list). `test/golden/scene.json` pins the display list for a fixed state: it is the conformance test for any port.

**Tried / rejected**
- *One object per candle in the display list.* Rejected: thousands of allocations per frame. Primitives are batched by colour, so 5,000 candles are 4 to 8 draw calls.
- *One canvas.* Rejected: the crosshair would repaint every candle on every mouse move. Two layers: `main` (data, axes) repaints when data or view change; `overlay` (crosshair, legend, measurement) repaints on pointer moves only.
- *A permanent requestAnimationFrame loop.* Rejected: it burns battery with 1 event per second and is one more thing to leak. Frames are scheduled on demand: one pending rAF at most, and only when the engine reports dirty layers.
- *npm workspaces with three published packages.* Rejected for a 7-hour build: one package, folder boundaries enforced by the core tsconfig.
- *React/Vue wrappers.* Out of scope by the brief; the API is plain functions and works from vanilla JS, TypeScript, an iframe or a WebView.

## 2. Update rules (the heart of the live chart)

Principle: **merging is commutative and idempotent.** The same set of events, in any order and with any repetition, produces the same bars. Property tests shuffle the same ticks hundreds of times and assert identical output.

| Event | Rule | Why |
|---|---|---|
| Invalid (NaN, price ≤ 0) | rejected `invalid` | never draw garbage |
| Duplicate (same `seq`, or same time and price) | rejected `duplicate`, no repaint | reconnect replays and at-least-once delivery are normal |
| Out of order inside the forming bar | high = max, low = min; close moves only if it is the latest tick in time, open only if it is the earliest | close means "last price in time", not "last message received" |
| Late tick for a closed bar that is still provisional | merged with the same rule, counted as `revised` | the stream built that bar; late data improves it |
| Late tick for a bar confirmed by history | rejected `late` | REST history is the truth for that bar; one late tick must not overwrite it |
| Late tick for a slot with no bar (inside a gap) | inserts a provisional bar, drawn as unconfirmed | rejecting it made the result depend on which bar got ticks first; history replaces it later |
| Two ticks with the same time | ordered by (time, seq, price) | a deterministic tie-break keeps merging commutative |
| Tick that skips one or more intervals | new bar, gap recorded, `gap` event | the host can backfill; until then the gap is drawn, never hidden |
| History (`setHistory`, `mergeHistory`) | authoritative, replaces live-built bars, fills gaps | REST bars are complete, the stream may have missed ticks |

Every update returns an `UpdateResult` (`appended`, `updated`, `revised`, `replaced`, `rejected` + reason) and emits an `update` event, and the counters are in `stats()`. **Nothing is dropped silently.**

**Tried / rejected**
- *Throw on out-of-order data* (what Lightweight Charts does: "Cannot update oldest data"). Rejected: in a live feed that turns a network hiccup into a crash. We absorb, count and report.
- *A time window that tolerates late ticks* ("accept up to 2 s late"). Rejected: the result then depends on arrival timing, so merging is no longer commutative. The rule depends on the bar's state (provisional or final) instead.
- *Fill gaps with flat bars at the previous close.* Rejected: it invents data that looks real. Gaps are drawn as hatched slots labelled "N missing".

## 3. Time scale and viewport

- **Index-based axis** (each bar one slot), like trading charts, so weekends and closed sessions don't leave holes. Missing bars that *should* exist (crypto trades 24/7) are drawn as hatched markers, so the compression is never a lie.
- **Following live vs looking at the past.** When the newest bar is on screen, new bars scroll the view. When the user has panned into the past, nothing moves: the view is anchored by time, also when older bars are inserted before it (backfill, older pages). A pill shows "N new bars — back to live ▸".
- **Zoom** keeps the bar under the cursor fixed. When following live it anchors on the newest bar instead, so zooming never throws the live edge off screen.
- **Timeframe switching is local.** Only the base interval (1m) is stored. 5m, 15m, 1h, 4h and 1D are derived (`TimeframeView`), rebuilt fully when history changes and only in the newest bucket when a tick arrives. Switching needs no network request, a tick moves the 1m and the 1h candle consistently, and the time under the centre of the plot stays in the centre.
- **No layout jumps.** The price axis width only grows (a ratchet), and resets on new history or timeframe. Price labels use a monospace stack for digits, so the last price doesn't jitter horizontally on every tick.

**Tried / rejected**
- *Axis proportional to wall-clock time.* Rejected: one six-hour outage dominates the view, and weekends are empty canvas.
- *Fetching each timeframe from the API.* Rejected: it races with the live stream (a 1h bar from REST and 1m ticks disagree for a minute) and costs credits on every switch.
- *Keeping the same number of bars on screen when switching timeframe* (TradingView's behaviour). Rejected: you lose your place. We keep the time you were looking at.

## 4. Price scale

- Auto-scale over **visible bars only**, with an 8% margin. A flat series gets an artificial ±0.1% range (no divide by zero).
- "Nice" tick steps from 1, 2, 2.5 and 5 × 10ⁿ; decimals derived from the step, so labels never repeat.
- Drag the price axis to scale manually; double-click the axis (or press `A`) for auto again. The chart says "manual scale" while it is manual, so nobody wonders why new prices are off screen.
- When the last price is off screen, its axis label sticks to the edge with an arrow.

## 5. Features: what I picked and why

From comparing TradingView / Lightweight Charts, Highcharts Stock, amCharts 5, ECharts, uPlot and D3 (see "Research" in the README):

**Built (core mechanics, done properly)**
- Candles with history + live, OHLC legend, crosshair with snapped time and free price, last price line with a countdown to bar close.
- Pan (drag, trackpad swipe, arrow keys), zoom (wheel anchored at cursor, pinch anchored at the fingers' midpoint, drag on the time axis, `+`/`-`), double-click/double-tap to go back to live.
- Touch: one finger pans; **long-press shows the crosshair** (the convention of mobile trading apps), so panning and inspecting never fight.
- Timeframes 1m, 5m, 15m, 1h, 4h, 1D from one base series.
- Volume pane only when the data has volume. The Twelve Data WebSocket doesn't send crypto volume, so we don't invent one.

**Differentiators (missing or awkward in the tools above)**

1. **Data honesty layer.** Every chart lies a little: missing bars are silently squeezed out, a candle built from a partial stream looks exactly like a confirmed one, and a dead feed looks like a quiet market. Here:
   - gaps are hatched slots labelled "N missing", and an aggregated bar with missing parts gets a marker;
   - bars built from the stream and not yet confirmed by history are drawn translucent, and the legend says "live · unconfirmed";
   - when no update arrives for 5 s the last price turns grey and the chart says "● no data for 12s";
   - the counters (duplicates dropped, late, revised, gaps detected and filled) are on the API (`integrity()`) and in the demo's feed panel.

   Why: the brief's own judging questions are about duplicates, out-of-order updates and missing intervals. Users need to *see* when they can trust a candle, not just have the library handle it quietly.

2. **Persistent measurement anchor.** Click (or tap) a candle to pin an anchor. From there to the hovered bar, or to the live bar when you're not hovering, the chart shows Δ price, Δ %, bars, duration, and the **best and worst excursion** inside the window (MFE/MAE), plus % from the anchor on the price axis. It updates with every tick. Escape or double-click clears it.

   Why: in TradingView, measuring is a drag that disappears when you release it, and it is awkward on touch. The question traders actually ask ("how far has it moved since that breakout, and how bad was the drawdown on the way?") needs a measurement that stays and keeps updating.

3. **`describe()`.** It returns a structured summary of what is on screen: visible range, high and low, change, provisional bars, visible gaps, feed state, anchor measurement. It serves three readers with one function: test harnesses (assert behaviour without reading pixels or internals), screen readers, and AI agents. It returns only the visible window, never the raw series.

**Left out, on purpose**
- *Indicators.* Each one is a widget, and the brief penalises half-built widgets. An EMA doesn't make analysis noticeably smarter; the two features above do. The `Overlay` interface is where indicators would plug in.
- *Drawing tools, multiple panes, multi-symbol % comparison.* Each needs multi-series state and persistence. A % comparison that rebases at a chosen point was my third candidate; it needs a second feed and time alignment (about 3 h). Cut.
- *Log scale, inertia scrolling, image export.* Cheap one by one, but each widens the test surface.
- *WebGL, workers, binary WebSocket.* At ~1 event per second and a few thousand visible bars, Canvas2D with batched paths and a dirty-flag scheduler is far from its limits.

## 6. Data hygiene and what can't be protected

- Bars live in the engine's private `Series` inside the `createChart` closure: not in `window`, not in `data-*` attributes, not in DOM nodes. The IIFE build exposes exactly one global, `TDChart.createChart`.
- Rendering touches only the visible range (`visibleRange()`), plus labels. Offscreen bars cost nothing per frame.
- `destroy()` cancels the rAF, the clock interval and the long-press timer, removes every listener, disconnects the ResizeObserver and DPR media query, shrinks the canvases to 0×0 (iOS caps total canvas memory), removes the DOM and drops the engine and its data. It returns a resource report (`{listeners, observers, rafs, timers, canvases}`, all 0) that the harness checks after creating and destroying charts in a loop. After `destroy()` every method is a safe no-op, because WebSocket callbacks firing after unmount are normal.
- **Honest limit:** anything sent to a browser can be read by its user. DevTools, a proxy or a canvas readback will get the data out. Client-side obfuscation would be theatre, so I didn't build any. Real protection is on the server: send only the window and resolution the view needs, authenticate, rate-limit. The library's job is not to make leaks easy: no globals, no data in the DOM, nothing kept after destroy.

## 7. Things that didn't work out

- The first scaffold, written before the brief was published, used React and Lightweight Charts. I deleted it when the brief said "build your own"; the server's feed relay survived.
- First version rejected every tick for a closed bar. That broke the commutativity test: the same ticks in a different order gave different bars. Changed to rule 2 above (merge into provisional bars, reject only against final ones).
- The property tests found six real bugs in my first core, all fixed and now covered:
  - Following live drifted one bar per new candle: the view code read the length of an array that the aggregation had already mutated in place. Derived arrays are now copy-on-write.
  - A revision to an older bar left the 1h bucket containing it stale, because the incremental path rebuilt only the newest bucket.
  - Backfill confirmed stream-built bars it never sent: a single "confirmed until" watermark can't express that. Confirmation is now per bar.
  - Late ticks for missing slots made results order-dependent (see the rules table).
  - Equal-time ticks were resolved by arrival order.
  - The duplicate window was too small: 64 ids, now 1,024 (about 17 minutes at 1 event per second).
- A double-click is reported by the browser as two clicks first, and each click set the anchor, so "double-click to go live" never worked. The engine now undoes the anchor changes made by the two taps that make up a double-click.
