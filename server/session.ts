// One browser connection on /ws: its subscriptions and its private chaos settings.
// Chaos only ever affects this socket, so a demo can break one tab while another stays clean.
import type { WebSocket } from "ws";

export type Chaos = {
  /** Probability of sending a tick twice (the copy arrives 50-500 ms later). */
  dup: number;
  /** Probability of holding a tick back and sending it after the next one. */
  reorder: number;
  /** Probability of silently dropping a tick. */
  drop: number;
  /** Kill the socket after this many delivered ticks (0 = never). */
  disconnectEvery: number;
  /** One-shot: drop every tick for this many seconds, without closing (creates missing bars). */
  blackout: number;
};

export const NO_CHAOS: Chaos = { dup: 0, reorder: 0, drop: 0, disconnectEvery: 0, blackout: 0 };
export const CHAOS_PRESET: Chaos = { dup: 0.15, reorder: 0.15, drop: 0.05, disconnectEvery: 40, blackout: 0 };

const clamp01 = (v: unknown) => Math.min(1, Math.max(0, Number(v) || 0));

/** Accepts a partial object or a query string like "1", "dup:0.1,reorder:0.1,disconnectEvery:20". */
export function parseChaos(input: unknown, base: Chaos = NO_CHAOS): Chaos {
  let o: Record<string, unknown> = {};
  if (typeof input === "string") {
    if (["1", "on", "true", "preset"].includes(input)) return { ...CHAOS_PRESET };
    for (const part of input.split(",")) {
      const [k, v] = part.split(/[:=]/);
      if (k) o[k.trim()] = v;
    }
  } else if (input && typeof input === "object") o = input as Record<string, unknown>;
  const c = { ...base };
  if ("dup" in o) c.dup = clamp01(o.dup);
  if ("reorder" in o) c.reorder = clamp01(o.reorder);
  if ("drop" in o) c.drop = clamp01(o.drop);
  if ("disconnectEvery" in o) c.disconnectEvery = Math.max(0, Math.floor(Number(o.disconnectEvery) || 0));
  if ("blackout" in o) c.blackout = Math.min(600, Math.max(0, Number(o.blackout) || 0));
  return c;
}

export class Session {
  readonly subs = new Set<string>();
  chaos: Chaos = { ...NO_CHAOS };
  readonly counters = { sent: 0, dropped: 0, duplicated: 0, reordered: 0 };
  private held = new Map<string, { msg: string; timer: NodeJS.Timeout }>();
  private timers = new Set<NodeJS.Timeout>();
  private blackoutUntil = 0;
  private closed = false;

  constructor(private socket: WebSocket) {}

  setChaos(c: Chaos) {
    this.chaos = { ...c, blackout: 0 };
    if (c.blackout > 0) this.blackoutUntil = Date.now() + c.blackout * 1000;
  }

  chaosState() {
    return { ...this.chaos, blackoutLeft: Math.max(0, Math.ceil((this.blackoutUntil - Date.now()) / 1000)) };
  }

  send(msg: unknown) {
    if (!this.closed && this.socket.readyState === 1) this.socket.send(typeof msg === "string" ? msg : JSON.stringify(msg));
  }

  /** Deliver a tick through this client's chaos filter. */
  deliverTick(symbol: string, msg: string) {
    const c = this.chaos;
    if (Date.now() < this.blackoutUntil || Math.random() < c.drop) {
      this.counters.dropped++;
      return;
    }
    const held = this.held.get(symbol);
    if (held) {
      // Swap: the newer tick goes out first, the held one right after it.
      clearTimeout(held.timer);
      this.held.delete(symbol);
      this.emit(msg);
      this.emit(held.msg);
      return;
    }
    if (Math.random() < c.reorder) {
      this.counters.reordered++;
      // If no newer tick comes soon, release it anyway so nothing is lost by reordering alone.
      this.held.set(symbol, { msg, timer: setTimeout(() => this.held.delete(symbol) && this.emit(msg), 3000) });
      return;
    }
    this.emit(msg);
  }

  private emit(msg: string) {
    if (this.closed) return;
    this.send(msg);
    this.counters.sent++;
    if (Math.random() < this.chaos.dup) {
      this.counters.duplicated++;
      const t = setTimeout(() => {
        this.timers.delete(t);
        this.send(msg);
      }, 50 + Math.random() * 450);
      this.timers.add(t);
    }
    const n = this.chaos.disconnectEvery;
    if (n > 0 && this.counters.sent % n === 0) {
      // Abrupt drop (no close frame), like a network loss. The client sees code 1006.
      this.dispose();
      this.socket.terminate();
    }
  }

  dispose() {
    this.closed = true;
    for (const h of this.held.values()) clearTimeout(h.timer);
    this.held.clear();
    this.timers.forEach(clearTimeout);
    this.timers.clear();
  }
}
