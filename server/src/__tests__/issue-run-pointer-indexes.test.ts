import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildIssueReleaseLockQuery } from "../modules/wake-queue/adapters/issue-release-lock.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres issue index tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

// Mirrors production: NOSUPERUSER, NOBYPASSRLS app role, RLS ENABLED and FORCED
// on the tenant tables. The default test connection is the initdb superuser,
// which bypasses RLS and hides the planner behaviour pinned down here.
const APP_ROLE = "issue_index_app_role";
const APP_ROLE_PASSWORD = "issue_index_app_role_password";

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

describeEmbeddedPostgres("issue run-pointer and issue-number indexes (RLS app role)", () => {
  let ownerDb!: ReturnType<typeof createDb>;
  let db!: ReturnType<typeof createDb>;
  let appUrl = "";
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-issue-index-");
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
      for (const table of ["heartbeat_runs", "issues"]) {
        const [row] = await pg`select relrowsecurity, relforcerowsecurity from pg_class where oid = ${table}::regclass`;
        expect(row, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      }
    } finally {
      await pg.end();
    }
  });

  describe("query plans under forced row-level security", () => {
    let companyId = "";
    let agentId = "";
    let targetIssue = "";
    let pointerRunId = "";

    beforeAll(async () => {
      const seeded = await seedCompany();
      const other = await seedCompany();
      companyId = seeded.companyId;
      agentId = seeded.agentId;
      // Production-like shape: thousands of issues per company, most with no run pointer.
      const seed = async (cid: string, n: number) => {
        await ownerDb.execute(sql`
          insert into issues (id, company_id, title, issue_number)
          select md5(${cid} || g::text)::uuid, ${cid}::uuid, 'i', g from generate_series(1, ${n}::int) g
        `);
      };
      await seed(companyId, 2000);
      await seed(other.companyId, 700);
      const t = await ownerDb.execute(sql`select md5(${companyId} || '7')::uuid::text as id`);
      targetIssue = (((t as unknown as { rows?: Array<{ id: string }> }).rows ?? t) as Array<{ id: string }>)[0]!.id;
      // One issue holds a run pointer; the rest do not.
      pointerRunId = (await ownerDb.insert(heartbeatRuns).values({
        id: randomUUID(), companyId, agentId, status: "running", invocationSource: "manual",
        issueId: targetIssue, contextSnapshot: { issueId: targetIssue },
      }).returning({ id: heartbeatRuns.id }))[0]!.id;
      await ownerDb.execute(sql`update issues set execution_run_id = ${pointerRunId}::uuid where id = ${targetIssue}::uuid`);
      await ownerDb.execute(sql`analyze heartbeat_runs`);
      await ownerDb.execute(sql`analyze issues`);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    const tenants = [
      ["tenant variable unset", () => null],
      ["tenant variable bound", () => companyId],
    ] as const;

    for (const [label, tenant] of tenants) {
      it(`release lock OR-lookup is a BitmapOr over indexed uuid columns (${label})`, async () => {
        for (const contextIssue of [targetIssue, null]) {
          const q = dialect.sqlToQuery(buildIssueReleaseLockQuery(companyId, pointerRunId, contextIssue));
          const nodes = await explain(q.sql, q.params, tenant());
          const names = nodes.map((n) => n["Index Name"]).filter(Boolean);
          expect(nodes.map((n) => n["Node Type"]).filter((t) => t.includes("Seq Scan"))).toEqual([]);
          expect(names, JSON.stringify(nodes, null, 1)).toContain("issues_company_execution_run_idx");
          expect(names).toContain("issues_company_checkout_run_idx");
          if (contextIssue) expect(nodes.map((n) => n["Node Type"])).toContain("BitmapOr");
        }
      });

      it(`max(issue_number) is a one-row index probe (${label})`, async () => {
        const nodes = await explain(
          `select coalesce(max(issue_number), 0) from issues where company_id = $1`, [companyId], tenant(),
        );
        expect(nodes.map((n) => n["Node Type"]).filter((t) => t.includes("Seq Scan"))).toEqual([]);
        const scan = nodes.find((n) => n["Index Name"] === "issues_company_issue_number_idx");
        expect(scan, JSON.stringify(nodes, null, 1)).toBeDefined();
        expect(["Index Only Scan", "Index Scan"]).toContain(scan!["Node Type"]);
      });
    }

    it("regression: without the run-pointer indexes the release lock filters the company's issues", async () => {
      const owner = postgres(tempDb!.connectionString, { max: 1, onnotice: () => {} });
      try {
        await owner.unsafe(`drop index issues_company_execution_run_idx`);
        await owner.unsafe(`drop index issues_company_checkout_run_idx`);
        const q = dialect.sqlToQuery(buildIssueReleaseLockQuery(companyId, pointerRunId, targetIssue));
        const nodes = await explain(q.sql, q.params, companyId);
        expect(nodes.map((n) => n["Node Type"])).not.toContain("BitmapOr");
        expect(removedByFilter(nodes, "issues")).toBeGreaterThan(1000);
      } finally {
        await owner.unsafe(`CREATE INDEX IF NOT EXISTS "issues_company_execution_run_idx" ON "issues" USING btree ("company_id","execution_run_id") WHERE "issues"."execution_run_id" IS NOT NULL`);
        await owner.unsafe(`CREATE INDEX IF NOT EXISTS "issues_company_checkout_run_idx" ON "issues" USING btree ("company_id","checkout_run_id") WHERE "issues"."checkout_run_id" IS NOT NULL`);
        await owner.end();
      }
    });

    it("the release lock returns the context issue and every pointer holder, in id order", async () => {
      const second = randomUUID();
      await ownerDb.insert(issues).values({ id: second, companyId, title: "pointer", checkoutRunId: pointerRunId });
      const unrelated = randomUUID();
      await ownerDb.insert(issues).values({ id: unrelated, companyId, title: "unrelated" });
      const rows = await db.transaction(async (tx) => {
        const res = await tx.execute(buildIssueReleaseLockQuery(companyId, pointerRunId, targetIssue));
        return ((res as unknown as { rows?: Array<{ id: string }> }).rows ?? res) as Array<{ id: string }>;
      });
      const got = rows.map((r) => r.id);
      expect(got).toEqual([targetIssue, second].sort());
      expect(got).not.toContain(unrelated);
      const noContext = await db.transaction(async (tx) => {
        const res = await tx.execute(buildIssueReleaseLockQuery(companyId, pointerRunId, null));
        return ((res as unknown as { rows?: Array<{ id: string }> }).rows ?? res) as Array<{ id: string }>;
      });
      expect(noContext.map((r) => r.id)).toEqual([targetIssue, second].sort());
    });
  });
});
