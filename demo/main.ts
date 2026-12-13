// Demo page: wires the chart library to the live feed. All network code lives in feed-client.ts;
// this file only decides what to do with ticks and connection events (buffer, backfill, page left).
import { createChart, ema, type Bar, type Gap, type Theme, type ThemeName, type UpdateResult } from "../src/index.js";
import { FeedClient, type ChaosSettings, type FeedTick } from "./feed-client.js";
import { installInspector, installReplay } from "./insights.js";
import { installPeriodChanges, installTiles } from "./tiles.js";

const BASE = 60;
const TIMEFRAMES: [string, number][] = [["1m", 60], ["5m", 300], ["15m", 900], ["30m", 1800], ["1h", 3600], ["2h", 7200], ["4h", 14400]];
// No daily view: every timeframe is aggregated in the browser from 1-minute bars, and 100 daily
// candles would mean shipping 144,000 of them.
/** First page of 1-minute history; older pages load when the chart asks (needHistory). */
const FIRST_PAGE = 1500;
const OLDER_PAGE = 5000;
/** Stop paging left here: enough for ~125 four-hour candles, and a bound on memory. */
const MAX_BASE_BARS = 30_000;
/** How long after a bar closes we first ask the server whether history has confirmed it. */
// The relay reconciles 40 s into each minute (when Twelve Data has the bar), so ask just after.
const CONFIRM_DELAY_MS = 45_000;
const CONFIRM_RETRY_MS = 15_000;
const CHAOS_ON: Required<Omit<ChaosSettings, "blackout">> = { dup: 0.2, reorder: 0.2, drop: 0.1, disconnectEvery: 20 };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
if (params.get("embed") === "1") document.body.classList.add("embed");

// ---------------------------------------------------------------- chart

// The inline script in index.html already resolved ?theme= or the system preference.
let theme: ThemeName = document.documentElement.dataset.theme === "ink" ? "ink" : "paper";
// The page brings its own colours instead of the library defaults: a theme is plain data, so
// a host restyles the chart without touching the library. Candles are filled here; the default
// themes keep rising candles hollow so direction survives greyscale.
const CHART_THEMES: Record<ThemeName, Theme> = {
  paper: {
    background: "#ffffff", grid: "#eef0f5", text: "#0f172a", textMuted: "#64748b", up: "#16a34a", down: "#dc2626",
    hollowUp: false, provisionalAlpha: 0.45, crosshair: "#475569", axisBg: "#ffffff", accent: "#c2410c",
    warn: "#b26a00", onAccent: "#ffffff", labelBg: "#0f172a", fontSize: 11,
  },
  ink: {
    background: "#07090d", grid: "#141b2b", text: "#cbd5e1", textMuted: "#64748b", up: "#22c55e", down: "#ef4444",
    hollowUp: false, provisionalAlpha: 0.5, crosshair: "#94a3b8", axisBg: "#07090d", accent: "#f97316",
    warn: "#eab308", onAccent: "#07090d", labelBg: "#f1f5f9", fontSize: 11,
  },
};
const chart = createChart($("chart"), {
  interval: BASE, timeframes: TIMEFRAMES.map(([, s]) => s), theme: CHART_THEMES[theme],
  touchScroll: !document.body.classList.contains("embed") && matchMedia("(max-width: 999px)").matches ? "page" : "chart",
});

// ---------------------------------------------------------------- state

let symbol = params.get("symbol") ?? "BTC/USD";
/** Bumped on every symbol switch so late responses for the old symbol are ignored. */
let generation = 0;
/** While history is loading, ticks wait here so none are lost and none land before setHistory. */
let buffer: FeedTick[] | null = [];
let snapshotSeq = 0;
/** Newest bar time we know about (history or ticks), for the reconnect backfill. */
let lastBarTime = 0;
let olderLoading = false;
let olderExhausted = false;
let loadedBars = 0;
/** Newest bar the server has reconciled with Twelve Data's REST history and we have merged. */
let confirmedThrough = 0;
let confirmTimer = 0;
const gapRequests = new Set<string>();
let backfilledBars = 0;
let lastPrice: number | null = null;
let dayOpen: number | null = null;
const tickTimes: number[] = [];
let lastTickAt = 0;
let tickDelayMs: number | null = null;
let feedSource = "";

// ---------------------------------------------------------------- history over REST

interface HistoryPage {
  bars: Bar[];
  more: boolean;
  source?: string;
  /** Open time of the newest closed bar the server has checked against upstream history. */
  reconciledThrough: number | null;
  snapshotSeq?: number;
}

async function fetchHistory(q: Record<string, string | number | undefined>): Promise<HistoryPage> {
  const p = new URLSearchParams({ symbol, interval: "1min" });
  for (const [k, v] of Object.entries(q)) if (v != null) p.set(k, String(v));
  const res = await fetch(`/api/history?${p}`, { signal: AbortSignal.timeout(20_000) });
  if (!res.ok) throw new Error(`history ${res.status}: ${(await res.json().catch(() => ({}))).error ?? res.statusText}`);
  return res.json();
}

async function loadSymbol(next: string) {
  if (symbol !== next) feed.unsubscribe(symbol);
  symbol = next;
  const gen = ++generation;
  heldGaps.clear();
  buffer = [];
  snapshotSeq = 0;
  lastTickAt = 0;
  tickDelayMs = null;
  tickTimes.length = 0;
  feedSource = "";
  $("simulated").hidden = true;
  chart.setHistory([]);
  lastBarTime = 0;
  olderExhausted = olderLoading = false;
  loadedBars = confirmedThrough = 0;
  clearTimeout(confirmTimer);
  gapRequests.clear();
  lastPrice = dayOpen = null;
  renderQuote();
  $("overlay").hidden = false;
  $("overlay").textContent = "Loading history";
  feed.subscribe(symbol); // subscribe first: ticks that arrive meanwhile are buffered
  syncUrl();
  for (let attempt = 0; ; attempt++) {
    try {
      const h = await fetchHistory({ outputsize: FIRST_PAGE });
      if (gen !== generation) return;
      setSource(h.source);
      snapshotSeq = h.snapshotSeq ?? 0;
      chart.setHistory(h.bars, h.reconciledThrough);
      confirmedThrough = h.reconciledThrough ?? 0;
      loadedBars = h.bars.length;
      noteBars(h.bars);
      scheduleConfirm(untilNextConfirm());
      olderExhausted = !h.more;
      dayOpen = h.bars.find((b) => b.time >= Date.now() / 1000 - 86400)?.open ?? null;
      lastPrice = h.bars.at(-1)?.close ?? null;
      renderQuote(); // the header shows the last close until the first tick arrives
      flushBuffer();
      $("overlay").hidden = true;
      log(`${symbol}: ${h.bars.length} bars of history`, "ok");
      return;
    } catch (e) {
      if (gen !== generation) return;
      const wait = Math.min(10_000, 1000 * 2 ** attempt);
      $("overlay").textContent = `History unavailable, retrying in ${Math.round(wait / 1000)} s`;
      log(`${(e as Error).message}`, "warn");
      await sleep(wait);
      if (gen !== generation) return;
    }
  }
}

/** After a reconnect: fetch from the last bar we know (inclusive, it may have changed) to now. */
async function backfill(reason: string) {
  if (buffer || !lastBarTime) return; // initial load in progress: it already covers this
  const gen = generation;
  buffer = [];
  try {
    const h = await fetchHistory({ start_date: lastBarTime, outputsize: 5000 });
    if (gen !== generation) return;
    // Ticks are held in the buffer meanwhile, so the forming bar can be merged too.
    if (h.source && h.source !== feedSource) return void loadSymbol(symbol);
    snapshotSeq = h.snapshotSeq ?? 0;
    const n = chart.mergeHistory(h.bars, h.reconciledThrough);
    noteBars(h.bars);
    lastPrice = chart.describe().last?.close ?? null;
    renderQuote();
    scheduleConfirm(untilNextConfirm());
    backfilledBars += h.bars.length;
    log(`${reason}: backfilled ${h.bars.length} bar${h.bars.length === 1 ? "" : "s"} (${n} inserted)`, "ok");
  } catch (e) {
    log(`backfill failed: ${(e as Error).message}`, "warn");
  } finally {
    if (gen === generation) flushBuffer();
  }
}

/** Gaps whose backfill is scheduled but has not run yet. */
const heldGaps = new Set<Gap>();
async function fillGap(g: Gap) {
  const key = `${symbol}:${g.from}`;
  if (gapRequests.has(key)) return; // asked once already; history may truly have no bars there
  gapRequests.add(key);
  const gen = generation;
  try {
    // Up to the last missing bar, never the one after it: that may be the bar still forming, and
    // merging it here (no tick buffer) could overwrite a tick that arrived a moment ago.
    const h = await fetchHistory({ start_date: g.from - BASE, end_date: g.to, outputsize: Math.min(5000, g.bars + 2) });
    if (gen !== generation) return;
    chart.mergeHistory(closedOnly(h.bars), h.reconciledThrough);
    backfilledBars += h.bars.length;
    const left = chart.gaps().filter((x) => x.from <= g.to && x.to >= g.from).length;
    log(left ? `gap at ${fmtTime(g.from)}: history has no bar there yet, so it stays marked; the next confirmation fills it if the bar exists` : `gap at ${fmtTime(g.from)} filled from history`, left ? "warn" : "ok");
  } catch (e) {
    if (gen !== generation) return;
    log(`gap fill failed: ${(e as Error).message}`, "warn");
  } finally {
    if (gen === generation) gapRequests.delete(key);
  }
}

/**
 * One page of older bars. The chart asks once per oldest bar and asks again by itself after the
 * merge if the left edge is still on screen, so pages load one at a time until the view is full.
 */
async function loadOlder(before: number, attempt = 0) {
  if (olderLoading || olderExhausted) return;
  if (loadedBars >= MAX_BASE_BARS) {
    olderExhausted = true;
    log(`stopped paging at ${num(loadedBars)} one-minute bars`);
    return;
  }
  olderLoading = true;
  const gen = generation;
  let retry = false;
  try {
    const h = await fetchHistory({ end_date: before - 1, outputsize: Math.min(OLDER_PAGE, MAX_BASE_BARS - loadedBars) });
    if (gen !== generation) return;
    const n = chart.mergeHistory(h.bars, h.reconciledThrough);
    loadedBars += n;
    if (!h.more || n === 0) olderExhausted = true;
    log(`loaded ${num(h.bars.length)} older bars${olderExhausted ? " (start of history)" : ""}`, "ok");
  } catch (e) {
    retry = gen === generation && attempt < 3;
    log(`older history failed: ${(e as Error).message}`, "warn");
  } finally {
    if (gen === generation) olderLoading = false;
  }
  // The chart will not ask twice for the same oldest bar, so a failed page is retried here.
  if (retry) {
    await sleep(2000 * (attempt + 1));
    if (gen === generation) void loadOlder(before, attempt + 1);
  }
}

/** History bars that are safe to merge without holding ticks: everything before the current minute. */
function closedOnly(bars: readonly Bar[]) {
  const forming = Math.floor((Date.now() + feed.clockOffsetMs) / 1000 / BASE) * BASE;
  return bars.filter((b) => b.time < forming);
}

// A bar built from ticks is "what this tab's stream saw". It becomes confirmed when the server
// has reconciled that minute with Twelve Data's REST history and we merge that bar in.
/** Time left until the relay's next reconciliation has landed (45 s into the wall-clock minute). */
function untilNextConfirm(): number {
  const intoMinute = (Date.now() + feed.clockOffsetMs) % 60_000;
  return (CONFIRM_DELAY_MS - intoMinute + 60_000) % 60_000 || 60_000;
}
function scheduleConfirm(ms: number) {
  clearTimeout(confirmTimer);
  confirmTimer = window.setTimeout(() => void confirmClosedBars(), ms);
}

async function confirmClosedBars() {
  const newestClosed = lastBarTime - BASE;
  if (!confirmedThrough || newestClosed <= confirmedThrough) return;
  if (buffer) return scheduleConfirm(CONFIRM_RETRY_MS);
  const gen = generation;
  try {
    const h = await fetchHistory({ start_date: confirmedThrough + BASE, outputsize: 500 });
    if (gen !== generation) return;
    const through = h.reconciledThrough ?? 0;
    // Bars inside a gap that is waiting for its own backfill are left to that backfill.
    const held = (t: number) => [...heldGaps].some((g) => t >= g.from && t <= g.to);
    const final = closedOnly(h.bars).filter((b) => b.time <= through && !held(b.time));
    if (final.length) {
      chart.mergeHistory(final, through);
      confirmedThrough = Math.max(confirmedThrough, final.at(-1)!.time);
    }
  } catch {
    // Not worth a log line: the next attempt is seconds away.
  }
  if (gen === generation && lastBarTime - BASE > confirmedThrough) scheduleConfirm(CONFIRM_RETRY_MS);
}

function noteBars(bars: readonly Bar[]) {
  const last = bars.at(-1);
  if (last && last.time > lastBarTime) lastBarTime = last.time;
}

// ---------------------------------------------------------------- live ticks

function flushBuffer() {
  const pending = buffer ?? [];
  buffer = null;
  for (const t of pending) applyTick(t);
}

function applyTick(t: FeedTick) {
  // A delayed or buffered tick already included in the snapshot must not add its volume again.
  if (t.seq <= snapshotSeq) return;
  const r: UpdateResult = chart.pushTick({ time: t.time, price: t.price, volume: t.volume, seq: t.seq });
  if (r.kind === "rejected") {
    log(`seq ${t.seq} rejected: ${r.reason}`, r.reason === "duplicate" ? undefined : "warn");
    return;
  }
  const bt = Math.floor(t.time / BASE) * BASE;
  if (bt > lastBarTime) lastBarTime = bt;
  if (r.kind === "appended") scheduleConfirm(untilNextConfirm());
  // A revision changes a wick or an older bar. It need not own the latest close.
  lastPrice = chart.describe().last?.close ?? null;
  if (r.kind !== "revised") pulse();
  renderQuote();
}

// ---------------------------------------------------------------- feed

const feed = new FeedClient();
feed.on("tick", (t) => {
  if (t.symbol !== symbol) return;
  const now = Date.now();
  lastTickAt = now;
  tickTimes.push(now);
  // Server stamped `time` on arrival from upstream; correct for clock offset to get the delivery delay.
  tickDelayMs = now + feed.clockOffsetMs - t.time * 1000;
  if (buffer) {
    if (buffer.length >= 4096) buffer.shift();
    buffer.push(t);
  }
  else applyTick(t);
});
feed.on("open", ({ reconnect, downtimeMs }) => {
  for (const k of Object.keys(chaosTotal) as (keyof typeof chaosTotal)[]) chaosTotal[k] += chaosConn[k];
  chaosConn = { dropped: 0, duplicated: 0, reordered: 0 };
  if (!reconnect) return;
  log(`reconnected after ${(downtimeMs / 1000).toFixed(1)} s (attempt ${feed.attempt})`, "ok");
  void backfill("reconnect");
});
feed.on("state", ({ state, retryInMs, code, attempt }) => {
  if (state === "waiting") log(`socket closed (${code}), retry #${attempt} in ${((retryInMs ?? 0) / 1000).toFixed(1)} s${feed.transport === "sse" ? ", ticks over SSE meanwhile" : ""}`, "warn");
  renderConn();
});
feed.on("hello", (m) => {
  const source = (m.sources as Record<string, string> | undefined)?.[symbol] ?? String(m.feed);
  if (feedSource && feedSource !== source) void loadSymbol(symbol);
  setSource(source);
});
feed.on("source", (m) => {
  if (m.symbol !== symbol) return;
  log(`${symbol}: prices are now ${m.source === "mock" ? "simulated" : "from Twelve Data"}; reloading history`, "warn");
  void loadSymbol(symbol);
});
// Server chaos counters are per connection; keep a running total across reconnects.
const chaosTotal = { dropped: 0, duplicated: 0, reordered: 0 };
let chaosConn = { dropped: 0, duplicated: 0, reordered: 0 };
feed.on("pong", ({ server }) => {
  chaosConn = { dropped: Number(server.dropped) || 0, duplicated: Number(server.duplicated) || 0, reordered: Number(server.reordered) || 0 };
  for (const k of Object.keys(chaosTotal) as (keyof typeof chaosTotal)[]) set(`c-${k}`, num(chaosTotal[k] + chaosConn[k]));
});
feed.on("error", ({ message }) => log(`server: ${message}`, "warn"));

// A production page would backfill at once. This one waits a few seconds so the hatched slot is
// on screen long enough to be seen before history fills it.
// ?gapfill=<seconds> changes the wait (a long one keeps a gap on screen for a walkthrough).
const GAP_FILL_DELAY_MS = Math.max(0, Number(params.get("gapfill") ?? 4) || 0) * 1000;
if (params.has("gapfill")) $("gap-wait").textContent = `${GAP_FILL_DELAY_MS / 1000} seconds`;
chart.on("gap", (g) => {
  const gen = generation;
  log(`gap: ${g.bars} missing bar(s) from ${fmtTime(g.from)}; asking history in ${GAP_FILL_DELAY_MS / 1000} s`, "warn");
  heldGaps.add(g);
  setTimeout(() => {
    heldGaps.delete(g);
    if (gen === generation) void fillGap(g);
  }, GAP_FILL_DELAY_MS);
});
chart.on("needHistory", ({ before }) => {
  // mergeHistory emits synchronously, before the current page releases olderLoading.
  const gen = generation;
  queueMicrotask(() => { if (gen === generation) void loadOlder(before); });
});
chart.on("timeframe", ({ seconds }) => {
  renderTimeframes(seconds);
  syncUrl();
});

// ---------------------------------------------------------------- controls

const symSelect = $<HTMLSelectElement>("symbol");
symSelect.addEventListener("change", () => void loadSymbol(symSelect.value));

const tfBox = $("tfs");
for (const [label, sec] of TIMEFRAMES) {
  const b = document.createElement("button");
  b.textContent = label;
  b.append(document.createElement("small"));
  b.className = "t";
  b.dataset.tf = String(sec);
  b.addEventListener("click", () => chart.setTimeframe(sec));
  tfBox.append(b);
}
function renderTimeframes(sec = chart.getTimeframe()) {
  for (const b of tfBox.querySelectorAll<HTMLButtonElement>("button")) b.setAttribute("aria-pressed", String(Number(b.dataset.tf) === sec));
}

$("fit").addEventListener("click", () => chart.fitContent());

// Two moving averages, each an overlay that can be switched off from the header.
for (const b of document.querySelectorAll<HTMLButtonElement>("button[data-ema]")) {
  const overlay = ema(Number(b.dataset.ema), { color: b.dataset.color! });
  let remove: (() => void) | null = chart.addOverlay(overlay);
  b.addEventListener("click", () => {
    if (remove) { remove(); remove = null; } else remove = chart.addOverlay(overlay);
    b.setAttribute("aria-pressed", String(remove !== null));
  });
}

$("live").addEventListener("click", () => chart.scrollToLive());

// The measurement anchor is the least obvious feature (tap a candle), so it gets a button too.
// It pins 20 bars before the newest visible one; pressing again clears it.
function pinAnchor(barsBack = 20) {
  const v = chart.describe().visible;
  if (!v) return false;
  const tf = chart.getTimeframe();
  chart.setAnchor(Math.max(v.from, v.to - barsBack * tf));
  return true;
}
function renderPin() {
  const on = chart.getAnchor() != null;
  $("pin").setAttribute("aria-pressed", String(on));
  $("pin").title = on ? "Clear the measurement anchor (Esc)" : "Measure live from 20 bars ago: change, duration, best and worst since then";
}
$("pin").addEventListener("click", () => {
  if (chart.getAnchor() != null) chart.setAnchor(null);
  else pinAnchor();
  renderPin();
});
setInterval(renderPin, 500);

// A short ring on the newest close for each accepted tick. CSS animates a DOM element, so the
// chart does not repaint 25 frames per tick. The overlay only records where the close is drawn.
let closeAt: { x: number; y: number } | null = null;
chart.addOverlay({
  above(ctx) {
    const last = ctx.bars.length - 1;
    closeAt = last >= ctx.from && last <= ctx.to ? { x: ctx.x(last), y: ctx.y(ctx.bars[last].close) } : null;
    if (closeAt && (closeAt.y < ctx.priceTop || closeAt.y > ctx.priceTop + ctx.priceHeight)) closeAt = null;
  },
});
const ring = document.createElement("span");
ring.className = "pulse";
ring.setAttribute("aria-hidden", "true");
$("chart").append(ring);
let lastPulse = 0;
function pulse() {
  const now = performance.now();
  if (!closeAt || now - lastPulse < 350 || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
  lastPulse = now;
  requestAnimationFrame(() => {
    if (!closeAt) return;
    ring.style.transform = `translate(${closeAt.x}px, ${closeAt.y}px)`;
    ring.classList.remove("on");
    void ring.offsetWidth;
    ring.classList.add("on");
  });
}

// Narrate: the same summary describe() hands to screen readers and language models, live.
let narrating = false;
function renderNarration() {
  if (!narrating) return;
  const text = chart.describe().summary;
  const el = $("narration-text");
  if (el.textContent !== text) el.textContent = text;
}
$("narrate").addEventListener("click", () => {
  narrating = !narrating;
  $("narrate").setAttribute("aria-pressed", String(narrating));
  $("narration").hidden = !narrating;
  renderNarration();
});
setInterval(renderNarration, 1000);

// Thirty-second tour: three buttons that drive the same public API a host page would use.
const tourSteps: Record<string, () => void> = {
  "1": () => {
    chart.scrollToLive();
    requestAnimationFrame(() => { pinAnchor(); renderPin(); });
  },
  "2": () => {
    const box = $("break") as HTMLDetailsElement;
    box.open = true;
    const dup = document.querySelector<HTMLInputElement>('input[data-chaos="dup"]');
    if (dup && !dup.checked) dup.click();
    if (feed.state === "open") $("blackout").click();
    box.querySelector("table")?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  },
  "3": () => $("open-replay").click(),
};
for (const b of document.querySelectorAll<HTMLButtonElement>("#tour button")) {
  b.addEventListener("click", () => {
    tourSteps[b.dataset.step!]?.();
    b.classList.add("done");
  });
}

// paper / ink: CSS variables for the page, setTheme for the chart, and the choice goes in the URL.
const themeButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-theme-set]")];
function renderTheme() {
  document.documentElement.dataset.theme = theme;
  for (const b of themeButtons) b.setAttribute("aria-pressed", String(b.dataset.themeSet === theme));
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", "#0c0f16");
  // Carry an explicit choice to the other demo pages.
  for (const a of document.querySelectorAll<HTMLAnchorElement>(".links a[href*='.html']")) {
    const url = new URL(a.href);
    url.searchParams.set("theme", theme);
    a.href = url.href;
  }
}
for (const b of themeButtons) {
  b.addEventListener("click", () => {
    theme = b.dataset.themeSet === "ink" ? "ink" : "paper";
    chart.setTheme(CHART_THEMES[theme]);
    const p = new URLSearchParams(location.search);
    p.set("theme", theme);
    history.replaceState(null, "", `?${p}`);
    syncUrl();
    renderTheme();
  });
}

const chaos: Required<Omit<ChaosSettings, "blackout">> = { dup: 0, reorder: 0, drop: 0, disconnectEvery: 0 };
const chaosBoxes = [...document.querySelectorAll<HTMLInputElement>("input[data-chaos]")];
function applyChaos() {
  feed.setChaos(chaos);
  for (const b of chaosBoxes) b.checked = chaos[b.dataset.chaos as keyof typeof chaos] > 0;
  const all = (Object.keys(CHAOS_ON) as (keyof typeof chaos)[]).every((k) => chaos[k] > 0);
  $("chaos-all").setAttribute("aria-pressed", String(all));
  $("chaos-all").textContent = all ? "All off" : "All on";
  syncUrl();
}
for (const b of chaosBoxes) {
  b.addEventListener("change", () => {
    const k = b.dataset.chaos as keyof typeof chaos;
    chaos[k] = b.checked ? CHAOS_ON[k] : 0;
    log(`chaos ${k} ${chaos[k] ? "on" : "off"}`);
    applyChaos();
  });
}
$("chaos-all").addEventListener("click", () => {
  const on = $("chaos-all").getAttribute("aria-pressed") !== "true";
  Object.assign(chaos, on ? CHAOS_ON : { dup: 0, reorder: 0, drop: 0, disconnectEvery: 0 });
  log(`all chaos ${on ? "on" : "off"}`);
  applyChaos();
});
$("blackout").addEventListener("click", () => {
  // Last until just past the end of the next whole minute, so at least one 1m bar is surely missing.
  const secs = Math.ceil(120 - ((Date.now() / 1000) % 60)) + 2;
  feed.setChaos({ blackout: secs });
  log(`blackout: server drops this tab's ticks for ${secs} s`, "warn");
});
$("kill").addEventListener("click", () => feed.simulateDrop());

// ---------------------------------------------------------------- rendering of the panel

/** "twelvedata" or "mock". Simulated prices are labelled next to the price, on every screen size. */
function setSource(source?: string) {
  if (!source) return;
  feedSource = source;
  $("simulated").hidden = source !== "mock";
}

const fmtPrice = (p: number) => p.toLocaleString("en-US", { maximumFractionDigits: p >= 100 ? 2 : p >= 1 ? 4 : 6, minimumFractionDigits: p >= 100 ? 2 : 0 });
const fmtTime = (t: number) => new Date(t * 1000).toISOString().slice(11, 16) + " UTC";

function renderQuote() {
  const el = $("price");
  el.textContent = lastPrice == null ? "\u2013" : fmtPrice(lastPrice);
  const ch = $("change");
  if (lastPrice != null && dayOpen) {
    const pct = ((lastPrice - dayOpen) / dayOpen) * 100;
    ch.textContent = `${pct >= 0 ? "+" : "\u2212"}${Math.abs(pct).toFixed(2)}% 24h`;
    ch.className = pct >= 0 ? "up" : "down";
  } else ch.textContent = "";
}

const num = (v: number) => v.toLocaleString("en-US");
const set = (id: string, v: string | number, bad = false) => {
  const el = $(id);
  const text = String(v);
  if (el.textContent !== text) el.textContent = text;
  el.classList.toggle("bad", bad);
};

/** WebSocket close codes worth naming on the status line instead of only in the event log. */
const CLOSE_REASONS: Record<number, string> = { 1006: "dropped by a proxy or the network", 1011: "server error", 1012: "server restarting", 4000: "silent socket", 4001: "closed on purpose" };

function connLabel() {
  const st = feed.state;
  if (feed.streaming) return `over SSE · WS ${feed.lastCode ?? "down"}, retrying`;
  return st === "waiting" ? `retry #${feed.attempt}${feed.lastCode ? ` · WS ${feed.lastCode}` : ""}` : st;
}

/** Tooltip for the status pill: why the socket is down and what the page does about it. */
function connTitle() {
  const code = feed.lastCode;
  if (feed.state === "open" || code == null) return "";
  const why = CLOSE_REASONS[code] ?? "closed";
  return feed.streaming
    ? `WebSocket ${code}: ${why}. Live ticks now arrive over Server-Sent Events (/api/stream); the socket keeps retrying. Break the feed needs the socket.`
    : `WebSocket ${code}: ${why}. Retrying with backoff; after two failures the page switches to Server-Sent Events.`;
}

/** The footnote under the chart: one line, rebuilt only when its text changes. */
let footText = "";
function renderFoot(parts: [text: string, bad?: boolean][]) {
  const text = parts.map(([t]) => t).join(" \u00b7 ");
  const key = text + parts.map(([, bad]) => (bad ? 1 : 0)).join("");
  if (key === footText) return;
  footText = key;
  const el = $("integrity");
  el.replaceChildren();
  parts.forEach(([t, bad], i) => {
    if (i) el.append(" \u00b7 ");
    const span = document.createElement(bad ? "span" : i < 2 ? "b" : "span");
    if (bad) span.className = "bad";
    span.textContent = t;
    el.append(span);
  });
}

function renderConn() {
  renderHealth();
}

function renderHealth() {
  const now = Date.now();
  while (tickTimes.length && tickTimes[0] < now - 60_000) tickTimes.shift();
  const st = feed.streaming ? "open" : feed.state;
  const age = lastTickAt ? (now - lastTickAt) / 1000 : null;
  const quiet = age != null && age > 5;
  const s = chart.stats();
  const open = s.gapsDetected - s.gapsFilled;
  document.body.classList.toggle("stale", st !== "open" || !lastTickAt || quiet);
  set("source", st !== "open" ? connLabel() : quiet ? "Paused" : !lastTickAt ? "Waiting for tick" :
    (feedSource === "twelvedata" ? "Twelve Data" : "Connected") + (feed.streaming ? " · SSE" : ""));
  $("source").title = connTitle();

  const parts: [string, boolean?][] = [
    [`Feed ${connLabel()}`, st !== "open"],
    [feed.streaming ? "RTT n/a over SSE" : feed.rttMs == null ? "Waiting for RTT" : `${Math.round(feed.rttMs)} ms RTT`],
    [`${num(s.applied)} applied`],
    [`${num(s.duplicates)} duplicates`],
    [`${num(s.late)} late`],
    [`${num(s.revised)} revised`],
    [`${num(open)} gaps open · ${num(s.gapsFilled)} filled`, open > 0],
  ];
  if (s.invalid) parts.push([`invalid ${num(s.invalid)}`, true]);
  if (quiet) parts.push([`no tick for ${Math.round(age!)} s`, true]);
  renderFoot(parts);

  set("h-delay", tickDelayMs == null ? "n/a" : `${num(Math.max(0, Math.round(tickDelayMs)))} ms`);
  set("h-rate", tickTimes.length);
  set("h-age", age == null ? "n/a" : `${age.toFixed(1)} s ago`, quiet);
  set("h-reconnects", feed.reconnects);
  set("h-backfill", num(backfilledBars));
  set("s-applied", num(s.applied));
  set("s-duplicates", num(s.duplicates));
  set("s-late", num(s.late));
  set("s-revised", num(s.revised));
  set("s-invalid", num(s.invalid), s.invalid > 0);
  set("s-gaps", `${s.gapsDetected} / ${s.gapsFilled}`);
  set("s-open", open, open > 0);
}

const logEl = $("log");
function log(msg: string, cls?: "ok" | "warn") {
  const line = document.createElement("div");
  if (cls) line.className = cls;
  line.textContent = `${new Date().toISOString().slice(11, 19)} ${msg}`;
  logEl.prepend(line);
  while (logEl.childElementCount > 60) logEl.lastElementChild!.remove();
}

function syncUrl() {
  const p = new URLSearchParams(location.search);
  p.set("symbol", symbol);
  const sec = chart.getTimeframe();
  p.set("tf", TIMEFRAMES.find(([, s]) => s === sec)?.[0] ?? String(sec));
  const on = (Object.keys(chaos) as (keyof typeof chaos)[]).filter((k) => chaos[k] > 0);
  if (on.length) p.set("chaos", on.map((k) => `${k}:${chaos[k]}`).join(","));
  else p.delete("chaos");
  history.replaceState(null, "", `?${p.toString().replace(/%2F/g, "/").replace(/%3A/g, ":").replace(/%2C/g, ",")}`);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- start

async function start() {
  // Restore chaos from the URL (?chaos=1 or ?chaos=dup:0.2,reorder:0.2) so a demo link reproduces it.
  const q = params.get("chaos");
  if (q) {
    if (q === "1") Object.assign(chaos, CHAOS_ON);
    else for (const part of q.split(",")) {
      const [k, v] = part.split(":");
      if (Object.hasOwn(chaos, k)) chaos[k as keyof typeof chaos] = Number(v) || 0;
    }
  }
  // ?tf=1h or ?tf=3600: the label reads better in a shared link, seconds keep old links working.
  const tfParam = params.get("tf") ?? "";
  const tf = TIMEFRAMES.find(([label]) => label === tfParam.toLowerCase())?.[1] ?? Number(tfParam);
  if (TIMEFRAMES.some(([, s]) => s === tf)) chart.setTimeframe(tf);
  renderTimeframes();
  renderTheme();
  if (!document.body.classList.contains("embed")) {
    installInspector(chart, fmtPrice);
    installTiles(chart, fmtPrice);
    installPeriodChanges(chart, tfBox);
    installReplay(() => CHART_THEMES[theme]);
  }
  if (q) ($("break") as HTMLDetailsElement).open = true;
  feed.connect();
  if (q) applyChaos();
  setInterval(renderHealth, 500);

  try {
    const { symbols } = await (await fetch("/api/symbols")).json();
    for (const s of symbols as { symbol: string }[]) symSelect.add(new Option(s.symbol, s.symbol));
  } catch {
    for (const s of ["BTC/USD", "ETH/USD", "SOL/USD"]) symSelect.add(new Option(s, s));
  }
  if (![...symSelect.options].some((o) => o.value === symbol)) symbol = symSelect.options[0]?.value ?? "BTC/USD";
  symSelect.value = symbol;
  await loadSymbol(symbol);
}
void start();
