import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  batchMainWinnersSql,
  buildBatchFallbackQuery,
  buildLatestIssueRunQuery,
  getLatestIssueRun,
  getLatestIssueRunsForIssues,
  getLatestIssueRunForAgent,
  getLatestIssueRunSince,
  issueFallbackConditions,
  issueMainConditions,
} from "../services/recovery/latest-issue-run.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres latest-issue-run tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

// Mirrors production: the app connects as a NOSUPERUSER, NOBYPASSRLS role and
// heartbeat_runs has row-level security ENABLED and FORCED. The default test
// connection is the initdb superuser, which bypasses RLS and therefore hides
// the planner behaviour this file exists to pin down.
const APP_ROLE = "latest_run_app_role";
const APP_ROLE_PASSWORD = "latest_run_app_role_password";

type PlanNode = {
  "Node Type": string;
  "Index Name"?: string;
  "Index Cond"?: string;
  Filter?: string;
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

describeEmbeddedPostgres("recovery latest-issue-run lookups (RLS app role)", () => {
  /** Superuser connection: seeding only. */
  let ownerDb!: ReturnType<typeof createDb>;
  /** Non-superuser, non-BYPASSRLS connection: everything under test. */
  let db!: ReturnType<typeof createDb>;
  let appUrl = "";
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-latest-issue-run-");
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
    const makeAgent = async (name: string) => {
      const id = randomUUID();
      await ownerDb.insert(agents).values({
        id, companyId, name, role: "engineer", status: "active",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
      return id;
    };
    const makeIssue = async () => {
      const id = randomUUID();
      await ownerDb.insert(issues).values({ id, companyId, title: "Issue" });
      return id;
    };
    return { companyId, makeAgent, makeIssue };
  }

  const uuidAt = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  it("runs as a non-superuser, non-BYPASSRLS role with RLS forced on heartbeat_runs", async () => {
    const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
    try {
      const [role] = await pg`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
      expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
      const [table] = await pg`select relrowsecurity, relforcerowsecurity from pg_class where oid = 'heartbeat_runs'::regclass`;
      expect(table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    } finally {
      await pg.end();
    }
  });

  it("returns the newest run for the issue, breaking created_at ties by id", async () => {
    const { companyId, makeAgent, makeIssue } = await seedCompany();
    const agentId = await makeAgent("A");
    const issueId = await makeIssue();
    const otherIssueId = await makeIssue();
    const t0 = new Date("2026-01-01T00:00:00Z");
    const t1 = new Date("2026-01-02T00:00:00Z");
    const insert = (id: string, issue: string, createdAt: Date, status = "failed") =>
      ownerDb.insert(heartbeatRuns).values({
        id, companyId, agentId, status, invocationSource: "manual", createdAt, issueId: issue,
        contextSnapshot: { issueId: issue }, resultJson: { marker: id },
      });
    await insert(uuidAt(1), issueId, t0);
    // Two runs share the newest created_at; the higher id must win.
    await insert(uuidAt(5), issueId, t1, "succeeded");
    await insert(uuidAt(9), issueId, t1, "failed");
    // Newer run for another issue must not leak in.
    await insert(uuidAt(20), otherIssueId, new Date("2026-02-01T00:00:00Z"));

    const latest = await getLatestIssueRun(db, companyId, issueId);
    expect(latest?.id).toBe(uuidAt(9));
    expect(latest?.status).toBe("failed");
    expect(latest?.resultJson).toEqual({ marker: uuidAt(9) });
    expect(latest?.contextSnapshot).toEqual({ issueId });
    expect(await getLatestIssueRun(db, companyId, randomUUID())).toBeNull();
    // Company scoping: same issue id under another company finds nothing.
    expect(await getLatestIssueRun(db, randomUUID(), issueId)).toBeNull();
  });

  it("still finds legacy runs whose issue_id is null, and picks the newest across both branches", async () => {
    const { companyId, makeAgent, makeIssue } = await seedCompany();
    const agentId = await makeAgent("A");
    const issueId = await makeIssue();
    const base = { companyId, agentId, invocationSource: "manual" as const, contextSnapshot: { issueId } };
    // Only a legacy row exists.
    await ownerDb.insert(heartbeatRuns).values({ ...base, id: uuidAt(41), status: "failed", createdAt: new Date("2026-04-01T00:00:00Z"), issueId: null });
    expect((await getLatestIssueRun(db, companyId, issueId))?.id).toBe(uuidAt(41));
    // A newer linked row wins over it...
    await ownerDb.insert(heartbeatRuns).values({ ...base, id: uuidAt(42), status: "failed", createdAt: new Date("2026-04-02T00:00:00Z"), issueId });
    expect((await getLatestIssueRun(db, companyId, issueId))?.id).toBe(uuidAt(42));
    // ...and a still newer legacy row wins over that.
    await ownerDb.insert(heartbeatRuns).values({ ...base, id: uuidAt(43), status: "failed", createdAt: new Date("2026-04-03T00:00:00Z"), issueId: null });
    expect((await getLatestIssueRun(db, companyId, issueId))?.id).toBe(uuidAt(43));
    // Agent and since variants go through the same two branches.
    expect((await getLatestIssueRunForAgent(db, companyId, issueId, agentId))?.id).toBe(uuidAt(43));
    expect((await getLatestIssueRunSince(db, companyId, issueId, agentId, new Date("2026-04-02T12:00:00Z")))?.id).toBe(uuidAt(43));
    expect(await getLatestIssueRunSince(db, companyId, issueId, agentId, new Date("2026-05-01T00:00:00Z"))).toBeNull();
  });

  it("handles a non-uuid issue key without a cast error (fallback branch only)", async () => {
    const { companyId, makeAgent } = await seedCompany();
    const agentId = await makeAgent("A");
    expect(issueMainConditions(companyId, "PAP-123")).toBeNull();
    expect(await getLatestIssueRun(db, companyId, "PAP-123")).toBeNull();
    await ownerDb.insert(heartbeatRuns).values({
      id: uuidAt(51), companyId, agentId, status: "failed", invocationSource: "manual",
      contextSnapshot: { issueId: "PAP-123" },
    });
    expect((await getLatestIssueRun(db, companyId, "PAP-123"))?.id).toBe(uuidAt(51));
  });

  it("scopes by agent and by since cutoff", async () => {
    const { companyId, makeAgent, makeIssue } = await seedCompany();
    const agentA = await makeAgent("A");
    const agentB = await makeAgent("B");
    const issueId = await makeIssue();
    const base = { companyId, issueId, invocationSource: "manual" as const, contextSnapshot: { issueId } };
    await ownerDb.insert(heartbeatRuns).values([
      { ...base, id: uuidAt(31), agentId: agentA, status: "failed", createdAt: new Date("2026-03-01T00:00:00Z") },
      { ...base, id: uuidAt(32), agentId: agentA, status: "failed", createdAt: new Date("2026-03-02T00:00:00Z") },
      { ...base, id: uuidAt(33), agentId: agentB, status: "failed", createdAt: new Date("2026-03-03T00:00:00Z") },
      // Created before the cutoff but finished after it.
      { ...base, id: uuidAt(34), agentId: agentB, status: "succeeded", createdAt: new Date("2026-03-01T00:00:00Z"), finishedAt: new Date("2026-03-04T00:00:00Z") },
    ]);

    expect((await getLatestIssueRun(db, companyId, issueId))?.id).toBe(uuidAt(33));
    expect((await getLatestIssueRunForAgent(db, companyId, issueId, agentA))?.id).toBe(uuidAt(32));
    expect((await getLatestIssueRunForAgent(db, companyId, issueId, agentB))?.id).toBe(uuidAt(33));

    const since = new Date("2026-03-02T12:00:00Z");
    expect((await getLatestIssueRunSince(db, companyId, issueId, agentA, since))).toBeNull();
    expect((await getLatestIssueRunSince(db, companyId, issueId, agentB, since))?.id).toBe(uuidAt(33));
    expect((await getLatestIssueRunSince(db, companyId, issueId, agentB, new Date("2026-03-03T12:00:00Z")))?.id).toBe(uuidAt(34));
  });

  describe("query plans under forced row-level security", () => {
    let companyId = "";
    let otherCompanyId = "";
    let targetIssue = "";
    let legacyIssue = "";

    beforeAll(async () => {
      const seeded = await seedCompany();
      const other = await seedCompany();
      companyId = seeded.companyId;
      otherCompanyId = other.companyId;
      const agentId = await seeded.makeAgent("A");
      const otherAgentId = await other.makeAgent("B");
      targetIssue = randomUUID();
      legacyIssue = randomUUID();
      // Production-like shape: thousands of runs for one company, ~3 per
      // issue, wide (TOASTed) jsonb snapshots, a block of runs with no issue
      // at all, and a handful of legacy rows with null issue_id.
      const seed = async (cid: string, aid: string, n: number) => {
        // Deterministic issue ids so the runs can reference real issue rows.
        await ownerDb.execute(sql`
          insert into issues (id, company_id, title)
          select md5(${cid} || g::text)::uuid, ${cid}::uuid, 'i' from generate_series(1, ${n}::int / 3) g
        `);
        await ownerDb.execute(sql`
          insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot, result_json)
          select gen_random_uuid(), ${cid}::uuid, ${aid}::uuid, 'failed', 'manual',
                 now() - (r || ' seconds')::interval,
                 md5(${cid} || ((r % (${n}::int / 3)) + 1)::text)::uuid,
                 jsonb_build_object('issueId', md5(${cid} || ((r % (${n}::int / 3)) + 1)::text)::uuid::text,
                   'wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 300) x)),
                 jsonb_build_object('wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 100) x))
          from generate_series(1, ${n}::int) r
        `);
      };
      await seed(companyId, agentId, 6000);
      await seed(otherCompanyId, otherAgentId, 2000);
      await ownerDb.execute(sql`
        insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, context_snapshot)
        select gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'succeeded', 'manual',
               now() - (g || ' seconds')::interval,
               jsonb_build_object('wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 300) x))
        from generate_series(1, 3000) g
      `);
      await ownerDb.execute(sql`
        insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot)
        select gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'failed', 'manual',
               now() - (g || ' days')::interval, null,
               jsonb_build_object('issueId', case when g = 1 then ${legacyIssue}::text else gen_random_uuid()::text end)
        from generate_series(1, 20) g
      `);
      const target = await ownerDb.execute(sql`select issue_id from heartbeat_runs where company_id = ${companyId}::uuid and issue_id is not null limit 1`);
      const targetRows = ((target as unknown as { rows?: unknown[] }).rows ?? target) as Array<{ issue_id: string }>;
      targetIssue = targetRows[0]!.issue_id;
      await ownerDb.execute(sql`analyze heartbeat_runs`);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    // Runs EXPLAIN (ANALYZE) as the RLS app role, once with the tenant
    // variable unset (sweep / background paths) and once bound to the company
    // (request paths via withCompanyScope).
    async function explain(querySql: string, params: unknown[], bindTenant: boolean) {
      const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
      try {
        if (bindTenant) await pg`select set_config('app.current_company_id', ${companyId}, false)`;
        const rows = await pg.unsafe(`explain (analyze, format json) ${querySql}`, params as never[]);
        return flattenPlan(rows);
      } finally {
        await pg.end();
      }
    }

    function expectIndexDriven(nodes: PlanNode[], indexName: string, condColumn: string) {
      const types = nodes.map((n) => n["Node Type"]);
      expect(types.filter((t) => t.includes("Seq Scan"))).toEqual([]);
      expect(types).not.toContain("Sort");
      expect(types).not.toContain("Incremental Sort");
      const scan = nodes.find((n) => n["Index Name"] === indexName);
      expect(scan, JSON.stringify(nodes, null, 1)).toBeDefined();
      expect(scan!["Index Cond"]).toContain(condColumn);
      // No node may discard more than a handful of rows.
      for (const n of nodes) expect(n["Rows Removed by Filter"] ?? 0).toBeLessThanOrEqual(5);
    }

    for (const bindTenant of [false, true]) {
      const label = bindTenant ? "tenant variable bound" : "tenant variable unset";

      it(`main branch uses an Index Cond on issue_id (${label})`, async () => {
        const conditions = issueMainConditions(companyId, targetIssue)!;
        const { sql: querySql, params } = buildLatestIssueRunQuery(db, conditions).toSQL();
        const nodes = await explain(querySql, params, bindTenant);
        expectIndexDriven(nodes, "heartbeat_runs_company_issue_created_id_idx", "issue_id");
      });

      it(`fallback branch uses the partial null-issue_id index (${label})`, async () => {
        const conditions = issueFallbackConditions(companyId, legacyIssue);
        const { sql: querySql, params } = buildLatestIssueRunQuery(db, conditions).toSQL();
        const nodes = await explain(querySql, params, bindTenant);
        // The jsonb test may only ever be a Filter, so assert on the index
        // chosen and on how few rows it had to discard.
        const types = nodes.map((n) => n["Node Type"]);
        expect(types.filter((t) => t.includes("Seq Scan"))).toEqual([]);
        const scan = nodes.find((n) => n["Index Name"] === "heartbeat_runs_company_null_issue_created_id_idx");
        expect(scan, JSON.stringify(nodes, null, 1)).toBeDefined();
        expect(scan!["Index Cond"]).toContain("company_id");
        for (const n of nodes) expect(n["Rows Removed by Filter"] ?? 0).toBeLessThanOrEqual(25);
      });
    }

    it("batched lookup returns exactly what the per-issue lookup returns", async () => {
      const ids = await ownerDb.execute(sql`select distinct issue_id from heartbeat_runs where company_id = ${companyId}::uuid and issue_id is not null limit 40`);
      const issueIds = (((ids as unknown as { rows?: unknown[] }).rows ?? ids) as Array<{ issue_id: string }>).map((r) => r.issue_id);
      const probe = [...issueIds, legacyIssue, "PAP-123", randomUUID()];
      const batched = await getLatestIssueRunsForIssues(db, companyId, probe);
      expect([...batched.keys()].sort()).toEqual([...new Set(probe)].sort());
      for (const id of probe) {
        expect(batched.get(id), id).toEqual(await getLatestIssueRun(db, companyId, id));
      }
      expect(batched.get(legacyIssue)).not.toBeNull();
      expect(batched.get("PAP-123")).toBeNull();
      // Tenant scoping: another company's id list finds nothing of this one.
      const foreign = await getLatestIssueRunsForIssues(db, otherCompanyId, probe);
      for (const id of issueIds) expect(foreign.get(id)).toBeNull();
      expect((await getLatestIssueRunsForIssues(db, companyId, [])).size).toBe(0);
    });

    for (const bindTenant of [false, true]) {
      const label = bindTenant ? "tenant variable bound" : "tenant variable unset";

      it(`batched main lookup descends the issue index once per issue, with no company-wide filter (${label})`, async () => {
        const ids = await ownerDb.execute(sql`select distinct issue_id from heartbeat_runs where company_id = ${companyId}::uuid and issue_id is not null limit 50`);
        const issueIds = (((ids as unknown as { rows?: unknown[] }).rows ?? ids) as Array<{ issue_id: string }>).map((r) => r.issue_id);
        const { sql: querySql, params } = (db as unknown as { dialect: { sqlToQuery: (q: unknown) => { sql: string; params: unknown[] } } })
          .dialect.sqlToQuery(batchMainWinnersSql(companyId, issueIds));
        const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
        try {
          if (bindTenant) await pg`select set_config('app.current_company_id', ${companyId}, false)`;
          const rows = await pg.unsafe(`explain (analyze, format json) ${querySql}`, params as never[]);
          const nodes = flattenPlan(rows);
          const types = nodes.map((n) => n["Node Type"]);
          expect(types.filter((t) => t.includes("Seq Scan"))).toEqual([]);
          const scan = nodes.find((n) => n["Index Name"] === "heartbeat_runs_company_issue_created_id_idx");
          expect(scan, JSON.stringify(nodes, null, 1)).toBeDefined();
          expect(scan!["Index Cond"]).toContain("issue_id");
          expect(scan!["Index Cond"]).toContain("company_id");
          // One index descent per requested issue (nested-loop inner side).
          expect((scan as unknown as { "Actual Loops": number })["Actual Loops"]).toBe(issueIds.length);
          expect(types).not.toContain("Sort");
          for (const n of nodes) expect(n["Rows Removed by Filter"] ?? 0).toBe(0);
        } finally {
          await pg.end();
        }
      });

      it(`batched fallback scans only the partial null-issue_id index (${label})`, async () => {
        const { sql: querySql, params } = buildBatchFallbackQuery(db, companyId, [legacyIssue, randomUUID(), randomUUID()]).toSQL();
        const nodes = await explain(querySql, params, bindTenant);
        const types = nodes.map((n) => n["Node Type"]);
        expect(types.filter((t) => t.includes("Seq Scan"))).toEqual([]);
        const scan = nodes.find((n) => n["Index Name"] === "heartbeat_runs_company_null_issue_created_id_idx");
        expect(scan, JSON.stringify(nodes, null, 1)).toBeDefined();
        expect(scan!["Index Cond"]).toContain("company_id");
        for (const n of nodes) expect(n["Rows Removed by Filter"] ?? 0).toBeLessThanOrEqual(25);
      });
    }

    it("regression: the old jsonb-expression shape gets NO index condition on the expression under RLS", async () => {
      // WHY the lookups no longer filter on `context_snapshot ->> 'issueId'`:
      // under row-level security the planner only turns a user qual into an
      // index condition if every function in it is LEAKPROOF (otherwise the
      // qual could leak rows the policy hides). `->>` on jsonb
      // (jsonb_object_field_text) is not leakproof and RDS never gives us the
      // superuser needed to flag it, so an expression index over it is dead
      // weight for the app role: Postgres scans by company_id and filters
      // every run, detoasting the jsonb. If this assertion starts failing the
      // planner changed (good) -- do NOT "fix" the helper back to the jsonb
      // predicate without re-checking this plan as the RLS app role.
      const oldSql = `select id, context_snapshot, result_json from heartbeat_runs
        where company_id = $1 and context_snapshot ->> 'issueId' = $2
        order by created_at desc nulls last, id desc nulls last limit 1`;
      const nodes = await explain(oldSql, [companyId, targetIssue], false);
      for (const n of nodes) {
        expect(n["Index Cond"] ?? "").not.toContain("issueId");
        expect(n["Index Name"]).not.toBe("heartbeat_runs_company_ctx_issue_created_id_idx");
        expect(n["Index Name"]).not.toBe("heartbeat_runs_company_ctx_issue_created_idx");
      }
      expect(nodes.some((n) => (n.Filter ?? "").includes("issueId"))).toBe(true);
      expect(nodes.some((n) => (n["Rows Removed by Filter"] ?? 0) > 100)).toBe(true);
    });
  });

  describe("sweep call volume", () => {
    // Counts statements the helpers send through drizzle for ~300 open issues
    // across 3 companies: the old shape is one main + one fallback statement
    // per issue; the batched shape is a handful per company chunk.
    function countStatements<T extends object>(target: T) {
      const counter = { n: 0 };
      const wrapped = new Proxy(target, {
        get(t, prop, receiver) {
          const value = Reflect.get(t, prop, receiver);
          if (typeof value === "function" && ["select", "selectDistinctOn", "execute"].includes(String(prop))) {
            return (...args: unknown[]) => { counter.n += 1; return (value as (...a: unknown[]) => unknown).apply(t, args); };
          }
          return value;
        },
      });
      return { wrapped, counter };
    }

    it("replaces 2 statements per issue with 3 per company chunk and returns identical rows", async () => {
      const perCompany = 100;
      const companiesSeeded: Array<{ companyId: string; issueIds: string[] }> = [];
      for (let c = 0; c < 3; c += 1) {
        const { companyId, makeAgent } = await seedCompany();
        const agentId = await makeAgent("A");
        const issueIds = Array.from({ length: perCompany }, () => randomUUID());
        await ownerDb.insert(issues).values(issueIds.map((id) => ({ id, companyId, title: "Open", status: "in_progress" })));
        await ownerDb.insert(heartbeatRuns).values(issueIds.flatMap((issueId, i) =>
          [0, 1, 2].map((k) => ({
            id: randomUUID(), companyId, agentId, status: k === 2 ? "succeeded" : "failed", invocationSource: "manual",
            createdAt: new Date(Date.UTC(2026, 0, 1 + k, 0, 0, i)), issueId,
            contextSnapshot: { issueId },
          }))));
        companiesSeeded.push({ companyId, issueIds });
      }

      const before = countStatements(db);
      const expected = new Map<string, unknown>();
      for (const { companyId, issueIds } of companiesSeeded) {
        for (const id of issueIds) expected.set(id, await getLatestIssueRun(before.wrapped, companyId, id));
      }
      const after = countStatements(db);
      const CHUNK = 50;
      for (const { companyId, issueIds } of companiesSeeded) {
        for (let i = 0; i < issueIds.length; i += CHUNK) {
          const got = await getLatestIssueRunsForIssues(after.wrapped, companyId, issueIds.slice(i, i + CHUNK));
          for (const [id, run] of got) expect(run).toEqual(expected.get(id));
        }
      }
      console.info(`latest-run statements per tick for 300 open issues: before=${before.counter.n} after=${after.counter.n}`);
      expect(before.counter.n).toBe(600);
      expect(after.counter.n).toBe(18);
    });
  });
});
