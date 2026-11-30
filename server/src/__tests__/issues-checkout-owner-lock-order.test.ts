import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, heartbeatRuns, issues, workspaceOperations } from "@paperclipai/db";
import { issueService } from "../services/issues.ts";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const PAUSE_LOCK_KEY = 11391;
const POSTGRES_DEADLOCK = "40P01";

/**
 * TECH-11391. assertCheckoutOwner locks the issue row and then the run row. A
 * concurrent writer can hold a lock on the run row and then need the issue row
 * without ever running an explicit `FOR UPDATE`:
 *
 *  - an INSERT into a table with foreign keys to both heartbeat_runs and issues
 *    (workspace_operations) takes FOR KEY SHARE on the run row, then on the
 *    issue row;
 *  - a second UPDATE of a heartbeat_runs row inside one transaction re-checks
 *    the row's issue_id foreign key, which takes FOR KEY SHARE on the issue row.
 *
 * FOR UPDATE conflicts with FOR KEY SHARE, so the two orders deadlock. FOR NO
 * KEY UPDATE does not, and still serializes the ownership check against every
 * other updater.
 */
describeEmbeddedPostgres("issueService.assertCheckoutOwner lock order against foreign-key locks", () => {
  let db!: ReturnType<typeof createDb>;
  let svc!: ReturnType<typeof issueService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issues-checkout-lock-order-");
    // Applies to sessions opened after this statement, so open the pool the
    // contenders use afterwards. The deadlock is detected after this timeout.
    const setup = createDb(tempDb.connectionString);
    await setup.execute(sql`alter database paperclip set deadlock_timeout = '100ms'`);
    db = createDb(tempDb.connectionString);
    svc = issueService(db);
  }, 30_000);

  afterEach(async () => {
    await db.execute(sql`drop function if exists zz_pause_between_run_and_issue_fk() cascade`);
    await db.delete(workspaceOperations);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.execute(sql`truncate table ${companies} restart identity cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seed() {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const runId = randomUUID();
    const issueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Executor",
      role: "engineer",
      status: "active",
      adapterType: "process",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Executor marks done",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
    });
    // A run that already finished but still owns the issue's execution lock:
    // the state a PATCH sees right after the executor's run succeeds. The run
    // carries issue_id like a real one, which its foreign key re-check needs.
    await db.insert(heartbeatRuns).values({
      id: runId,
      companyId,
      agentId,
      issueId,
      status: "succeeded",
      invocationSource: "assignment",
      startedAt: new Date(),
      finishedAt: new Date(),
    });
    await db.update(issues).set({
      executionRunId: runId,
      executionLockedAt: new Date(),
      executionAgentNameKey: "executor",
    }).where(eq(issues.id, issueId));
    return { companyId, agentId, runId, issueId };
  }

  async function waitFor(description: string, probe: () => Promise<boolean>, timeoutMs = 10_000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (await probe()) return;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error(`Timed out waiting for ${description}`);
  }

  function isDeadlock(error: unknown) {
    for (let current = error as { code?: string; cause?: unknown } | undefined, depth = 0; current && depth < 5; depth += 1) {
      if (current.code === POSTGRES_DEADLOCK) return true;
      current = current.cause as typeof current;
    }
    return false;
  }

  async function settle<T>(promise: Promise<T>) {
    return promise.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
  }

  async function ownershipIsBlockedOnALock() {
    const rows = await db.execute<{ blocked: number }>(sql`
      select count(*)::int as blocked
      from pg_stat_activity
      where wait_event_type = 'Lock'
        and query ilike '%from "heartbeat_runs"%for%update%'
    `);
    return Number(rows[0]?.blocked ?? 0) > 0;
  }

  it("does not deadlock with a workspace_operations insert that holds the run row and waits for the issue row", async () => {
    const { companyId, agentId, runId, issueId } = await seed();

    // Pause the insert between its two foreign-key checks. The run key's check
    // fires first (trigger names sort by constraint oid; the "-" suffix puts the
    // pause right after it and before the issue key's check), so after this pause
    // the insert holds FOR KEY SHARE on the run row and has not yet asked for
    // the issue row. Production has no such pause; it is the same interleaving
    // stretched wide enough to hit on purpose.
    await db.execute(sql`
      create or replace function zz_pause_between_run_and_issue_fk() returns trigger language plpgsql as $$
      begin
        perform pg_advisory_xact_lock(${sql.raw(String(PAUSE_LOCK_KEY))});
        return null;
      end $$`);
    const [runFk] = await db.execute<{ tgname: string }>(sql`
      select t.tgname
      from pg_trigger t
      join pg_constraint c on c.oid = t.tgconstraint
      where c.conname = 'workspace_operations_heartbeat_run_id_heartbeat_runs_id_fk'
        and t.tgfoid = '"RI_FKey_check_ins"'::regproc`);
    expect(runFk?.tgname).toBeTruthy();
    await db.execute(sql.raw(
      `create trigger "${runFk!.tgname}-pause" after insert on workspace_operations
       for each row execute function zz_pause_between_run_and_issue_fk()`,
    ));

    let releasePause!: () => void;
    const pauseReleased = new Promise<void>((resolve) => { releasePause = resolve; });
    const pauseHeld = db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${PAUSE_LOCK_KEY})`);
      await pauseReleased;
    });

    // Let the pause transaction take the advisory lock before anything waits on it.
    await waitFor("the pause lock to be held", async () => {
      const rows = await db.execute<{ held: number }>(sql`
        select count(*)::int as held from pg_locks where locktype = 'advisory' and granted`);
      return Number(rows[0]?.held ?? 0) > 0;
    });

    const insert = settle(db.insert(workspaceOperations).values({
      companyId,
      heartbeatRunId: runId,
      issueId,
      phase: "workspace_finalize",
      status: "running",
    }));
    await waitFor("the insert to pause after its run foreign-key check", async () => {
      const rows = await db.execute<{ waiting: number }>(sql`
        select count(*)::int as waiting from pg_locks where locktype = 'advisory' and not granted`);
      return Number(rows[0]?.waiting ?? 0) > 0;
    });

    // The ownership check now takes the issue row first, then asks for the run
    // row the paused insert still holds a key-share lock on.
    const ownership = settle(svc.assertCheckoutOwner(issueId, agentId, runId));
    // The wait stops as soon as the ownership check settles, so it never keeps polling (and then rejects) after the test.
    let ownershipSettled = false;
    void ownership.then(() => {
      ownershipSettled = true;
    });
    await waitFor("the ownership check to block or finish", async () => ownershipSettled || (await ownershipIsBlockedOnALock()));

    releasePause();
    await pauseHeld;
    const [insertResult, ownershipResult] = await Promise.all([insert, ownership]);

    expect(insertResult.ok && true).toBe(true);
    if (!ownershipResult.ok) {
      expect(isDeadlock(ownershipResult.error)).toBe(false);
    }
    expect(insertResult.ok ? null : insertResult.error).toBeNull();
    // Cleared the finished run's execution lock, as it does in production.
    const [row] = await db.select({ executionRunId: issues.executionRunId }).from(issues).where(eq(issues.id, issueId));
    expect(row?.executionRunId).toBeNull();
  }, 30_000);

  it("does not deadlock with a transaction that updates the same run row twice", async () => {
    const { agentId, runId, issueId } = await seed();

    let releaseWriter!: () => void;
    const writerMayContinue = new Promise<void>((resolve) => { releaseWriter = resolve; });
    let firstUpdateDone!: () => void;
    const firstUpdate = new Promise<void>((resolve) => { firstUpdateDone = resolve; });

    // Run-event appends, status deliveries and process bookkeeping update a run
    // row more than once in one transaction. The second update re-checks the
    // row's issue_id foreign key, so the transaction locks the run row first
    // and then needs a key-share lock on the issue row.
    const writer = settle(db.transaction(async (tx) => {
      await tx.update(heartbeatRuns).set({ updatedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
      firstUpdateDone();
      await writerMayContinue;
      await tx.update(heartbeatRuns).set({ updatedAt: new Date() }).where(eq(heartbeatRuns.id, runId));
    }));
    await firstUpdate;

    const ownership = settle(svc.assertCheckoutOwner(issueId, agentId, runId));
    // The wait stops as soon as the ownership check settles, so it never keeps polling (and then rejects) after the test.
    let ownershipSettled = false;
    void ownership.then(() => {
      ownershipSettled = true;
    });
    await waitFor("the ownership check to block or finish", async () => ownershipSettled || (await ownershipIsBlockedOnALock()));

    releaseWriter();
    const [writerResult, ownershipResult] = await Promise.all([writer, ownership]);

    expect(writerResult.ok ? null : writerResult.error).toBeNull();
    if (!ownershipResult.ok) {
      expect(isDeadlock(ownershipResult.error)).toBe(false);
    }
    const [row] = await db.select({ executionRunId: issues.executionRunId }).from(issues).where(eq(issues.id, issueId));
    expect(row?.executionRunId).toBeNull();
  }, 30_000);
});
