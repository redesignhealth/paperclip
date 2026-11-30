import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issueComments, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  buildConsumedWakeCommentRunsQuery,
  selectUnconsumedSavedComments,
} from "../services/saved-comment-consumption.js";
import { issueFallbackConditions, issueMainConditions } from "../services/recovery/latest-issue-run.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres saved-comment consumption tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

// Mirrors production: NOSUPERUSER, NOBYPASSRLS app role, RLS ENABLED and FORCED
// on the tenant tables. The default test connection is the initdb superuser,
// which bypasses RLS and hides the planner behaviour pinned down here.
const APP_ROLE = "saved_comment_app_role";
const APP_ROLE_PASSWORD = "saved_comment_app_role_password";

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  Filter?: string;
  "Rows Removed by Filter"?: number;
  "Shared Hit Blocks"?: number;
  Plans?: PlanNode[];
};

function flattenPlan(rows: unknown[]): PlanNode[] {
  const root = (rows[0] as Record<string, unknown>)["QUERY PLAN"] as Array<{ Plan: PlanNode }>;
  const nodes: PlanNode[] = [];
  const walk = (n: PlanNode) => { nodes.push(n); n.Plans?.forEach(walk); };
  walk(root[0]!.Plan);
  return nodes;
}

const removedByFilter = (nodes: PlanNode[], relation: string) =>
  nodes.filter((n) => n["Relation Name"] === relation).reduce((sum, n) => sum + (n["Rows Removed by Filter"] ?? 0), 0);

const dialect = new PgDialect();

/** The pre-fix correlated statement, verbatim, for before/after comparison. */
function legacyConsumedQuery(companyId: string, issueId: string, ids: string[]) {
  const idList = sql.join(ids.map((id) => sql`${id}`), sql`, `);
  return dialect.sqlToQuery(sql`
    select "id" from "issue_comments" where ("issue_comments"."company_id" = ${companyId}
      and "issue_comments"."issue_id" = ${issueId}
      and "issue_comments"."id" in (${idList})
      and "issue_comments"."author_type" = ${"user"}
      and "issue_comments"."deleted_at" is null
      and not exists (select 1 from "heartbeat_runs" consumed where consumed.company_id = ${companyId}
      and consumed.context_snapshot->>'issueId' = ${issueId}
      and not (consumed.status = 'cancelled' and consumed.started_at is null)
      and (consumed.context_snapshot->>'wakeCommentId' = "issue_comments"."id"::text
        or consumed.context_snapshot->'wakeCommentIds' @> jsonb_build_array("issue_comments"."id"::text))))
  `);
}

describeEmbeddedPostgres("saved-comment consumption lookup (RLS app role)", () => {
  let ownerDb!: ReturnType<typeof createDb>;
  let db!: ReturnType<typeof createDb>;
  let appUrl = "";
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-saved-comment-");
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
    await Promise.allSettled([ownerDb?.$client.end({ timeout: 1 }), db?.$client.end({ timeout: 1 })]);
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

  async function explain(querySql: string, params: unknown[], companyId: string | null) {
    const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
    try {
      if (companyId) await pg`select set_config('app.current_company_id', ${companyId}, false)`;
      const rows = await pg.unsafe(`explain (analyze, buffers, format json) ${querySql}`, params as never[]);
      return flattenPlan(rows);
    } finally {
      await pg.end();
    }
  }

  it("runs as a non-superuser, non-BYPASSRLS role with RLS forced", async () => {
    const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
    try {
      const [role] = await pg`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
      expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
      for (const table of ["heartbeat_runs", "issues", "issue_comments"]) {
        const [row] = await pg`select relrowsecurity, relforcerowsecurity from pg_class where oid = ${table}::regclass`;
        expect(row, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      }
    } finally {
      await pg.end();
    }
  });

  describe("selectUnconsumedSavedComments", () => {
    it("matches the legacy correlated query on every consumption shape", async () => {
      const { companyId, agentId, makeIssue } = await seedCompany();
      const issueId = await makeIssue();
      const otherIssueId = await makeIssue();
      const comment = async (opts: { issue?: string; authorType?: string; deleted?: boolean } = {}) => {
        const id = randomUUID();
        await ownerDb.insert(issueComments).values({
          id, companyId, issueId: opts.issue ?? issueId, authorType: opts.authorType ?? "user", body: "hi",
          deletedAt: opts.deleted ? new Date() : null,
        });
        return id;
      };
      const run = (values: Record<string, unknown>) =>
        ownerDb.insert(heartbeatRuns).values({
          id: randomUUID(), companyId, agentId, status: "succeeded", invocationSource: "manual",
          ...values,
        } as never);

      const free = await comment();
      const byWakeId = await comment();
      const byWakeIds = await comment();
      const byLegacyNullIssueId = await comment();
      const byCancelledUnstarted = await comment();
      const byCancelledStarted = await comment();
      const byOtherIssueRun = await comment();
      const agentAuthored = await comment({ authorType: "agent" });
      const deleted = await comment({ deleted: true });
      const stringNotArray = await comment();

      await run({ issueId, contextSnapshot: { issueId, wakeCommentId: byWakeId } });
      await run({ issueId, contextSnapshot: { issueId, wakeCommentIds: [randomUUID(), byWakeIds] } });
      await run({ issueId: null, contextSnapshot: { issueId, wakeCommentId: byLegacyNullIssueId } });
      await run({ issueId, status: "cancelled", startedAt: null, contextSnapshot: { issueId, wakeCommentId: byCancelledUnstarted } });
      await run({ issueId, status: "cancelled", startedAt: new Date(), contextSnapshot: { issueId, wakeCommentId: byCancelledStarted } });
      await run({ issueId: otherIssueId, contextSnapshot: { issueId: otherIssueId, wakeCommentId: byOtherIssueRun } });
      // jsonb containment never matches a scalar against an array.
      await run({ issueId, contextSnapshot: { issueId, wakeCommentIds: stringNotArray } });

      const ids = [free, byWakeId, byWakeIds, byLegacyNullIssueId, byCancelledUnstarted, byCancelledStarted,
        byOtherIssueRun, agentAuthored, deleted, stringNotArray];
      const legacy = legacyConsumedQuery(companyId, issueId, ids);
      const legacyRows = await ownerDb.execute(sql.raw(legacy.sql.replace(/\$(\d+)/g, (_, n) => `'${String(legacy.params[Number(n) - 1])}'`)));
      const legacyIds = (((legacyRows as unknown as { rows?: Array<{ id: string }> }).rows ?? legacyRows) as Array<{ id: string }>)
        .map((r) => r.id).sort();

      const next = (await selectUnconsumedSavedComments(db, companyId, issueId, ids)).map((r) => r.id).sort();
      expect(next).toEqual(legacyIds);
      // byOtherIssueRun is a comment on THIS issue that only another issue's run named.
      expect(next).toEqual([free, byCancelledUnstarted, stringNotArray, byOtherIssueRun].sort());
      // other-issue comments are still scoped out by issue_id
      expect(await selectUnconsumedSavedComments(db, companyId, otherIssueId, [byOtherIssueRun])).toEqual([]);
    });

    it("does not let a run in another company consume a comment", async () => {
      const a = await seedCompany();
      const b = await seedCompany();
      const issueA = await a.makeIssue();
      const commentId = randomUUID();
      await ownerDb.insert(issueComments).values({ id: commentId, companyId: a.companyId, issueId: issueA, authorType: "user", body: "x" });
      // A run in another company that names the same issue and comment must not consume it.
      await ownerDb.insert(heartbeatRuns).values({
        id: randomUUID(), companyId: b.companyId, agentId: b.agentId, status: "succeeded", invocationSource: "manual",
        contextSnapshot: { issueId: issueA, wakeCommentId: commentId },
      });
      expect((await selectUnconsumedSavedComments(db, a.companyId, issueA, [commentId])).map((r) => r.id)).toEqual([commentId]);
    });
  });

  describe("query plans under forced row-level security", () => {
    let companyId = "";
    let agentId = "";
    let targetIssue = "";
    let legacyIssue = "";
    let commentIds: string[] = [];

    beforeAll(async () => {
      const seeded = await seedCompany();
      const other = await seedCompany();
      companyId = seeded.companyId;
      agentId = seeded.agentId;
      // Production-like shape: thousands of runs for one company with wide
      // (TOASTed) snapshots, a few runs per issue, and thousands of issues.
      const seed = async (cid: string, aid: string, n: number) => {
        await ownerDb.execute(sql`
          insert into issues (id, company_id, title, issue_number)
          select md5(${cid} || g::text)::uuid, ${cid}::uuid, 'i', g from generate_series(1, ${n}::int / 3) g
        `);
        await ownerDb.execute(sql`
          insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot)
          select gen_random_uuid(), ${cid}::uuid, ${aid}::uuid, 'succeeded', 'manual',
                 now() - (r || ' seconds')::interval,
                 md5(${cid} || ((r % (${n}::int / 3)) + 1)::text)::uuid,
                 jsonb_build_object('issueId', md5(${cid} || ((r % (${n}::int / 3)) + 1)::text)::uuid::text,
                   'wide', repeat(md5(r::text), 300))
          from generate_series(1, ${n}::int) r
        `);
      };
      await seed(companyId, agentId, 6000);
      await seed(other.companyId, other.agentId, 2000);
      targetIssue = (await ownerDb.execute(sql`select md5(${companyId} || '7')::text as id`) as unknown as Array<{ id: string }>)[0]?.id
        ?? "";
      // md5() text is not uuid-formatted: derive the uuid form the seed used.
      const t = await ownerDb.execute(sql`select md5(${companyId} || '7')::uuid::text as id`);
      targetIssue = (((t as unknown as { rows?: Array<{ id: string }> }).rows ?? t) as Array<{ id: string }>)[0]!.id;
      legacyIssue = randomUUID();
      await ownerDb.execute(sql`
        insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot)
        select gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'failed', 'manual',
               now() - (g || ' days')::interval, null,
               jsonb_build_object('issueId', case when g = 1 then ${legacyIssue}::text else gen_random_uuid()::text end)
        from generate_series(1, 20) g
      `);
      // Saved comments on the target issue, one consumed by a run.
      commentIds = [randomUUID(), randomUUID(), randomUUID()];
      await ownerDb.insert(issueComments).values(commentIds.map((id) => ({
        id, companyId, issueId: targetIssue, authorType: "user", body: "b".repeat(500),
      })));
      // Many comments on other issues so (company_id, issue_id) must be used.
      await ownerDb.execute(sql`
        insert into issue_comments (id, company_id, issue_id, author_type, body)
        select gen_random_uuid(), ${companyId}::uuid, md5(${companyId} || ((g % 2000) + 1)::text)::uuid, 'user', repeat('c', 500)
        from generate_series(1, 6000) g
      `);
      await ownerDb.execute(sql`analyze heartbeat_runs`);
      await ownerDb.execute(sql`analyze issues`);
      await ownerDb.execute(sql`analyze issue_comments`);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    const tenants = [
      ["tenant variable unset", () => null],
      ["tenant variable bound", () => companyId],
    ] as const;

    for (const [label, tenant] of tenants) {
      it(`consumed-runs main branch is index-bounded on issue_id (${label})`, async () => {
        const { sql: q, params } = buildConsumedWakeCommentRunsQuery(db, issueMainConditions(companyId, targetIssue)!).toSQL();
        const nodes = await explain(q, params, tenant());
        expect(nodes.map((n) => n["Node Type"]).filter((t) => t.includes("Seq Scan"))).toEqual([]);
        // Index Scan nodes carry "Index Cond"; Bitmap Heap Scans carry the condition on their child Bitmap Index Scan.
        const conds = nodes.map((n) => n["Index Cond"]).filter((c): c is string => Boolean(c));
        expect(conds.some((c) => c.includes("issue_id")), JSON.stringify(nodes, null, 1)).toBe(true);
      });

      it(`consumed-runs fallback branch is index-bounded on the legacy null-issue_id set (${label})`, async () => {
        const { sql: q, params } = buildConsumedWakeCommentRunsQuery(db, issueFallbackConditions(companyId, legacyIssue)).toSQL();
        const nodes = await explain(q, params, tenant());
        expect(nodes.map((n) => n["Node Type"]).filter((t) => t.includes("Seq Scan"))).toEqual([]);
        const conds = nodes.map((n) => n["Index Cond"]).filter((c): c is string => Boolean(c));
        expect(conds.some((c) => c.includes("company_id")), JSON.stringify(nodes, null, 1)).toBe(true);
      });
    }

    it("regression: the legacy correlated jsonb query filters the whole company's runs under RLS", async () => {
      const q = legacyConsumedQuery(companyId, targetIssue, commentIds);
      const nodes = await explain(q.sql, q.params as unknown[], companyId);
      // `->>` is not LEAKPROOF: it can only be a Filter, so the planner
      // detoasts and discards (nearly) every run of the company per comment.
      const runScans = nodes.filter((n) => n["Relation Name"] === "heartbeat_runs");
      expect(runScans.length).toBeGreaterThan(0);
      expect(runScans.every((n) => !(n["Index Cond"] ?? "").includes("issueId"))).toBe(true);
      expect(removedByFilter(nodes, "heartbeat_runs")).toBeGreaterThan(1000);
    });

  });
});
