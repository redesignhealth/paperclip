import { and, eq } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRunEvents } from "@paperclipai/db";
import { appendHeartbeatRunEvent } from "../heartbeat-run-events.js";
import { logger } from "../../middleware/logger.js";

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
 * Per-process state, keyed by run id, each entry stamped with the time it was
 * set and honored only for IN_MEMORY_FLAG_TTL_MS.
 *
 * `flaggedRuns` means "this process saw a failure for the run". It is set before
 * the insert, so recovery on this instance sees the failure even when the insert
 * is slow or fails, and it closes the race where recovery reads before the
 * insert commits.
 *
 * `persistedRuns` means "the event is known to be stored". It is set only after
 * a successful insert (or after finding an existing event), and is what stops
 * further writes. A failed insert leaves it unset, so a later failure in the
 * same run retries the write; `pendingRecords` collapses concurrent attempts
 * into one in-flight insert. The persisted event stays the source of truth
 * across restarts.
 */
const flaggedRuns = new Map<string, number>();
const persistedRuns = new Map<string, number>();
const pendingRecords = new Map<string, Promise<void>>();

function isFresh(entries: Map<string, number>, runId: string, now: number) {
  const at = entries.get(runId);
  if (at === undefined) return false;
  if (now - at > IN_MEMORY_FLAG_TTL_MS) {
    entries.delete(runId);
    return false;
  }
  return true;
}

function pruneExpired(now: number) {
  for (const entries of [flaggedRuns, persistedRuns]) {
    for (const [runId, at] of entries) {
      if (now - at > IN_MEMORY_FLAG_TTL_MS) entries.delete(runId);
    }
  }
}

/** Backoff before the repair turn when the source run hit infrastructure failures. */
export const INFRASTRUCTURE_FAILURE_REPAIR_DELAY_MS = 120_000;

export type InfrastructureToolFailureSource = "tool_gateway" | "callback_bridge";

export function isInfrastructureFailureStatus(status: number | null | undefined) {
  return typeof status === "number" && status >= 500 && status <= 599;
}

/**
 * Best effort: a failure to record must never change the call it describes, and
 * a failing database must not be written to once per failed call. Writes are
 * deduplicated by an in-process check and a lookup for an existing event, so a
 * run normally gets one event. There is no unique constraint, so two server
 * instances racing on the same run can each insert one; readers only test for
 * existence, so a duplicate is harmless.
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
  const now = Date.now();
  pruneExpired(now);
  // Synchronous check-and-set: concurrent failures in this process see the flag.
  if (!isFresh(flaggedRuns, runId, now)) flaggedRuns.set(runId, now);
  if (isFresh(persistedRuns, runId, now)) return;
  // An insert is already in flight for this run; it covers this failure.
  if (pendingRecords.has(runId)) return;
  const write = (async () => {
    try {
      // Another server instance may already have recorded this run.
      if (!(await persistedInfrastructureToolFailure(db, { companyId: input.companyId, runId }))) {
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
      }
      persistedRuns.set(runId, Date.now());
    } catch (error) {
      // The database may be the thing that is overloaded. The in-memory flag
      // still lets same-process recovery see the failure, and the next failure
      // in this run retries the insert.
      logger.warn(
        { runId, err: error instanceof Error ? error.message : String(error) },
        "failed to persist infrastructure tool failure event",
      );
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
  let timedOut = false;
  try {
    await Promise.race([
      pending,
      new Promise<void>((resolve) => { timer = setTimeout(() => { timedOut = true; resolve(); }, timeoutMs); }),
    ]);
  } catch (error) {
    // Recording never throws; this is defensive.
    logger.warn(
      { runId, err: error instanceof Error ? error.message : String(error) },
      "unexpected error settling infrastructure tool failure record",
    );
  } finally {
    if (timedOut) {
      logger.warn(
        { runId, timeoutMs },
        "timed out waiting for infrastructure tool failure record; recovery relies on the in-process flag",
      );
    }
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
  if (isFresh(flaggedRuns, input.runId, Date.now())) return true;
  return persistedInfrastructureToolFailure(db, input);
}

/** Test seam: forget in-process state, as after a server restart. */
export function resetInfrastructureToolFailureMemoryForTests() {
  flaggedRuns.clear();
  persistedRuns.clear();
  pendingRecords.clear();
}
