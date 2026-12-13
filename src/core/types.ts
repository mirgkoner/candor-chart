// Core data types. Plain data, no classes with hidden state: every field here
// maps 1:1 to a Dart class when porting to Flutter.

/** UTC seconds. For a bar, the open time of its interval (aligned to the interval). */
export type Time = number;

export interface Bar {
  time: Time;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
}

/**
 * A live price event. `time` is when the price happened (UTC seconds, may be fractional).
 * `seq` is an optional monotonically increasing id from the feed; when present it is the
 * strongest duplicate / ordering signal.
 */
export interface Tick {
  time: number;
  price: number;
  /** Volume traded since the previous tick (not cumulative). */
  volume?: number;
  seq?: number;
}

/** Why an update was not applied. Surfaced to the host so nothing is dropped silently. */
export type RejectReason = "duplicate" | "late" | "invalid";

export type UpdateResult =
  | { kind: "appended"; index: number; gapBars: number }
  | { kind: "updated"; index: number }
  /** A late or out-of-order tick merged into an older bar that is still provisional. */
  | { kind: "revised"; index: number }
  | { kind: "replaced"; index: number }
  | { kind: "inserted"; index: number }
  | { kind: "rejected"; reason: RejectReason; detail: string };

/** A missing stretch of bars inside the series: [from, to] are the first and last missing bar times. */
export interface Gap {
  from: Time;
  to: Time;
  bars: number;
}

export interface FeedStats {
  applied: number;
  duplicates: number;
  late: number;
  invalid: number;
  /** Late ticks merged into an older provisional bar. */
  revised: number;
  gapsDetected: number;
  gapsFilled: number;
}
