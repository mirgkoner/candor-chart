// Browser client for the server's /ws protocol. Knows nothing about the chart library:
// it hands out ticks and connection events, and the host decides what to do with them.
//
// Reconnects with exponential backoff and full jitter, resubscribes and re-sends chaos settings
// after every reconnect, pings for latency, and detects half-open sockets with a watchdog.

export type FeedState = "idle" | "connecting" | "open" | "waiting" | "closed";

export interface FeedTick {
  symbol: string;
  seq: number;
  /** Server arrival time, UTC seconds with decimals. */
  time: number;
  price: number;
  volume?: number;
}

export interface ChaosSettings {
  dup?: number;
  reorder?: number;
  drop?: number;
  disconnectEvery?: number;
  /** One-shot blackout in seconds. Not re-sent after a reconnect. */
  blackout?: number;
}

export interface FeedEvents {
  tick: FeedTick;
  /** A connection is up and subscriptions were re-sent. `reconnect` is false only the first time. */
  open: { reconnect: boolean; downtimeMs: number };
  state: { state: FeedState; attempt: number; retryInMs?: number; code?: number };
  pong: { rttMs: number; clockOffsetMs: number; server: Record<string, unknown> };
  hello: Record<string, unknown>;
  /** A symbol switched between real and simulated prices while we were subscribed. */
  source: { symbol: string; source: string };
  error: { message: string };
}

export interface FeedClientOptions {
  /** ws:// or wss:// URL of the /ws endpoint. Defaults to the page's own host. */
  url?: string;
  baseDelayMs?: number;
  maxDelayMs?: number;
  pingEveryMs?: number;
  /** Reconnect if nothing arrives for this long while open (half-open socket). */
  silenceMs?: number;
}

type Handler<T> = (payload: T) => void;

export class FeedClient {
  readonly url: string;
  state: FeedState = "idle";
  attempt = 0;
  reconnects = 0;
  rttMs: number | null = null;
  /** serverClock - localClock, estimated from ping/pong (NTP style, half RTT). */
  clockOffsetMs = 0;
  ticksReceived = 0;
  /** "sse" after the socket failed twice in a row: ticks come from /api/stream until /ws opens again. */
  transport: "ws" | "sse" = "ws";
  /** Close code of the last failed socket, for the status line. */
  lastCode: number | null = null;

  private ws: WebSocket | null = null;
  private subs = new Set<string>();
  private chaos: ChaosSettings = {};
  private handlers = new Map<keyof FeedEvents, Set<Handler<any>>>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private pingTimer: ReturnType<typeof setInterval> | undefined;
  private stableTimer: ReturnType<typeof setTimeout> | undefined;
  private lastMessageAt = 0;
  private downSince = 0;
  private everOpened = false;
  private opts: Required<Omit<FeedClientOptions, "url">>;
  private sources = new Map<string, EventSource>();
  private onOnline = () => this.state === "waiting" && this.reconnectNow();

  constructor(options: FeedClientOptions = {}) {
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    this.url = options.url ?? `${proto}//${location.host}/ws`;
    this.opts = { baseDelayMs: 500, maxDelayMs: 15_000, pingEveryMs: 5000, silenceMs: 15_000, ...options };
  }

  on<K extends keyof FeedEvents>(event: K, cb: Handler<FeedEvents[K]>): () => void {
    let set = this.handlers.get(event);
    if (!set) this.handlers.set(event, (set = new Set()));
    set.add(cb);
    return () => set!.delete(cb);
  }

  connect() {
    if (this.state !== "idle" && this.state !== "closed") return;
    window.addEventListener("online", this.onOnline);
    this.open();
  }

  subscribe(symbol: string) {
    this.subs.add(symbol);
    this.send({ op: "sub", symbol });
    if (this.transport === "sse") this.openStream(symbol);
  }

  unsubscribe(symbol: string) {
    this.subs.delete(symbol);
    this.send({ op: "unsub", symbol });
    this.sources.get(symbol)?.close();
    this.sources.delete(symbol);
  }

  /** Merge chaos settings; they apply to this connection only and survive reconnects. */
  setChaos(c: ChaosSettings) {
    const { blackout, ...persistent } = c;
    this.chaos = { ...this.chaos, ...persistent };
    this.send({ op: "chaos", ...this.chaos, ...(blackout ? { blackout } : {}) });
  }

  /** Drop the socket as if the network failed; the normal reconnect path takes over. */
  simulateDrop() {
    this.abandon(4001, "simulated drop");
  }

  /** Skip the remaining backoff and try now. */
  reconnectNow() {
    if (this.state !== "waiting") return;
    clearTimeout(this.retryTimer);
    this.open();
  }

  close() {
    this.state = "closed";
    window.removeEventListener("online", this.onOnline);
    clearTimeout(this.retryTimer);
    clearTimeout(this.stableTimer);
    clearInterval(this.pingTimer);
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000, "client closed");
    this.stopStreams();
    this.emit("state", { state: "closed", attempt: this.attempt });
  }

  private open() {
    this.setState("connecting");
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.lastMessageAt = performance.now();
      this.stopStreams();
      for (const symbol of this.subs) this.send({ op: "sub", symbol });
      if (Object.keys(this.chaos).length) this.send({ op: "chaos", ...this.chaos });
      this.setState("open");
      const reconnect = this.everOpened;
      if (reconnect) this.reconnects++;
      this.everOpened = true;
      this.emit("open", { reconnect, downtimeMs: this.downSince ? Date.now() - this.downSince : 0 });
      this.downSince = 0;
      this.ping();
      this.pingTimer = setInterval(() => this.ping(), this.opts.pingEveryMs);
      // Only a connection that stays up resets the backoff; a flapping server keeps backing off.
      this.stableTimer = setTimeout(() => (this.attempt = 0), 5000);
    };
    ws.onmessage = (ev) => {
      if (this.ws !== ws) return;
      this.lastMessageAt = performance.now();
      let m: any;
      try {
        m = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (m.type === "tick") {
        this.ticksReceived++;
        this.emit("tick", m as FeedTick);
      } else if (m.type === "pong") {
        const now = performance.now();
        this.rttMs = now - m.t;
        // Server clock at the midpoint of the round trip vs our wall clock.
        this.clockOffsetMs = m.srv - (Date.now() - this.rttMs / 2);
        this.emit("pong", { rttMs: this.rttMs, clockOffsetMs: this.clockOffsetMs, server: m.chaos ?? {} });
      } else if (m.type === "hello") this.emit("hello", m);
      else if (m.type === "source") this.emit("source", { symbol: m.symbol, source: m.source });
      else if (m.type === "error") this.emit("error", { message: m.message });
    };
    ws.onclose = (ev) => this.down(ws, ev.code);
    ws.onerror = () => {}; // onclose follows and handles it
  }

  /** Connection lost (or abandoned): schedule the next attempt. */
  private down(ws: WebSocket, code: number) {
    if (this.ws !== ws) return;
    this.ws = null;
    clearInterval(this.pingTimer);
    clearTimeout(this.stableTimer);
    if (this.state === "closed") return;
    if (!this.downSince) this.downSince = Date.now();
    // Full jitter: random delay in [0, min(max, base * 2^attempt)], so many clients don't stampede.
    const cap = Math.min(this.opts.maxDelayMs, this.opts.baseDelayMs * 2 ** this.attempt);
    const delay = Math.max(150, Math.random() * cap);
    this.attempt++;
    this.lastCode = code;
    // Two failures in a row: some proxies refuse WebSocket upgrades. Read the same ticks over plain
    // HTTP meanwhile and keep retrying the socket in the background. Chaos needs the socket.
    if (this.attempt >= 2 && this.transport === "ws" && code !== 4001) {
      this.transport = "sse";
      for (const symbol of this.subs) this.openStream(symbol);
    }
    this.state = "waiting";
    this.emit("state", { state: "waiting", attempt: this.attempt, retryInMs: delay, code });
    this.retryTimer = setTimeout(() => this.open(), delay);
  }

  /** Abandon the current socket now, without waiting for a close handshake that may never come. */
  private abandon(code: number, reason: string) {
    const ws = this.ws;
    if (!ws) return;
    try {
      ws.close(code, reason);
    } catch {
      /* already closing */
    }
    this.down(ws, code);
  }

  private openStream(symbol: string) {
    if (this.sources.has(symbol) || typeof EventSource === "undefined") return;
    const es = new EventSource(`${location.origin}/api/stream?symbol=${encodeURIComponent(symbol)}`);
    this.sources.set(symbol, es);
    es.onopen = () => {
      if (this.downSince) this.emit("open", { reconnect: true, downtimeMs: Date.now() - this.downSince });
      this.downSince = 0;
      this.emit("state", { state: this.state, attempt: this.attempt, code: this.lastCode ?? undefined });
    };
    es.onmessage = (ev) => {
      try {
        const m = JSON.parse(ev.data);
        if (m.type !== "tick") return;
        this.ticksReceived++;
        this.emit("tick", m as FeedTick);
      } catch {
        /* keep-alive or partial */
      }
    };
    es.addEventListener("source", (ev) => {
      try {
        const m = JSON.parse((ev as MessageEvent).data);
        this.emit("source", { symbol: m.symbol, source: m.source });
      } catch {
        /* ignore */
      }
    });
  }

  private stopStreams() {
    for (const es of this.sources.values()) es.close();
    this.sources.clear();
    if (this.transport === "sse") {
      this.transport = "ws";
      this.emit("state", { state: this.state, attempt: this.attempt });
    }
  }

  /** SSE is carrying ticks while the socket is down. */
  get streaming() {
    return this.transport === "sse" && [...this.sources.values()].some((es) => es.readyState === EventSource.OPEN);
  }

  private ping() {
    if (performance.now() - this.lastMessageAt > this.opts.silenceMs) {
      // No pong, no ticks: the socket is probably half-open. Force the reconnect path.
      this.abandon(4000, "silent");
      return;
    }
    this.send({ op: "ping", t: performance.now() });
  }

  private send(m: unknown) {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private setState(state: FeedState) {
    this.state = state;
    this.emit("state", { state, attempt: this.attempt });
  }

  private emit<K extends keyof FeedEvents>(event: K, payload: FeedEvents[K]) {
    for (const cb of this.handlers.get(event) ?? []) cb(payload);
  }
}
