import { agents, type Db, type heartbeatRuns } from "@paperclipai/db";
import { eq } from "drizzle-orm";
import { logger } from "../../middleware/logger.js";

/**
 * Per-run phase timings (TECH-11280).
 *
 * One structured log line is emitted when a run reaches a terminal status. Most
 * boundaries are existing run columns; the few that are not recorded anywhere
 * (pod requested / pod ready / agent process started / agent exited) are kept as
 * in-memory marks for the lifetime of the run on this server process. A mark
 * lost to a server restart makes the dependent phases null, never wrong.
 */

export const RUN_PHASE_TIMINGS_MESSAGE = "heartbeat run phase timings";

type HeartbeatRun = typeof heartbeatRuns.$inferSelect;

export type RunEnvironmentKind = "local" | "sandbox" | "ssh";

export interface RunPhaseMarks {
  adapterType?: string;
  environmentKind?: RunEnvironmentKind;
  /** Sandbox lease acquisition begins: the pod is requested. */
  podRequestedAtMs?: number;
  /** Sandbox lease acquired: the pod is ready to accept work. */
  podReadyAtMs?: number;
  /** Agent process spawned (or, for a reused warm pod, the turn dispatched). */
  agentStartedAtMs?: number;
  /** Adapter execution returned, before completion bookkeeping. */
  agentExitedAtMs?: number;
}

export interface RunPhaseTimings {
  queueWaitMs: number | null;
  setupMs: number | null;
  podStartMs: number | null;
  /** Pod requested to pod ready, or to run end if the pod never became ready (provisioning failure). */
  podWaitMs: number | null;
  inPodSetupMs: number | null;
  agentMs: number | null;
  wrapUpMs: number | null;
  totalMs: number | null;
}

type TimingRun = Pick<HeartbeatRun, "createdAt" | "startedAt" | "processStartedAt" | "finishedAt">;

export const MAX_TRACKED_RUNS = 2_000;
/** Longer than any plausible run; entries older than this belong to runs finalized elsewhere. */
export const RUN_PHASE_MARKS_TTL_MS = 6 * 60 * 60 * 1_000;
const marksByRun = new Map<string, { marks: RunPhaseMarks; touchedAtMs: number }>();

/** Drop expired entries, then the least recently inserted until within the size bound. */
export function pruneRunPhaseMarks(nowMs: number = Date.now()) {
  for (const [runId, entry] of marksByRun) {
    if (nowMs - entry.touchedAtMs > RUN_PHASE_MARKS_TTL_MS) marksByRun.delete(runId);
  }
  while (marksByRun.size > MAX_TRACKED_RUNS) {
    const oldest = marksByRun.keys().next().value;
    if (oldest === undefined) break;
    marksByRun.delete(oldest);
  }
}

export function markRunPhase(
  runId: string,
  patch: RunPhaseMarks,
  options: { keepExisting?: boolean; nowMs?: number } = {},
) {
  try {
    const nowMs = options.nowMs ?? Date.now();
    const next: RunPhaseMarks = { ...(marksByRun.get(runId)?.marks ?? {}) };
    for (const [key, value] of Object.entries(patch) as Array<[keyof RunPhaseMarks, unknown]>) {
      if (value === undefined) continue;
      if (options.keepExisting && next[key] !== undefined) continue;
      (next as Record<string, unknown>)[key] = value;
    }
    marksByRun.delete(runId);
    marksByRun.set(runId, { marks: next, touchedAtMs: nowMs });
    // Bound memory for runs finalized by another process (no terminal write here).
    pruneRunPhaseMarks(nowMs);
  } catch {
    // Observability must never affect the run.
  }
}

/**
 * Record the environment kind from a resolved execution target. A missing target
 * carries no information: it never downgrades a kind already recorded, and only
 * defaults to local when nothing was recorded.
 */
export function markRunEnvironmentKindFromTarget(
  runId: string,
  target: { kind: string; transport?: string } | null | undefined,
) {
  if (!target) {
    markRunPhase(runId, { environmentKind: "local" }, { keepExisting: true });
    return;
  }
  markRunPhase(runId, { environmentKind: environmentKindFromTarget(target) });
}

export function peekRunPhaseMarks(runId: string): RunPhaseMarks | undefined {
  return marksByRun.get(runId)?.marks;
}

export function clearRunPhaseMarks(runId: string) {
  marksByRun.delete(runId);
}

function ms(value: Date | number | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const n = value instanceof Date ? value.getTime() : value;
  return Number.isFinite(n) ? n : null;
}

const SKEW_TOLERANCE_MS = 1_000;

function span(from: number | null, to: number | null): number | null {
  if (from === null || to === null) return null;
  const delta = Math.round(to - from);
  // Columns and marks come from different writers: clamp small skew to 0, but a
  // clearly inverted pair means a bad boundary, so report it as unmeasured.
  if (delta < -SKEW_TOLERANCE_MS) return null;
  return Math.max(0, delta);
}

export function environmentKindFromDriver(driver: string | null | undefined): RunEnvironmentKind | null {
  if (driver === "local") return "local";
  if (driver === "ssh") return "ssh";
  if (driver === "sandbox" || driver === "plugin") return "sandbox";
  return null;
}

export function environmentKindFromTarget(
  target: { kind: string; transport?: string } | null | undefined,
): RunEnvironmentKind {
  if (!target || target.kind !== "remote") return "local";
  return target.transport === "sandbox" ? "sandbox" : "ssh";
}

export function computeRunPhaseTimings(
  run: TimingRun,
  marks: RunPhaseMarks | undefined,
  nowMs: number = Date.now(),
): RunPhaseTimings {
  const createdAt = ms(run.createdAt);
  const claimedAt = ms(run.startedAt);
  const finishedAt = ms(run.finishedAt) ?? nowMs;
  const sandbox = marks?.environmentKind === "sandbox";
  // A sandbox's pid/start time can be reported on the pod's clock; prefer the
  // server-clock mark so pod phases are not skewed by clock drift.
  const agentStartedAt = sandbox
    ? (marks?.agentStartedAtMs ?? ms(run.processStartedAt))
    : (ms(run.processStartedAt) ?? marks?.agentStartedAtMs ?? null);
  const podRequestedAt = sandbox ? (marks?.podRequestedAtMs ?? null) : null;
  const podReadyAt = sandbox ? (marks?.podReadyAtMs ?? null) : null;
  const agentExitedAt = marks?.agentExitedAtMs ?? null;

  return {
    queueWaitMs: span(createdAt, claimedAt),
    setupMs: sandbox ? span(claimedAt, podRequestedAt) : span(claimedAt, agentStartedAt),
    podStartMs: sandbox ? span(podRequestedAt, podReadyAt) : null,
    podWaitMs: sandbox ? span(podRequestedAt, podReadyAt ?? finishedAt) : null,
    inPodSetupMs: sandbox ? span(podReadyAt, agentStartedAt) : null,
    agentMs: span(agentStartedAt, agentExitedAt ?? finishedAt),
    wrapUpMs: span(agentExitedAt, finishedAt),
    totalMs: span(createdAt, finishedAt),
  };
}

function readWakeReason(contextSnapshot: unknown): string | null {
  if (!contextSnapshot || typeof contextSnapshot !== "object") return null;
  const value = (contextSnapshot as Record<string, unknown>).wakeReason;
  return typeof value === "string" && value.length > 0 && value.length <= 128 ? value : null;
}

/**
 * Emit the single per-run timing line. Never throws and never rejects; the
 * marks for the run are always released.
 */
export async function logRunPhaseTimings(
  db: Db,
  run: HeartbeatRun,
  deps: { log?: Pick<typeof logger, "info"> } = {},
): Promise<void> {
  const marks = marksByRun.get(run.id)?.marks;
  marksByRun.delete(run.id);
  try {
    let adapterType = marks?.adapterType ?? null;
    if (adapterType === null) {
      adapterType = await db
        .select({ adapterType: agents.adapterType })
        .from(agents)
        .where(eq(agents.id, run.agentId))
        .then((rows) => rows[0]?.adapterType ?? null)
        .catch(() => null);
    }
    (deps.log ?? logger).info(
      {
        runId: run.id,
        companyId: run.companyId,
        agentId: run.agentId,
        adapterType,
        environmentKind: marks?.environmentKind ?? null,
        wakeReason: readWakeReason(run.contextSnapshot),
        status: run.status,
        ...computeRunPhaseTimings(run, marks),
      },
      RUN_PHASE_TIMINGS_MESSAGE,
    );
  } catch {
    // A logging failure must not affect the run.
  }
}
