import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, gte, isNull, or, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agentWakeupRequests, agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, heartbeatRuns, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { buildStrandedQueuesQuery } from "../services/heartbeat/stranded-queues-query.js";
import {
  buildLatestIssueRunRowQuery,
  getLatestIssueRunRow,
  issueRowFallbackConditions,
  issueRowMainConditions,
} from "../services/recovery/latest-issue-run.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

// The app connects as a NOSUPERUSER, NOBYPASSRLS role and the tenant tables
// have row-level security ENABLED and FORCED; the initdb superuser would hide
// the planner behaviour these tests pin down.
const APP_ROLE = "hotq_c_app_role";
const APP_ROLE_PASSWORD = "hotq_c_app_role_password";

type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Index Cond"?: string;
  "Join Filter"?: string;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Join Filter"?: number;
  "Shared Hit Blocks"?: number;
  "Shared Read Blocks"?: number;
  Plans?: PlanNode[];
};

function flattenPlan(rows: unknown[]): { nodes: PlanNode[]; buffers: number } {
  const root = (rows[0] as Record<string, unknown>)["QUERY PLAN"] as Array<{ Plan: PlanNode }>;
  const nodes: PlanNode[] = [];
  const walk = (n: PlanNode) => { nodes.push(n); n.Plans?.forEach(walk); };
  walk(root[0]!.Plan);
  const top = root[0]!.Plan;
  return { nodes, buffers: (top["Shared Hit Blocks"] ?? 0) + (top["Shared Read Blocks"] ?? 0) };
}

describeEmbeddedPostgres("stranded-queue sweep and latest-run row lookup (RLS app role)", () => {
  let ownerDb!: ReturnType<typeof createDb>;
  let db!: ReturnType<typeof createDb>;
  let appUrl = "";
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-hotq-c-");
    ownerDb = createDb(tempDb.connectionString);
    const owner = postgres(tempDb.connectionString, { max: 1, onnotice: () => {} });
    try {
      await owner.unsafe(`DO $$ BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
          CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_ROLE_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
        END IF;
      END $$`);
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

  afterAll(async () => { await tempDb?.cleanup(); });

  async function seedCompany(prefixSeed: string) {
    const companyId = randomUUID();
    await ownerDb.insert(companies).values({
      id: companyId, name: prefixSeed, issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    const agentId = randomUUID();
    await ownerDb.insert(agents).values({
      id: agentId, companyId, name: "A", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    return { companyId, agentId };
  }

  it("runs as a non-superuser, non-BYPASSRLS role with RLS forced on the tables under test", async () => {
    const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
    try {
      const [role] = await pg`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
      expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
      for (const table of ["heartbeat_runs", "agent_wakeup_requests", "issues"]) {
        const [row] = await pg`select relrowsecurity, relforcerowsecurity from pg_class where oid = ${table}::regclass`;
        expect(row).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
      }
    } finally {
      await pg.end();
    }
  });

  // The pre-change statement, verbatim, as the oracle for behaviour.
  const oldStranded = (cutoff: Date | null) => db.select({ wake: agentWakeupRequests })
    .from(agentWakeupRequests)
    .innerJoin(issues, and(eq(issues.companyId, agentWakeupRequests.companyId),
      sql`${issues.id}::text = ${agentWakeupRequests.payload}->>'issueId'`,
      or(eq(issues.assigneeAgentId, agentWakeupRequests.agentId),
        sql`${agentWakeupRequests.payload} #>> '{_paperclipWakeContext,wakeReason}' = 'issue_comment_mentioned'`)))
    .innerJoin(companies, and(eq(companies.id, issues.companyId), eq(companies.status, "active")))
    .where(and(eq(agentWakeupRequests.status, "deferred_issue_execution"),
      isNull(issues.executionRunId),
      or(and(
        sql`jsonb_typeof(${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}') = 'array'`,
        sql`${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}' <> '[]'::jsonb`,
      ), sql`${agentWakeupRequests.payload}->>'mutation' = 'interaction'`),
      sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is null`,
      sql`NOT EXISTS (SELECT 1 FROM heartbeat_runs live_issue_run
        WHERE live_issue_run.company_id = ${issues.companyId}
          AND (live_issue_run.context_snapshot->>'issueId' = ${issues.id}::text
            OR live_issue_run.native_issue_id = ${issues.id})
          AND live_issue_run.status IN ('queued', 'running', 'scheduled_retry'))`,
      cutoff ? gte(agentWakeupRequests.requestedAt, cutoff) : undefined))
    .orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);

const oldLatest = (companyId: string, issueId: string) => db.select().from(heartbeatRuns).where(and(
  eq(heartbeatRuns.companyId, companyId),
  sql`${heartbeatRuns.contextSnapshot}->>'issueId' = ${issueId}`,
  or(isNull(heartbeatRuns.nativeIssueId), sql`${heartbeatRuns.nativeIssueId}::text = ${issueId}`),
)).orderBy(desc(heartbeatRuns.createdAt), desc(heartbeatRuns.id)).limit(1);

  describe("stranded deferred wakes", () => {
    it("returns exactly the rows the old statement returned, in the same order", async () => {
      const a = await seedCompany("stranded-a");
      const b = await seedCompany("stranded-b");
      const mkIssue = async (c: { companyId: string; agentId: string }, extra: Record<string, unknown> = {}) => {
        const id = randomUUID();
        await ownerDb.insert(issues).values({ id, companyId: c.companyId, title: "I", assigneeAgentId: c.agentId, ...extra });
        return id;
      };
      const wake = async (c: { companyId: string; agentId: string }, issueId: string, n: number, payload: Record<string, unknown>, status = "deferred_issue_execution") => {
        const id = randomUUID();
        await ownerDb.insert(agentWakeupRequests).values({
          id, companyId: c.companyId, agentId: c.agentId, source: "automation", status,
          payload: { issueId, ...payload }, requestedAt: new Date(Date.now() - 1000 * n), updatedAt: new Date(Date.now() - 1000 * n),
        });
        return id;
      };
      const comments = { _paperclipWakeContext: { wakeCommentIds: [randomUUID()] } };
      const strandedIssue = await mkIssue(a);
      const strandedWake = await wake(a, strandedIssue, 50, comments);
      const interactionIssue = await mkIssue(a);
      const interactionWake = await wake(a, interactionIssue, 40, { mutation: "interaction" });
      const otherCompanyIssue = await mkIssue(b);
      const otherCompanyWake = await wake(b, otherCompanyIssue, 30, comments);
      // Excluded: live run on the issue (via context snapshot), lock held, wrong assignee, interrupt marker,
      // no comment ids, non-deferred status, non-uuid issue key.
      const liveIssue = await mkIssue(a);
      await wake(a, liveIssue, 25, comments);
      await ownerDb.insert(heartbeatRuns).values({ companyId: a.companyId, agentId: a.agentId, status: "queued", invocationSource: "manual", contextSnapshot: { issueId: liveIssue } });
      const nativeLiveIssue = await mkIssue(a);
      await wake(a, nativeLiveIssue, 24, comments);
      await ownerDb.insert(heartbeatRuns).values({ companyId: a.companyId, agentId: a.agentId, status: "running", invocationSource: "manual", nativeIssueId: nativeLiveIssue, contextSnapshot: {} });
      const lockedRun = randomUUID();
      await ownerDb.insert(heartbeatRuns).values({ id: lockedRun, companyId: a.companyId, agentId: a.agentId, status: "succeeded", invocationSource: "manual", contextSnapshot: {} });
      const lockedIssue = await mkIssue(a, { executionRunId: lockedRun });
      await wake(a, lockedIssue, 23, comments);
      const otherAgentIssue = await mkIssue(a, { assigneeAgentId: null });
      await wake(a, otherAgentIssue, 22, comments);
      const mentionedIssue = await mkIssue(a, { assigneeAgentId: null });
      const mentionedWake = await wake(a, mentionedIssue, 21, { _paperclipWakeContext: { wakeCommentIds: [randomUUID()], wakeReason: "issue_comment_mentioned" } });
      await wake(a, await mkIssue(a), 20, { ...comments, queuedCommentInterrupt: { actorId: "u" } });
      await wake(a, await mkIssue(a), 19, { _paperclipWakeContext: { wakeCommentIds: [] } });
      await wake(a, await mkIssue(a), 18, comments, "completed");
      await wake(a, "PAP-123", 17, comments);
      await wake(a, randomUUID(), 16, comments); // issue does not exist

      const oldRows = (await oldStranded(null)).map((r) => r.wake.id);
      const newRows = (await buildStrandedQueuesQuery(db, null)).map((r) => r.wake.id);
      expect(newRows).toEqual(oldRows);
      for (const id of [strandedWake, interactionWake, otherCompanyWake, mentionedWake]) expect(newRows).toContain(id);
      expect(newRows).toHaveLength(4);
      // Order is updated_at ascending (oldest first), as seeded above.
      expect(newRows).toEqual([strandedWake, interactionWake, otherCompanyWake, mentionedWake]);
      // The cutoff behaves identically.
      const cutoff = new Date(Date.now() - 35_000);
      expect((await buildStrandedQueuesQuery(db, cutoff)).map((r) => r.wake.id)).toEqual((await oldStranded(cutoff)).map((r) => r.wake.id));
      // A company scope returns exactly that company's slice of the old result.
      const oldFull = await oldStranded(null);
      for (const c of [a, b]) {
        expect((await buildStrandedQueuesQuery(db, null, c.companyId)).map((r) => r.wake.id))
          .toEqual(oldFull.filter((r) => r.wake.companyId === c.companyId).map((r) => r.wake.id));
      }
      // An inactive company's wakes are not returned.
      await ownerDb.update(companies).set({ status: "paused" }).where(eq(companies.id, b.companyId));
      try {
        expect((await buildStrandedQueuesQuery(db, null)).map((r) => r.wake.id)).not.toContain(otherCompanyWake);
      } finally {
        await ownerDb.update(companies).set({ status: "active" }).where(eq(companies.id, b.companyId));
      }
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  });

  describe("latest run row (stranded-queue loop)", () => {
    // Combinations of every field the old statement and the 0313 trigger look at.
    // The trigger would normalise issue_id from native_issue_id / the snapshot, so
    // it is disabled while seeding to reach combinations it cannot otherwise
    // produce (legacy rows predate it; prod data may not obey it).
    const TRIGGER = "heartbeat_runs_set_scope_kind";
    type Ref = "null" | "X" | "Y";
    const refs: Ref[] = ["null", "X", "Y"];
    const snapRefs: Array<Ref | "absent"> = ["absent", "X", "Y"];

    it("returns exactly the old result set for every combination of issue_id / native_issue_id / snapshot issueId / taskId, bar rows bound to another issue", async () => {
      const { companyId, agentId } = await seedCompany("latest-matrix");
      const issueX = randomUUID();
      const issueY = randomUUID();
      await ownerDb.insert(issues).values([{ id: issueX, companyId, title: "X" }, { id: issueY, companyId, title: "Y" }]);
      const val = (r: Ref | "absent") => (r === "X" ? issueX : r === "Y" ? issueY : null);
      const combos: Array<{ id: string; issueId: Ref; native: Ref; snap: Ref | "absent"; task: Ref | "absent" }> = [];
      let minute = 0;
      await ownerDb.execute(sql`alter table heartbeat_runs disable trigger ${sql.raw(TRIGGER)}`);
      try {
        for (const issueId of refs) for (const native of refs) for (const snap of snapRefs) for (const task of snapRefs) {
          const id = randomUUID();
          const snapshot: Record<string, string> = {};
          if (val(snap)) snapshot.issueId = val(snap)!;
          if (val(task)) snapshot.taskId = val(task)!;
          await ownerDb.insert(heartbeatRuns).values({
            id, companyId, agentId, status: "failed", invocationSource: "manual", scopeKind: "issue",
            createdAt: new Date(Date.UTC(2026, 0, 1, 0, minute++)),
            issueId: val(issueId), nativeIssueId: val(native), contextSnapshot: snapshot,
          });
          combos.push({ id, issueId, native, snap, task });
        }
      } finally {
        await ownerDb.execute(sql`alter table heartbeat_runs enable trigger ${sql.raw(TRIGGER)}`);
      }
      const byId = new Map(combos.map((c) => [c.id, c]));
      // Oracle for the old statement, evaluated as the table owner in plain SQL.
      const oldSet = ((await ownerDb.execute(sql`
        select id from heartbeat_runs
        where company_id = ${companyId}::uuid
          and context_snapshot->>'issueId' = ${issueX}
          and (native_issue_id is null or native_issue_id::text = ${issueX})
        order by created_at desc, id desc`)) as unknown as Array<{ id: string }>).map((r) => r.id);
      expect(oldSet.length).toBeGreaterThan(0);
      // The old statement as the app role agrees with the oracle on the winner.
      expect((await oldLatest(companyId, issueX))[0]?.id).toBe(oldSet[0]);
      // New set = old set minus runs bound (issue_id) to a different issue.
      const expected = oldSet.filter((id) => byId.get(id)!.issueId !== "Y");
      const dropped = oldSet.filter((id) => !expected.includes(id));
      expect(dropped.length).toBeGreaterThan(0);
      for (const id of dropped) expect(byId.get(id)).toMatchObject({ issueId: "Y", snap: "X" });
      // Peel the new query's winners one at a time and compare the whole ordering.
      const seen: string[] = [];
      for (;;) {
        const row = await getLatestIssueRunRow(db, companyId, issueX);
        if (!row) break;
        seen.push(row.id);
        expect(row.invocationSource).toBe("manual"); // full row, not a projection
        await ownerDb.delete(heartbeatRuns).where(eq(heartbeatRuns.id, row.id));
        expect(seen.length).toBeLessThanOrEqual(combos.length);
      }
      expect(seen).toEqual(expected);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    it("matches the old statement through the trigger-normalised insert path, case-insensitively, scoped to the company", async () => {
      const { companyId, agentId } = await seedCompany("latest-trigger");
      const issueId = randomUUID();
      const otherIssue = randomUUID();
      await ownerDb.insert(issues).values([{ id: issueId, companyId, title: "I" }, { id: otherIssue, companyId, title: "O" }]);
      const base = { companyId, agentId, invocationSource: "manual" as const, status: "failed" };
      const at = (d: string) => new Date(`2026-05-${d}T00:00:00Z`);
      const same = async () => {
        const o = (await oldLatest(companyId, issueId))[0]?.id ?? null;
        const n = (await getLatestIssueRunRow(db, companyId, issueId))?.id ?? null;
        expect(n).toBe(o);
        return n;
      };
      expect(await same()).toBeNull();
      const legacy = randomUUID();
      await ownerDb.insert(heartbeatRuns).values({ ...base, id: legacy, createdAt: at("01"), issueId: null, contextSnapshot: { issueId } });
      expect(await same()).toBe(legacy);
      const linked = randomUUID();
      await ownerDb.insert(heartbeatRuns).values({ ...base, id: linked, createdAt: at("02"), issueId, contextSnapshot: { issueId } });
      expect(await same()).toBe(linked);
      // A newer run whose snapshot names no issue (only a taskId) is not a match.
      await ownerDb.insert(heartbeatRuns).values({ ...base, id: randomUUID(), createdAt: at("03"), issueId, contextSnapshot: { taskId: issueId } });
      expect(await same()).toBe(linked);
      // A newer run natively bound to another issue is skipped (the trigger moves it to that issue).
      await ownerDb.insert(heartbeatRuns).values({ ...base, id: randomUUID(), createdAt: at("04"), issueId, nativeIssueId: otherIssue, contextSnapshot: { issueId } });
      expect(await same()).toBe(linked);
      const nativeSame = randomUUID();
      await ownerDb.insert(heartbeatRuns).values({ ...base, id: nativeSame, createdAt: at("05"), issueId, nativeIssueId: issueId, contextSnapshot: { issueId } });
      expect(await same()).toBe(nativeSame);
      const newerLegacy = randomUUID();
      await ownerDb.insert(heartbeatRuns).values({ ...base, id: newerLegacy, createdAt: at("06"), issueId: null, contextSnapshot: { issueId } });
      expect(await same()).toBe(newerLegacy);
      // A UUID-shaped key is matched case-insensitively (ids are stored lowercase).
      expect((await getLatestIssueRunRow(db, companyId, issueId.toUpperCase()))?.id).toBe(newerLegacy);
      expect(await getLatestIssueRunRow(db, randomUUID(), issueId)).toBeNull();
      expect(await getLatestIssueRunRow(db, companyId, "PAP-1")).toBeNull();
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);
  });

  describe("plans under forced row-level security", () => {
    let companyId = "";
    let targetIssue = "";
    let legacyIssue = "";

    beforeAll(async () => {
      const { companyId: cid, agentId } = await seedCompany("plans");
      const other = await seedCompany("plans-other");
      companyId = cid;
      legacyIssue = randomUUID();
      const seed = async (c: string, a: string, n: number) => {
        await ownerDb.execute(sql`insert into issues (id, company_id, title, assignee_agent_id)
          select md5(${c} || g::text)::uuid, ${c}::uuid, 'i', ${a}::uuid from generate_series(1, ${n}::int / 3) g`);
        await ownerDb.execute(sql`
          insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot, result_json)
          select gen_random_uuid(), ${c}::uuid, ${a}::uuid, 'failed', 'manual', now() - (r || ' seconds')::interval,
            md5(${c} || ((r % (${n}::int / 3)) + 1)::text)::uuid,
            jsonb_build_object('issueId', md5(${c} || ((r % (${n}::int / 3)) + 1)::text)::uuid::text,
              'wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 300) x)),
            jsonb_build_object('wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 100) x))
          from generate_series(1, ${n}::int) r`);
        // Four wake requests per run, wide payloads, mostly settled; a few dozen deferred.
        await ownerDb.execute(sql`
          insert into agent_wakeup_requests (id, company_id, agent_id, source, status, payload, requested_at, updated_at, requested_by_actor_type, reason)
          select gen_random_uuid(), ${c}::uuid, ${a}::uuid, 'automation',
            case when r % 500 = 0 then 'deferred_issue_execution' when r % 3 = 0 then 'coalesced' else 'completed' end,
            jsonb_build_object('issueId', md5(${c} || ((r % (${n}::int / 3)) + 1)::text)::uuid::text,
              'mutation', case when r % 1000 = 0 then 'interaction' else 'comment' end,
              '_paperclipWakeContext', jsonb_build_object('wakeCommentIds', jsonb_build_array(gen_random_uuid()::text),
                'wide', (select string_agg(md5(random()::text || x), '') from generate_series(1, 200) x))),
            now() - (r || ' seconds')::interval, now() - (r || ' seconds')::interval, 'user', 'issue_comment'
          from generate_series(1, ${n}::int * 4) r`);
      };
      await seed(companyId, agentId, 6000);
      await seed(other.companyId, other.agentId, 2000);
      await ownerDb.execute(sql`
        insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot)
        select gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'failed', 'manual', now() - (g || ' days')::interval, null,
          jsonb_build_object('issueId', case when g = 1 then ${legacyIssue}::text else gen_random_uuid()::text end)
        from generate_series(1, 20) g`);
      const rows = (await ownerDb.execute(sql`select issue_id from heartbeat_runs where company_id = ${companyId}::uuid and issue_id is not null limit 1`)) as unknown as { rows?: Array<{ issue_id: string }> } & Array<{ issue_id: string }>;
      targetIssue = (rows.rows ?? rows)[0]!.issue_id;
      await ownerDb.execute(sql`analyze`);
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    async function explain(querySql: string, params: unknown[], bindTenant: boolean) {
      const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
      try {
        if (bindTenant) await pg`select set_config('app.current_company_id', ${companyId}, false)`;
        const rows = await pg.unsafe(`explain (analyze, buffers, format json) ${querySql}`, params as never[]);
        return flattenPlan(rows);
      } finally {
        await pg.end();
      }
    }

    for (const bindTenant of [false, true]) {
      const label = bindTenant ? "tenant variable bound" : "tenant variable unset";

      it(`stranded sweep reaches issues by index and joins almost nothing away (${label})`, async () => {
        const { sql: q, params } = buildStrandedQueuesQuery(db, new Date(Date.now() - 365 * 86400_000)).toSQL();
        const { nodes, buffers } = await explain(q, params, bindTenant);
        expect(nodes.filter((n) => n["Node Type"].includes("Seq Scan") && ["issues", "agent_wakeup_requests", "heartbeat_runs"].includes(n["Relation Name"] ?? ""))).toEqual([]);
        // Bitmap scans carry the Index Cond on a child node, so look at all nodes.
        const conds = nodes.map((n) => n["Index Cond"] ?? "");
        expect(conds.some((c) => c.includes("id = ANY")), JSON.stringify(conds)).toBe(true);
        expect(nodes.some((n) => n["Relation Name"] === "issues" && n["Node Type"] !== "Seq Scan")).toBe(true);
        for (const n of nodes) {
          // Bounded by (deferred wakes x the issues they name), not by company size.
          expect(n["Rows Removed by Join Filter"] ?? 0).toBeLessThanOrEqual(2000);
          expect(n["Rows Removed by Filter"] ?? 0).toBeLessThanOrEqual(200);
        }
        // The old plan nested-looped ~100k join pairs (>300k buffers) on this shape.
        expect(buffers).toBeLessThan(20000);
      });

      it(`latest-run main branch is an Index Cond on issue_id (${label})`, async () => {
        const { sql: q, params } = buildLatestIssueRunRowQuery(db, issueRowMainConditions(companyId, targetIssue)!).toSQL();
        const { nodes } = await explain(q, params, bindTenant);
        expect(nodes.filter((n) => n["Node Type"].includes("Seq Scan"))).toEqual([]);
        // A bitmap scan plus a top-1 sort over the handful of matching rows is as
        // good as the ordered index scan, so only the Index Cond is pinned.
        const scan = nodes.find((n) => (n["Index Cond"] ?? "").includes("issue_id = "));
        expect(scan, JSON.stringify(nodes, null, 1)).toBeDefined();
        for (const n of nodes) expect(n["Rows Removed by Filter"] ?? 0).toBeLessThanOrEqual(5);
      });

      it(`latest-run fallback branch uses an Index Cond on issue_id IS NULL (${label})`, async () => {
        const { sql: q, params } = buildLatestIssueRunRowQuery(db, issueRowFallbackConditions(companyId, legacyIssue)).toSQL();
        const { nodes } = await explain(q, params, bindTenant);
        expect(nodes.filter((n) => n["Node Type"].includes("Seq Scan"))).toEqual([]);
        // Either index may serve it. The partial index
        // heartbeat_runs_company_null_issue_created_id_idx carries issue_id IS NULL
        // in its predicate (not the Index Cond); the general one carries it as an
        // Index Cond. Either way the jsonb test must only filter.
        const scan = nodes.find((n) => {
          const name = n["Index Name"] ?? "";
          if (name === "heartbeat_runs_company_null_issue_created_id_idx") return true;
          return name.startsWith("heartbeat_runs_company_") && (n["Index Cond"] ?? "").includes("issue_id IS NULL");
        });
        expect(scan, JSON.stringify(nodes, null, 1)).toBeDefined();
        for (const n of nodes) expect(n["Rows Removed by Filter"] ?? 0).toBeLessThanOrEqual(25);
      });
    }

    it("regression: the old statements are the expensive shape under RLS", async () => {
      const oldS = oldStranded(new Date(Date.now() - 365 * 86400_000)).toSQL();
      const s = await explain(oldS.sql, oldS.params, false);
      expect(s.buffers).toBeGreaterThan(20000);
      const oldL = oldLatest(companyId, targetIssue).toSQL();
      const l = await explain(oldL.sql, oldL.params, false);
      expect(l.nodes.some((n) => (n["Rows Removed by Filter"] ?? 0) > 100)).toBe(true);
    });
  });
});
