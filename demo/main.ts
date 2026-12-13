// Demo page: wires the chart library to the live feed. All network code lives in feed-client.ts;
// this file only decides what to do with ticks and connection events (buffer, backfill, page left).
import { createChart, type Bar, type Gap, type ThemeName, type UpdateResult } from "../src/index.js";
import { FeedClient, type ChaosSettings, type FeedTick } from "./feed-client.js";

const BASE = 60;
const TIMEFRAMES: [string, number][] = [["1m", 60], ["5m", 300], ["15m", 900], ["1h", 3600], ["4h", 14400], ["1D", 86400]];
const CHAOS_ON: Required<Omit<ChaosSettings, "blackout">> = { dup: 0.2, reorder: 0.2, drop: 0.1, disconnectEvery: 20 };

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const params = new URLSearchParams(location.search);
if (params.get("embed") === "1") document.body.classList.add("embed");

// ---------------------------------------------------------------- chart

// The inline script in index.html already resolved ?theme= or the system preference.
let theme: ThemeName = document.documentElement.dataset.theme === "ink" ? "ink" : "paper";
const chart = createChart($("chart"), { interval: BASE, timeframes: TIMEFRAMES.map(([, s]) => s), theme });

// ---------------------------------------------------------------- state

let symbol = params.get("symbol") ?? "BTC/USD";
/** Bumped on every symbol switch so late responses for the old symbol are ignored. */
let generation = 0;
/** While history is loading, ticks wait here so none are lost and none land before setHistory. */
let buffer: FeedTick[] | null = [];
/** Newest bar time we know about (history or ticks), for the reconnect backfill. */
let lastBarTime = 0;
let olderLoading = false;
let olderExhausted = false;
const gapRequests = new Set<string>();
let backfilledBars = 0;
let lastPrice: number | null = null;
let dayOpen: number | null = null;
const tickTimes: number[] = [];
let lastTickAt = 0;
let tickDelayMs: number | null = null;
let feedSource = "";

// ---------------------------------------------------------------- history over REST

async function fetchHistory(q: Record<string, string | number | undefined>): Promise<{ bars: Bar[]; more: boolean; source?: string }> {
  const p = new URLSearchParams({ symbol, interval: "1min" });
  for (const [k, v] of Object.entries(q)) if (v != null) p.set(k, String(v));
  const res = await fetch(`/api/history?${p}`);
  if (!res.ok) throw new Error(`history ${res.status}: ${(await res.json().catch(() => ({}))).error ?? res.statusText}`);
  return res.json();
}

async function loadSymbol(next: string) {
  if (symbol !== next) feed.unsubscribe(symbol);
  symbol = next;
  const gen = ++generation;
  buffer = [];
  lastBarTime = 0;
  olderExhausted = false;
  gapRequests.clear();
  lastPrice = dayOpen = null;
  renderQuote();
  $("overlay").hidden = false;
  $("overlay").textContent = "Loading history";
  feed.subscribe(symbol); // subscribe first: ticks that arrive meanwhile are buffered
  syncUrl();
  for (let attempt = 0; ; attempt++) {
    try {
      const h = await fetchHistory({ outputsize: 5000 });
      if (gen !== generation) return;
      feedSource = h.source ?? feedSource;
      chart.setHistory(h.bars);
      noteBars(h.bars);
      olderExhausted = !h.more;
      dayOpen = h.bars.find((b) => b.time >= Date.now() / 1000 - 86400)?.open ?? null;
      lastPrice = h.bars.at(-1)?.close ?? null;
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
    const n = chart.mergeHistory(h.bars);
    noteBars(h.bars);
    backfilledBars += h.bars.length;
    log(`${reason}: backfilled ${h.bars.length} bars (${n} new or changed)`, "ok");
  } catch (e) {
    log(`backfill failed: ${(e as Error).message}`, "warn");
  } finally {
    if (gen === generation) flushBuffer();
  }
}

async function fillGap(g: Gap) {
  const key = `${symbol}:${g.from}`;
  if (gapRequests.has(key)) return; // asked once already; history may truly have no bars there
  gapRequests.add(key);
  const gen = generation;
  log(`gap: ${g.bars} missing bar(s) from ${fmtTime(g.from)}`, "warn");
  try {
    const h = await fetchHistory({ start_date: g.from - BASE, end_date: g.to + BASE, outputsize: Math.min(5000, g.bars + 2) });
    if (gen !== generation) return;
    chart.mergeHistory(h.bars);
    backfilledBars += h.bars.length;
    const left = chart.gaps().filter((x) => x.from <= g.to && x.to >= g.from).length;
    log(left ? `gap at ${fmtTime(g.from)}: no bars upstream either (market had no trades)` : `gap at ${fmtTime(g.from)} filled from history`, left ? "warn" : "ok");
  } catch (e) {
    gapRequests.delete(key);
    log(`gap fill failed: ${(e as Error).message}`, "warn");
  }
}

async function loadOlder(before: number) {
  if (olderLoading || olderExhausted) return;
  olderLoading = true;
  const gen = generation;
  try {
    const h = await fetchHistory({ end_date: before - 1, outputsize: 5000 });
    if (gen !== generation) return;
    const n = chart.mergeHistory(h.bars);
    if (!h.more || n === 0) olderExhausted = true;
    log(`loaded ${h.bars.length} older bars${olderExhausted ? " (start of history)" : ""}`, "ok");
  } catch (e) {
    log(`older history failed: ${(e as Error).message}`, "warn");
  } finally {
    olderLoading = false;
  }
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
  const r: UpdateResult = chart.pushTick({ time: t.time, price: t.price, volume: t.volume, seq: t.seq });
  if (r.kind === "rejected") {
    log(`seq ${t.seq} rejected: ${r.reason}`, r.reason === "duplicate" ? undefined : "warn");
    return;
  }
  const bt = Math.floor(t.time / BASE) * BASE;
  if (bt > lastBarTime) lastBarTime = bt;
  const prev = lastPrice;
  lastPrice = t.price;
  renderQuote(prev);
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
  if (buffer) buffer.push(t);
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
  if (state === "waiting") log(`socket closed (${code}), retry #${attempt} in ${((retryInMs ?? 0) / 1000).toFixed(1)} s`, "warn");
  renderConn();
});
feed.on("hello", (m) => (feedSource = String(m.feed)));
// Server chaos counters are per connection; keep a running total across reconnects.
const chaosTotal = { dropped: 0, duplicated: 0, reordered: 0 };
let chaosConn = { dropped: 0, duplicated: 0, reordered: 0 };
feed.on("pong", ({ server }) => {
  chaosConn = { dropped: Number(server.dropped) || 0, duplicated: Number(server.duplicated) || 0, reordered: Number(server.reordered) || 0 };
  for (const k of Object.keys(chaosTotal) as (keyof typeof chaosTotal)[]) set(`c-${k}`, num(chaosTotal[k] + chaosConn[k]));
});
feed.on("error", ({ message }) => log(`server: ${message}`, "warn"));

chart.on("gap", (g) => void fillGap(g));
chart.on("needHistory", ({ before }) => void loadOlder(before));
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
  b.className = "t";
  b.dataset.tf = String(sec);
  b.addEventListener("click", () => chart.setTimeframe(sec));
  tfBox.append(b);
}
function renderTimeframes(sec = chart.getTimeframe()) {
  for (const b of tfBox.querySelectorAll<HTMLButtonElement>("button")) b.setAttribute("aria-pressed", String(Number(b.dataset.tf) === sec));
}

$("fit").addEventListener("click", () => chart.fitContent());
$("live").addEventListener("click", () => chart.scrollToLive());

// paper / ink: CSS variables for the page, setTheme for the chart, and the choice goes in the URL.
const themeButtons = [...document.querySelectorAll<HTMLButtonElement>("[data-theme-set]")];
function renderTheme() {
  document.documentElement.dataset.theme = theme;
  for (const b of themeButtons) b.setAttribute("aria-pressed", String(b.dataset.themeSet === theme));
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", theme === "ink" ? "#14130f" : "#f6f3ea");
  // Carry an explicit choice to the other demo pages.
  const explicit = new URLSearchParams(location.search).get("theme");
  for (const a of document.querySelectorAll<HTMLAnchorElement>(".links a[href$='.html']")) {
    a.href = a.pathname + (explicit ? `?theme=${explicit}` : "");
  }
}
for (const b of themeButtons) {
  b.addEventListener("click", () => {
    theme = b.dataset.themeSet === "ink" ? "ink" : "paper";
    chart.setTheme(theme);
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
  $("chaos-all").textContent = all ? "All four off" : "All four on";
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

const fmtPrice = (p: number) => p.toLocaleString("en-US", { maximumFractionDigits: p >= 100 ? 2 : p >= 1 ? 4 : 6, minimumFractionDigits: p >= 100 ? 2 : 0 });
const fmtTime = (t: number) => new Date(t * 1000).toISOString().slice(11, 16) + " UTC";

function renderQuote(prev?: number | null) {
  const el = $("price");
  el.textContent = lastPrice == null ? "\u2013" : fmtPrice(lastPrice);
  void prev;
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

function connLabel() {
  const st = feed.state;
  return st === "waiting" ? `retry #${feed.attempt}` : st;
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
  const st = feed.state;
  const age = lastTickAt ? (now - lastTickAt) / 1000 : null;
  const quiet = age != null && age > 10;
  const s = chart.stats();
  const open = chart.gaps().length;
  document.body.classList.toggle("stale", st !== "open" || quiet);

  const parts: [string, boolean?][] = [
    [`feed ${feedSource || "connecting"}`],
    [connLabel(), st !== "open"],
    [`rtt ${feed.rttMs == null ? "pending" : `${Math.round(feed.rttMs)} ms`}`],
    [`applied ${num(s.applied)}`],
    [`duplicates dropped ${num(s.duplicates)}`],
    [`late ${num(s.late)}`],
    [`revised ${num(s.revised)}`],
    [`gaps ${num(s.gapsDetected)} detected, ${num(s.gapsFilled)} filled`, open > 0],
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
  p.set("tf", String(chart.getTimeframe()));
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
      if (k in chaos) chaos[k as keyof typeof chaos] = Number(v) || 0;
    }
  }
  const tf = Number(params.get("tf"));
  if (TIMEFRAMES.some(([, s]) => s === tf)) chart.setTimeframe(tf);
  renderTimeframes();
  renderTheme();
  // On a wide screen the notes column has room: show both sections from the start.
  const wide = matchMedia("(min-width: 1101px)");
  const openNotes = () => {
    if (wide.matches && !document.body.classList.contains("embed")) for (const d of document.querySelectorAll("details")) d.open = true;
  };
  openNotes();
  wide.addEventListener("change", openNotes);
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
