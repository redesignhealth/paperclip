import { randomUUID } from "node:crypto";
import { and, desc, eq, or, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issueRecoveryActions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { executionBlockerPredicate } from "../services/execution-blocker.js";
import { conversationRecoveryActionPredicate, CONVERSATION_CONTINUATION_POLICY } from "../services/conversation-continuation.js";
import { preDispatchExecutionWaitRecoveryActionPredicate } from "../services/pre-dispatch-execution-wait.js";
import { obsoleteExecutionConversationHold } from "../services/execution-recovery-resolution.js";
import { unreconciledNativeExportPredicate } from "../services/native-runtime/native-workspace-reconstruction.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "../services/workspace-restore-recovery-state.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres recovery-action tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

// Mirrors production: the app connects as a NOSUPERUSER, NOBYPASSRLS role and
// the tenant tables have row-level security ENABLED and FORCED. The default
// test connection is the initdb superuser, which bypasses RLS and hides the
// planner behaviour this file pins down (see recovery-latest-issue-run.test.ts).
const APP_ROLE = "recovery_actions_app_role";
const APP_ROLE_PASSWORD = "recovery_actions_app_role_password";
const LEGACY_CAUSE = "legacy_execution_requires_reconciliation";

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  "Rows Removed by Filter"?: number;
  Plans?: PlanNode[];
};

function flattenPlan(rows: unknown[]): PlanNode[] {
  const root = (rows[0] as Record<string, unknown>)["QUERY PLAN"] as Array<{ Plan: PlanNode }>;
  const nodes: PlanNode[] = [];
  const walk = (n: PlanNode) => { nodes.push(n); n.Plans?.forEach(walk); };
  walk(root[0]!.Plan);
  return nodes;
}

describeEmbeddedPostgres("issue_recovery_actions lookups (RLS app role)", () => {
  let ownerDb!: ReturnType<typeof createDb>;
  let db!: ReturnType<typeof createDb>;
  let appUrl = "";
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-recovery-actions-");
    ownerDb = createDb(tempDb.connectionString);
    const owner = postgres(tempDb.connectionString, { max: 1, onnotice: () => {} });
    try {
      await owner.unsafe(`
        DO $$ BEGIN
          IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
            CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_ROLE_PASSWORD}'
              NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
          END IF;
        END $$;
      `);
      await owner.unsafe(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
      await owner.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`);
    } finally {
      await owner.end();
    }
    const url = new URL(tempDb.connectionString);
    url.username = APP_ROLE;
    url.password = APP_ROLE_PASSWORD;
    appUrl = url.toString();
    db = createDb(appUrl);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await ownerDb.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const agentId = randomUUID();
    await ownerDb.insert(agents).values({
      id: agentId, companyId, name: "A", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    const makeIssue = async () => {
      const id = randomUUID();
      await ownerDb.insert(issues).values({ id, companyId, title: "Issue" });
      return id;
    };
    return { companyId, agentId, makeIssue };
  }

  /** Runs `fn` on a connection with the RLS app role and the tenant variable bound. */
  async function withTenant<T>(companyId: string, fn: (pg: postgres.Sql) => Promise<T>): Promise<T> {
    const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
    try {
      await pg`select set_config('app.current_company_id', ${companyId}, false)`;
      return await fn(pg);
    } finally {
      await pg.end();
    }
  }

  async function idsMatching(companyId: string, predicate: ReturnType<typeof conversationRecoveryActionPredicate>) {
    const rows = await db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
      .where(and(eq(issueRecoveryActions.companyId, companyId), predicate));
    return rows.map((row) => row.id).sort();
  }

  describe("behaviour is unchanged", () => {
    it("runs as a non-superuser, non-BYPASSRLS role with RLS forced", async () => {
      const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
      try {
        const [role] = await pg`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
        expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
        const [table] = await pg`select relrowsecurity, relforcerowsecurity from pg_class where oid = 'issue_recovery_actions'::regclass`;
        expect(table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      } finally {
        await pg.end();
      }
    });

    it("conversationRecoveryActionPredicate selects exactly the holds whose run proves a conversation adapter", async () => {
      const { companyId, agentId, makeIssue } = await seedCompany();
      const other = await seedCompany();
      const base = { companyId, agentId, invocationSource: "manual" as const };
      const actionFor = async (sourceIssueId: string, runId: unknown, over: Record<string, unknown> = {}) => {
        const id = randomUUID();
        await ownerDb.insert(issueRecoveryActions).values({
          id, companyId, sourceIssueId, kind: "active_run_watchdog", status: "escalated", ownerType: "system",
          cause: LEGACY_CAUSE, fingerprint: `fp-${id}`, nextAction: "n", evidence: { runId }, ...over,
        } as typeof issueRecoveryActions.$inferInsert);
        return id;
      };
      const runFor = async (issueId: string, over: Partial<typeof heartbeatRuns.$inferInsert> = {}) => {
        const id = randomUUID();
        await ownerDb.insert(heartbeatRuns).values({
          ...base, id, status: "failed", runtimeMode: "legacy", contextSnapshot: { issueId },
          resultJson: { conversationContinuation: CONVERSATION_CONTINUATION_POLICY }, ...over,
        });
        return id;
      };

      const issueMatch = await makeIssue();
      const match = await actionFor(issueMatch, await runFor(issueMatch));
      // Adapter proven by the claimed dispatch instead of the result policy.
      const issueAdapter = await makeIssue();
      const viaAdapter = await actionFor(issueAdapter, await runFor(issueAdapter, {
        resultJson: {}, errorCode: "process_lost", runnerProfileJson: { adapterDispatch: { adapterType: "codex_local" } },
      }));
      // Native issue id takes precedence over the context snapshot.
      const issueNative = await makeIssue();
      const viaNativeIssue = await actionFor(issueNative, await runFor(issueNative, { nativeIssueId: issueNative, contextSnapshot: {} }));

      const issueRunning = await makeIssue();
      await actionFor(issueRunning, await runFor(issueRunning, { status: "running" }));
      const issueNativeMode = await makeIssue();
      await actionFor(issueNativeMode, await runFor(issueNativeMode, { runtimeMode: "native" }));
      const issueMismatch = await makeIssue();
      await actionFor(issueMismatch, await runFor(await makeIssue()));
      const issueNoRun = await makeIssue();
      await actionFor(issueNoRun, randomUUID());
      const issueBadId = await makeIssue();
      await actionFor(issueBadId, "not-a-uuid");
      const issueOtherCause = await makeIssue();
      await actionFor(issueOtherCause, await runFor(issueOtherCause), { cause: "uncertain_provider_action" });
      // A run that belongs to another company never satisfies the hold.
      const issueForeign = await makeIssue();
      const foreignRun = randomUUID();
      const foreignIssue = await other.makeIssue();
      await ownerDb.insert(heartbeatRuns).values({
        companyId: other.companyId, agentId: other.agentId, invocationSource: "manual", id: foreignRun, status: "failed",
        runtimeMode: "legacy", contextSnapshot: { issueId: foreignIssue },
        resultJson: { conversationContinuation: CONVERSATION_CONTINUATION_POLICY },
      });
      await actionFor(issueForeign, foreignRun);

      expect(await idsMatching(companyId, conversationRecoveryActionPredicate()!)).toEqual(
        [match, viaAdapter, viaNativeIssue].sort(),
      );
    });

    it("preDispatchExecutionWaitRecoveryActionPredicate honours runId before sourceRunId", async () => {
      const { companyId, agentId, makeIssue } = await seedCompany();
      const actionFor = async (sourceIssueId: string, evidence: Record<string, unknown>) => {
        const id = randomUUID();
        await ownerDb.insert(issueRecoveryActions).values({
          id, companyId, sourceIssueId, kind: "active_run_watchdog", status: "escalated", ownerType: "system",
          cause: LEGACY_CAUSE, fingerprint: `fp-${id}`, nextAction: "n", evidence,
        });
        return id;
      };
      const waitRunFor = async (issueId: string, over: Partial<typeof heartbeatRuns.$inferInsert> = {}) => {
        const id = randomUUID();
        await ownerDb.insert(heartbeatRuns).values({
          id, companyId, agentId, invocationSource: "manual", status: "cancelled", runtimeMode: "legacy",
          finishedAt: new Date(), errorCode: "execution_reconciliation_required", contextSnapshot: { issueId },
          resultJson: {
            stopReason: "execution_reconciliation_required", timeoutSource: "stale_queued_run_gate",
            executionWait: { issueId, recoveryActionId: randomUUID() },
          },
          ...over,
        });
        return id;
      };

      const i1 = await makeIssue();
      const byRunId = await actionFor(i1, { runId: await waitRunFor(i1) });
      const i2 = await makeIssue();
      const bySourceRunId = await actionFor(i2, { sourceRunId: await waitRunFor(i2) });
      // runId present (pointing nowhere) wins over a valid sourceRunId: no match.
      const i3 = await makeIssue();
      await actionFor(i3, { runId: randomUUID(), sourceRunId: await waitRunFor(i3) });
      // Run is for a different issue.
      const i4 = await makeIssue();
      await actionFor(i4, { runId: await waitRunFor(await makeIssue()) });
      // Run proved to have started.
      const i5 = await makeIssue();
      await actionFor(i5, { runId: await waitRunFor(i5, { startedAt: new Date() }) });
      // Non-uuid ids never match (and never raise a cast error).
      const i6 = await makeIssue();
      await actionFor(i6, { runId: "not-a-uuid" });
      const i7 = await makeIssue();
      await actionFor(i7, { sourceRunId: "not-a-uuid" });
      // The workspace-restore hold keeps its own handling.
      const i8 = await makeIssue();
      await actionFor(i8, { runId: await waitRunFor(i8), workspaceRestoreRecovery: { schema: LEGACY_WORKSPACE_RECOVERY_SCHEMA } });

      expect(await idsMatching(companyId, preDispatchExecutionWaitRecoveryActionPredicate())).toEqual(
        [byRunId, bySourceRunId].sort(),
      );
    });
  });

  describe("query plans under forced row-level security", () => {
    let companyId = "";
    let holdIssue = "";

    beforeAll(async () => {
      const seeded = await seedCompany();
      companyId = seeded.companyId;
      const n = 6000;
      // Production-like shape: thousands of runs for one company with wide
      // (TOASTed) jsonb, and about 2000 recovery actions, mostly with the
      // legacy-execution cause, each pointing at a real run of another issue.
      await ownerDb.execute(sql`
        insert into issues (id, company_id, title)
        select md5(${companyId} || g::text)::uuid, ${companyId}::uuid, 'i' from generate_series(1, ${n}::int / 3) g
      `);
      await ownerDb.execute(sql`
        insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot, result_json)
        select md5('run' || r::text)::uuid, ${companyId}::uuid, ${seeded.agentId}::uuid, 'failed', 'manual',
               now() - (r || ' seconds')::interval,
               md5(${companyId} || ((r % (${n}::int / 3)) + 1)::text)::uuid,
               jsonb_build_object('issueId', md5(${companyId} || ((r % (${n}::int / 3)) + 1)::text)::uuid::text,
                 'wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 300) x)),
               jsonb_build_object('wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 100) x))
        from generate_series(1, ${n}::int) r
      `);
      await ownerDb.execute(sql`
        insert into issue_recovery_actions (company_id, source_issue_id, kind, status, owner_type, cause, fingerprint, evidence, next_action, outcome)
        select ${companyId}::uuid, md5(${companyId} || g::text)::uuid, 'active_run_watchdog',
               case when g % 4 = 0 then 'resolved' else 'escalated' end, 'system',
               case when g % 10 = 0 then 'other' else ${LEGACY_CAUSE} end, 'fp' || g,
               jsonb_build_object('runId', md5('run' || g::text)::uuid::text,
                 'automaticRecovery', jsonb_build_object('replay', 'blocked')), 'n', 'blocked'
        from generate_series(1, 2000) g
      `);
      // Issue 2: escalated hold with the legacy cause, so every predicate branch is evaluated.
      holdIssue = (await ownerDb.execute(sql`select md5(${companyId} || '2')::uuid as id`) as unknown as Array<{ id: string }>)[0]!.id;
      await ownerDb.execute(sql`analyze heartbeat_runs`);
      await ownerDb.execute(sql`analyze issue_recovery_actions`);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    async function explain(querySql: string, params: unknown[]) {
      return withTenant(companyId, async (pg) => {
        const rows = await pg.unsafe(`explain (analyze, buffers, format json) ${querySql}`, params as never[]);
        return flattenPlan(rows);
      });
    }

    /**
     * Whatever else happens, heartbeat_runs must be probed by primary key (one
     * run per recovery action), never scanned: its jsonb quals are not
     * leakproof, so under RLS a scan would filter and detoast every run of the
     * tenant (6000 rows here, tens of thousands in production).
     */
    function expectRunsProbedByPrimaryKey(nodes: PlanNode[]) {
      const runScans = nodes.filter((n) => n["Relation Name"] === "heartbeat_runs");
      expect(runScans.length).toBeGreaterThan(0);
      for (const scan of runScans) {
        expect(scan["Node Type"], JSON.stringify(nodes, null, 1)).not.toContain("Seq Scan");
        expect(scan["Index Name"]).toBeDefined();
      }
      expect(runScans.some((n) => n["Index Name"] === "heartbeat_runs_pkey" && n["Index Cond"]?.startsWith("(id = "))).toBe(true);
      // At most a primary-key probe's worth of rows may be discarded per scan.
      for (const scan of runScans) expect(scan["Rows Removed by Filter"] ?? 0).toBeLessThanOrEqual(5);
    }

    const holdQueries = (): Array<readonly [string, { sql: string; params: unknown[] }]> => [
      ["getExecutionBlocker action lookup", db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, holdIssue),
        executionBlockerPredicate(),
      )).orderBy(desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id)).limit(1).toSQL()],
      ["getExecutionBlocker restore-hold lookup", db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, companyId), eq(issueRecoveryActions.sourceIssueId, holdIssue),
        executionBlockerPredicate(),
        or(
          unreconciledNativeExportPredicate(),
          sql`${issueRecoveryActions.evidence}->>'workspaceRestoreFailure' = 'restore_unsafe_archive'`,
          sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
        ),
      )).orderBy(desc(issueRecoveryActions.updatedAt)).limit(1).toSQL()],
    ];

    for (const index of [0, 1]) {
      it(`getExecutionBlocker lookup #${index + 1} probes heartbeat_runs by primary key`, async () => {
        const [, query] = holdQueries()[index]!;
        expectRunsProbedByPrimaryKey(await explain(query.sql, query.params));
      });
    }

    it("execution-control disposition check probes heartbeat_runs by primary key", async () => {
      const query = db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
        .where(obsoleteExecutionConversationHold()).limit(1).toSQL();
      expectRunsProbedByPrimaryKey(await explain(query.sql, query.params));
    });

    it("obsolete conversation hold fold probes heartbeat_runs by primary key", async () => {
      const query = db.select().from(issueRecoveryActions).where(obsoleteExecutionConversationHold())
        .limit(25).for("update", { skipLocked: true }).toSQL();
      expectRunsProbedByPrimaryKey(await explain(query.sql, query.params));
    });
  });
});
