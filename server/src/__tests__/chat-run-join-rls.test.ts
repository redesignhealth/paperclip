import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createDb, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { buildChatRunMilestoneCandidateQuery } from "../services/chat-run-publications.js";
import { buildInboundWakeNoticeCandidateQuery } from "../services/chat-channels/inbound/wakeup-notices.js";
import { buildStoppedGitHubResponseCommentsQuery } from "../services/chat-github-response-comments.js";

const support = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = support.supported ? describe : describe.skip;

if (!support.supported) {
  console.warn(
    `Skipping embedded Postgres chat run-join tests on this host: ${support.reason ?? "unsupported environment"}`,
  );
}

// Mirrors production: the app connects as a NOSUPERUSER, NOBYPASSRLS role and
// the tenant tables have row-level security ENABLED and FORCED. Under RLS the
// planner only uses a user qual as an index condition when every function in it
// is LEAKPROOF, which the initdb superuser (RLS bypassed) would never show.
const APP_ROLE = "chat_join_app_role";
const APP_ROLE_PASSWORD = "chat_join_app_role_password";

type PlanNode = Record<string, any> & { "Node Type": string; Plans?: PlanNode[] };

function flattenPlan(rows: unknown[]): { nodes: PlanNode[]; root: PlanNode } {
  const wrapper = (rows[0] as any)["QUERY PLAN"] as Array<{ Plan: PlanNode }>;
  const nodes: PlanNode[] = [];
  const walk = (n: PlanNode) => {
    nodes.push(n);
    n.Plans?.forEach(walk);
  };
  walk(wrapper[0]!.Plan);
  return { nodes, root: wrapper[0]!.Plan };
}

const uuid = () => randomUUID();

describeEmbeddedPostgres("chat run/conversation joins and chat_actions sweeps (RLS app role)", () => {
  let owner!: ReturnType<typeof postgres>;
  let app!: ReturnType<typeof postgres>;
  let appDb!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;
  const bigCompany = uuid();

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-chat-join-");
    owner = postgres(tempDb.connectionString, { max: 1, onnotice: () => {} });
    await owner.unsafe(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${APP_ROLE}') THEN
        CREATE ROLE ${APP_ROLE} LOGIN PASSWORD '${APP_ROLE_PASSWORD}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;
      END IF;
    END $$`);
    await owner.unsafe(`GRANT USAGE ON SCHEMA public TO ${APP_ROLE}`);
    await owner.unsafe(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${APP_ROLE}`);
    const url = new URL(tempDb.connectionString);
    url.username = APP_ROLE;
    url.password = APP_ROLE_PASSWORD;
    app = postgres(url.toString(), { max: 1, onnotice: () => {} });
    appDb = createDb(url.toString());
    await seedBigCompany();
  }, 300_000);

  // Fixture tests skip foreign keys with the replica role; never let a failed
  // test leave it on for the next one.
  afterEach(async () => {
    await owner?.unsafe(`SET session_replication_role = origin`);
  });

  afterAll(async () => {
    await app?.end();
    await owner?.end();
    await tempDb?.cleanup();
  }, 60_000);

  /**
   * Production-shaped volume for one company: 3k conversations of which only 150
   * are live, 9k runs (3k touched in the last day) with wide incompressible
   * jsonb, 6k inbound wakeups of history and 3k GitHub response comments of
   * which 5 are unfinalized. Foreign keys are skipped (replica role) because
   * only the shape and row counts matter for the plan.
   */
  async function seedBigCompany() {
    const c = bigCompany;
    await owner.unsafe(`SET session_replication_role = replica`);
    try {
    await owner.unsafe(
      `insert into companies (id, name, issue_prefix, require_board_approval_for_new_agents) values ('${c}', 'Big', 'TBIG', false)`,
    );
    await owner.unsafe(`insert into agents (id, company_id, name, role, status, adapter_type, adapter_config, runtime_config, permissions)
      select gen_random_uuid(), '${c}', 'agent ' || g, 'engineer', 'active', 'codex_local', '{}', '{}', '{}' from generate_series(1, 20) g`);
    await owner.unsafe(
      `insert into issues (id, company_id, title) select gen_random_uuid(), '${c}', 'Issue ' || g from generate_series(1, 4000) g`,
    );
    await owner.unsafe(`create temp table _a as select id, row_number() over () rn from agents where company_id = '${c}'`);
    await owner.unsafe(`create temp table _i as select id, row_number() over () rn from issues where company_id = '${c}'`);
    await owner.unsafe(`insert into chat_endpoints (id, company_id, connection_id, provider, public_id, assigned_agent_id, status, publication_mode)
      select gen_random_uuid(), '${c}', gen_random_uuid(), 'slack', 'ep' || g, (select id from _a where rn = (g % 20) + 1), 'active', 'automatic' from generate_series(1, 30) g`);
    await owner.unsafe(`create temp table _e as select id, row_number() over () rn from chat_endpoints where company_id = '${c}'`);
    await owner.unsafe(`insert into chat_conversations (id, company_id, endpoint_id, issue_id, external_conversation_id, external_label, state)
      select gen_random_uuid(), '${c}', (select id from _e where rn = (g % 30) + 1), (select id from _i where rn = g), 'ext' || g, 'label' || g,
        case when g <= 150 then 'active' else 'completed' end from generate_series(1, 3000) g`);
    await owner.unsafe(`insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, runtime_mode, scope_kind, issue_id, context_snapshot, result_json, created_at, updated_at)
      select gen_random_uuid(), '${c}', (select id from _a where rn = (g % 20) + 1), case when g % 50 = 0 then 'failed' else 'succeeded' end, 'automation', 'native', 'issue',
        (select id from _i where rn = ((g * 7) % 3500) + 1),
        jsonb_build_object('issueId', (select id from _i where rn = ((g * 7) % 3500) + 1)::text,
          'source', case when g % 20 = 0 then 'chat:slack' else 'timer' end,
          'padding', (select string_agg(md5(g::text || i::text), '') from generate_series(1, 120) i)),
        jsonb_build_object('summary', (select string_agg(md5(g::text || i::text), '') from generate_series(1, 60) i)),
        now() - (g || ' minutes')::interval * (case when g <= 3000 then 0.4 else 5 end),
        now() - (g || ' minutes')::interval * (case when g <= 3000 then 0.4 else 5 end)
      from generate_series(1, 9000) g`);
    // 300 runs bound only by native_issue_id, 40 legacy runs bound only by their context snapshot.
    await owner.unsafe(
      `update heartbeat_runs set native_issue_id = issue_id where id in (select id from heartbeat_runs where company_id = '${c}' order by id limit 300)`,
    );
    await owner.unsafe(`update heartbeat_runs set issue_id = null, scope_kind = 'company'
      where id in (select id from heartbeat_runs where company_id = '${c}' and native_issue_id is null order by id desc limit 40)`);
    await owner.unsafe(`create temp table _c as select id, issue_id, endpoint_id, row_number() over () rn from chat_conversations where company_id = '${c}'`);
    await owner.unsafe(`insert into agent_wakeup_requests (id, company_id, agent_id, source, status, run_id, payload, idempotency_key, requested_at)
      select gen_random_uuid(), '${c}', (select id from _a where rn = (g % 20) + 1), 'automation',
        case when g % 400 = 0 then 'deferred_issue_execution' else 'completed' end,
        case when g % 400 = 0 then null else gen_random_uuid() end,
        jsonb_build_object('issueId', 'x', 'pad', repeat('p', 1500)), 'chat-inbound:' || g, now() - (g || ' minutes')::interval
      from generate_series(1, 6000) g`);
    await owner.unsafe(`create temp table _w as select id, row_number() over (order by requested_at) rn from agent_wakeup_requests where company_id = '${c}'`);
    await owner.unsafe(`insert into chat_actions (id, company_id, endpoint_id, conversation_id, kind, provider_action_id, payload, status, result, created_at, updated_at)
      select w.id, '${c}', cv.endpoint_id, cv.id, 'inbound_wakeup', 'pa' || w.rn,
        jsonb_build_object('issueId', cv.issue_id::text, 'commentId', gen_random_uuid()::text, 'agentId', gen_random_uuid()::text, 'pad', repeat('q', 1500)),
        case when w.rn % 50 = 0 then 'failed' else 'processed' end, jsonb_build_object('note', repeat('r', 500)),
        now() - (w.rn || ' minutes')::interval, now() - (w.rn || ' minutes')::interval
      from _w w join _c cv on cv.rn = (w.rn % 3000) + 1`);
    await owner.unsafe(`insert into chat_actions (id, company_id, endpoint_id, conversation_id, kind, provider_action_id, payload, status, result, created_at, updated_at)
      select gen_random_uuid(), '${c}', cv.endpoint_id, cv.id, 'github_response_comment', 'gh' || g,
        jsonb_build_object('pad', repeat('q', 1500)), case when g % 600 = 0 then 'received' else 'processed' end,
        case when g <= 5 then jsonb_build_object('attempts', 1) else jsonb_build_object('final', true, 'pad', repeat('r', 500)) end,
        now() - (g || ' minutes')::interval, now() - (g || ' minutes')::interval
      from generate_series(1, 3000) g join _c cv on cv.rn = g`);
    } finally {
      await owner.unsafe(`SET session_replication_role = origin`);
    }
    await owner.unsafe(`analyze`);
  }

  const literal = (v: unknown): string =>
    v === null || v === undefined ? "null"
      : v instanceof Date ? `'${v.toISOString()}'`
      : typeof v === "number" || typeof v === "boolean" ? String(v)
      : `'${String(v).replace(/'/g, "''")}'`;

  type PlanMode = "bound parameters" | "generic plan";
  const planModes: PlanMode[] = ["bound parameters", "generic plan"];

  /**
   * "bound parameters" explains with the values visible to the planner (what a
   * first execution sees). "generic plan" PREPAREs the statement and forces a
   * generic plan, which is what postgres.js prepared statements switch to after
   * a few executions: parameters are opaque, so any partial-index predicate that
   * depends on one cannot be proven and the index silently stops being used.
   */
  async function explain(querySql: string, params: unknown[], mode: PlanMode = "bound parameters") {
    if (mode === "bound parameters") {
      return flattenPlan(await app.unsafe(`explain (analyze, buffers, format json) ${querySql}`, params as never[]));
    }
    await app.unsafe(`deallocate all`);
    await app.unsafe(`prepare chat_generic_probe as ${querySql}`);
    try {
      await app.unsafe(`set plan_cache_mode = force_generic_plan`);
      return flattenPlan(
        await app.unsafe(`explain (analyze, buffers, format json) execute chat_generic_probe(${params.map(literal).join(", ")})`),
      );
    } finally {
      await app.unsafe(`reset plan_cache_mode`);
      await app.unsafe(`deallocate chat_generic_probe`);
    }
  }

  const buffersOf = (root: PlanNode): number =>
    (root["Shared Hit Blocks"] ?? 0) + (root["Shared Read Blocks"] ?? 0);

  const relationNodes = (nodes: PlanNode[], relation: string) =>
    nodes.filter((n) => n["Relation Name"] === relation);

  it("runs as a non-superuser, non-BYPASSRLS role with RLS forced on the tenant tables", async () => {
    const [role] = await app`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`;
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
    for (const table of ["heartbeat_runs", "chat_conversations", "chat_actions", "agent_wakeup_requests"]) {
      const [row] = await app`select relrowsecurity, relforcerowsecurity from pg_class where oid = ${table}::regclass`;
      expect(row, table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });
    }
  });

  // ---------------------------------------------------------------------------
  // Plans, production-shaped volume, RLS app role
  // ---------------------------------------------------------------------------
  describe("plans", () => {
    for (const mode of planModes) {
      it(`run milestone candidates: driven from live conversations through indexed uuid binding arms (${mode})`, async () => {
        const since = new Date(Date.now() - 24 * 3600_000);
        const { sql: querySql, params } = buildChatRunMilestoneCandidateQuery(appDb, {
          since,
          pageSize: 200,
          pageCursor: null,
        }).toSQL();
        const { nodes, root } = await explain(querySql, params, mode);
        const runs = relationNodes(nodes, "heartbeat_runs");
        // Three arms, each reading heartbeat_runs; none may be a Seq Scan.
        expect(runs.length).toBeGreaterThanOrEqual(3);
        expect(runs.filter((n) => n["Node Type"].includes("Seq Scan"))).toEqual([]);
        const conditions = nodes.map((n) => `${n["Index Cond"] ?? ""}`).join("\n");
        expect(conditions).toMatch(/native_issue_id = chat_conversations(_\d+)?\.issue_id/);
        expect(conditions).toMatch(/\bissue_id = chat_conversations(_\d+)?\.issue_id/);
        // Conversations are read through the live partial index, not the full table.
        expect(nodes.some((n) => n["Index Name"] === "chat_conversations_live_idx")).toBe(true);
        // The legacy context arm reads the small partial index, not every issue-less run.
        expect(nodes.some((n) => n["Index Name"] === "heartbeat_runs_company_ctx_bound_updated_idx")).toBe(true);
        for (const n of runs) expect(n["Rows Removed by Filter"] ?? 0).toBeLessThanOrEqual(50);
        // The old plan read 13-15k buffers on this data (every run of each agent, per endpoint).
        expect(buffersOf(root)).toBeLessThan(4_000);
      }, 120_000);

      it(`stopped GitHub response comments: live partial indexes, correlated indexed run probes, no hash over every run (${mode})`, async () => {
        const { sql: querySql, params } = buildStoppedGitHubResponseCommentsQuery(appDb, 10).toSQL();
        const { nodes, root } = await explain(querySql, params, mode);
        expect(nodes.some((n) => n["Index Name"] === "chat_actions_github_response_live_idx")).toBe(true);
        expect(relationNodes(nodes, "chat_actions").filter((n) => n["Node Type"].includes("Seq Scan"))).toEqual([]);
        const runs = relationNodes(nodes, "heartbeat_runs");
        expect(runs.length).toBeGreaterThanOrEqual(3);
        expect(runs.filter((n) => n["Node Type"].includes("Seq Scan"))).toEqual([]);
        // The legacy arm repeats the partial index predicate, so it can use that index.
        expect(nodes.some((n) => n["Index Name"] === "heartbeat_runs_company_null_issue_created_id_idx")).toBe(true);
        expect(nodes.filter((n) => n["Node Type"] === "Hash" && (n.Plans ?? []).some((c) => c["Relation Name"] === "heartbeat_runs"))).toEqual([]);
        // The old plan hashed all 9k terminal runs: ~28k buffers here.
        expect(buffersOf(root)).toBeLessThan(2_000);
      }, 120_000);

      it(`inbound wakeup notice sweep: the owner is fetched by primary key, not by scanning the company's wakeups per action (${mode})`, async () => {
        const { sql: querySql, params } = buildInboundWakeNoticeCandidateQuery(appDb, { limit: 50, cursor: null }).toSQL();
        const { nodes, root } = await explain(querySql, params, mode);
        const owners = nodes.filter((n) => n.Alias === "chat_notice_owner");
        expect(owners.length).toBeGreaterThan(0);
        for (const n of owners) {
          expect(n["Index Name"]).toBe("agent_wakeup_requests_pkey");
          expect(n["Index Cond"]).toMatch(/\(id = /);
          expect(n["Rows Removed by Filter"] ?? 0).toBe(0);
        }
        // Before: an Index Scan on (company_id) with ~6k rows removed per action, ~9M buffers, ~30-50 s.
        expect(buffersOf(root)).toBeLessThan(80_000);
      }, 300_000);
    }
  });

  // ---------------------------------------------------------------------------
  // Behaviour: same rows, same order, same tenant scoping
  // ---------------------------------------------------------------------------
  describe("behaviour", () => {
    async function seedFixtureCompany() {
      const company = uuid();
      await owner.unsafe(`SET session_replication_role = replica`);
      await owner.unsafe(
        `insert into companies (id, name, issue_prefix, require_board_approval_for_new_agents) values ('${company}', 'Fx', 'F${company.replace(/-/g, "").slice(0, 6).toUpperCase()}', false)`,
      );
      const agent = uuid();
      await owner.unsafe(`insert into agents (id, company_id, name, role, status, adapter_type, adapter_config, runtime_config, permissions)
        values ('${agent}', '${company}', 'Fx agent', 'engineer', 'active', 'codex_local', '{}', '{}', '{}')`);
      const endpoint = uuid();
      await owner.unsafe(`insert into chat_endpoints (id, company_id, connection_id, provider, public_id, assigned_agent_id, status, publication_mode)
        values ('${endpoint}', '${company}', '${uuid()}', 'slack', 'fx-${endpoint}', '${agent}', 'active', 'automatic')`);
      const githubEndpoint = uuid();
      await owner.unsafe(`insert into chat_endpoints (id, company_id, connection_id, provider, public_id, assigned_agent_id, status, publication_mode)
        values ('${githubEndpoint}', '${company}', '${uuid()}', 'github', 'fx-${githubEndpoint}', '${agent}', 'active', 'automatic')`);
      const makeIssue = async (status = "todo") => {
        const id = uuid();
        await owner.unsafe(`insert into issues (id, company_id, title, status) values ('${id}', '${company}', 'Fx issue', '${status}')`);
        return id;
      };
      const makeConversation = async (issueId: string, endpointId = endpoint, state = "active") => {
        const id = uuid();
        await owner.unsafe(`insert into chat_conversations (id, company_id, endpoint_id, issue_id, external_conversation_id, external_label, state)
          values ('${id}', '${company}', '${endpointId}', '${issueId}', 'ext-${id}', 'label', '${state}')`);
        return id;
      };
      return { company, agent, endpoint, githubEndpoint, makeIssue, makeConversation };
    }

    describe("run milestone candidates", () => {
      it("binds each run to its conversation exactly as coalesce(native_issue_id, issue_id, context ids) did, in (updated_at, run id, conversation id) order", async () => {
        const fx = await seedFixtureCompany();
        // Millisecond precision: the sweep's keyset cursor is a JS Date.
        const updatedAt = (minutesAgo: number) => `date_trunc('milliseconds', now() - interval '${minutesAgo} minutes')`;
        const bound = {
          native: await fx.makeIssue(),
          issueColumn: await fx.makeIssue(),
          contextIssueId: await fx.makeIssue(),
          contextTaskId: await fx.makeIssue(),
          issueColumnBeatsContext: await fx.makeIssue(),
          nativeBeatsIssueColumn: await fx.makeIssue(),
          decoy: await fx.makeIssue(),
          settledConversation: await fx.makeIssue(),
        };
        const conversations: Record<string, string> = {};
        for (const [key, issue] of Object.entries(bound)) {
          conversations[key] = await fx.makeConversation(issue, fx.endpoint, key === "settledConversation" ? "completed" : "active");
        }
        const runIds: Record<string, string> = {};
        const addRun = async (
          key: string,
          minutesAgo: number,
          columns: { native?: string; issue?: string; context: Record<string, unknown>; linkConversations?: string[] },
        ) => {
          const runId = uuid();
          const commentId = uuid();
          runIds[key] = runId;
          await owner.unsafe(
            `insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, runtime_mode, scope_kind, issue_id, native_issue_id, context_snapshot, result_json, created_at, updated_at)
             values ($1, $2, $3, 'succeeded', 'automation', 'native', $4, $5, $6, $7::text::jsonb, '{"presentationDecision": {}}'::jsonb, ${updatedAt(minutesAgo)}, ${updatedAt(minutesAgo)})`,
            [
              runId, fx.company, fx.agent, columns.issue ? "issue" : "company", columns.issue ?? null, columns.native ?? null,
              JSON.stringify({ source: "chat:slack", wakeCommentId: commentId, ...columns.context }),
            ],
          );
          // The run must trace back to an inbound message of its conversation to be a candidate.
          for (const conversationKey of columns.linkConversations ?? [key]) {
            await owner.unsafe(
              `insert into chat_message_links (id, company_id, endpoint_id, conversation_id, comment_id, provider_message_id, direction)
               values ($1, $2, $3, $4, $5, $6, 'inbound')`,
              [uuid(), fx.company, fx.endpoint, conversations[conversationKey], commentId, `m-${runId}-${conversationKey}`],
            );
          }
        };
        await addRun("native", 10, { native: bound.native, context: { issueId: bound.decoy } });
        await addRun("issueColumn", 9, { issue: bound.issueColumn, context: { issueId: bound.issueColumn } });
        await addRun("contextIssueId", 8, { context: { issueId: bound.contextIssueId } });
        await addRun("contextTaskId", 7, { context: { taskId: bound.contextTaskId } });
        await addRun("issueColumnBeatsContext", 6, { issue: bound.issueColumnBeatsContext, context: { issueId: bound.decoy } });
        // Native id wins over issue_id: bound to `decoy`'s conversation, never to its issue_id's.
        // The run traces back to an inbound message in BOTH conversations, so a wrong
        // precedence would surface it in the nativeBeatsIssueColumn conversation too.
        await addRun("nativeBeatsIssueColumn", 5, { linkConversations: ["decoy", "nativeBeatsIssueColumn"], native: bound.decoy, issue: bound.nativeBeatsIssueColumn, context: { issueId: bound.nativeBeatsIssueColumn } });
        // Conversation is not live.
        await addRun("settledConversation", 4, { issue: bound.settledConversation, context: { issueId: bound.settledConversation } });
        // Not bound to any conversation.
        await addRun("unbound", 3, { linkConversations: ["native"], issue: await fx.makeIssue(), context: {} });
        // Message links were attached per run key above; the decoy conversation is also fed by the native-beats run.
        await owner.unsafe(`SET session_replication_role = origin`);

        const since = new Date(Date.now() - 24 * 3600_000);
        const fetchAll = async (pageSize: number) => {
          const out: Array<{ runId: string; conversationId: string }> = [];
          let cursor: { updatedAt: Date; runId: string; conversationId: string } | null = null;
          for (let page = 0; page < 20; page += 1) {
            const rows = await buildChatRunMilestoneCandidateQuery(appDb, { since, pageSize, pageCursor: cursor });
            const mine = rows;
            for (const r of mine) if (r.companyId === fx.company) out.push({ runId: r.runId, conversationId: r.conversationId });
            if (rows.length < pageSize) break;
            const last = rows.at(-1)!;
            cursor = { updatedAt: last.runUpdatedAt, runId: last.runId, conversationId: last.conversationId };
          }
          return out;
        };
        const expected = [
          [runIds.native, conversations.native],
          [runIds.issueColumn, conversations.issueColumn],
          [runIds.contextIssueId, conversations.contextIssueId],
          [runIds.contextTaskId, conversations.contextTaskId],
          [runIds.issueColumnBeatsContext, conversations.issueColumnBeatsContext],
          // The native-bound run reaches the conversation of its NATIVE issue (decoy), not of its issue_id.
          [runIds.nativeBeatsIssueColumn, conversations.decoy],
        ];
        // Oldest update first (the sweep is a keyset scan over updated_at).
        const byUpdated = [runIds.native, runIds.issueColumn, runIds.contextIssueId, runIds.contextTaskId, runIds.issueColumnBeatsContext, runIds.nativeBeatsIssueColumn];
        const full = await fetchAll(200);
        expect(full.map((r) => r.runId)).toEqual(byUpdated);
        expect(full.map((r) => [r.runId, r.conversationId])).toEqual(expected);
        // Paging with a tiny page size visits the same rows in the same order.
        expect((await fetchAll(2)).map((r) => [r.runId, r.conversationId])).toEqual(expected);
      }, 120_000);
    });

    describe("stopped GitHub response comments", () => {
      it("returns the processed, non-final responses whose latest run on the issue stopped, binding runs like coalesce(native_issue_id, context issueId)", async () => {
        const fx = await seedFixtureCompany();
        const mk = async (spec: {
          key: string;
          native?: boolean;
          issueColumn?: boolean;
          context?: boolean;
          status?: string;
          result?: Record<string, unknown> | null;
          actionStatus?: string;
          kind?: string;
          newerRunning?: boolean;
          issueStatus?: string;
        }) => {
          const issueId = await fx.makeIssue(spec.issueStatus ?? "blocked");
          const conversationId = await fx.makeConversation(issueId, fx.githubEndpoint);
          const deliveryId = uuid();
          const runId = uuid();
          await owner.unsafe(
            `insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, runtime_mode, scope_kind, issue_id, native_issue_id, context_snapshot, created_at, updated_at)
             values ($1, $2, $3, $4, 'automation', 'native', $5, $6, $7, $8::text::jsonb, now() - interval '30 minutes', now() - interval '30 minutes')`,
            [
              runId, fx.company, fx.agent, spec.status ?? "failed", spec.issueColumn ? "issue" : "company",
              spec.issueColumn ? issueId : null, spec.native ? issueId : null,
              JSON.stringify(spec.context ? { issueId } : {}),
            ],
          );
          if (spec.newerRunning) {
            await owner.unsafe(
              `insert into heartbeat_runs (id, company_id, agent_id, status, invocation_source, runtime_mode, scope_kind, issue_id, context_snapshot, created_at, updated_at)
               values ($1, $2, $3, 'running', 'automation', 'native', 'issue', $4, $5::text::jsonb, now() - interval '5 minutes', now() - interval '5 minutes')`,
              [uuid(), fx.company, fx.agent, issueId, JSON.stringify({ issueId })],
            );
          }
          await owner.unsafe(
            `insert into chat_actions (id, company_id, endpoint_id, delivery_id, conversation_id, kind, provider_action_id, payload, status, result)
             values ($1, $2, $3, $4, $5, $6, $7, '{}'::jsonb, $8, $9::text::jsonb)`,
            [
              uuid(), fx.company, fx.githubEndpoint, deliveryId, conversationId, spec.kind ?? "github_response_comment", `pa-${deliveryId}`,
              spec.actionStatus ?? "processed", spec.result === undefined ? JSON.stringify({ attempts: 1 }) : spec.result === null ? null : JSON.stringify(spec.result),
            ],
          );
          return { key: spec.key, deliveryId };
        };
        const returned = [
          await mk({ key: "native", native: true }),
          await mk({ key: "issue column", issueColumn: true, context: true }),
          await mk({ key: "legacy context only", context: true }),
          await mk({ key: "null result", native: true, result: null }),
        ];
        const excluded = [
          await mk({ key: "final", native: true, result: { final: true } }),
          await mk({ key: "still running newer run", native: true, newerRunning: true }),
          await mk({ key: "run not terminal", native: true, status: "running" }),
          await mk({ key: "other kind", native: true, kind: "github_review_publication" }),
          await mk({ key: "received", native: true, actionStatus: "received" }),
          await mk({ key: "issue not blocked and no wake comment", native: true, issueStatus: "todo" }),
        ];
        await owner.unsafe(`SET session_replication_role = origin`);
        const rows = await buildStoppedGitHubResponseCommentsQuery(appDb, 50);
        const mine = new Set(rows.map((r) => r.deliveryId));
        // A null result is non-final (coalesce(result->>'final', 'false') <> 'true'), so it is returned too.
        for (const r of returned) expect(mine.has(r.deliveryId), r.key).toBe(true);
        for (const r of excluded) expect(mine.has(r.deliveryId), r.key).toBe(false);
      }, 120_000);
    });

    describe("inbound wakeup notice candidates", () => {
      it("resolves each action's owner wakeup (itself, or the one it coalesced into) and skips malformed owner ids", async () => {
        const fx = await seedFixtureCompany();
        const issueId = await fx.makeIssue();
        const conversationId = await fx.makeConversation(issueId);
        const addWakeup = async (
          id: string,
          overrides: { status?: string; runId?: string | null; payload?: Record<string, unknown> } = {},
        ) => {
          await owner.unsafe(
            `insert into agent_wakeup_requests (id, company_id, agent_id, source, status, run_id, payload, idempotency_key)
             values ($1, $2, $3, 'automation', $4, $5, $6::text::jsonb, $7)`,
            [id, fx.company, fx.agent, overrides.status ?? "deferred_issue_execution", overrides.runId ?? null, JSON.stringify(overrides.payload ?? {}), `chat-inbound:${id}`],
          );
        };
        const addAction = async (id: string, createdAtMinutesAgo: number, status = "processed") => {
          await owner.unsafe(
            `insert into chat_actions (id, company_id, endpoint_id, conversation_id, kind, provider_action_id, payload, status, created_at)
             values ($1, $2, $3, $4, 'inbound_wakeup', $5, $6::text::jsonb, $7, date_trunc('milliseconds', now() - interval '${createdAtMinutesAgo} minutes'))`,
            [id, fx.company, fx.endpoint, conversationId, `pa-${id}`, JSON.stringify({ issueId, commentId: uuid() }), status],
          );
        };
        const self = uuid();
        await addWakeup(self);
        await addAction(self, 50);

        const owner1 = uuid();
        const coalescedChild = uuid();
        await addWakeup(owner1);
        await addWakeup(coalescedChild, { status: "coalesced", payload: { coalescedIntoWakeupRequestId: owner1 } });
        await addAction(coalescedChild, 40);

        const malformed = uuid();
        await addWakeup(malformed, { payload: { coalescedIntoWakeupRequestId: "not-a-uuid" } });
        await addAction(malformed, 30);

        const upperCase = uuid();
        await addWakeup(upperCase, { payload: { coalescedIntoWakeupRequestId: owner1.toUpperCase() } });
        await addAction(upperCase, 25);

        const ranAlready = uuid();
        await addWakeup(ranAlready, { status: "completed", runId: uuid() });
        await addAction(ranAlready, 20);

        const noticed = uuid();
        await addWakeup(noticed);
        await addAction(noticed, 15);
        await owner.unsafe(
          `insert into chat_publications (id, company_id, endpoint_id, conversation_id, issue_id, idempotency_key, payload, state)
           values ($1, $2, $3, $4, $5, $6, '{}'::jsonb, 'published')`,
          [uuid(), fx.company, fx.endpoint, conversationId, issueId, `wake:${noticed}:queued:${fx.endpoint}:${conversationId}`],
        );

        const failedAction = uuid();
        await addWakeup(failedAction);
        await addAction(failedAction, 10, "failed");

        const receivedAction = uuid();
        await addWakeup(receivedAction);
        await addAction(receivedAction, 5, "received");
        await owner.unsafe(`SET session_replication_role = origin`);

        const fetch = async (limit: number, cursor: { createdAt: Date; id: string } | null) =>
          (await buildInboundWakeNoticeCandidateQuery(appDb, { limit, cursor })).map((r) => r.action).filter((a) => a.companyId === fx.company);
        const all = await fetch(200, null);
        // self, the coalesced child (owner1 is deferred), the failed action; ordered by created_at.
        const labels = new Map([[self, "self"], [coalescedChild, "child"], [malformed, "malformed"], [upperCase, "upper"], [ranAlready, "ran"], [noticed, "noticed"], [failedAction, "failed"], [receivedAction, "received"]]);
        expect(all.map((a) => labels.get(a.id))).toEqual(["self", "child", "failed"]);
        // Keyset paging sees the same rows.
        const first = all[0]!;
        const rest = await fetch(200, { createdAt: first.createdAt, id: first.id });
        expect(rest.map((a) => a.id)).toEqual([coalescedChild, failedAction]);
      }, 120_000);
    });
  });
});
