/**
 * Run `work` only if the previous run of this guard has settled. A timer that
 * fires faster than its work finishes would otherwise stack copies of the same
 * sweep, each repeating (and slowing) the same database scans.
 *
 * Returns `{ ran: false }` immediately when a run is still in flight, so the
 * caller can skip the tick. The guard always releases, including on rejection.
 */
export function createSingleFlight() {
  let inFlight = false;
  return {
    get inFlight() {
      return inFlight;
    },
    async run<T>(work: () => Promise<T>): Promise<{ ran: true; value: T } | { ran: false }> {
      if (inFlight) return { ran: false };
      inFlight = true;
      try {
        return { ran: true, value: await work() };
      } finally {
        inFlight = false;
      }
    },
  };
}
