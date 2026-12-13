# Decisions

What I built, what I tried, what I rejected, and why. Ordered roughly by how much each choice shapes the library.

## 1. Architecture

**Three layers, one direction of dependency.**

```
src/core    data + update rules + scales + layout  →  a display list (Scene)
src/render  paints a display list on Canvas2D
src/dom     browser glue: canvases, DPR, ResizeObserver, pointer/touch/wheel/keys, rAF, clock, destroy()
```

- **The core has no DOM, no timers and no clock.** `npm run typecheck:core` compiles `src/core` with `lib: ["ES2022"]` and no `@types/*`. If core code touches `window`, `document` or `setTimeout`, the build fails. `Date.now()` and `Math.random()` do compile under that config, so `test/purity.test.ts` scans the core for them (and for any package import in `src/`). The portability guarantee is something you can run.
- **Time is injected.** The core never reads the clock; the platform calls `setNow(seconds)` once a second and before each live update. That keeps the core deterministic (tests replay exact scenarios) and makes the stale-feed logic portable.
- **Text measurement is injected.** `measureText(text, size, weight)` is passed in; Canvas measures in the browser, a Flutter port would use `TextPainter`.
- **The core outputs a display list, not draw calls.** `Scene = { main: Prim[], overlay: Prim[] }`, with batched primitives (`rects`, `segments`, `polyline`, `text`, `hatch`, `clip`). The Canvas painter is about 300 lines and is the only thing a Flutter port rewrites (`CustomPainter.paint` walking the same list). `test/golden/scene.json` pins the display list for a fixed state: it is the conformance test for any port.
- **The engine holds state; drawing is separate.** `engine.ts` keeps the data, the viewport, gestures and the anchor. `draw.ts` and `draw-overlay.ts` are pure functions that take the frame's context and append primitives. The first version had all of it in one 990-line class; I split it late, and checked the split by comparing the display list of 264 states before and after, byte for byte.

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
| Invalid (NaN, price ≤ 0, high below low) | rejected `invalid`; malformed history bars are dropped and counted too | never draw garbage |
| Duplicate (same `seq`, or same time and price) | rejected `duplicate`, no repaint | reconnect replays and at-least-once delivery are normal |
| Out of order inside the forming bar | high = max, low = min; close moves only if it is the latest tick in time, open only if it is the earliest | close means "last price in time", not "last message received" |
| Late tick for a closed bar that is still provisional | merged with the same rule, counted as `revised` | the stream built that bar; late data improves it |
| Late tick for a bar confirmed by history | rejected `late` | REST history is the truth for that bar; one late tick must not overwrite it |
| Tick for the bar the last history load left open | merged, also after newer bars exist, until a later load confirms it | history usually ends in a bar that is still forming; accepting ticks for it only while it was the newest bar made the result depend on arrival order |
| Tick older than the first bar of loaded history | rejected `late` | history marks where the data starts; inserting made a phantom bar and one enormous gap |
| Sequence number goes back while time goes forward | the duplicate window is cleared | the source restarted its counter; fresh ticks must not be rejected as replays |
| Late tick for a slot with no bar (inside a gap) | inserts a provisional bar, drawn as unconfirmed | rejecting it made the result depend on which bar got ticks first; history replaces it later |
| Two ticks with the same time | ordered by (time, seq, price) | a deterministic tie-break keeps merging commutative |
| Tick that skips one or more intervals | new bar, gap recorded, `gap` event | the host can backfill; until then the gap is drawn, never hidden |
| History (`setHistory`, `mergeHistory`) | authoritative, replaces live-built bars, fills gaps | REST bars are complete, the stream may have missed ticks |

Every update returns an `UpdateResult` (`appended`, `updated`, `revised`, `inserted`, `replaced`, `rejected` + reason) and emits an `update` event, and the counters are in `stats()`. **Nothing is dropped silently.**

**Known limit.** A tick replayed over the bar that history left open cannot be told apart from a new one if its id has left the duplicate window. Open, high and low are safe (min and max are idempotent) and the close converges on the latest tick, but a feed with per-tick volume would count that volume twice. A host with such a feed should load history up to the last closed bar and let ticks build the open one.

**Tried / rejected**
- *Throw on out-of-order data* (what Lightweight Charts does: "Cannot update oldest data"). Rejected: in a live feed that turns a network hiccup into a crash. We absorb, count and report.
- *A time window that tolerates late ticks* ("accept up to 2 s late"). Rejected: the result then depends on arrival timing, so merging is no longer commutative. The rule depends on the bar's state (provisional or final) instead.
- *Fill gaps with flat bars at the previous close.* Rejected: it invents data that looks real. Gaps are drawn as hatched slots labelled "N missing".

## 3. Time scale and viewport

- **Index-based axis** (each bar one slot), like trading charts, so weekends and closed sessions don't leave holes. Missing bars that *should* exist (crypto trades 24/7) are drawn as hatched markers, so the compression is never a lie.
- **Following live vs looking at the past.** When the newest bar is on screen, new bars scroll the view. When the user has panned into the past, nothing moves: the view is anchored by time, also when older bars are inserted before it (backfill, older pages). A label shows "N new bars · back to live".
- **Zoom** keeps the bar under the cursor fixed. When following live it anchors on the newest bar instead, so zooming never throws the live edge off screen.
- **Timeframe switching is local.** Only the base interval (1m) is stored. 5m, 15m, 1h and 4h are derived (`TimeframeView`), rebuilt fully when history changes and only in the newest bucket when a tick arrives (plus a shallow copy of the array, so readers of the old one keep a consistent snapshot). Switching needs no network request, a tick moves the 1m and the 1h candle consistently, and the time under the centre of the plot stays in the centre.
- **Older history is requested by the chart, not guessed by the host.** `needHistory` fires whenever the oldest loaded bar is on screen or within 20 bars of it, whatever put it there: a drag, a zoom, a coarser timeframe, a bigger container, a short first page. It fires once per oldest bar, and again by itself after `mergeHistory()` if the edge is still visible, so pages load one at a time until the view is full. The first version only checked on drag and zoom, and switching to 4h showed 21 candles and stayed that way.
- **No layout jumps.** The price axis width only grows (a ratchet), and resets on new history or timeframe. Price labels use a monospace stack for digits, so the last price doesn't jitter horizontally on every tick.

**Tried / rejected**
- *Axis proportional to wall-clock time.* Rejected: one six-hour outage dominates the view, and weekends are empty canvas.
- *Fetching each timeframe from the API.* Rejected: it races with the live stream (a 1h bar from REST and 1m ticks disagree for a minute) and costs credits on every switch.
- *Keeping the same number of bars on screen when switching timeframe* (TradingView's default; since November 2024 it has an opt-in setting to lock the position). Rejected: you lose your place. Here keeping the time you were looking at is the default.
- *A daily timeframe.* Cut. Everything is aggregated from 1-minute bars in the browser, so 100 daily candles would mean shipping 144,000 bars. A real product would fetch coarse bars for coarse views and reconcile the forming one with the stream; that is the race described above, and a day was not enough to do it properly.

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
- Touch: a tap parks the crosshair on that candle. Requiring a long press to inspect a bar is a complaint in the Lightweight Charts tracker in 2019, 2022 and 2025; the long press is still there for dragging the crosshair.
- `touchScroll: "page"` for charts embedded in a scrolling page: vertical swipes go to the page (`touch-action: pan-y`), horizontal ones pan the chart.
- Timeframes 1m, 5m, 15m, 1h, 4h from one base series.
- Volume pane only when the data has volume. The Twelve Data WebSocket doesn't send crypto volume, so we don't invent one, and the price pane gets that 16% of the height back. The flag is sticky per history load, so the layout changes at most once and never while scrolling.

**Differentiators (missing or awkward in the tools above)**

1. **Data honesty layer.** Every chart lies a little: missing bars are silently squeezed out, a candle built from a partial stream looks exactly like a confirmed one, and a dead feed looks like a quiet market. Here:
   - gaps are hatched slots labelled "N missing", and an aggregated bar with missing parts gets a marker;
   - bars built from the stream and not yet confirmed by history are drawn translucent, and the legend says "live · unconfirmed";
   - when no update arrives for 5 s the last price turns grey and the chart says "no data for 12s";
   - the counters (duplicates dropped, late, revised, gaps detected and filled) are on the API (`integrity()`) and in the demo's feed panel.

   Why: the brief's own judging questions are about duplicates, out-of-order updates and missing intervals. Users need to *see* when they can trust a candle, not just have the library handle it quietly. The gap part is backed by tracker issues (see the README). The staleness part is not: nobody files an issue asking for it. That one is our judgement, from the observation that a dead feed and a quiet market look identical on every chart we tried.

   "Confirmed" has a precise meaning in the demo: the relay has reconciled that minute with Twelve Data's REST `time_series` and the page has merged that bar. Until then a bar is "what this tab's stream saw". Bars the relay itself built from its stream are loaded as live bars, not as history, for the same reason.

2. **Persistent measurement anchor.** Click (or tap) a candle to pin an anchor. From there to the hovered bar, or to the live bar when you're not hovering, the chart shows Δ price, Δ %, bars, duration, and the **best and worst excursion** inside the window (MFE/MAE), plus % from the anchor on the price axis. It updates with every tick. Escape or double-click clears it.

   Why: TradingView's measure tool is a drag you redo each time, and it is awkward on touch. The question behind it ("how far has it moved since that candle, and how bad was the drawdown on the way?") wants a measurement that stays and keeps updating. The evidence for this one is thinner than for the data rules: we found no complaints about TradingView's tool, only a community script that does live percent-from-entry by typing the price in, and Lightweight Charts requests to plot and inspect trades. We built it because it is cheap once the anchor is stored as a time, and because it shows the live feed doing something a static chart cannot.

3. **`describe()`.** It returns a structured summary of what is on screen (visible range, high and low, change, provisional bars, visible gaps, feed state, anchor measurement) and the same thing as one paragraph of plain English. It serves three readers with one function: test harnesses (assert behaviour without reading pixels or internals), screen readers (the paragraph goes into an `aria-live` region when the newest bar changes or the feed goes stale, not on every tick), and AI agents. It returns only the visible window, never the raw series.

**Left out, on purpose**
- *An indicator catalogue.* One EMA demonstrates the overlay contract. Other indicators can use the same visible range and coordinate mappers.
- *Drawing tools, multiple panes, multi-symbol % comparison.* Each needs multi-series state and persistence. A % comparison that rebases at a chosen point was my third candidate; it needs a second feed and time alignment (about 3 h). Cut.
- *Log scale, inertia scrolling, image export.* Cheap one by one, but each widens the test surface.
- *WebGL, workers, binary WebSocket.* At ~1 event per second and a few thousand visible bars, Canvas2D with batched paths and a dirty-flag scheduler is far from its limits.

## 6. Data hygiene and what can't be protected

- Bars live in the engine's private `Series` inside the `createChart` closure: not in `window`, not in `data-*` attributes, not in DOM nodes. The IIFE build exposes exactly one global, `Candor.createChart`.
- Rendering touches only the visible range (`visibleRange()`), plus labels. Offscreen bars cost nothing per frame. An earlier version scanned the whole series for gaps on every frame; gap markers now come from the visible bars, and `describe()` scans only the base bars under the window.
- The demo loads 1,500 one-minute bars, pages further back only when the chart asks, and stops at 30,000.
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
- An independent review of the first complete version (a second agent, read-only, told to break it) found sixteen more. The two worst: squeezing the manual price scale far enough made the tick step smaller than float resolution and the label loop never ended, freezing the tab; and wiring two charts together with `on("crosshair")` and `setCrosshair()` recursed until the stack overflowed, because the setter emitted the event it was reacting to. Also: the stale label stopped counting once the bar countdown ran out, a bar without volume followed by a tick with volume produced NaN, hiding and showing the container jumped back to live, and the anchor's reference price changed with the timeframe. All are fixed and each has a test in `test/review.test.ts`.
- Opacity used to be baked into colour strings (`up + "40"`), which silently broke any theme colour that was not `#rrggbb`. Primitives now carry `alpha` as a number, which is also what a Flutter painter wants.
- A double-click is reported by the browser as two clicks first, and each click set the anchor, so "double-click to go live" never worked. The engine now undoes the anchor changes made by the two taps that make up a double-click.
- The second deployment stopped while copying files and left the site without `node_modules`, so the demo was down for a while. The deployment record never completed; the likely cause is that the same command changed an app setting, which restarts the build container. The deploy now runs alone, and the health endpoint is read before anything else is touched.

## 8. Look

The default library theme, "paper", uses warm off-white, ink-coloured text, hollow rising candles and solid falling ones. "Ink" is its dark counterpart. The demo applies a separate host theme with a navy masthead. The Candor mark encloses two candles. A right margin carries the analysis and feed tools, leaving the price pane free until the reader asks for markers. System fonts avoid reflow during font loading.

- *Colour-only encoding.* Rejected where it was cheap to avoid: hollow against solid distinguishes direction without colour, and unconfirmed bars differ in weight, not hue.
- *Flashing the price green and red on every tick.* Rejected: at one tick per second it is noise, and it is the first thing that makes a page look like a template.

## 9. The relay

The server is not the deliverable, but its choices shape what the chart sees.

- **One upstream connection, fanned out.** The key allows three WebSocket connections; the browser never sees the key.
- **The relay stamps each tick with its arrival time and a per-symbol sequence number.** Twelve Data's WebSocket timestamp is the minute of the bar, which is useless for ordering ticks inside it. The sequence number is what makes duplicate detection exact.
- **The relay owns the 1-minute bars** between REST reconciliations, so a page that connects late gets the same bars as one that was open all along.
- **Chaos is applied per connection, on the server.** Duplicates, reordering, drops, forced disconnects and "skip a minute" happen to one tab's socket, so the judge can break their own feed without breaking anyone else's, and the chart is tested through the real network path instead of a mocked function call.
- **Reconnect with exponential backoff and full jitter**, then a REST backfill from the last known bar. The relay supplies a per-symbol `snapshotSeq` with history. Only newer buffered ticks are applied to the live edge, so a trade already counted in the snapshot cannot add volume twice.
- **"Confirmed" has one meaning: reconciled with REST.** Forty seconds into each minute the relay asks `time_series` for the bars that just closed and overwrites its own. The first version asked at ten seconds; measured against the live API, a 1-minute bar shows up in `time_series` between 20 and 40 seconds after it closes, so every bar was confirmed a minute later than it could be. History responses carry `reconciledThrough`; the page loads bars up to that time as confirmed and pushes the later ones as provisional, then asks again 45 seconds after each close. A bar counts as closed five seconds after its minute ends, to let late ticks in.
- **`/api/health` stays `ok: true` while degraded**, with `degraded` and the reason next to it: the process is healthy, the upstream is not, and a platform probe that restarted the relay would not fix a rejected key.
- **If the key stops working, the relay switches to a simulated feed and says so**: the page shows "simulated data" next to the price. Silently showing fake prices would be the opposite of everything in section 5.

## Last hour

- **EMA as an overlay.** `ema(period, { color })` uses the public overlay context and a five-period warmup. After a missing or incomplete interval the line breaks until enough consecutive observations exist.
- **Timeframes stop at 4h (1m, 5m, 15m, 30m, 1h, 2h, 4h).** One-second and weekly candles were considered and left out: every timeframe is aggregated from 1-minute bars, Twelve Data history starts at 1 minute, and a weekly view would need 10,080 base bars per candle. Doing them properly means a second base interval in the relay, which is not a last-hour change.
- **The demo page brings its own colours** (white page, navy band, filled candles) by passing a theme object. The library defaults stay `paper` and `ink` with hollow rising candles, for the greyscale reason given above.

## Measuring through a data loss

The order of an hourly high and low cannot be inferred from OHLC. We scan the minute closes
under candles whose centres are on screen. Each gap resets the running peak. The result is the
largest observed decline in a contiguous run, with the first recovery if observed. It can miss
intraminute moves. The overview retains the worst decline in each of at most 96 time bins,
which keeps the output bounded. This calculation runs on demand and costs one pass through
the selected base bars. The pairwise reference test uses 100 reproducible sparse series.

The replay isolates a fixed example from the live connection. Both use the same public chart
API. Restoring the missing close with `mergeHistory` changes the observed loss from 3.64% to
10%. For the separate click-to-measure feature, a tap records the last base close in the
clicked candle. Its own high and low occurred before that close, so excursions start with
the next base bar. A partial span reports how many minutes are missing.
