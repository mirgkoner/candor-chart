// The relay's reconciliation rules: what reconciledThrough means, what a reconcile asks Twelve
// Data for, and that simulated bars from a fallback never survive as if they were real.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { BarStore, MINUTE, type Bar } from "../server/store.js";
import { History } from "../server/history.js";
import { UpstreamError } from "../server/feed.js";

const SYM = "BTC/USD";
const T0 = 1_800_000_000 - (1_800_000_000 % MINUTE); // a minute boundary
const bar = (time: number, px: number): Bar => ({ time, open: px, high: px, low: px, close: px, volume: 1 });

/** A History over a fake Twelve Data whose clock starts 30 s into the minute T0. */
function setup(t: TestContext) {
  t.mock.timers.enable({ apis: ["Date"], now: (T0 + 30) * 1000 });
  const up = { bars: [] as Bar[], fail: 0, calls: [] as { start?: number; end?: number; outputsize: number }[] };
  const store = new BarStore();
  const history = new History(store, "key", () => {}, async (_key, q) => {
    up.calls.push(q);
    if (up.fail) throw new UpstreamError("refused", up.fail);
    return up.bars.filter((b) => (q.start == null || b.time >= q.start) && (q.end == null || b.time <= q.end)).slice(-q.outputsize);
  });
  const at = (sec: number) => t.mock.timers.setTime(sec * 1000);
  return { up, store, history, at };
}

test("seeding reconciles up to the last closed bar, never the forming one", async (t) => {
  const { up, history } = setup(t);
  up.bars = [bar(T0 - 120, 10), bar(T0 - 60, 11), bar(T0, 12)];
  await history.reconcile(SYM);
  assert.equal(history.reconciledThrough(SYM), T0 - 60);
});

test("a bar that closed a moment ago is not trusted yet", async (t) => {
  const { up, history, at } = setup(t);
  up.bars = [bar(T0 - 60, 11), bar(T0, 12)];
  at(T0 + 62);
  await history.reconcile(SYM);
  assert.equal(history.reconciledThrough(SYM), T0 - 60);
});

test("reconcile asks from reconciledThrough and overwrites stream-built bars, filling gaps", async (t) => {
  const { up, store, history, at } = setup(t);
  up.bars = [bar(T0 - 60, 11), bar(T0, 12)];
  await history.reconcile(SYM);

  // The stream builds T0 and T0+180 slightly off and misses two minutes (upstream socket down).
  store.applyTick(SYM, T0 + 40, 12.5);
  store.applyTick(SYM, T0 + 190, 15.5);
  at(T0 + 250);
  up.bars = [bar(T0 - 60, 11), bar(T0, 12), bar(T0 + 60, 13), bar(T0 + 120, 14), bar(T0 + 180, 15), bar(T0 + 240, 16)];
  await history.reconcile(SYM);

  assert.equal(up.calls.at(-1)!.start, T0 - 60);
  assert.equal(history.reconciledThrough(SYM), T0 + 180);
  assert.deepEqual(store.range(SYM, T0, T0 + 180).map((b) => b.close), [12, 13, 14, 15]);
});

test("a symbol with real history keeps it through a fallback; simulated bars are dropped on recovery", async (t) => {
  const { up, store, history, at } = setup(t);
  up.bars = [bar(T0 - 60, 11), bar(T0, 12)];
  await history.reconcile(SYM);

  history.upstreamDown = true;
  history.seedSimulated(SYM);
  assert.equal(store.size(SYM), 2, "no simulated history is glued to real history");
  store.applyTick(SYM, T0 + 70, 99);
  store.applyTick(SYM, T0 + 130, 98);
  at(T0 + 200);
  assert.equal(history.reconciledThrough(SYM), T0 - 60, "does not advance over simulated bars");
  const calls = up.calls.length;
  assert.equal((await history.get({ symbol: SYM, interval: "1min", outputsize: 10 })).more, false);
  assert.equal(up.calls.length, calls, "no upstream calls while Twelve Data is down");

  history.upstreamDown = false;
  history.dropSimulated(SYM);
  assert.deepEqual(store.bars(SYM).map((b) => b.time), [T0 - 60]);
  up.bars = [bar(T0 - 60, 11), bar(T0, 12), bar(T0 + 60, 13), bar(T0 + 120, 14)];
  await history.reconcile(SYM);
  assert.deepEqual(store.bars(SYM).map((b) => b.close), [11, 12, 13, 14]);
  assert.equal(history.reconciledThrough(SYM), T0 + 120);
});

test("a symbol Twelve Data never served is simulated end to end, then reseeded for real", async (t) => {
  const { up, store, history } = setup(t);
  up.fail = 401;
  await assert.rejects(history.reconcile(SYM), UpstreamError);

  history.upstreamDown = true;
  history.seedSimulated(SYM);
  assert.equal(store.size(SYM), 5000);
  assert.equal(history.reconciledThrough(SYM), null, "nothing simulated is ever confirmed");
  const page = await history.get({ symbol: SYM, interval: "5min", outputsize: 3 });
  assert.equal(page.bars.length, 3);

  up.fail = 0;
  up.bars = [bar(T0 - 60, 11), bar(T0, 12)];
  history.upstreamDown = false;
  history.dropSimulated(SYM);
  assert.equal(store.size(SYM), 0);
  await history.reconcile(SYM);
  assert.deepEqual(store.bars(SYM).map((b) => b.close), [11, 12]);
  assert.equal(history.reconciledThrough(SYM), T0 - 60);
});

test("mock mode: every closed bar counts as reconciled", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: (T0 + 30) * 1000 });
  const history = new History(new BarStore(), null, () => {});
  await history.ensureSeeded(SYM);
  history.store.applyTick(SYM, T0 + 30, 100);
  assert.equal(history.reconciledThrough(SYM), T0 - 60);
});

test("an exhausted upstream still allows paging through older bars already in memory", async (t) => {
  const { up, history } = setup(t);
  up.bars = [bar(T0 - 120, 10), bar(T0 - 60, 11), bar(T0, 12)];
  await history.reconcile(SYM);
  const query = { symbol: SYM, interval: "1min", outputsize: 4 };
  assert.equal((await history.get(query)).more, false);
  assert.equal((await history.get({ ...query, outputsize: 2 })).more, true);
  assert.equal((await history.get({ ...query, end: T0 - 120 })).more, false);
});
