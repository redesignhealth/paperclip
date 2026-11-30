import { randomUUID } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import {
  activityLog, agents, authUsers, boardProposalLinks, companies, companyMemberships, createDb, heartbeatRuns,
  issues, issueThreadInteractions,
} from "@paperclipai/db";
import { errorHandler } from "../middleware/index.js";
import { boardProposalRoutes } from "../routes/board-proposals.js";
import { boardProposalLinksService } from "../services/board-proposal-links.js";
import {
  parseBoardProposal, summarizeBoardProposal, type BoardDecideOutcome, type BoardProposalClient, type BoardProposalView,
} from "../services/board-proposal-client.js";
import { instanceSettingsService } from "../services/instance-settings.js";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

const dict = (over: Record<string, unknown> = {}) => ({
  proposal_id: "hold-1", kind: "linear_progress_update", status: "pending", content_digest: "sha256:one", cross_brain: null,
  action: { action_type: "comment", target_id: "RED-1", comment: "Progress note" }, rationale: "why", ...over,
});

describe("parseBoardProposal", () => {
  it("reads the board's proposal dict from structured content or a JSON text block", () => {
    expect(parseBoardProposal({ data: { structuredContent: dict() } })).toMatchObject({
      proposalId: "hold-1", kind: "linear_progress_update", status: "pending", contentDigest: "sha256:one", crossBrain: false,
      title: "Do comment on RED-1", preview: "Progress note",
    });
    expect(parseBoardProposal({ content: JSON.stringify(dict({ status: "applied" })), data: {} })).toMatchObject({ status: "applied" });
    expect(parseBoardProposal({ data: { structuredContent: dict({ cross_brain: { target: "x" } }) } })).toMatchObject({ crossBrain: true });
  });
  it("returns null for a failed submit or a dict without a digest", () => {
    expect(parseBoardProposal({ content: "boom", data: {} })).toBeNull();
    expect(parseBoardProposal({ data: { structuredContent: dict({ content_digest: undefined }) } })).toBeNull();
    expect(parseBoardProposal(null)).toBeNull();
  });
  it("summarizes the phase-1 kinds in one plain sentence and one line", () => {
    expect(summarizeBoardProposal("arcana_source_add", { filename: "notes.md", content: "\n# Title\nbody" })).toEqual({
      title: "Add a document to your agent's memory", preview: "notes.md · # Title",
    });
  });
});

type Db = ReturnType<typeof createDb>;

class FakeBoard implements BoardProposalClient {
  views = new Map<string, BoardProposalView>();
  readCalls: string[][] = [];
  readFails = false;
  put(over: Record<string, unknown> = {}) {
    const view = parseBoardProposal({ data: { structuredContent: dict(over) } })!;
    this.views.set(view.proposalId, view);
  }
  async readProposals(ids: string[]) {
    this.readCalls.push(ids);
    if (this.readFails) return null;
    return ids.map((id) => this.views.get(id)).filter((v): v is BoardProposalView => Boolean(v));
  }
  decideCalls: Array<Parameters<BoardProposalClient["decide"]>[0]> = [];
  nextDecide: BoardDecideOutcome = { ok: true, status: "applied" };
  async decide(input: Parameters<BoardProposalClient["decide"]>[0]) {
    this.decideCalls.push(input);
    return this.nextDecide;
  }
}

describeEmbeddedPostgres("board proposal cards", () => {
  let stopDb: (() => Promise<void>) | null = null;
  let db!: Db;
  let board!: FakeBoard;
  let clock = new Date();
  let service!: ReturnType<typeof boardProposalLinksService>;

  beforeAll(async () => {
    const started = await startEmbeddedPostgresTestDatabase("board-proposal-links");
    stopDb = started.cleanup;
    db = createDb(started.connectionString);
  }, 30_000);

  afterEach(async () => {
    await db.delete(boardProposalLinks);
    await db.delete(issueThreadInteractions);
    await db.delete(activityLog);
    await db.delete(issues);
    await db.delete(heartbeatRuns);
    await db.delete(agents);
    await db.delete(companyMemberships);
    await db.delete(authUsers);
    await db.execute(sql`truncate table ${companies} restart identity cascade`);
  });
  afterAll(async () => { await stopDb?.(); });

  async function enableFlag(on = true) {
    await instanceSettingsService(db).updateExperimental({ enableBoardProposalCards: on });
  }

  async function seed(opts: { ownerVerified?: boolean } = {}) {
    board = new FakeBoard();
    clock = new Date();
    service = boardProposalLinksService(db, { client: () => board, now: () => clock });
    const companyId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Co", issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`, requireBoardApprovalForNewAgents: false });
    const now = new Date();
    const mkUser = async (verified: boolean) => {
      const id = `user-${randomUUID()}`;
      await db.insert(authUsers).values({ id, name: "U", email: `${id}@redesignhealth.com`, emailVerified: verified, createdAt: now, updatedAt: now });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: id, status: "active", membershipRole: "owner" });
      return id;
    };
    const ownerId = await mkUser(opts.ownerVerified ?? true);
    const otherId = await mkUser(true);
    const connectionId = randomUUID();
    const [agent] = await db.insert(agents).values({
      companyId, name: "Chief of Staff", role: "general", adapterType: "process", adapterConfig: {}, status: "idle",
      metadata: { defaultMcp: { version: 1, entries: { "comms-board": { key: "comms-board", enabled: true, dedicated: true, ownerUserId: ownerId, connectionId, setup: { state: "ready", reason: null }, binding: { connectionId, baseSub: "paperclip-agent-x" } } } } },
    }).returning();
    const [issue] = await db.insert(issues).values({ companyId, title: "Chat", status: "in_progress", priority: "medium" }).returning();
    const [run] = await db.insert(heartbeatRuns).values({ companyId, agentId: agent!.id, status: "running", invocationSource: "on_demand" } as never).returning();
    return { companyId, ownerId, otherId, agentId: agent!.id, issueId: issue!.id, runId: run!.id, connectionId };
  }

  const submit = (s: Awaited<ReturnType<typeof seed>>, over: Record<string, unknown> = {}, id = "hold-1") => ({
    companyId: s.companyId, agentId: s.agentId, issueId: s.issueId, runId: s.runId,
    toolName: "proposals_submit", connectionId: s.connectionId,
    result: { content: "", data: { structuredContent: dict({ proposal_id: id }) } },
    ...over,
  });
  const links = () => db.select().from(boardProposalLinks);
  const cards = () => db.select().from(issueThreadInteractions);

  async function recorded(s: Awaited<ReturnType<typeof seed>>, id = "hold-1") {
    await service.recordSubmit(submit(s, {}, id));
    return (await links()).find((l) => l.proposalId === id)!;
  }

  describe("linking", () => {
    it("records a link and one server-owned card on a successful submit", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      expect(link).toMatchObject({ proposalId: "hold-1", companyId: s.companyId, agentId: s.agentId, issueId: s.issueId, runId: s.runId, kind: "linear_progress_update", status: "pending", contentDigest: "sha256:one" });
      const [card] = await cards();
      expect(card).toMatchObject({ kind: "request_confirmation", status: "pending", issueId: s.issueId, effectiveResolverPolicy: "human_only", continuationPolicy: "none" });
      expect(link.interactionId).toBe(card!.id);
      expect((card!.payload as any).boardProposal).toMatchObject({ proposalId: "hold-1", ownerUserId: s.ownerId, contentDigest: "sha256:one" });
    });

    it("does not duplicate on resubmission of the same proposal", async () => {
      await enableFlag();
      const s = await seed();
      await recorded(s);
      await service.recordSubmit(submit(s));
      expect(await links()).toHaveLength(1);
      expect(await cards()).toHaveLength(1);
    });

    it.each([
      ["a failed submit (no proposal id)", { result: { content: "boom", data: {} } }],
      ["an auto-approved result", { result: { content: "", data: { structuredContent: dict({ status: "applied" }) } } }],
      ["another tool", { toolName: "proposals_get" }],
      ["a different connection", { connectionId: randomUUID() }],
      ["a call outside a run", { runId: null }],
    ])("records nothing for %s", async (_name, over) => {
      await enableFlag();
      const s = await seed();
      await service.recordSubmit(submit(s, over as Record<string, unknown>));
      expect(await links()).toHaveLength(0);
      expect(await cards()).toHaveLength(0);
    });

    it.each([
      ["a non-delegable kind", { kind: "gmail_send" }],
      ["a routine rule change", { kind: "routine_rule_change" }],
      ["a cross-brain source add", { kind: "arcana_source_add", cross_brain: { target: "other-brain" } }],
    ])("records nothing for %s", async (_name, over) => {
      await enableFlag();
      const s = await seed();
      await service.recordSubmit(submit(s, { result: { content: "", data: { structuredContent: dict(over) } } }));
      expect(await links()).toHaveLength(0);
    });

    it("records an own-brain source add", async () => {
      await enableFlag();
      const s = await seed();
      await service.recordSubmit(submit(s, { result: { content: "", data: { structuredContent: dict({ kind: "arcana_source_add", action: { filename: "a.md", content: "# Hi" } }) } } }));
      expect(await links()).toHaveLength(1);
    });

    it("does nothing with the flag off", async () => {
      await enableFlag(false);
      const s = await seed();
      await service.recordSubmit(submit(s));
      expect(await links()).toHaveLength(0);
      expect(await cards()).toHaveLength(0);
    });

    it("records no card when the service credential is not configured", async () => {
      await enableFlag();
      const s = await seed();
      service = boardProposalLinksService(db, { client: () => null, now: () => clock });
      await service.recordSubmit(submit(s));
      expect(await links()).toHaveLength(0);
    });

    it("never throws into the agent's call", async () => {
      await enableFlag();
      const s = await seed();
      await expect(service.recordSubmit(submit(s, { agentId: randomUUID() }))).resolves.toBeUndefined();
      expect(await links()).toHaveLength(0);
    });
  });

  describe("decision", () => {
    const decide = (s: Awaited<ReturnType<typeof seed>>, link: { interactionId: string | null }, over: Record<string, unknown> = {}) =>
      service.decide({ companyId: s.companyId, issueId: s.issueId, interactionId: link.interactionId!, userId: s.ownerId, decision: "approve", expectedContentDigest: "sha256:one", ...over } as never);

    it("approve: relays email and digest, records the decider, resolves the card", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      const card = await decide(s, link);
      expect(board.decideCalls).toHaveLength(1);
      expect(board.decideCalls[0]).toMatchObject({ proposalId: "hold-1", decision: "approve", expectedContentDigest: "sha256:one" });
      expect(board.decideCalls[0]!.approverEmail).toContain("@redesignhealth.com");
      const [row] = await links();
      expect(row).toMatchObject({ status: "applied", decision: "approve", decidedByUserId: s.ownerId });
      expect(row!.decidedAt).not.toBeNull();
      expect(card).toMatchObject({ status: "accepted", resolvedByUserId: s.ownerId });
      expect((card as any).result.boardProposal).toMatchObject({ decision: "approve", decidedElsewhere: false, decidedByUserId: s.ownerId });
    });

    it("reject: records the decision and resolves the card as rejected", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      board.nextDecide = { ok: true, status: "rejected" };
      const card = await decide(s, link, { decision: "reject" });
      expect(board.decideCalls[0]).toMatchObject({ decision: "reject" });
      expect(card).toMatchObject({ status: "rejected" });
      expect((await links())[0]).toMatchObject({ status: "rejected", decision: "reject", decidedByUserId: s.ownerId });
    });

    it("refuses someone who is not the agent's owner, uniformly, without calling the board", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      await expect(decide(s, link, { userId: s.otherId })).rejects.toMatchObject({ status: 404 });
      expect(board.decideCalls).toHaveLength(0);
      expect((await links())[0]!.decision).toBeNull();
    });

    it("refuses an owner without a verified email", async () => {
      await enableFlag();
      const s = await seed({ ownerVerified: false });
      const link = await recorded(s);
      await expect(decide(s, link)).rejects.toMatchObject({ status: 404 });
      expect(board.decideCalls).toHaveLength(0);
    });

    it("is 404 with the flag off", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      await enableFlag(false);
      await expect(decide(s, link)).rejects.toMatchObject({ status: 404 });
      expect(board.decideCalls).toHaveLength(0);
    });

    it("stale digest: the card stops offering the decision and no decision is recorded", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      board.nextDecide = { ok: false, reason: "content_changed" };
      await expect(decide(s, link)).rejects.toMatchObject({ status: 409, details: { code: "content_changed" } });
      const [row] = await links();
      expect(row).toMatchObject({ status: "pending", decision: null, decidedByUserId: null });
      const [card] = await cards();
      expect(card).toMatchObject({ status: "pending", resolvedByUserId: null });
      expect((card!.payload as any).boardProposal).toMatchObject({ contentChanged: true });
    });

    it("a board 404 or 403 is a uniform 404 with nothing recorded", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      for (const reason of ["not_found", "forbidden", "kind_not_delegable"] as const) {
        board.nextDecide = { ok: false, reason };
        await expect(decide(s, link)).rejects.toMatchObject({ status: 404 });
      }
      expect((await links())[0]!.decision).toBeNull();
    });

    it("refuses a card older than 7 days", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      clock = new Date(Date.now() + 8 * 24 * 60 * 60 * 1000);
      await expect(decide(s, link)).rejects.toMatchObject({ status: 409, details: { code: "card_expired" } });
      expect(board.decideCalls).toHaveLength(0);
    });

    it("decided elsewhere meanwhile: 409 and the card shows it", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      board.nextDecide = { ok: false, reason: "already_decided", status: "rejected" };
      await expect(decide(s, link)).rejects.toMatchObject({ status: 409, details: { code: "already_decided" } });
      const [card] = await cards();
      expect(card).toMatchObject({ status: "rejected" });
      expect((card!.result as any).boardProposal).toMatchObject({ decidedElsewhere: true, decidedByUserId: null });
    });
  });

  describe("applyBoardStatus", () => {
    it("withdrawn and decided-elsewhere update the card and the link", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s, "hold-w");
      await service.applyBoardStatus(link, "withdrawn");
      expect((await cards())[0]).toMatchObject({ status: "cancelled" });
      expect((await links())[0]).toMatchObject({ status: "withdrawn" });

      const link2 = await recorded(s, "hold-a");
      await service.applyBoardStatus(link2, "applied");
      const approved = (await links()).find((l) => l.proposalId === "hold-a")!;
      expect(approved).toMatchObject({ status: "applied", decision: "approve", decidedByUserId: null });
    });

    it("a pending proposal edited in place refreshes the shown text and digest", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      await service.applyBoardStatus(link, "pending", parseBoardProposal({ data: { structuredContent: dict({ content_digest: "sha256:two", action: { action_type: "comment", target_id: "RED-1", comment: "Edited note" } }) } }));
      const [card] = await cards();
      expect(card).toMatchObject({ status: "pending" });
      expect((card!.payload as any).boardProposal).toMatchObject({ contentDigest: "sha256:two", preview: "Edited note", contentChanged: false });
      expect((await links())[0]!.contentDigest).toBe("sha256:two");
    });
  });

  describe("polling", () => {
    it("on-read refresh settles a withdrawal and a decision made elsewhere, then throttles", async () => {
      await enableFlag();
      const s = await seed();
      await recorded(s, "hold-w");
      await recorded(s, "hold-d");
      board.put({ proposal_id: "hold-w", status: "withdrawn" });
      board.put({ proposal_id: "hold-d", status: "rejected" });
      clock = new Date(Date.now() + 20_000);
      expect(await service.refreshForIssue(s.companyId, s.issueId)).toBe(2);
      const byProposal = Object.fromEntries((await links()).map((l) => [l.proposalId, l.status]));
      expect(byProposal).toEqual({ "hold-w": "withdrawn", "hold-d": "rejected" });
      const states = (await cards()).map((c) => c.status).sort();
      expect(states).toEqual(["cancelled", "rejected"]);
      // Nothing pending is left, so a second view reads nothing.
      board.readCalls.length = 0;
      await service.refreshForIssue(s.companyId, s.issueId);
      expect(board.readCalls).toHaveLength(0);
    });

    it("does not read a link that was checked in the last 15 seconds", async () => {
      await enableFlag();
      const s = await seed();
      await recorded(s);
      board.put({ status: "pending" });
      await service.refreshForIssue(s.companyId, s.issueId);
      expect(board.readCalls).toHaveLength(0);
      clock = new Date(Date.now() + 16_000);
      await service.refreshForIssue(s.companyId, s.issueId);
      expect(board.readCalls).toHaveLength(1);
    });

    it("picks up an in-place edit while still pending", async () => {
      await enableFlag();
      const s = await seed();
      await recorded(s);
      board.put({ content_digest: "sha256:two", action: { action_type: "comment", target_id: "RED-1", comment: "Edited" } });
      clock = new Date(Date.now() + 20_000);
      await service.refreshForIssue(s.companyId, s.issueId);
      expect(((await cards())[0]!.payload as any).boardProposal).toMatchObject({ contentDigest: "sha256:two", preview: "Edited" });
    });

    it("changes nothing when the board cannot be read, and reads nothing with the flag off", async () => {
      await enableFlag();
      const s = await seed();
      await recorded(s);
      board.readFails = true;
      clock = new Date(Date.now() + 20_000);
      expect(await service.refreshForIssue(s.companyId, s.issueId)).toBe(0);
      expect((await links())[0]!.status).toBe("pending");
      await enableFlag(false);
      board.readCalls.length = 0;
      clock = new Date(Date.now() + 60_000);
      await service.refreshForIssue(s.companyId, s.issueId);
      await service.reconcile();
      expect(board.readCalls).toHaveLength(0);
    });

    it("slow reconcile only reads links unchecked for 10 minutes, and is self-throttled", async () => {
      await enableFlag();
      const s = await seed();
      await recorded(s);
      board.put({ status: "withdrawn" });
      clock = new Date(Date.now() + 60_000);
      expect(await service.reconcile()).toBe(0);
      expect(board.readCalls).toHaveLength(0);
      clock = new Date(Date.now() + 11 * 60_000);
      expect(await service.reconcile()).toBe(1);
      expect((await links())[0]!.status).toBe("withdrawn");
      board.readCalls.length = 0;
      clock = new Date(clock.getTime() + 1000);
      await service.reconcile();
      expect(board.readCalls).toHaveLength(0);
    });
  });

  describe("decision route", () => {
    const appFor = (actor: Express.Request["actor"]) => {
      const app = express();
      app.use(express.json());
      app.use((req, _res, next) => { req.actor = actor; next(); });
      app.use("/api", boardProposalRoutes(db, { service }));
      app.use(errorHandler);
      return app;
    };
    const url = (s: { issueId: string }, link: { interactionId: string | null }) => `/api/issues/${s.issueId}/board-proposals/${link.interactionId}/decision`;
    const session = (s: { companyId: string }, userId: string): Express.Request["actor"] => ({
      type: "board", userId, source: "session", sessionId: "sess", companyIds: [s.companyId],
      memberships: [{ companyId: s.companyId, membershipRole: "owner", status: "active" }], isInstanceAdmin: false,
    });

    it("refuses an agent token before any lookup", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      const res = await request(appFor({ type: "agent", agentId: s.agentId, companyId: s.companyId, runId: s.runId, source: "agent_key" } as never))
        .post(url(s, link)).send({ decision: "approve", contentDigest: "sha256:one" });
      expect(res.status).toBe(403);
      expect(board.decideCalls).toHaveLength(0);
    });

    it("refuses a board key and the local implicit board", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      for (const source of ["board_key", "local_implicit"]) {
        const res = await request(appFor({ type: "board", userId: s.ownerId, source, companyIds: [s.companyId], isInstanceAdmin: true } as never))
          .post(url(s, link)).send({ decision: "approve", contentDigest: "sha256:one" });
        expect(res.status).toBe(403);
      }
      expect(board.decideCalls).toHaveLength(0);
    });

    it("lets the owner's session approve, and refuses a non-owner session", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      const refused = await request(appFor(session(s, s.otherId))).post(url(s, link)).send({ decision: "approve", contentDigest: "sha256:one" });
      expect(refused.status).toBe(404);
      const ok = await request(appFor(session(s, s.ownerId))).post(url(s, link)).send({ decision: "approve", contentDigest: "sha256:one" });
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ status: "accepted" });
      expect(board.decideCalls).toHaveLength(1);
    });

    it("answers 404 with the flag off and rejects a malformed body", async () => {
      await enableFlag();
      const s = await seed();
      const link = await recorded(s);
      const bad = await request(appFor(session(s, s.ownerId))).post(url(s, link)).send({ decision: "maybe" });
      expect(bad.status).toBeGreaterThanOrEqual(400);
      expect(bad.status).toBeLessThan(500);
      await enableFlag(false);
      const off = await request(appFor(session(s, s.ownerId))).post(url(s, link)).send({ decision: "approve", contentDigest: "sha256:one" });
      expect(off.status).toBe(404);
    });
  });
});
