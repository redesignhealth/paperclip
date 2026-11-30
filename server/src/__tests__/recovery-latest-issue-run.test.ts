import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import {
  buildLatestIssueRunQuery,
  getLatestIssueRun,
  issueConditions,
  getLatestIssueRunForAgent,
  getLatestIssueRunSince,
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

type PlanNode = { "Node Type": string; "Index Name"?: string; Plans?: PlanNode[] };

describeEmbeddedPostgres("recovery latest-issue-run lookups", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-latest-issue-run-");
    db = createDb(tempDb.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const makeAgent = async (name: string) => {
      const id = randomUUID();
      await db.insert(agents).values({
        id, companyId, name, role: "engineer", status: "active",
        adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
      });
      return id;
    };
    return { companyId, makeAgent };
  }

  const uuidAt = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

  it("returns the newest run for the issue, breaking created_at ties by id", async () => {
    const { companyId, makeAgent } = await seedCompany();
    const agentId = await makeAgent("A");
    const issueId = randomUUID();
    const otherIssueId = randomUUID();
    const t0 = new Date("2026-01-01T00:00:00Z");
    const t1 = new Date("2026-01-02T00:00:00Z");
    const insert = (id: string, issue: string, createdAt: Date, status = "failed") =>
      db.insert(heartbeatRuns).values({
        id, companyId, agentId, status, invocationSource: "manual", createdAt,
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
    expect(await getLatestIssueRun(db, randomUUID(), issueId)).toBeNull();
  });

  it("scopes by agent and by since cutoff", async () => {
    const { companyId, makeAgent } = await seedCompany();
    const agentA = await makeAgent("A");
    const agentB = await makeAgent("B");
    const issueId = randomUUID();
    const base = { companyId, invocationSource: "manual" as const, contextSnapshot: { issueId } };
    await db.insert(heartbeatRuns).values([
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
    // 33 and 34 both qualify (created / finished after cutoff); 33 is newer by created_at.
    expect((await getLatestIssueRunSince(db, companyId, issueId, agentB, since))?.id).toBe(uuidAt(33));
    expect((await getLatestIssueRunSince(db, companyId, issueId, agentB, new Date("2026-03-03T12:00:00Z")))?.id).toBe(uuidAt(34));
  });

  it("plans the latest-run query on the (company, issue, created_at, id) index", async () => {
    const { companyId, makeAgent } = await seedCompany();
    const agentId = await makeAgent("A");
    const targetIssue = randomUUID();
    // Many runs across many issues so a company-wide created_at walk is a real alternative.
    await db.execute(sql`
      insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, context_snapshot)
      select gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'failed', 'manual',
             now() - (g || ' seconds')::interval,
             jsonb_build_object('issueId', 'issue-' || (g % 500))
      from generate_series(1, 5000) g
    `);
    await db.execute(sql`
      insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, context_snapshot)
      values (gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'failed', 'manual',
              now() - interval '1 day', jsonb_build_object('issueId', ${targetIssue}::text))
    `);
    await db.execute(sql`analyze heartbeat_runs`);

    const { sql: querySql, params } = buildLatestIssueRunQuery(db, issueConditions(companyId, targetIssue)).toSQL();
    const pg = postgres(tempDb!.connectionString, { max: 1 });
    let rows;
    try {
      rows = await pg.unsafe(`explain (format json) ${querySql}`, params as never[]);
    } finally {
      await pg.end();
    }
    const root = (rows[0] as Record<string, unknown>)["QUERY PLAN"] as Array<{ Plan: PlanNode }>;
    const nodes: PlanNode[] = [];
    const walk = (n: PlanNode) => { nodes.push(n); n.Plans?.forEach(walk); };
    walk(root[0]!.Plan);
    const types = nodes.map((n) => n["Node Type"]);
    expect(types).not.toContain("Sort");
    expect(types).not.toContain("Incremental Sort");
    expect(nodes.map((n) => n["Index Name"])).toContain("heartbeat_runs_company_ctx_issue_created_id_idx");
  });
});
