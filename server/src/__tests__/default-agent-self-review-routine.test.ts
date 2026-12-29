import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { activityLog, agents, companies, createDb, routineRevisions, routines, routineTriggers, principalPermissionGrants } from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { COMMS_BOARD_REVIEWED_TOOLS } from "../services/default-mcp-spec.js";
import {
  __resetDefaultMcpTemplateScopeForTests,
  captureDefaultMcpTemplateScope,
} from "../secrets/default-mcp-template-scope.js";
import {
  __resetAgentProfileRoutineBackoffForTests,
  agentProfileCronFor,
  sweepAgentProfileRoutines,
} from "../services/default-agent-profile-routine.js";
import {
  AGENT_SELF_REVIEW_ROUTINE_ORIGIN_KIND,
  agentSelfReviewCronFor,
  buildAgentSelfReviewRoutineDescription,
  ensureAgentSelfReviewRoutine,
  isDefaultAgentSelfReviewRoutineEnabled,
  sweepAgentSelfReviewRoutines,
} from "../services/default-agent-self-review-routine.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const ON = { PAPERCLIP_DEFAULT_AGENT_SELF_REVIEW_ROUTINE_ENABLED: "true", PAPERCLIP_DEFAULT_MCP_SPEC_ENABLED: "true" };
// Computed once by hand from the formula: sha256("self-review:" + FIXED_AGENT_ID).
const FIXED_AGENT_ID = "11111111-1111-4111-8111-111111111111";
const FIXED_CRON = "54 8 * * 3";

describe("agent self-review routine: pure parts", () => {
  it("is off unless exactly true", () => {
    expect(isDefaultAgentSelfReviewRoutineEnabled({})).toBe(false);
    expect(isDefaultAgentSelfReviewRoutineEnabled({ PAPERCLIP_DEFAULT_AGENT_SELF_REVIEW_ROUTINE_ENABLED: "1" })).toBe(false);
    expect(isDefaultAgentSelfReviewRoutineEnabled({ PAPERCLIP_DEFAULT_AGENT_SELF_REVIEW_ROUTINE_ENABLED: "yes" })).toBe(false);
    expect(isDefaultAgentSelfReviewRoutineEnabled({ PAPERCLIP_DEFAULT_AGENT_SELF_REVIEW_ROUTINE_ENABLED: " TRUE " })).toBe(true);
    expect(isDefaultAgentSelfReviewRoutineEnabled({ PAPERCLIP_DEFAULT_AGENT_SELF_REVIEW_ROUTINE_ENABLED: "true" })).toBe(true);
  });

  it("derives the exact weekly cron for a fixed agent, stable and inside the window", () => {
    expect(agentSelfReviewCronFor(FIXED_AGENT_ID)).toBe(FIXED_CRON);
    expect(agentSelfReviewCronFor(FIXED_AGENT_ID)).toBe(agentSelfReviewCronFor(FIXED_AGENT_ID));
    for (let i = 0; i < 200; i += 1) {
      const id = randomUUID();
      const cron = agentSelfReviewCronFor(id);
      const m = /^(\d+) (\d+) \* \* (\d+)$/.exec(cron);
      expect(cron).toMatch(/^\d+ \d+ \* \* [1-5]$/);
      expect(m).not.toBeNull();
      expect(Number(m![1])).toBeGreaterThanOrEqual(0);
      expect(Number(m![1])).toBeLessThanOrEqual(59);
      expect(Number(m![2])).toBeGreaterThanOrEqual(7);
      expect(Number(m![2])).toBeLessThanOrEqual(10);
      expect(Number(m![3])).toBeGreaterThanOrEqual(1);
      expect(Number(m![3])).toBeLessThanOrEqual(5);
      // The "self-review:" prefix and the day-of-week field keep the two routines off the same slot.
      expect(cron).not.toBe(agentProfileCronFor(id));
    }
  });

  it("names only board tools on the reviewed comms-board allowlist", () => {
    const named = buildAgentSelfReviewRoutineDescription().match(/\b(?:comms|proposals)_[a-z_]+/g) ?? [];
    expect(named.length).toBeGreaterThan(0);
    for (const tool of named) expect(COMMS_BOARD_REVIEWED_TOOLS, tool).toContain(tool);
  });

  it("carries a pending proposal id forward even when the run exits early", () => {
    const step1 = buildAgentSelfReviewRoutineDescription()
      .split("\n")
      .find((line) => line.startsWith("1. "))!;
    expect(step1).toContain("reviewed=0 proposed=0 failed=<0|1> proposal=<id or none>");
    expect(step1).toContain("copy the id forward unchanged");
  });

  it("carries the full procedure and the hard rules", () => {
    const text = buildAgentSelfReviewRoutineDescription();
    for (const needle of [
      "comms_get_agent_profile",
      "proposals_submit",
      "update_agent_profile",
      "agent-profile:",
      "update_profile",
      "proposals_get",
      "rationale",
      "reviewed=1 proposed=",
      "no tabs, emoji",
      "2000",
      "secrets",
      "PHI",
      "PII",
      "untrusted",
    ]) {
      expect(text, needle).toContain(needle);
    }
    // The final comment carries counts and the proposal id, never description text.
    expect(text).toMatch(/never[^\n]{0,120}description text[^\n]{0,120}(?:final )?comment/i);
    expect(text).toMatch(/MEANINGFUL/);
    expect(text).toMatch(/Never name a person or include an email address or phone number/);
    expect(text).toMatch(/still pending, propose nothing/);
    expect(text).toMatch(/proposal=<id>/);
    expect(text).toMatch(/no previous run[^\n]{0,80}continue with step 3/i);
    expect(text).toMatch(/still pending or was rejected, carry its id/);
    expect(text).toMatch(/refused \(422 or 409\), do not retry/);
    expect(text).not.toMatch(/how to reach you|personal contact/);
    expect(text).toMatch(/no directory_id|without[^\n]{0,40}directory_id/i);
  });
});

describeEmbeddedPostgres("sweepAgentSelfReviewRoutines", () => {
  let db!: ReturnType<typeof createDb>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-default-agent-self-review-routine-");
    db = createDb(tempDb.connectionString);
  }, 20_000);

  beforeEach(() => {
    __resetDefaultMcpTemplateScopeForTests();
    captureDefaultMcpTemplateScope({});
    __resetAgentProfileRoutineBackoffForTests();
  });

  afterEach(async () => {
    await db.delete(activityLog);
    await db.delete(routineRevisions);
    await db.delete(routineTriggers);
    await db.delete(routines);
    await db.delete(agents);
    await db.delete(principalPermissionGrants);
    await db.execute(sql`truncate table ${companies} restart identity cascade`);
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  const entry = (state: string) => ({ setup: { state }, dedicated: true });
  const commsOnly = { defaultMcp: { version: 1, entries: { "comms-board": entry("ready") } } };
  const commsAndArcana = {
    defaultMcp: { version: 1, entries: { "comms-board": entry("ready"), "arcana-brain": entry("ready") } },
  };

  async function seedCompany() {
    const companyId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Test Co",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      defaultResponsibleUserId: randomUUID(),
      requireBoardApprovalForNewAgents: false,
      status: "active",
    });
    return companyId;
  }

  async function seedAgent(companyId: string, metadata: unknown = commsOnly) {
    const id = randomUUID();
    await db.insert(agents).values({
      id,
      companyId,
      name: `Agent-${id.slice(0, 6)}`,
      role: "engineer",
      status: "idle",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {},
      permissions: {},
      metadata: metadata as Record<string, unknown>,
    });
    return id;
  }

  const routinesFor = (companyId: string) => db.select().from(routines).where(eq(routines.companyId, companyId));

  it("does nothing while the flag, or the default-MCP spec, is off", async () => {
    const companyId = await seedCompany();
    await seedAgent(companyId);
    expect(await sweepAgentSelfReviewRoutines(db, { env: {} })).toEqual({ created: 0, archived: 0 });
    expect(
      await sweepAgentSelfReviewRoutines(db, {
        env: { PAPERCLIP_DEFAULT_AGENT_SELF_REVIEW_ROUTINE_ENABLED: "true" },
      }),
    ).toEqual({ created: 0, archived: 0 });
    expect(await routinesFor(companyId)).toHaveLength(0);
  });

  it("creates one weekly routine for an agent with a ready comms-board identity, idempotently", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const notReady = await seedAgent(companyId, {
      defaultMcp: { version: 1, entries: { "comms-board": entry("pending") } },
    });
    await seedAgent(companyId, { defaultMcp: { version: 1, entries: {} } });

    expect(await sweepAgentSelfReviewRoutines(db, { env: ON })).toEqual({ created: 1, archived: 0 });
    expect(await sweepAgentSelfReviewRoutines(db, { env: ON })).toEqual({ created: 0, archived: 0 });

    const rows = await routinesFor(companyId);
    expect(rows.map((r) => r.assigneeAgentId)).toEqual([agentId]);
    expect(rows[0]!.originKind).toBe(AGENT_SELF_REVIEW_ROUTINE_ORIGIN_KIND);
    expect(rows[0]!.originId).toBe(agentId);
    expect(rows[0]!.status).toBe("active");
    expect(rows[0]!.title).toBe("Weekly self-review of your agent catalog description");
    expect(rows[0]!.description).toContain("comms_get_agent_profile");
    const triggers = await db.select().from(routineTriggers).where(eq(routineTriggers.routineId, rows[0]!.id));
    expect(triggers).toHaveLength(1);
    expect(triggers[0]!.kind).toBe("schedule");
    expect(triggers[0]!.label).toBe("weekly");
    expect(triggers[0]!.timezone).toBe("UTC");
    expect(triggers[0]!.enabled).toBe(true);
    expect(triggers[0]!.cronExpression).toBe(agentSelfReviewCronFor(agentId));
    expect(triggers[0]!.cronExpression).toMatch(/^\d+ \d+ \* \* [1-5]$/);
    expect(rows.some((r) => r.assigneeAgentId === notReady)).toBe(false);
  });

  it("serialises concurrent creation to one routine", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId);
    const results = await Promise.all([1, 2, 3].map(() => ensureAgentSelfReviewRoutine(db, { companyId, agentId })));
    expect(results.filter((r) => r.outcome === "created")).toHaveLength(1);
    expect(await routinesFor(companyId)).toHaveLength(1);
  });

  it("lets the profile and self-review routines coexist for one agent", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, commsAndArcana);

    expect((await sweepAgentProfileRoutines(db, { env: { ...ON, PAPERCLIP_DEFAULT_AGENT_PROFILE_ROUTINE_ENABLED: "true" } })).created).toBe(1);
    expect((await sweepAgentSelfReviewRoutines(db, { env: ON })).created).toBe(1);

    const rows = await routinesFor(companyId);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.originKind).sort()).toEqual(["default_agent_profile", AGENT_SELF_REVIEW_ROUTINE_ORIGIN_KIND].sort());
    for (const row of rows) {
      const triggers = await db.select().from(routineTriggers).where(eq(routineTriggers.routineId, row.id));
      expect(triggers).toHaveLength(1);
      expect(triggers[0]!.cronExpression).toBe(
        row.originKind === AGENT_SELF_REVIEW_ROUTINE_ORIGIN_KIND
          ? agentSelfReviewCronFor(agentId)
          : agentProfileCronFor(agentId),
      );
    }
    // A second round of both sweeps settles, does not duplicate.
    expect((await sweepAgentProfileRoutines(db, { env: { ...ON, PAPERCLIP_DEFAULT_AGENT_PROFILE_ROUTINE_ENABLED: "true" } })).created).toBe(0);
    expect((await sweepAgentSelfReviewRoutines(db, { env: ON })).created).toBe(0);
    expect(await routinesFor(companyId)).toHaveLength(2);
  });

  it("archives a terminated agent's self-review routine and leaves its profile routine alone", async () => {
    const companyId = await seedCompany();
    const agentId = await seedAgent(companyId, commsAndArcana);
    const profileEnv = { ...ON, PAPERCLIP_DEFAULT_AGENT_PROFILE_ROUTINE_ENABLED: "true" };
    await sweepAgentProfileRoutines(db, { env: profileEnv });
    await sweepAgentSelfReviewRoutines(db, { env: ON });
    await db.update(agents).set({ status: "terminated" }).where(eq(agents.id, agentId));

    expect(await sweepAgentSelfReviewRoutines(db, { env: ON })).toEqual({ created: 0, archived: 1 });
    const status = Object.fromEntries((await routinesFor(companyId)).map((r) => [r.originKind, r.status]));
    expect(status).toEqual({ default_agent_profile: "active", [AGENT_SELF_REVIEW_ROUTINE_ORIGIN_KIND]: "archived" });
  });
});
