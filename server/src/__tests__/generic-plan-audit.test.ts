import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, or, sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issueRecoveryActions,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { explainAs, PLAN_MODES, relationNodes, summarise, type PlanNode } from "./helpers/generic-plan.js";
import {
  batchMainWinnersSql, buildBatchFallbackQuery, buildLatestIssueRunQuery, issueFallbackConditions, issueMainConditions,
} from "../services/recovery/latest-issue-run.js";
import { executionBlockerPredicate } from "../services/execution-blocker.js";
import { obsoleteExecutionConversationHold } from "../services/execution-recovery-resolution.js";
import { unreconciledNativeExportPredicate } from "../services/native-runtime/native-workspace-reconstruction.js";
import { LEGACY_WORKSPACE_RECOVERY_SCHEMA } from "../services/workspace-restore-recovery-state.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

// Generic-plan audit of the statements made index-usable under row-level security
// (#598, #601, #605). The app connects as a NOSUPERUSER, NOBYPASSRLS role with RLS
// forced, through prepared statements that PostgreSQL may switch to a generic plan.
const APP_ROLE = "generic_plan_audit_role";
const APP_ROLE_PASSWORD = "generic_plan_audit_role_password";
const LEGACY_CAUSE = "legacy_execution_requires_reconciliation";
const dialect = new PgDialect();

type Summary = ReturnType<typeof summarise>;
type Check = (s: Summary, nodes: PlanNode[]) => void;

describeEmbeddedPostgres("generic-plan audit: recovery lookups (RLS app role)", () => {
  let owner!: postgres.Sql;
  let appUrl = "";
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const company = randomUUID();
  const otherCompany = randomUUID();
  const agent = randomUUID();
  const otherAgent = randomUUID();
  let targetIssue = "";
  let legacyIssue = "";
  let holdIssue = "";
  let batchIds: string[] = [];

  async function seed(c: string, a: string, n: number) {
    await owner.unsafe(`insert into issues (id, company_id, title)
      select md5('${c}' || g::text)::uuid, '${c}', 'i' from generate_series(1, ${n / 3}) g`);
    await owner.unsafe(`insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot, result_json)
      select md5('run' || '${c}' || r::text)::uuid, '${c}', '${a}', 'failed', 'manual', now() - (r || ' seconds')::interval,
        md5('${c}' || ((r % ${n / 3}) + 1)::text)::uuid,
        jsonb_build_object('issueId', md5('${c}' || ((r % ${n / 3}) + 1)::text)::uuid::text,
          'wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 300) x)),
        jsonb_build_object('wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 100) x))
      from generate_series(1, ${n}) r`);
    // Legacy runs: no issue_id, only a snapshot issueId (the trigger nulls issue_id for unknown issues).
    await owner.unsafe(`insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot)
      select md5('legacy' || '${c}' || g::text)::uuid, '${c}', '${a}', 'failed', 'manual', now() - (g || ' days')::interval, null,
        jsonb_build_object('issueId', md5('legacy-issue' || '${c}' || g::text)::uuid::text)
      from generate_series(1, 40) g`);
    await owner.unsafe(`insert into issue_recovery_actions (company_id, source_issue_id, kind, status, owner_type, cause, fingerprint, evidence, next_action, outcome)
      select '${c}', md5('${c}' || g::text)::uuid, 'active_run_watchdog',
        case when g % 4 = 0 then 'resolved' else 'escalated' end, 'system',
        case when g % 10 = 0 then 'other' else '${LEGACY_CAUSE}' end, 'fp' || g,
        jsonb_build_object('runId', md5('run' || '${c}' || g::text)::uuid::text, 'automaticRecovery', jsonb_build_object('replay', 'blocked')), 'n', 'blocked'
      from generate_series(1, ${Math.floor(n / 3)}) g`);
  }

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-generic-plan-");
    owner = postgres(tempDb.connectionString, { max: 1, onnotice: () => {} });
    await owner.unsafe(`DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
      CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_ROLE_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS; END IF; END $$`);
    await owner.unsafe(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await owner.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`);
    const url = new URL(tempDb.connectionString);
    url.username = APP_ROLE;
    url.password = APP_ROLE_PASSWORD;
    appUrl = url.toString();
    db = createDb(appUrl);
    const ownerDb = createDb(tempDb.connectionString);
    for (const [c, a] of [[company, agent], [otherCompany, otherAgent]] as const) {
      await ownerDb.insert(companies).values({ id: c, name: c, issuePrefix: `T${c.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
      await ownerDb.insert(agents).values({ id: a, companyId: c, name: "A", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {} });
    }
    await seed(company, agent, 6000);
    await seed(otherCompany, otherAgent, 3000);
    const one = async (q: string) => ((await owner.unsafe(q)) as unknown as Array<{ id: string }>)[0]!.id;
    targetIssue = await one(`select md5('${company}' || '7')::uuid as id`);
    holdIssue = await one(`select md5('${company}' || '2')::uuid as id`);
    legacyIssue = await one(`select md5('legacy-issue' || '${company}' || '1')::uuid as id`);
    batchIds = (await owner.unsafe(`select md5('${company}' || g::text)::uuid as id from generate_series(1, 40) g`) as unknown as Array<{ id: string }>).map((r) => r.id);
    await owner.unsafe(`analyze`);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await owner?.end();
    await tempDb?.cleanup();
  }, 60_000);

  async function plan(querySql: string, params: unknown[], mode: (typeof PLAN_MODES)[number], bindTenant: boolean) {
    const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
    try {
      if (bindTenant) await pg`select set_config('app.current_company_id', ${company}, false)`;
      return await explainAs(pg, querySql, params, mode);
    } finally {
      await pg.end();
    }
  }

  const noSeqScan = (s: Summary, relations: string[]) =>
    expect(s.seqScans.filter((r) => relations.includes(String(r))), JSON.stringify(s)).toEqual([]);

  type Statement = { name: string; pr: string; build: () => { sql: string; params: unknown[] }; check: Check };
  const asQuery = (q: { sql: string; params: unknown[] }) => ({ sql: q.sql, params: q.params });
  const fromSql = (s: ReturnType<typeof sql>) => asQuery(dialect.sqlToQuery(s));

  const statements: Statement[] = [
    {
      name: "selectLatestIssueRun main", pr: "#598",
      build: () => asQuery(buildLatestIssueRunQuery(db, issueMainConditions(company, targetIssue)!).toSQL()),
      check: (s) => {
        noSeqScan(s, ["heartbeat_runs"]);
        expect(s.indexes).toContain("heartbeat_runs_company_issue_created_id_idx");
        expect(s.runsRemovedByFilter).toBeLessThanOrEqual(5);
      },
    },
    {
      name: "selectLatestIssueRun fallback", pr: "#598",
      build: () => asQuery(buildLatestIssueRunQuery(db, issueFallbackConditions(company, legacyIssue)).toSQL()),
      check: (s) => {
        noSeqScan(s, ["heartbeat_runs"]);
        // Either index serves it (the planner picks the general one when it sees the values);
        // what matters is that the scan stays bounded by the company's legacy rows.
        expect(s.indexes.some((i) => /^heartbeat_runs_company_(null_)?issue_created_id_idx$/.test(String(i)))).toBe(true);
        expect(s.runsRemovedByFilter).toBeLessThanOrEqual(50);
        expect(s.buffers).toBeLessThan(100);
      },
    },
    {
      name: "getLatestIssueRunSince main (agent + since)", pr: "#598",
      build: () => asQuery(buildLatestIssueRunQuery(db, [
        ...issueMainConditions(company, targetIssue)!, eq(heartbeatRuns.agentId, agent),
        or(gte(heartbeatRuns.createdAt, new Date(Date.now() - 3600_000)), gte(heartbeatRuns.finishedAt, new Date(Date.now() - 3600_000)))!,
      ]).toSQL()),
      check: (s) => {
        noSeqScan(s, ["heartbeat_runs"]);
        expect(s.indexes).toContain("heartbeat_runs_company_issue_created_id_idx");
        expect(s.runsRemovedByFilter).toBeLessThanOrEqual(5);
      },
    },
    {
      name: "getLatestIssueRunsForIssues main (lateral over uuid[])", pr: "#601",
      build: () => fromSql(batchMainWinnersSql(company, batchIds)),
      check: (s) => {
        noSeqScan(s, ["heartbeat_runs"]);
        expect(s.indexes).toContain("heartbeat_runs_company_issue_created_id_idx");
        expect(s.runsRemovedByFilter).toBeLessThanOrEqual(5);
        expect(s.buffers).toBeLessThan(1_500);
      },
    },
    {
      name: "getLatestIssueRunsForIssues fallback (= any(text[]))", pr: "#601",
      build: () => asQuery(buildBatchFallbackQuery(db, company, [legacyIssue, ...batchIds]).toSQL()),
      check: (s) => {
        noSeqScan(s, ["heartbeat_runs"]);
        expect(s.indexes.some((i) => /^heartbeat_runs_company_(null_)?issue_created_id_idx$/.test(String(i)))).toBe(true);
        expect(s.buffers).toBeLessThan(500);
      },
    },
    ...([
      ["getExecutionBlocker action lookup", () => db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, company), eq(issueRecoveryActions.sourceIssueId, holdIssue), executionBlockerPredicate(),
      )).orderBy(desc(issueRecoveryActions.updatedAt), desc(issueRecoveryActions.id)).limit(1).toSQL()],
      ["getExecutionBlocker restore-hold lookup", () => db.select().from(issueRecoveryActions).where(and(
        eq(issueRecoveryActions.companyId, company), eq(issueRecoveryActions.sourceIssueId, holdIssue), executionBlockerPredicate(),
        or(
          unreconciledNativeExportPredicate(),
          sql`${issueRecoveryActions.evidence}->>'workspaceRestoreFailure' = 'restore_unsafe_archive'`,
          sql`${issueRecoveryActions.evidence}->'workspaceRestoreRecovery'->>'schema' = ${LEGACY_WORKSPACE_RECOVERY_SCHEMA}`,
        ),
      )).orderBy(desc(issueRecoveryActions.updatedAt)).limit(1).toSQL()],
      ["execution-control disposition check", () => db.select({ id: issueRecoveryActions.id }).from(issueRecoveryActions)
        .where(obsoleteExecutionConversationHold()).limit(1).toSQL()],
      ["obsolete conversation hold fold", () => db.select().from(issueRecoveryActions).where(obsoleteExecutionConversationHold())
        .limit(25).for("update", { skipLocked: true }).toSQL()],
    ] as const).map(([name, build]): Statement => ({
      name: `#605 ${name}`, pr: "#605", build: () => asQuery(build()),
      check: (s, nodes) => {
        const runs = relationNodes(nodes, "heartbeat_runs");
        expect(runs.length).toBeGreaterThan(0);
        noSeqScan(s, ["heartbeat_runs"]);
        expect(runs.some((n) => n["Index Name"] === "heartbeat_runs_pkey" && String(n["Index Cond"]).startsWith("(id = "))).toBe(true);
        expect(s.runsRemovedByFilter).toBeLessThanOrEqual(5);
      },
    })),
  ];

  // Negative control: proves the harness can see the failure it audits for. A partial index whose
  // WHERE clause is only implied by a bind parameter is used when the planner sees the value and
  // ignored by a generic plan.
  it("harness control: a partial index implied only by a bind parameter is lost under a generic plan", async () => {
    await owner.unsafe(`update issues set title = 'generic-plan-control' where id in (select id from issues where company_id = '${company}' order by id limit 20)`);
    await owner.unsafe(`create index generic_plan_control_idx on issues (company_id) where title = 'generic-plan-control'`);
    await owner.unsafe(`analyze issues`);
    try {
      const q = { sql: `select id from issues where company_id = $1 and title = $2`, params: [company, "generic-plan-control"] };
      const custom = await plan(q.sql, q.params, PLAN_MODES[0]!, true);
      const generic = await plan(q.sql, q.params, PLAN_MODES[1]!, true);
      expect(summarise(custom.nodes, custom.root).indexes).toContain("generic_plan_control_idx");
      expect(summarise(generic.nodes, generic.root).indexes).not.toContain("generic_plan_control_idx");
    } finally {
      await owner.unsafe(`drop index if exists generic_plan_control_idx`);
    }
  }, 120_000);

  for (const st of statements) {
    for (const mode of PLAN_MODES) {
      for (const bindTenant of [true, false]) {
        it(`${st.name} [${st.pr}] ${mode}, tenant variable ${bindTenant ? "bound" : "unset"}`, async () => {
          const q = st.build();
          const { nodes, root } = await plan(q.sql, q.params, mode, bindTenant);
          const s = summarise(nodes, root);
          st.check(s, nodes);
        }, 120_000);
      }
    }
  }
});
