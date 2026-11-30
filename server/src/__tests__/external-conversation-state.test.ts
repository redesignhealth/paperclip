import { randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { agents, companies, createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS, issues } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { externalConversationStateSql } from "../services/slack-conversation-state.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres external-conversation-state tests on this host: ${
      embeddedPostgresSupport.reason ?? "unsupported environment"
    }`,
  );
}

/**
 * The statement exactly as it shipped before it was made index-driven. Kept
 * verbatim so the tests can prove the rewrite returns the same state.
 */
const PREVIOUS_STATE_SQL = `(
    select case when c.state = 'waiting' and "issues"."status" = 'in_review'
      and "issues"."execution_run_id" is null
      and "issues"."monitor_next_check_at" is null
      and coalesce("issues"."execution_state"->>'status', '') not in ('pending', 'changes_requested')
      and coalesce("issues"."execution_state"->'monitor'->>'status', '') not in ('scheduled', 'triggered')
      and not exists (select 1 from issue_thread_interactions i
        where i.company_id = c.company_id and i.issue_id = c.issue_id and i.status = 'pending')
      and not exists (select 1 from issue_approvals ia join approvals a on a.id = ia.approval_id and a.company_id = ia.company_id
        where ia.company_id = c.company_id and ia.issue_id = c.issue_id and a.status in ('pending', 'revision_requested'))
      and not exists (select 1 from chat_publications p
        where p.company_id = c.company_id and p.conversation_id = c.id
          and p.state in ('pending', 'streaming', 'retry', 'delivery_unknown', 'failed', 'awaiting_consent'))
      and not exists (select 1 from heartbeat_runs r where r.company_id = c.company_id
        and coalesce(r.context_snapshot->>'issueId', r.context_snapshot->>'taskId', r.native_issue_id::text) = c.issue_id::text
        and r.status in ('queued', 'running', 'scheduled_retry'))
      and not exists (select 1 from agent_wakeup_requests w where w.company_id = c.company_id
        and coalesce(w.payload->>'issueId', w.payload->>'taskId', w.payload->'_paperclipWakeContext'->>'issueId') = c.issue_id::text
        and w.status in ('queued', 'claimed', 'deferred_issue_execution')
        and not exists (select 1 from heartbeat_runs owner where owner.id = w.run_id
          and owner.company_id = w.company_id and owner.status = 'succeeded'))
      and not exists (select 1 from agent_task_sessions session where session.company_id = c.company_id
        and session.task_key = c.issue_id::text and session.goal_status is not null and session.goal_status <> 'complete')
      and not exists (select 1 from issue_relations edge join issues blocker on blocker.id = edge.issue_id and blocker.company_id = edge.company_id
        where edge.company_id = c.company_id and edge.related_issue_id = c.issue_id and edge.type = 'blocks' and blocker.status <> 'done')
      then 'waiting' else 'active' end
    from chat_conversations c join chat_endpoints e on e.id = c.endpoint_id and e.company_id = c.company_id
    where c.company_id = "issues"."company_id" and c.issue_id = "issues"."id"
      and (e.provider = 'slack' or (e.provider = 'speko' and e.id::text = "issues"."origin_id")) and e.assigned_agent_id = "issues"."assignee_agent_id"
      and e.status in ('active', 'verifying') and c.state in ('active', 'waiting')
    order by c.created_at desc, c.id desc limit 1
  )`;

// Mirrors production: NOSUPERUSER NOBYPASSRLS app role, RLS forced on tenant tables.
const ISSUE_ID_RUN_INDEXES = ["heartbeat_runs_company_issue_created_idx", "heartbeat_runs_company_issue_created_id_idx"];

// Index-bounded scan shapes; Seq Scan is deliberately absent.
const INDEX_NODE_TYPES = ["Index Scan", "Index Only Scan", "Bitmap Index Scan", "Bitmap Heap Scan"];

const APP_ROLE = "conv_state_app_role";
const APP_ROLE_PASSWORD = "conv_state_app_role_password";

type PlanNode = {
  "Node Type": string;
  "Index Name"?: string;
  "Relation Name"?: string;
  "Index Cond"?: string;
  Filter?: string;
  "Rows Removed by Filter"?: number;
  "Actual Loops"?: number;
  Plans?: PlanNode[];
};

function flattenPlan(rows: unknown[]) {
  const root = (rows[0] as Record<string, unknown>)["QUERY PLAN"] as Array<{ Plan: PlanNode }>;
  const nodes: PlanNode[] = [];
  const walk = (n: PlanNode) => { nodes.push(n); n.Plans?.forEach(walk); };
  walk(root[0]!.Plan);
  return nodes;
}

describeEmbeddedPostgres("externalConversationStateSql (RLS app role)", () => {
  let ownerDb!: ReturnType<typeof createDb>;
  let db!: ReturnType<typeof createDb>;
  let appUrl = "";
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-conv-state-");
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

  /** Company + agent + Slack endpoint. `n` issues each get a conversation (every third is in_review/waiting). */
  async function seedCompany(n: number) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const appId = randomUUID();
    const connId = randomUUID();
    const endpointId = randomUUID();
    await ownerDb.insert(companies).values({
      id: companyId, name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await ownerDb.insert(agents).values({
      id: agentId, companyId, name: "A", role: "engineer", status: "active",
      adapterType: "codex_local", adapterConfig: {}, runtimeConfig: {}, permissions: {},
    });
    await ownerDb.execute(sql`insert into tool_applications (id, company_id, name, type) values (${appId}::uuid, ${companyId}::uuid, 'Slack', 'native')`);
    await ownerDb.execute(sql`insert into tool_connections (id, company_id, application_id, name, uid, transport, connection_purpose)
      values (${connId}::uuid, ${companyId}::uuid, ${appId}::uuid, 'Slack', ${connId}, 'chat_sdk', 'channel')`);
    await ownerDb.execute(sql`insert into chat_endpoints (id, company_id, connection_id, provider, public_id, assigned_agent_id, status)
      values (${endpointId}::uuid, ${companyId}::uuid, ${connId}::uuid, 'slack', ${endpointId}, ${agentId}::uuid, 'active')`);
    if (n > 0) {
      await ownerDb.execute(sql`insert into issues (id, company_id, title, status, assignee_agent_id, origin_kind)
        select md5(${companyId} || g::text)::uuid, ${companyId}::uuid, 'i',
          case when g % 3 = 0 then 'in_review' when g % 3 = 1 then 'done' else 'todo' end,
          ${agentId}::uuid, 'chat_channel' from generate_series(1, ${n}::int) g`);
      await ownerDb.execute(sql`insert into chat_conversations (id, company_id, endpoint_id, issue_id, external_conversation_id, external_label, state)
        select gen_random_uuid(), ${companyId}::uuid, ${endpointId}::uuid, md5(${companyId} || g::text)::uuid, 'c' || g, 'l',
          case when g % 3 = 0 then 'waiting' else 'active' end from generate_series(1, ${n}::int) g`);
    }
    return { companyId, agentId, endpointId };
  }

  const issueOf = (companyId: string, g: number) =>
    ownerDb.execute(sql`select md5(${companyId} || ${String(g)})::uuid as id`).then((r) => (r as unknown as Array<{ id: string }>)[0]!.id);

  async function stateOf(id: string, which: "new" | "previous") {
    const stateSql = which === "new" ? externalConversationStateSql() : sql.raw(PREVIOUS_STATE_SQL);
    const rows = (await db.execute(sql`select (${stateSql}) as s from issues where id = ${id}::uuid`)) as unknown as Array<{ s: string | null }>;
    return rows[0]!.s;
  }

  describe("same state as the previous statement", () => {
    let companyId = "";
    let agentId = "";
    let n = 0;
    beforeAll(async () => {
      const seeded = await seedCompany(150);
      companyId = seeded.companyId;
      agentId = seeded.agentId;
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    // Issues g = 3, 6, 9, ... are in_review with a waiting conversation: all candidates for 'waiting'.
    const nextWaitingIssue = () => issueOf(companyId, (n += 3));

    async function expectState(id: string, expected: "waiting" | "active" | null) {
      expect(await stateOf(id, "previous")).toBe(expected);
      expect(await stateOf(id, "new")).toBe(expected);
    }

    const insertRun = (id: string | null, values: Record<string, unknown>) =>
      ownerDb.execute(sql`insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, issue_id, native_issue_id, runtime_mode, context_snapshot)
        values (${id ?? randomUUID()}::uuid, ${companyId}::uuid, ${agentId}::uuid, ${values.status as string}, 'manual',
          ${(values.issueId as string | null) ?? null}::uuid, ${(values.nativeIssueId as string | null) ?? null}::uuid,
          ${values.nativeIssueId ? "native" : "legacy"}, ${JSON.stringify(values.context ?? {})}::jsonb)`);
    const insertWake = (status: string, payload: unknown, runId: string | null = null) =>
      ownerDb.execute(sql`insert into agent_wakeup_requests (id, company_id, agent_id, source, status, payload, run_id)
        values (${randomUUID()}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'automation', ${status}, ${JSON.stringify(payload)}::jsonb, ${runId}::uuid)`);

    it("is waiting when nothing is live, active when not in review, null without a conversation", async () => {
      await expectState(await nextWaitingIssue(), "waiting");
      await expectState(await issueOf(companyId, 1), "active"); // done issue with an active conversation
      const bare = randomUUID();
      await ownerDb.insert(issues).values({ id: bare, companyId, title: "no conversation", status: "in_review" });
      await expectState(bare, null);
    });

    it("treats queued/running/scheduled_retry runs as live however the issue is recorded", async () => {
      const linked = await nextWaitingIssue();
      await insertRun(null, { status: "queued", issueId: linked, context: { issueId: linked } });
      await expectState(linked, "active");

      const legacyIssueKey = await nextWaitingIssue();
      await insertRun(null, { status: "running", context: { issueId: legacyIssueKey } });
      await expectState(legacyIssueKey, "active");

      const legacyTaskKey = await nextWaitingIssue();
      await insertRun(null, { status: "scheduled_retry", context: { taskId: legacyTaskKey } });
      await expectState(legacyTaskKey, "active");

      const native = await nextWaitingIssue();
      await insertRun(null, { status: "running", nativeIssueId: native });
      await expectState(native, "active");

      const terminal = await nextWaitingIssue();
      await insertRun(null, { status: "succeeded", issueId: terminal, context: { issueId: terminal } });
      await insertRun(null, { status: "failed", context: { issueId: terminal } });
      await expectState(terminal, "waiting");

      const other = await nextWaitingIssue();
      await insertRun(null, { status: "running", issueId: await issueOf(companyId, 4), context: { issueId: await issueOf(companyId, 4) } });
      await expectState(other, "waiting");
    });

    it("matches legacy rows (null issue_id) by snapshot issueId, taskId or native id, and ignores terminal ones", async () => {
      // Rows whose issue_id could not be derived: only the jsonb / native columns name the issue.
      const byIssueId = await nextWaitingIssue();
      await insertRun(null, { status: "queued", issueId: null, context: { issueId: byIssueId, taskId: "ignored" } });
      await expectState(byIssueId, "active");

      const byTaskId = await nextWaitingIssue();
      await insertRun(null, { status: "queued", issueId: null, context: { taskId: byTaskId } });
      await expectState(byTaskId, "active");

      const byNative = await nextWaitingIssue();
      await insertRun(null, { status: "scheduled_retry", issueId: null, nativeIssueId: byNative });
      await expectState(byNative, "active");

      const terminalLegacy = await nextWaitingIssue();
      await insertRun(null, { status: "cancelled", issueId: null, context: { issueId: terminalLegacy } });
      await expectState(terminalLegacy, "waiting");
    });

    it("matches a run on its issue_id column, not on a different issue named in its snapshot (intentional change)", async () => {
      const linkedTo = await nextWaitingIssue();
      const named = await nextWaitingIssue();
      await insertRun(null, { status: "running", issueId: linkedTo, context: { issueId: named } });
      // The previous statement trusted the snapshot; the new one trusts the plain column.
      expect(await stateOf(named, "previous")).toBe("active");
      expect(await stateOf(named, "new")).toBe("waiting");
      expect(await stateOf(linkedTo, "previous")).toBe("waiting");
      expect(await stateOf(linkedTo, "new")).toBe("active");
    });

    it("treats queued/claimed/deferred wake requests as live unless their run already succeeded", async () => {
      for (const [status, payload] of [
        ["queued", (id: string) => ({ issueId: id })],
        ["claimed", (id: string) => ({ taskId: id })],
        ["deferred_issue_execution", (id: string) => ({ _paperclipWakeContext: { issueId: id } })],
      ] as const) {
        const id = await nextWaitingIssue();
        await insertWake(status, payload(id));
        await expectState(id, "active");
      }

      const finished = await nextWaitingIssue();
      await insertWake("finished", { issueId: finished });
      await expectState(finished, "waiting");

      const ownerSucceeded = await nextWaitingIssue();
      const ownerRunId = randomUUID();
      await insertRun(ownerRunId, { status: "succeeded", issueId: ownerSucceeded, context: { issueId: ownerSucceeded } });
      await insertWake("queued", { issueId: ownerSucceeded }, ownerRunId);
      await expectState(ownerSucceeded, "waiting");
    });

    it("still honors unfinished goal sessions and unresolved blockers (reordered checks)", async () => {
      const goal = await nextWaitingIssue();
      await ownerDb.execute(sql`insert into agent_task_sessions (id, company_id, agent_id, adapter_type, task_key, goal_status)
        values (${randomUUID()}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'codex_local', ${goal}, 'active')`);
      await expectState(goal, "active");

      const goalDone = await nextWaitingIssue();
      await ownerDb.execute(sql`insert into agent_task_sessions (id, company_id, agent_id, adapter_type, task_key, goal_status)
        values (${randomUUID()}::uuid, ${companyId}::uuid, ${agentId}::uuid, 'codex_local', ${goalDone}, 'complete')`);
      await expectState(goalDone, "waiting");

      const blocked = await nextWaitingIssue();
      const blockerOpen = await issueOf(companyId, 5); // todo
      const blockerDone = await issueOf(companyId, 4); // done
      await ownerDb.execute(sql`insert into issue_relations (company_id, issue_id, related_issue_id, type)
        values (${companyId}::uuid, ${blockerOpen}::uuid, ${blocked}::uuid, 'blocks')`);
      await expectState(blocked, "active");
      const unblocked = await nextWaitingIssue();
      await ownerDb.execute(sql`insert into issue_relations (company_id, issue_id, related_issue_id, type)
        values (${companyId}::uuid, ${blockerDone}::uuid, ${unblocked}::uuid, 'blocks')`);
      await expectState(unblocked, "waiting");
    });

    it("does not let another company's live work affect this company's issue", async () => {
      const other = await seedCompany(6);
      const id = await nextWaitingIssue();
      await ownerDb.execute(sql`insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, context_snapshot)
        values (gen_random_uuid(), ${other.companyId}::uuid, ${other.agentId}::uuid, 'running', 'manual', ${JSON.stringify({ issueId: id })}::jsonb)`);
      await ownerDb.execute(sql`insert into agent_wakeup_requests (id, company_id, agent_id, source, status, payload)
        values (gen_random_uuid(), ${other.companyId}::uuid, ${other.agentId}::uuid, 'automation', 'queued', ${JSON.stringify({ issueId: id })}::jsonb)`);
      await expectState(id, "waiting");
    });
  });

  describe("plans under forced row-level security", () => {
    let companyId = "";
    let target = "";

    beforeAll(async () => {
      const seeded = await seedCompany(3000);
      companyId = seeded.companyId;
      const { agentId } = seeded;
      const other = await seedCompany(1500);
      // Production-like shape: several runs and wake requests per issue with
      // wide (TOASTed) jsonb, almost all finished, a few live, a few legacy.
      const seedHistory = async (cid: string, aid: string, n: number) => {
        await ownerDb.execute(sql`insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, created_at, issue_id, context_snapshot, result_json)
          select gen_random_uuid(), ${cid}::uuid, ${aid}::uuid, 'succeeded', 'manual', now() - (r || ' seconds')::interval,
            md5(${cid} || ((r % ${n}::int) + 1)::text)::uuid,
            jsonb_build_object('issueId', md5(${cid} || ((r % ${n}::int) + 1)::text),
              'wide', repeat(md5(r::text), 300)),
            '{}'::jsonb from generate_series(1, ${n * 4}::int) r`);
        await ownerDb.execute(sql`insert into agent_wakeup_requests (id, company_id, agent_id, source, status, payload, requested_at)
          select gen_random_uuid(), ${cid}::uuid, ${aid}::uuid, 'automation', 'finished',
            jsonb_build_object('issueId', md5(${cid} || ((r % ${n}::int) + 1)::text),
              'wide', repeat(md5(r::text), 100)),
            now() - (r || ' seconds')::interval from generate_series(1, ${n * 8}::int) r`);
      };
      await seedHistory(companyId, agentId, 3000);
      await seedHistory(other.companyId, other.agentId, 1500);
      // A few live runs (linked and legacy) and live wakes, for other issues.
      await ownerDb.execute(sql`insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, issue_id, context_snapshot)
        select gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'running', 'manual',
          case when g % 2 = 0 then md5(${companyId} || (g + 100)::text)::uuid end,
          jsonb_build_object('issueId', md5(${companyId} || (g + 100)::text),
            'wide', repeat(md5(g::text), 300))
        from generate_series(1, 12) g`);
      await ownerDb.execute(sql`insert into agent_wakeup_requests (id, company_id, agent_id, source, status, payload)
        select gen_random_uuid(), ${companyId}::uuid, ${agentId}::uuid, 'automation', 'queued',
          jsonb_build_object('issueId', md5(${companyId} || (g + 100)::text),
            'wide', repeat(md5(g::text), 100))
        from generate_series(1, 30) g`);
      for (const t of ["issues", "chat_conversations", "chat_endpoints", "chat_publications", "heartbeat_runs", "agent_wakeup_requests", "agent_task_sessions", "issue_relations", "issue_thread_interactions", "issue_approvals", "approvals"]) {
        await ownerDb.execute(sql.raw(`analyze ${t}`));
      }
      target = await issueOf(companyId, 3); // in_review, waiting conversation, nothing live: every probe runs
    }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

    async function explain(querySql: string, params: unknown[], bindTenant: boolean) {
      const pg = postgres(appUrl, { max: 1, onnotice: () => {} });
      try {
        if (bindTenant) await pg`select set_config('app.current_company_id', ${companyId}, false)`;
        const rows = await pg.unsafe(`explain (analyze, buffers, format json) ${querySql}`, params as never[]);
        const root = (rows[0] as Record<string, unknown>)["QUERY PLAN"] as Array<{ Plan: Record<string, number> }>;
        return {
          nodes: flattenPlan(rows),
          buffers: (root[0]!.Plan["Shared Hit Blocks"] ?? 0) + (root[0]!.Plan["Shared Read Blocks"] ?? 0),
        };
      } finally {
        await pg.end();
      }
    }

    const singleIssueQuery = () =>
      db.select({ state: externalConversationStateSql() }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, target))).toSQL();

    for (const bindTenant of [false, true]) {
      const label = bindTenant ? "tenant variable bound" : "tenant variable unset";

      it(`probes runs and wake requests through indexes, not company-wide scans (${label})`, async () => {
        const q = singleIssueQuery();
        const { nodes, buffers } = await explain(q.sql, q.params, bindTenant);
        // The seeded high-volume tables must never be sequentially scanned. (Tables that stay empty
        // or tiny in this fixture are free to, and after ANALYZE the planner correctly does.)
        const seeded = new Set(["issues", "chat_conversations", "heartbeat_runs", "agent_wakeup_requests"]);
        expect(
          nodes.filter((nd) => nd["Node Type"] === "Seq Scan" && seeded.has(nd["Relation Name"] ?? "")),
        ).toEqual([]);
        const onTable = (name: string) => nodes.filter((nd) => nd["Relation Name"] === name || (nd["Index Name"] ?? "").startsWith(name));

        // Runs: one probe on the plain uuid issue_id, one on the legacy IS NULL set.
        const runScans = nodes.filter((nd) => ISSUE_ID_RUN_INDEXES.includes(nd["Index Name"] ?? ""));
        expect(runScans.map((nd) => nd["Index Cond"]).join(" | ")).toContain("issue_id = c.issue_id");
        expect(runScans.map((nd) => nd["Index Cond"]).join(" | ")).toContain("issue_id IS NULL");
        // The legacy fallback must use the partial index from 0396; its predicate has to imply that index's WHERE clause.
        const runIndexNames = onTable("heartbeat_runs").map((nd) => nd["Index Name"]);
        expect(runIndexNames).toContain("heartbeat_runs_company_null_issue_created_id_idx");
        // Either (company_id, issue_id, created_at ...) index serves the equality probe; the planner may pick either.
        expect(runIndexNames.some((name) => ISSUE_ID_RUN_INDEXES.includes(name ?? ""))).toBe(true);
        for (const nd of onTable("heartbeat_runs")) {
          // Structural: every heartbeat_runs access is an index scan on one of the expected indexes
          // (never a seq scan, never the general (company, agent, status) range).
          expect(INDEX_NODE_TYPES).toContain(nd["Node Type"]);
          // A Bitmap Heap Scan carries no index name itself; its child Bitmap Index Scan does and is checked here.
          if (nd["Node Type"] !== "Bitmap Heap Scan") {
            expect([
              ...ISSUE_ID_RUN_INDEXES,
              "heartbeat_runs_company_null_issue_created_id_idx",
              "heartbeat_runs_pkey",
            ]).toContain(nd["Index Name"]);
          }
        }

        // Wake requests: only the queued/claimed/deferred rows are ever visited.
        const wakeScans = nodes.filter((nd) => nd["Index Name"] === "agent_wakeup_requests_company_active_idx");
        expect(wakeScans.length, JSON.stringify(nodes, null, 1)).toBe(1);
        expect(wakeScans[0]!["Index Cond"]).toContain("company_id");
        expect(INDEX_NODE_TYPES).toContain(wakeScans[0]!["Node Type"]);
        expect(onTable("agent_wakeup_requests").filter((nd) => nd["Node Type"].includes("Seq Scan"))).toEqual([]);

        // Sanity only: the lookup used to scan every run/wake index entry of the company (observed now: ~100).
        expect(buffers).toBeLessThan(5000); // loose sanity bound; the structural checks above are the real assertions
      });
    }

    it("regression: the previous heartbeat_runs probe had no index condition on the issue", async () => {
      // Documents WHY the probe now filters on the plain issue_id column: the
      // jsonb `->>` coalesce is not LEAKPROOF, so under RLS it can only be a
      // heap filter over the company's live runs, detoasting each snapshot.
      const previous = db.select({ state: sql.raw(`(${PREVIOUS_STATE_SQL})`) }).from(issues)
        .where(and(eq(issues.companyId, companyId), eq(issues.id, target))).toSQL();
      const { nodes } = await explain(previous.sql, previous.params, false);
      const runNodes = nodes.filter((nd) => (nd["Index Name"] ?? "").startsWith("heartbeat_runs_company") || nd["Relation Name"] === "heartbeat_runs");
      expect(runNodes.some((nd) => (nd.Filter ?? "").includes("issueId"))).toBe(true);
      expect(runNodes.every((nd) => !(nd["Index Cond"] ?? "").includes("issueId"))).toBe(true);
    });
  });
});
