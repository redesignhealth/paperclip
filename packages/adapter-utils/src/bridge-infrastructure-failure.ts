/**
 * Host-side signal for a Paperclip callback that failed for infrastructure
 * reasons (timeout, transport error, 5xx) while the sandbox callback bridge
 * forwarded it to the Paperclip server.
 *
 * The bridge runs inside the server process but has no database handle, and it
 * is started by many adapters. A listener keyed by run id lets the heartbeat
 * subscribe once around `adapter.execute` without threading a callback through
 * every adapter. Listeners must not throw; failures are swallowed so reporting
 * can never change the outcome of a bridge request.
 */
export type BridgeInfrastructureFailure = {
  kind: "timeout" | "transport_error" | "http_5xx";
  status: number | null;
  method: string;
  path: string;
  message: string;
};

type Listener = (failure: BridgeInfrastructureFailure) => void;

const listenersByRunId = new Map<string, Set<Listener>>();

export function subscribeBridgeInfrastructureFailures(runId: string, listener: Listener): () => void {
  let listeners = listenersByRunId.get(runId);
  if (!listeners) {
    listeners = new Set();
    listenersByRunId.set(runId, listeners);
  }
  listeners.add(listener);
  return () => {
    const current = listenersByRunId.get(runId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listenersByRunId.delete(runId);
  };
}

export function reportBridgeInfrastructureFailure(runId: string, failure: BridgeInfrastructureFailure): void {
  const listeners = listenersByRunId.get(runId);
  if (!listeners) return;
  for (const listener of [...listeners]) {
    try {
      listener(failure);
    } catch {
      // Reporting is best effort.
    }
  }
}

/**
 * Abort reason the file bridge worker uses when it aborts a handler because a
 * Paperclip-side deadline elapsed (the route deadline, the sequential request
 * timeout, or the watchdog). The handler's caller signal is the worker's own
 * controller, so without a distinct reason a timeout looks exactly like a
 * caller cancellation. Only this reason marks the abort as infrastructure.
 */
export class BridgeDeadlineAbortError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BridgeDeadlineAbortError";
  }
}

/**
 * True when the caller signal aborted for a reason other than a bridge
 * deadline: a closed HTTP/2 stream, or any other cancellation the Paperclip
 * server did not cause by being slow. Such an abort is not an infrastructure
 * failure.
 */
export function isBridgeCallerAbort(callerSignal: AbortSignal | undefined): boolean {
  return callerSignal?.aborted === true && !(callerSignal.reason instanceof BridgeDeadlineAbortError);
}

/**
 * Classify an error thrown by the host-side forward. Returns null when it must
 * not be recorded: the caller cancelled (closed stream, run cancellation), the
 * bridge process hit its own capacity ceiling (not the API being overloaded),
 * or an AbortError with no deadline abort (ambiguous). A bridge deadline abort
 * and the forward's own timeout both count as `timeout`.
 */
export function classifyBridgeForwardError(
  error: unknown,
  callerSignal: AbortSignal | undefined,
  isCapacityError: (error: unknown) => boolean,
): "timeout" | "transport_error" | null {
  if (isBridgeCallerAbort(callerSignal) || isCapacityError(error)) return null;
  if (callerSignal?.aborted || error instanceof BridgeDeadlineAbortError) return "timeout";
  const name = error instanceof Error ? error.name : "";
  if (name === "AbortError") return null;
  return name === "TimeoutError" ? "timeout" : "transport_error";
}

export function isBridgeInfrastructureStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}
