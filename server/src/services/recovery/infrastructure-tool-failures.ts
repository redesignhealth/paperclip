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

const IN_MEMORY_FLAG_TTL_MS = 60 * 60 * 1000;
const SETTLE_TIMEOUT_MS = 3_000;

/**
 * Per-process flag for runs that already recorded a failure. It dedupes writes
 * (one event per run, so an overloaded database is not hit once per failed
 * call) and closes the race where recovery reads before the insert commits.
 * The persisted event stays the source of truth across restarts.
 */
const flaggedRuns = new Map<string, number>();
const pendingRecords = new Map<string, Promise<void>>();

function pruneFlaggedRuns(now: number) {
  for (const [runId, at] of flaggedRuns) {
    if (now - at > IN_MEMORY_FLAG_TTL_MS) flaggedRuns.delete(runId);
  }
}

/** Backoff before the repair turn when the source run hit infrastructure failures. */
export const INFRASTRUCTURE_FAILURE_REPAIR_DELAY_MS = 120_000;

export type InfrastructureToolFailureSource = "tool_gateway" | "callback_bridge";

export function isInfrastructureFailureStatus(status: number | null | undefined) {
  return typeof status === "number" && status >= 500 && status <= 599;
}

/**
 * Best effort and at most one event per run: a failure to record must never
 * change the call it describes, and a failing database must not be written to
 * once per failed call.
 */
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
  const { runId, agentId } = input;
  // Synchronous check-and-set: concurrent failures in this process see the flag.
  if (flaggedRuns.has(runId)) return;
  const now = Date.now();
  pruneFlaggedRuns(now);
  flaggedRuns.set(runId, now);
  const write = (async () => {
    try {
      // Another server instance may already have recorded this run.
      if (await persistedInfrastructureToolFailure(db, { companyId: input.companyId, runId })) return;
      await appendHeartbeatRunEvent(db, {
        companyId: input.companyId,
        runId,
        agentId,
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
      // The database may be the thing that is overloaded. The in-memory flag
      // still lets same-process recovery see the failure.
    }
  })();
  pendingRecords.set(runId, write);
  void write.finally(() => {
    if (pendingRecords.get(runId) === write) pendingRecords.delete(runId);
  });
  await write;
}

/**
 * Wait (bounded, never throwing) for an in-flight record of this run, so the
 * recovery decision made right after the run finishes cannot miss it.
 */
export async function settleInfrastructureToolFailureRecords(runId: string, timeoutMs = SETTLE_TIMEOUT_MS) {
  const pending = pendingRecords.get(runId);
  if (!pending) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
    ]);
  } catch {
    // Recording never throws; this is defensive.
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function persistedInfrastructureToolFailure(db: Db, input: { companyId: string; runId: string }) {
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

export async function hasInfrastructureToolFailure(db: Db, input: { companyId: string; runId: string }) {
  if (flaggedRuns.has(input.runId)) return true;
  return persistedInfrastructureToolFailure(db, input);
}

/** Test seam: forget in-process state, as after a server restart. */
export function resetInfrastructureToolFailureMemoryForTests() {
  flaggedRuns.clear();
  pendingRecords.clear();
}
