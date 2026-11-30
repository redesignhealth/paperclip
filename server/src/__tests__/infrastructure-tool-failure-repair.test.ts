import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, agentWakeupRequests, companies, createDb, heartbeatRunEvents, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import { recoveryService } from "../services/recovery/service.js";
import {
  hasInfrastructureToolFailure,
  INFRASTRUCTURE_FAILURE_REPAIR_DELAY_MS,
  recordInfrastructureToolFailure,
  resetInfrastructureToolFailureMemoryForTests,
  settleInfrastructureToolFailureRecords,
} from "../services/recovery/infrastructure-tool-failures.js";
import { ToolGatewayHttpError, isPaperclipInfrastructureToolFailure } from "../services/tool-gateway.js";
import { startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

describe("disposition repair after infrastructure tool failures (TECH-11277)", () => {
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  let db: ReturnType<typeof createDb>;
  beforeAll(async () => { temporary = await startEmbeddedPostgresTestDatabase("infra-failure-repair-"); db = createDb(temporary.connectionString); }, 20_000);
  afterAll(async () => { await db?.$client.end({ timeout: 0 }); await temporary?.cleanup(); });

  async function fixture(opts: { finalMessage: boolean }) {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), runId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Infra fixture", issuePrefix: `I${companyId.slice(0, 6)}`, defaultResponsibleUserId: "fixture-owner" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Worker", role: "engineer", status: "idle", adapterType: "codex_local", runtimeConfig: { heartbeat: { wakeOnDemand: true } } });
    await db.insert(issues).values({ id: issueId, companyId, title: "Answer the ask", status: "in_progress", assigneeAgentId: agentId, responsibleUserId: "fixture-owner" });
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId, invocationSource: "on_demand", status: "succeeded", runtimeMode: "legacy",
      contextSnapshot: { issueId }, livenessState: "blocked",
      resultJson: opts.finalMessage ? { summary: "Here is the answer." } : {},
    });
    if (opts.finalMessage) {
      // The completion path posts the final message as the reply before recovery runs.
      await db.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId, createdByRunId: runId, body: "Here is the answer." });
    }
    const recovery = recoveryService(db, {
      enqueueWakeup: async (targetAgentId, o) => db.transaction(async tx => {
        const [wake] = await tx.insert(agentWakeupRequests).values({ companyId, agentId: targetAgentId, source: "automation", reason: o?.reason, payload: o?.payload, idempotencyKey: o?.idempotencyKey, status: "queued" }).returning();
        const [run] = await tx.insert(heartbeatRuns).values({ companyId, agentId: targetAgentId, invocationSource: "automation", status: "queued", runtimeMode: "legacy", wakeupRequestId: wake.id, contextSnapshot: o?.contextSnapshot }).returning();
        await tx.update(agentWakeupRequests).set({ runId: run.id }).where(eq(agentWakeupRequests.id, wake.id));
        return run;
      }),
    });
    const repairRuns = async () => (await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).filter(r => r.id !== runId);
    const failureEvents = () => db.select().from(heartbeatRunEvents).where(eq(heartbeatRunEvents.runId, runId))
      .then(rows => rows.filter(r => r.eventType === "tool.infrastructure_failure"));
    const comments = () => db.select().from(issueComments).where(eq(issueComments.companyId, companyId));
    const flag = () => recordInfrastructureToolFailure(db, { companyId, runId, agentId, source: "callback_bridge", kind: "timeout", status: null, target: "POST /api/issues/x", message: "Sandbox callback bridge timed out" });
    return { companyId, agentId, runId, recovery, repairRuns, comments, flag, failureEvents };
  }

  it("records an infrastructure failure on the run as a run event", async () => {
    const f = await fixture({ finalMessage: true });
    expect(await hasInfrastructureToolFailure(db, { companyId: f.companyId, runId: f.runId })).toBe(false);
    await f.flag();
    expect(await hasInfrastructureToolFailure(db, { companyId: f.companyId, runId: f.runId })).toBe(true);
  });

  it("keeps the immediate repair run when the agent simply forgot to update the task", async () => {
    const f = await fixture({ finalMessage: true });
    await f.recovery.reconcileLegacyContinuation(f.runId);
    const repairs = await f.repairRuns();
    expect(repairs).toHaveLength(1);
    expect(repairs[0].status).toBe("queued");
  });

  it("does not start an immediate repair turn after infrastructure failures and keeps the reply", async () => {
    const f = await fixture({ finalMessage: true });
    await f.flag();
    expect(await f.recovery.reconcileLegacyContinuation(f.runId)).toBe("queued");
    const repairs = await f.repairRuns();
    expect(repairs.filter(r => r.status === "queued")).toHaveLength(0);
    expect(repairs).toHaveLength(1);
    expect(repairs[0].status).toBe("scheduled_retry");
    expect(repairs[0].scheduledRetryAt!.getTime() - Date.now()).toBeGreaterThan(INFRASTRUCTURE_FAILURE_REPAIR_DELAY_MS - 5_000);
    expect(await f.comments()).toHaveLength(1);
  });

  it("takes the same bounded delayed fallback when the flagged run has no final message", async () => {
    const f = await fixture({ finalMessage: false });
    await f.flag();
    await f.recovery.reconcileLegacyContinuation(f.runId);
    const repairs = await f.repairRuns();
    expect(repairs).toHaveLength(1);
    expect(repairs[0]).toMatchObject({ status: "scheduled_retry", scheduledRetryReason: "issue_disposition_repair", scheduledRetryAttempt: 1 });
  });

  it("still delays the repair when the failure insert has not committed before recovery runs", async () => {
    const f = await fixture({ finalMessage: true });
    resetInfrastructureToolFailureMemoryForTests();
    const inFlight = f.flag(); // not awaited: the insert is slower than finalization
    expect(await f.recovery.reconcileLegacyContinuation(f.runId)).toBe("queued");
    const repairs = await f.repairRuns();
    expect(repairs.filter(r => r.status === "queued")).toHaveLength(0);
    expect(repairs[0].status).toBe("scheduled_retry");
    await inFlight;
  });

  it("settles an in-flight record, and the persisted event survives a restart", async () => {
    const f = await fixture({ finalMessage: true });
    resetInfrastructureToolFailureMemoryForTests();
    void f.flag();
    await settleInfrastructureToolFailureRecords(f.runId);
    expect(await f.failureEvents()).toHaveLength(1);
    resetInfrastructureToolFailureMemoryForTests(); // server restart
    expect(await hasInfrastructureToolFailure(db, { companyId: f.companyId, runId: f.runId })).toBe(true);
  });

  it("writes at most one event per run, including across a second instance", async () => {
    const f = await fixture({ finalMessage: true });
    resetInfrastructureToolFailureMemoryForTests();
    await Promise.all([f.flag(), f.flag(), f.flag()]);
    await f.flag();
    expect(await f.failureEvents()).toHaveLength(1);
    resetInfrastructureToolFailureMemoryForTests(); // another instance, no memory of the first
    await f.flag();
    expect(await f.failureEvents()).toHaveLength(1);
  });

  it("records only gateway-raised 5xx of Paperclip-served tools, not third-party provider errors", () => {
    const http = (status: number) => new ToolGatewayHttpError(status, "x", "tool_execution_failed");
    expect(isPaperclipInfrastructureToolFailure({ providerType: "paperclip_self", status: 504, error: http(504) })).toBe(true);
    expect(isPaperclipInfrastructureToolFailure({ providerType: "paperclip_virtual", status: 503, error: http(503) })).toBe(true);
    expect(isPaperclipInfrastructureToolFailure({ providerType: "mcp_remote_http", status: 504, error: http(504) })).toBe(false);
    expect(isPaperclipInfrastructureToolFailure({ providerType: "provider_rest", status: 502, error: http(502) })).toBe(false);
    expect(isPaperclipInfrastructureToolFailure({ providerType: "paperclip_slack_chat", status: 502, error: http(502) })).toBe(false);
    expect(isPaperclipInfrastructureToolFailure({ providerType: "paperclip_self", status: 502, error: new Error("untyped") })).toBe(false);
    expect(isPaperclipInfrastructureToolFailure({ providerType: "paperclip_self", status: 403, error: http(403) })).toBe(false);
  });
});
