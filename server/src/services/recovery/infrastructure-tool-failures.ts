import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRunEvents } from "@paperclipai/db";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";

/**
 * A run's own calls back to Paperclip-served tools failed for infrastructure
 * reasons (timeout, transport error, 5xx), so the agent may have been unable to
 * save its disposition. Recorded as run events (append-only, no schema change);
 * the disposition repair decision reads them to avoid an immediate second turn
 * that would hit the same overloaded server.
 */
export const INFRASTRUCTURE_TOOL_FAILURE_EVENT_TYPE = "tool.infrastructure_failure";

/** Backoff before the repair turn when the source run hit infrastructure failures. */
export const INFRASTRUCTURE_FAILURE_REPAIR_DELAY_MS = 120_000;

export type InfrastructureToolFailureSource = "tool_gateway" | "callback_bridge";

export function isInfrastructureFailureStatus(status: number | null | undefined) {
  return typeof status === "number" && status >= 500 && status <= 599;
}

/** Best effort: a failure to record must never change the call it describes. */
export async function recordInfrastructureToolFailure(
  db: Db,
  input: {
    companyId: string;
    runId: string | null | undefined;
    agentId: string | null | undefined;
    source: InfrastructureToolFailureSource;
    kind: "timeout" | "transport_error" | "http_5xx";
    status: number | null;
    target: string;
    message: string;
  },
) {
  if (!input.runId || !input.agentId) return;
  try {
    await appendHeartbeatRunEvent(db, {
      companyId: input.companyId,
      runId: input.runId,
      agentId: input.agentId,
      eventType: INFRASTRUCTURE_TOOL_FAILURE_EVENT_TYPE,
      stream: "system",
      level: "warn",
      message: "Paperclip tool call failed for an infrastructure reason",
      payload: {
        source: input.source,
        kind: input.kind,
        status: input.status,
        target: input.target,
        message: input.message.slice(0, 500),
      },
    });
  } catch {
    // The database may be the thing that is overloaded.
  }
}

export async function hasInfrastructureToolFailure(db: Db, input: { companyId: string; runId: string }) {
  const row = await db
    .select({ id: heartbeatRunEvents.id })
    .from(heartbeatRunEvents)
    .where(
      and(
        eq(heartbeatRunEvents.companyId, input.companyId),
        eq(heartbeatRunEvents.runId, input.runId),
        eq(heartbeatRunEvents.eventType, INFRASTRUCTURE_TOOL_FAILURE_EVENT_TYPE),
      ),
    )
    .limit(1)
    .then((rows) => rows[0] ?? null);
  return row !== null;
}
