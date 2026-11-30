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

export function isBridgeInfrastructureStatus(status: number): boolean {
  return status >= 500 && status <= 599;
}
