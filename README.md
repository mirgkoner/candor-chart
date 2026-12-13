# Candor

A real-time candlestick chart written from scratch for the Twelve Data hackathon (13 Dec 2026).
TypeScript, Canvas 2D, no runtime dependencies, no framework. The minified script build is about 16.3 KiB gzipped.

**How much can one missing minute hide?** Choose **Replay a missing minute** in the demo.
The largest observed drop is 3.64%. Restore the missing close and it becomes 10%.
This is a labelled, repeatable simulation running in a second chart. The main feed keeps flowing.
To explore your own window, drag the chart and choose **Show on chart** under **Maximum drawdown**.
The tiles above the chart (change, high, low, range, share of confirmed bars) are filled from
`chart.describe()`, the same structured output a screen reader or an agent reads.

**Live demo:** https://tape-chart-15912.azurewebsites.net

| Page | What it shows |
|---|---|
| [`/`](https://tape-chart-15912.azurewebsites.net/) | Live crypto from the Twelve Data WebSocket. Open "Break the feed" to duplicate, reorder and drop ticks or cut the socket, for your tab only. |
| [`/harness.html?run=1`](https://tape-chart-15912.azurewebsites.net/harness.html?run=1) | Test harness, public API only: 50 create/destroy cycles with a resource audit, a scripted feed with duplicates, late ticks and gaps, a throughput run, synthetic mouse, keyboard and touch gestures, and data hygiene checks. The page title ends as `PASS n/n` or `FAIL n/m`. |
| [`/vanilla.html`](https://tape-chart-15912.azurewebsites.net/vanilla.html) | One `<script>` tag and about 15 lines. |
| [`/embed.html`](https://tape-chart-15912.azurewebsites.net/embed.html) | The chart inside resizable iframes, as a WebView would host it. |

The chart is the deliverable. The server in `server/` is a thin relay that keeps the API key off the
client; it is not part of the library.

## Use it

```ts
import { createChart } from "./dist/lib/candor.esm.js";

const chart = createChart(document.getElementById("chart")!, {
  interval: 60,                         // base interval of the data you push, in seconds
  timeframes: [60, 300, 900, 3600],     // derived locally from the base series
  theme: "paper",                       // or "ink", or your own colours
});

chart.setHistory(bars);                 // [{ time, open, high, low, close, volume }], time in UTC seconds
socket.onmessage = (e) => {
  const t = JSON.parse(e.data);
  const result = chart.pushTick({ time: t.time, price: t.price, seq: t.seq });
  // result.kind: "appended" | "updated" | "revised" | "inserted" | "replaced" | "rejected"
};

chart.on("gap", (g) => fetchBars(g.from, g.to).then((b) => chart.mergeHistory(b)));
chart.on("needHistory", ({ before }) => fetchBarsBefore(before).then((b) => chart.mergeHistory(b)));

chart.setTimeframe(3600);
const risk = chart.drawdown();          // uses the underlying minute closes even at 1h
// When unmounting, call chart.destroy() to release listeners, observers, frames, timers and canvases.
```

Without a bundler:

```html
<script src="/dist/lib/candor.iife.js"></script>
<script>
  const chart = Candor.createChart(document.getElementById("chart"), { interval: 60 });
</script>
```

The container decides the size; the chart follows it with a `ResizeObserver`. Pass
`autoSize: false` and call `resize(w, h)` if the host wants to drive it. For a chart inside a
scrolling article on a phone, `touchScroll: "page"` leaves vertical swipes to the page.

### API

| Method | Notes |
|---|---|
| `setHistory(bars, confirmedThrough?)` | Replaces the series. Bars are sorted, aligned and de-duplicated. |
| `mergeHistory(bars, confirmedThrough?)` | Backfill after a reconnect, or older pages. Preserves the viewport and returns the number of inserted bars. |
| `pushTick(tick)` / `pushBar(bar)` | Live updates. Always return an `UpdateResult`; nothing is dropped silently. |
| `setTimeframe(seconds)` | Local aggregation, no network. The time at the centre of the plot stays there. |
| `fitContent()`, `scrollToLive()` | Fits the history down to the minimum spacing, or returns to the live edge. |
| `setAnchor(time \| null)`, `getAnchor()` | The pinned measurement, also set by clicking a candle. |
| `setCrosshair(time \| null, price?)` | For syncing two charts. |
| `setTheme("paper" \| "ink" \| {...})` | At runtime. |
| `addOverlay({ below, above, overlay })` | Draw your own layer from the visible bars. Returns a remover. |
| `stats()`, `gaps()`, `integrity()` | Counters: applied, duplicates, late, invalid, revised, gaps detected and filled. |
| `describe()` | What is on screen, as data and as one plain-English paragraph. |
| `drawdown()` | Visible close-to-close drawdown, recovery, coverage and up to 96 profile bins. Returns `null` without a visible candle. |
| `on(event, cb)` | `update`, `gap`, `needHistory`, `crosshair`, `timeframe`. Returns an unsubscribe function. |
| `resize(w, h)` | Only with `autoSize: false`. |
| `destroy()` | Releases everything and returns what is left (all zeros). Later calls are no-ops. |

For a relay snapshot, pass `page.reconciledThrough` as the second argument. This inclusive UTC
cutoff marks subsequent bars provisional. Explicit `null` leaves all incoming bars provisional.
Omitting it accepts the page as history and allows ticks to update its newest bar. Gap counts
reset on `setHistory`. Update counters cover the lifetime of the chart.

Keyboard, when the chart has focus: arrows pan and zoom, `+`/`-` zoom, `Home` fits, `End` returns
to live, `A` restores auto scale, `Esc` clears the measurement. Touch: one finger pans, two pinch,
a tap puts the crosshair on a candle and pins a measurement there, a long press drags the crosshair.

An overlay is the extension point for indicators. This is a 20-bar moving average:

```ts
chart.addOverlay({
  above(ctx, out) {
    const pts = [];
    for (let i = Math.max(19, ctx.from); i <= ctx.to; i++) {
      let sum = 0;
      for (let k = i - 19; k <= i; k++) sum += ctx.bars[k].close;
      pts.push(ctx.x(i), ctx.y(sum / 20));
    }
    out.push({ t: "polyline", stroke: "#1d3fbf", width: 1.5, data: pts });
  },
});
```

One indicator ships with the library, written as exactly such an overlay
([src/overlays/ema.ts](src/overlays/ema.ts)): `chart.addOverlay(ema(20, { color: "#e08a00" }))`.
The demo draws EMA 20 and EMA 50 and lets you switch each off. The average is warmed up over the
five periods before the visible range. A gap or partial bucket restarts the warmup.

## What happens to a messy feed

The property tests shuffle a set of ticks a few hundred ways and compare the output.
Duplicate tracking covers the last 1,024 accepted tick IDs. Open and close ordering metadata
covers up to 5,000 provisional bars. For older replays use authoritative history.

| Event | Result |
|---|---|
| Duplicate (same `seq`, or same time and price) | `rejected: duplicate`, no repaint |
| Out of order inside the forming bar | high and low widen; close moves only if the tick is the latest in time |
| Late tick for a closed bar built from the stream | merged, counted as `revised` |
| Late tick for a bar confirmed by history | `rejected: late` |
| Late tick where no bar exists | inserts a bar, drawn as unconfirmed |
| Tick that skips intervals | new bar, the gap is recorded and a `gap` event fires |
| NaN, zero or negative price | `rejected: invalid` |
| Reconnect | the host calls `mergeHistory()`; replayed ticks are duplicates; the view stays where it was |

Rejected alternatives, and the bugs the tests found in the first version, are in
[DECISIONS.md](DECISIONS.md).

## What the chart can tell you

**1. The chart tells you which candles to trust.** A bar built from a stream that may have lost
ticks is drawn lighter than one confirmed by history, and the legend says so. Missing bars are a
hatched slot labelled "3 missing", never a flat invented candle and never silently squeezed out. A
higher-timeframe candle built from an incomplete set of minutes carries a small mark. When no update
has arrived for five seconds the last price turns grey and the chart says "no data for 12s", so a
dead feed does not look like a quiet market. The counters behind all this are in `integrity()`.

In the demo, "Skip a minute" produces a gap, and you can watch it get hatched and then filled from
history. Stream-built bars are confirmed about 45 seconds after they close, when the server has
reconciled them with Twelve Data's REST history.

**2. A measurement that stays.** Click a candle to pin an anchor. From there to the live bar, or to
the bar under the pointer, the chart shows the change in price and percent, the number of bars, the
duration, and the best and worst excursion on the way. It updates with every tick and survives
panning, zooming and timeframe switches. TradingView's measure tool is a drag that you redo each
time; this one answers "how far has it moved since that candle, and how bad did it get in between"
and keeps answering.

**3. Which fall was the deepest, and when did it recover?** `drawdown()` compares each base
close with its previous running peak. The first later close at or above that peak is the
recovery. A gap starts a fresh run. If a gap interrupted the winning decline, recovery is
unknown. With missing data the result describes observed runs only. The demo gives the time
from peak to trough and from trough to recovery. Times identify each minute by its open in UTC.
An unconfirmed close may change the result. On a coarse chart both endpoints can land in one candle.

`describe()` returns the visible window as structured data plus a paragraph of text. The same
output feeds an `aria-live` region for screen readers, lets the harness assert behaviour without
reading pixels, and gives an AI agent something better than a screenshot.

## Research: where users hit friction

Before choosing what to build we read the issue trackers of Lightweight Charts, ECharts, uPlot and
Highcharts, plus TradingView's own docs and blog. Reaction and comment counts are as of 13 Dec 2026.
We found no usable Reddit or Hacker News threads, so nearly everything below comes from GitHub and
vendor pages, where bug reports get few upvotes. Repetition over years counted for more than the
+1 count.

**Dirty live data breaks charts by default.** In Lightweight Charts, an update older than the last
bar throws "Cannot update oldest data". The reporter in
[#592](https://github.com/tradingview/lightweight-charts/issues/592) says the data comes from a
websocket he cannot change. The thread has 14 comments since 2020, several of them users pasting
their own `safeUpdate` wrapper. Duplicate timestamps fail an assertion in `setData`
([#1700](https://github.com/tradingview/lightweight-charts/issues/1700)). The
[API docs](https://tradingview.github.io/lightweight-charts/docs/api/interfaces/ISeriesApi) now
offer a `historicalUpdate` flag, so this is awkward rather than impossible. TradingView's Charting
Library documents the same failures as
[common datafeed issues](https://www.tradingview.com/charting-library-docs/latest/connecting_data/Datafeed-Issues/).
Candor accepts out-of-order, duplicate and replayed updates without the caller sorting anything.

**Gaps are either hidden or indistinguishable.** In
[#1426](https://github.com/tradingview/lightweight-charts/issues/1426) a user disconnects,
reconnects, and the chart draws the new data right next to the old.
[#699](https://github.com/tradingview/lightweight-charts/issues/699), open since 2021 with 13
comments, asks for a line that does not connect across missing values. uPlot users ask for the
opposite, hiding off-hours ([#261](https://github.com/leeoniya/uPlot/issues/261)). Both are right:
a closed market and missing data are different things and should look different.

**The chart moves while you are reading history.** Four Lightweight Charts issues from 2023 to
2026 describe the view jumping when bars arrive during a scroll or after `setData`
([#1521](https://github.com/tradingview/lightweight-charts/issues/1521),
[#1875](https://github.com/tradingview/lightweight-charts/issues/1875),
[#1405](https://github.com/tradingview/lightweight-charts/issues/1405),
[#2137](https://github.com/tradingview/lightweight-charts/issues/2137)). Price-axis width is a
related complaint ([#1062](https://github.com/tradingview/lightweight-charts/issues/1062), 22
comments). Here the view is anchored by time once you leave the live edge, and the axis width only
grows.

**Switching timeframe loses your place.** TradingView shipped a fix in November 2024 as an opt-in
setting: ["you no longer need to scroll back to the point you were analyzing every time you switch
intervals"](https://www.tradingview.com/blog/en/lock-chart-position-switch-intervals-48558). Here
it is the default.

**Touch is an afterthought.** On iOS the page cannot scroll past a chart
([#1441](https://github.com/tradingview/lightweight-charts/issues/1441)). The crosshair needs a long
press, and people asked for a way around it in 2019, 2022 and 2025
([#138](https://github.com/tradingview/lightweight-charts/issues/138),
[#1198](https://github.com/tradingview/lightweight-charts/issues/1198),
[#1873](https://github.com/tradingview/lightweight-charts/issues/1873)). Hence `touchScroll: "page"`
and the tap that parks the crosshair.

**Teardown is unreliable in single-page apps.** React users hit errors from already-removed charts
often enough to request an `isDisposed` flag
([#1357](https://github.com/tradingview/lightweight-charts/issues/1357)). ECharts has had a "Memory
Leaks" issue open since 2017 ([#7002](https://github.com/apache/echarts/issues/7002), 19 comments).
`destroy()` here returns a count of what is left, and every method is a no-op afterwards.

**Canvas charts are opaque to assistive tech.** The Lightweight Charts tutorial says it "does not
have built-in accessibility attributes and behaviors"
([source](https://tradingview.github.io/lightweight-charts/tutorials/a11y/intro)). Requests exist in
three trackers and get little traction
([#1440](https://github.com/tradingview/lightweight-charts/issues/1440),
[uPlot #954](https://github.com/leeoniya/uPlot/issues/954),
[ECharts #18256](https://github.com/apache/echarts/issues/18256)). Measured demand is low. We built
`describe()` anyway because one function serves screen readers, tests and agents.

**Measuring from an entry.** The evidence here is thinner. We found no complaints about
TradingView's measure tool itself. What exists is a
[community script](https://www.tradingview.com/script/qESQBE1u-Percentage-Change-Tool/) that shows
live percent change from an entry price typed in by hand, and Lightweight Charts requests to plot a
trade with entry, stop and target
([#1449](https://github.com/tradingview/lightweight-charts/issues/1449)) and to inspect trade
markers ([#1583](https://github.com/tradingview/lightweight-charts/issues/1583), 13 upvotes).

**Data freshness.** Nobody files an issue asking for a staleness indicator, so this one is our own
judgement. The Charting Library docs note that a new bar appears only after its first update
arrives, which means a dead feed and a quiet market look the same. The closest request is a
bar-close countdown ([#1345](https://github.com/tradingview/lightweight-charts/issues/1345)), which
is also here.

**Left out.** The most upvoted requests in Lightweight Charts are multiple panes
([#50](https://github.com/tradingview/lightweight-charts/issues/50), 52 upvotes, shipped in v5),
series markers ([#127](https://github.com/tradingview/lightweight-charts/issues/127)), draggable
price lines ([#1086](https://github.com/tradingview/lightweight-charts/issues/1086)) and drawing
tools ([#238](https://github.com/tradingview/lightweight-charts/issues/238)). That demand is real,
and existing tools already meet it. A day was better spent on the failures every integrator patches
by hand. Indicators beyond the EMA are left to the overlay hook; a daily timeframe is left out because every
timeframe is aggregated from 1-minute bars in the browser.

**Size**, minified and gzipped, from the bundlephobia API on the same date: uPlot 1.6.32 is 21.9 KB,
Lightweight Charts 5.4.0 is 62.4 KB, Highcharts 13.1.1 core is 101.9 KB, amCharts 5.25.1 core is
132.0 KB, ECharts 6.1.0 is 368.0 KB. Candor's standalone script is about 16.3 KiB gzipped.

## Architecture

```
src/core     data, update rules, scales, layout   ->  a display list (Scene)
src/render   paints a display list on Canvas 2D
src/dom      canvases, device pixel ratio, ResizeObserver, pointer/wheel/keys, frames, clock, destroy()
```

Dependencies point one way. The core has no DOM, no timers and no clock: `npm run typecheck:core`
compiles it without the DOM library, and `test/purity.test.ts` fails if a core file reads the time,
uses randomness or imports a package. The host passes in the time (`setNow`) and a text-measuring
function.

The core does not draw. It returns `{ main: Prim[], overlay: Prim[] }`, a short list of batched
primitives (`rects`, `segments`, `polyline`, `text`, `hatch`, `clip`). 5,000 candles are four to
eight primitives. `test/golden/scene.json` pins that list for a fixed state.

### Porting to Flutter

| Piece | Web | Flutter |
|---|---|---|
| Core (`src/core`, about 2,000 lines with comments) | TypeScript | Translate to Dart line by line: plain classes, arrays and arithmetic, nothing else |
| Painter (`src/render/canvas.ts`) | Canvas 2D | `CustomPainter.paint` walking the same display list: `drawRect`, `drawPoints`, `drawPath`, `TextPainter` |
| Text measurement | `ctx.measureText` with a cache | `TextPainter.layout` |
| Input | Pointer Events, wheel, keys | `GestureDetector` / `Listener` calling the same engine methods (`pointerDown`, `pinch`, `tap`, `wheel`) |
| Clock and frames | `setInterval`, `requestAnimationFrame` | `Ticker`; repaint when `needsRender()` says so |
| Conformance | `test/golden/scene.json` | The Dart core must produce the same JSON for the same inputs |

Short of a port, the chart runs today inside a WebView: `embed.html` is that case.

## Data hygiene

- Bars live in a private store inside the `createChart` closure. Nothing goes on `window`, in
  `data-*` attributes or in DOM text as a raw series. The script build exposes one global,
  `Candor`, with `createChart` and `ema`.
- Candle painting is limited to the viewport. The EMA reads a bounded warmup, an active
  measurement reads the selected span, and drawdown scans visible base closes. Treat overlay
  code as trusted because it can inspect the aggregated bars.
- The demo loads 1,500 one-minute bars and pages further back only when the view needs them.
- `destroy()` drops the data along with everything else.

What this does not do: stop someone from reading the data. Anything a browser can draw, its user
can copy from the network tab or the canvas. Obfuscating it client-side would be theatre. Real
control sits on the server: send only the range and resolution the view needs, authenticate, rate
limit. The relay here keeps the API key server-side and serves bounded pages; it has no
authentication because it is a demo.

## Run it

```
npm install
npm run build
npm start          # http://localhost:3000, simulated feed unless TWELVEDATA_API_KEY is set in .env
npm test           # update rules, drawdown, aggregation, scales, engine, golden display list, purity, relay
```

`npm run dev` rebuilds on change. The simulated feed is labelled as such in the page.

The relay exposes `/ws` (ticks, with a per-connection chaos mode), `/api/history`, `/api/symbols`,
`/api/quote`, `/api/stream` (SSE), `/api/health`, and describes itself at `/llms.txt` and
`/openapi.json`.

## About this build

Built in one day with Claude Code and Codex. The first commit predates the
brief and used React with Lightweight Charts; it was deleted the moment the brief said to build
our own, and the history shows that.

MIT licence.
