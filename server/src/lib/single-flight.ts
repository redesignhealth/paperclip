export type SingleFlightResult<T> =
  | { ran: true; value: T }
  | {
      ran: false;
      /** How long the run that blocked this call has been in flight. */
      inFlightMs: number;
      /** Calls skipped in a row since the blocking run started, including this one. */
      consecutiveSkips: number;
    };

export interface SingleFlight {
  readonly inFlight: boolean;
  run<T>(work: () => Promise<T>): Promise<SingleFlightResult<T>>;
}

export interface SingleFlightOptions {
  /**
   * Longest a run may stay in flight before a new call takes over. A run whose
   * promise never settles would otherwise block the guard for the life of the
   * process. Unset means never take over.
   */
  maxRunMs?: number;
  /** Called when a call takes over from a run that exceeded `maxRunMs`. A throw is reported to `onCallbackError` and ignored. */
  onTakeover?: (info: { inFlightMs: number }) => void;
  /** Receives errors thrown by `onTakeover`; they never affect the guard. */
  onCallbackError?: (error: unknown) => void;
  now?: () => number;
}

/**
 * Run `work` only if the previous run of this guard has settled. A timer that
 * fires faster than its work finishes would otherwise stack copies of the same
 * sweep, each repeating (and slowing) the same database scans.
 *
 * Returns `{ ran: false, ... }` immediately when a run is still in flight, so
 * the caller can skip the tick. The guard always releases, including on
 * rejection or a synchronous throw from `work`.
 *
 * With `maxRunMs`, a run still in flight past that limit is abandoned, not
 * cancelled: its promise keeps running, but it no longer holds the guard and
 * its eventual settlement cannot release a newer run.
 */
export function createSingleFlight(options: SingleFlightOptions = {}): SingleFlight {
  const now = options.now ?? Date.now;
  let current: { startedAt: number } | null = null;
  let consecutiveSkips = 0;
  return {
    get inFlight() {
      return current !== null;
    },
    async run<T>(work: () => Promise<T>): Promise<SingleFlightResult<T>> {
      if (current) {
        const inFlightMs = now() - current.startedAt;
        if (options.maxRunMs === undefined || inFlightMs <= options.maxRunMs) {
          consecutiveSkips += 1;
          return { ran: false, inFlightMs, consecutiveSkips };
        }
        // A throwing callback must not leave the stuck run holding the guard.
        try {
          options.onTakeover?.({ inFlightMs });
        } catch (error) {
          try { options.onCallbackError?.(error); } catch { /* nothing left to do */ }
        }
      }
      const mine = { startedAt: now() };
      current = mine;
      consecutiveSkips = 0;
      try {
        return { ran: true, value: await work() };
      } finally {
        if (current === mine) current = null;
      }
    },
  };
}
