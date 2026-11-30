import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agents,
  agentWakeupRequests,
  companies,
  createDb,
  heartbeatRuns,
  externalAgentHolds,
  issues,
  authUsers,
  activityLog,
  companyMemberships,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import { isUniqueViolation } from "../db-errors.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async () => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Queued-run claim isolation test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres queued-run claim isolation tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

describeEmbeddedPostgres("heartbeat queued-run claim isolation", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  let heartbeat!: ReturnType<typeof heartbeatService>;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("heartbeat-queued-run-claim-isolation-");
    db = createDb(tempDb.connectionString);
    heartbeat = heartbeatService(db);
  }, 20_000);

  afterEach(async () => {
    await heartbeat.drainActiveRunExecutions();
    mockAdapterExecute.mockClear();
    runningProcesses.clear();
    // Executed runs write to many company-scoped tables; clear them all.
    await db.execute(sql`truncate table ${companies} cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function insertAgent() {
    const companyId = randomUUID();
    const agentId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Claim Isolation Co",
      status: "active",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });

    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Claim Isolation Agent",
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          enabled: true,
          intervalSec: 60,
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });

    return { companyId, agentId };
  }

  async function insertQueuedRun(
    companyId: string,
    agentId: string,
    wake: Partial<typeof agentWakeupRequests.$inferInsert>,
    createdAt: Date,
  ) {
    const wakeupRequestId = randomUUID();
    const runId = randomUUID();

    await db.insert(agentWakeupRequests).values({
      id: wakeupRequestId,
      companyId,
      agentId,
      source: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      runId,
      ...wake,
    });
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      invocationSource: "on_demand",
      triggerDetail: "manual",
      status: "queued",
      wakeupRequestId,
      createdAt,
    });

    return { runId, wakeupRequestId };
  }

  // A queued-comment interrupt wake whose receipt cannot be verified. The run
  // identity check rejects it with a 403 every time the run is claimed.
  function insertUnverifiableInterruptRun(companyId: string, agentId: string, createdAt = new Date(Date.now() - 60_000)) {
    return insertQueuedRun(companyId, agentId, {
      reason: "issue_commented",
      idempotencyKey: `queued-comment-interrupt:${randomUUID()}`,
      requestedByActorType: "user",
      requestedByActorId: "board-user",
    }, createdAt);
  }

  // A system wake with no issue in a company without members. Its responsible
  // user cannot be resolved yet (422), but a user added later would fix that.
  function insertUnresolvableOwnerRun(companyId: string, agentId: string, createdAt = new Date(Date.now() - 60_000)) {
    return insertQueuedRun(companyId, agentId, {
      source: "automation",
      triggerDetail: "system",
      requestedByActorType: "system",
      requestedByActorId: "heartbeat_test",
    }, createdAt);
  }

  // A manual wake from a user. It resolves its identity from the receipt, so it
  // can always be claimed.
  function insertClaimableRun(companyId: string, agentId: string, createdAt = new Date()) {
    return insertQueuedRun(companyId, agentId, {
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      payload: { manualUserWake: true },
    }, createdAt);
  }

  async function runStatus(runId: string) {
    return db
      .select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, error: heartbeatRuns.error })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.id} = ${runId}`)
      .then((rows) => rows[0] ?? null);
  }

  it("cancels a queued run whose claim is rejected instead of failing recovery", async () => {
    const { companyId, agentId } = await insertAgent();
    const { runId, wakeupRequestId } = await insertUnverifiableInterruptRun(companyId, agentId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();

    expect(await runStatus(runId)).toMatchObject({
      status: "cancelled",
      errorCode: "queued_run_claim_rejected",
      error: "Cancelled because the queued run cannot be claimed: Queued-message interrupt authority is unavailable",
    });
    const wakeup = await db
      .select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.id} = ${wakeupRequestId}`)
      .then((rows) => rows[0] ?? null);
    expect(wakeup).toMatchObject({ status: "cancelled" });

    // Recovery runs again on the next cycle and on every restart. The run must
    // stay settled instead of failing the claim loop again.
    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    expect(await runStatus(runId)).toMatchObject({ status: "cancelled" });
  });

  it("claims the agent's next queued run after a rejected one", async () => {
    const { companyId, agentId } = await insertAgent();
    const { runId: rejectedRunId } = await insertUnverifiableInterruptRun(companyId, agentId);
    const { runId: healthyRunId } = await insertClaimableRun(companyId, agentId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(rejectedRunId)).toMatchObject({
      status: "cancelled",
      errorCode: "queued_run_claim_rejected",
    });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
    expect(await runStatus(healthyRunId)).toMatchObject({ status: "succeeded" });
  });

  it("keeps a recoverable rejection queued without blocking the runs behind it", async () => {
    const { companyId, agentId } = await insertAgent();
    const { runId: deferredRunId } = await insertUnresolvableOwnerRun(companyId, agentId);
    const { runId: healthyRunId } = await insertClaimableRun(companyId, agentId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(deferredRunId)).toMatchObject({ status: "queued", errorCode: null });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
    expect(await runStatus(healthyRunId)).toMatchObject({ status: "succeeded" });
  });

  it.each(["worker", "native-effects"])("retains a %s barrier across provider changes and resumes only after reconciliation", async barrier => {
    const { companyId, agentId } = await insertAgent();
    const { runId } = await insertClaimableRun(companyId, agentId);
    const [hold] = await db.insert(externalAgentHolds).values({ companyId, agentId, provider: "muse", assignmentId: randomUUID(), bindingId: randomUUID(),
      bindingGeneration: 1, runId: randomUUID(), workerUnknown: barrier === "worker", nativeEffectsUnknown: barrier === "native-effects" }).returning();
    // The agent now uses Codex; old external uncertainty still owns admission.
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(runId)).toMatchObject({ status: "queued" });
    expect(mockAdapterExecute).not.toHaveBeenCalled();
    await db.update(externalAgentHolds).set({ workerUnknown: false, nativeEffectsUnknown: false, releasedAt: new Date() }).where(sql`${externalAgentHolds.id} = ${hold.id}`);
    await heartbeat.resumeQueuedRuns();
    await heartbeat.drainActiveRunExecutions();
    expect(await runStatus(runId)).toMatchObject({ status: "succeeded" });
    expect(mockAdapterExecute).toHaveBeenCalledOnce();
  });

  it("keeps processing other agents' queued runs after one agent's run is rejected", async () => {
    const first = await insertAgent();
    const second = await insertAgent();
    const { runId: rejectedRunId } = await insertUnverifiableInterruptRun(first.companyId, first.agentId);
    const { runId: healthyRunId } = await insertClaimableRun(second.companyId, second.agentId);

    await expect(heartbeat.resumeQueuedRuns()).resolves.toBeUndefined();
    await heartbeat.drainActiveRunExecutions();

    expect(await runStatus(rejectedRunId)).toMatchObject({ status: "cancelled" });
    expect(await runStatus(healthyRunId)).toMatchObject({ status: "succeeded" });
  });

  describe("reopened routine execution issue (TECH-11278)", () => {
    const FINGERPRINT = "routine-fp";

    async function seedRoutineExecutions(companyId: string, agentId: string) {
      const routineId = randomUUID();
      const now = new Date();
      await db.insert(authUsers).values({ id: "board-user", name: "Board User", email: `board-${companyId}@example.test`, createdAt: now, updatedAt: now })
        .onConflictDoNothing();
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "board-user", status: "active", membershipRole: "owner" });
      const liveAgentId = randomUUID();
      await db.insert(agents).values({
        id: liveAgentId, companyId, name: "Live Routine Agent", role: "engineer", status: "idle",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
      const liveRunId = randomUUID();
      await db.insert(heartbeatRuns).values({
        id: liveRunId, companyId, agentId: liveAgentId, invocationSource: "automation",
        triggerDetail: "system", status: "running",
      });
      const liveIssueId = randomUUID();
      const reopenedIssueId = randomUUID();
      const base = { companyId, originKind: "routine_execution", originId: routineId, originFingerprint: FINGERPRINT };
      await db.insert(issues).values({
        ...base, id: liveIssueId, title: "Live execution", status: "in_progress",
        assigneeAgentId: liveAgentId, executionRunId: liveRunId,
      });
      // Old finished execution that a comment reopened to todo (no execution lock).
      await db.insert(issues).values({
        ...base, id: reopenedIssueId, title: "Old execution", status: "todo", assigneeAgentId: agentId,
      });
      return { routineId, liveIssueId, reopenedIssueId, liveRunId, base };
    }

    async function queueWakeRun(
      companyId: string, agentId: string, issueId: string, wakeReason: string, extraContext: Record<string, unknown> = {},
    ) {
      const { runId } = await insertQueuedRun(companyId, agentId, {
        reason: wakeReason,
        requestedByActorType: "user",
        requestedByActorId: "board-user",
        payload: { manualUserWake: true, issueId },
      }, new Date(Date.now() - 60_000));
      await db.update(heartbeatRuns)
        .set({ contextSnapshot: { issueId, wakeReason, ...extraContext } })
        .where(sql`${heartbeatRuns.id} = ${runId}`);
      return runId;
    }

    it("claims a comment-reopened execution issue whose routine slot is held by a live sibling", async () => {
      const { companyId, agentId } = await insertAgent();
      const seeded = await seedRoutineExecutions(companyId, agentId);
      const runId = await queueWakeRun(companyId, agentId, seeded.reopenedIssueId, "issue_reopened_via_comment");

      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();

      expect(await runStatus(runId)).toMatchObject({ status: "succeeded", errorCode: null });
      const rows = await db.select().from(issues);
      const reopened = rows.find((row) => row.id === seeded.reopenedIssueId)!;
      const live = rows.find((row) => row.id === seeded.liveIssueId)!;
      expect(reopened.originFingerprint).toBe(`${FINGERPRINT}#conversation:${seeded.reopenedIssueId}`);
      expect(live).toMatchObject({ originFingerprint: FINGERPRINT, executionRunId: seeded.liveRunId, status: "in_progress" });

      // The scheduler-side protection is unchanged: the live issue still holds the slot.
      const duplicate = await db.insert(issues).values({
        ...seeded.base, title: "Duplicate scheduler execution", status: "todo", executionRunId: seeded.liveRunId,
      }).then(() => null, (error: unknown) => error);
      expect(isUniqueViolation(duplicate, "issues_open_routine_execution_uq")).toBe(true);
    });

    async function issueRow(id: string) {
      const [row] = await db.select().from(issues).where(sql`${issues.id} = ${id}`);
      return row!;
    }

    async function conflictState(runId: string) {
      const [row] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
        .where(sql`${heartbeatRuns.id} = ${runId}`);
      return (row!.contextSnapshot as Record<string, any>).routineSlotConflict as { attempts: number; notBefore: string } | undefined;
    }

    async function makeDeferralDue(runId: string, attempts?: number) {
      const [row] = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
        .where(sql`${heartbeatRuns.id} = ${runId}`);
      const context = row!.contextSnapshot as Record<string, any>;
      await db.update(heartbeatRuns).set({
        contextSnapshot: {
          ...context,
          routineSlotConflict: {
            attempts: attempts ?? context.routineSlotConflict.attempts,
            notBefore: new Date(Date.now() - 1_000).toISOString(),
          },
        },
      }).where(sql`${heartbeatRuns.id} = ${runId}`);
    }

    it("detaches an issue_comment_mentioned wake on a reopened issue and claims it", async () => {
      const { companyId, agentId } = await insertAgent();
      const seeded = await seedRoutineExecutions(companyId, agentId);
      const runId = await queueWakeRun(companyId, agentId, seeded.reopenedIssueId, "issue_comment_mentioned", { reopenedFrom: "done" });

      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();

      expect(await runStatus(runId)).toMatchObject({ status: "succeeded", errorCode: null });
      expect((await issueRow(seeded.reopenedIssueId)).originFingerprint)
        .toBe(`${FINGERPRINT}#conversation:${seeded.reopenedIssueId}`);
    });

    it("detaches a mention wake when the reopen is only recorded in the activity log", async () => {
      const { companyId, agentId } = await insertAgent();
      const seeded = await seedRoutineExecutions(companyId, agentId);
      await db.insert(activityLog).values({
        companyId, actorType: "user", actorId: "board-user", action: "issue.updated", entityType: "issue",
        entityId: seeded.reopenedIssueId, details: { reopened: true, reopenedFrom: "done" },
      });
      const runId = await queueWakeRun(companyId, agentId, seeded.reopenedIssueId, "issue_comment_mentioned");

      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();

      expect(await runStatus(runId)).toMatchObject({ status: "succeeded" });
      expect((await issueRow(seeded.reopenedIssueId)).originFingerprint).toContain("#conversation:");
    });

    it("does not detach a plain issue_commented wake on a never-terminal issue; it gets a bounded retry", async () => {
      const { companyId, agentId } = await insertAgent();
      const seeded = await seedRoutineExecutions(companyId, agentId);
      const runId = await queueWakeRun(companyId, agentId, seeded.reopenedIssueId, "issue_commented");

      await heartbeat.resumeQueuedRuns();

      expect(await runStatus(runId)).toMatchObject({ status: "queued" });
      expect((await issueRow(seeded.reopenedIssueId)).originFingerprint).toBe(FINGERPRINT);
      expect((await conflictState(runId))?.attempts).toBe(1);
      // Backoff: further recovery passes before the deadline do not retry the claim.
      await heartbeat.resumeQueuedRuns();
      expect((await conflictState(runId))?.attempts).toBe(1);
    });

    it("retries a non-comment wake with backoff and claims it once the sibling releases the slot", async () => {
      const { companyId, agentId } = await insertAgent();
      const seeded = await seedRoutineExecutions(companyId, agentId);
      const runId = await queueWakeRun(companyId, agentId, seeded.reopenedIssueId, "issue_assigned");

      await heartbeat.resumeQueuedRuns();
      expect(await runStatus(runId)).toMatchObject({ status: "queued", errorCode: null });
      expect((await conflictState(runId))?.attempts).toBe(1);

      await db.update(issues).set({ status: "done", executionRunId: null })
        .where(sql`${issues.id} = ${seeded.liveIssueId}`);
      await makeDeferralDue(runId);
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();

      expect(await runStatus(runId)).toMatchObject({ status: "succeeded", errorCode: null });
      expect((await issueRow(seeded.reopenedIssueId)).originFingerprint).toBe(FINGERPRINT);
    });

    it("ends with routine_execution_slot_conflict once the bounded retries are exhausted", async () => {
      const { companyId, agentId } = await insertAgent();
      const seeded = await seedRoutineExecutions(companyId, agentId);
      const runId = await queueWakeRun(companyId, agentId, seeded.reopenedIssueId, "issue_assigned");

      let attempts = 0;
      for (; attempts < 20; attempts += 1) {
        await heartbeat.resumeQueuedRuns();
        if ((await runStatus(runId)).status !== "queued") break;
        await makeDeferralDue(runId);
      }

      expect(await runStatus(runId)).toMatchObject({ status: "cancelled", errorCode: "routine_execution_slot_conflict" });
      expect(attempts).toBe(5);
    });

    it("never doubles the conversation suffix, on repeated detach or when it is already present", async () => {
      const { companyId, agentId } = await insertAgent();
      const seeded = await seedRoutineExecutions(companyId, agentId);
      const suffixed = `${FINGERPRINT}#conversation:${seeded.reopenedIssueId}`;

      const first = await queueWakeRun(companyId, agentId, seeded.reopenedIssueId, "issue_reopened_via_comment");
      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();
      expect(await runStatus(first)).toMatchObject({ status: "succeeded" });
      expect((await issueRow(seeded.reopenedIssueId)).originFingerprint).toBe(suffixed);

      // Another detach attempt against an already-suffixed issue whose slot is also taken.
      const sibling = randomUUID();
      await db.update(issues).set({ status: "todo", executionRunId: null })
        .where(sql`${issues.id} = ${seeded.reopenedIssueId}`);
      await db.insert(issues).values({
        ...seeded.base, id: sibling, originFingerprint: suffixed, title: "Holder", status: "in_progress",
        assigneeAgentId: agentId, executionRunId: seeded.liveRunId,
      });
      const second = await queueWakeRun(companyId, agentId, seeded.reopenedIssueId, "issue_reopened_via_comment");
      await heartbeat.resumeQueuedRuns();

      expect((await issueRow(seeded.reopenedIssueId)).originFingerprint).toBe(suffixed);
      expect(await runStatus(second)).toMatchObject({ status: "queued" });
      expect((await conflictState(second))?.attempts).toBe(1);
    });

    it("leaves the no-conflict path unchanged", async () => {
      const { companyId, agentId } = await insertAgent();
      const seeded = await seedRoutineExecutions(companyId, agentId);
      await db.update(issues).set({ status: "done", executionRunId: null })
        .where(sql`${issues.id} = ${seeded.liveIssueId}`);
      const runId = await queueWakeRun(companyId, agentId, seeded.reopenedIssueId, "issue_commented");

      await heartbeat.resumeQueuedRuns();
      await heartbeat.drainActiveRunExecutions();

      expect(await runStatus(runId)).toMatchObject({ status: "succeeded", errorCode: null });
      expect((await issueRow(seeded.reopenedIssueId)).originFingerprint).toBe(FINGERPRINT);
      expect(await conflictState(runId)).toBeUndefined();
    });
  });
});
