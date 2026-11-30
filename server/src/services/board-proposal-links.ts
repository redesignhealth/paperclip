/**
 * Comms-board proposal cards (TECH-11295, behind the `enableBoardProposalCards` instance flag).
 *
 * `recordSubmit` runs inside the tool gateway after an agent run's successful `proposals_submit`. It records which
 * conversation (issue) the proposal came from and creates a server-owned confirmation card there. `decide` relays the
 * signed-in owner's decision to the board with the content digest the person saw. The board stays the source of truth.
 *
 * Security properties: the card is created only by the gateway, never by an agent route (the create route refuses
 * `payload.boardProposal`); an agent can never resolve it (governed, human-only); only the agent's verified owner can
 * decide; the decider is recorded here because the board redacts it; no token or email is logged.
 */
import { and, asc, eq, inArray, isNull, lt, or, sql } from "drizzle-orm";
import { randomUUID } from "node:crypto";
import { agents, authUsers, boardProposalLinks, companyMemberships, issueThreadInteractions, type Db } from "@paperclipai/db";
import type { IssueThreadInteraction } from "@paperclipai/shared";
import { logger } from "../middleware/logger.js";
import { conflict, notFound, HttpError } from "../errors.js";
import {
  boardProposalViewUrl,
  createBoardProposalClient,
  isDelegableBoardProposal,
  parseBoardProposal,
  type BoardProposalClient,
  type BoardProposalView,
} from "./board-proposal-client.js";
import { readDefaultMcpState } from "./default-mcp-spec.js";
import { instanceSettingsService } from "./instance-settings.js";
import { issueThreadInteractionService } from "./issue-thread-interactions.js";

/** A conversation being viewed refreshes its pending links at most this often. */
export const BOARD_PROPOSAL_VIEW_REFRESH_MS = 15_000;
/** Slow reconcile: a pending link nobody has been looking at is re-read this often, a bounded batch at a time. */
export const BOARD_PROPOSAL_RECONCILE_MS = 10 * 60_000;
const RECONCILE_BATCH = 50;
const VIEW_REFRESH_BATCH = 20;

/** Cards older than this are greyed out in the UI and refused here. */
export const BOARD_PROPOSAL_CARD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

type LinkRow = typeof boardProposalLinks.$inferSelect;

export interface RecordSubmitInput {
  companyId: string;
  agentId: string | null;
  issueId: string | null;
  runId: string | null;
  /** Upstream tool name and connection of the call the gateway just completed. */
  toolName: string;
  connectionId: string | null;
  result: unknown;
}

export function boardProposalLinksService(
  db: Db,
  deps: { client?: () => BoardProposalClient | null; now?: () => Date } = {},
) {
  const interactions = issueThreadInteractionService(db);
  const settings = instanceSettingsService(db);
  const getClient = deps.client ?? (() => createBoardProposalClient());
  const now = deps.now ?? (() => new Date());

  async function enabled() {
    return (await settings.getExperimental()).enableBoardProposalCards === true;
  }

  /** The agent's comms-board default-MCP entry (its frozen, verified owner and its own board connection), or null. */
  async function commsBoardEntry(companyId: string, agentId: string) {
    const [row] = await db
      .select({ metadata: agents.metadata })
      .from(agents)
      .where(and(eq(agents.id, agentId), eq(agents.companyId, companyId)))
      .limit(1);
    return readDefaultMcpState(row?.metadata)?.entries["comms-board"] ?? null;
  }
  async function agentOwnerUserId(companyId: string, agentId: string) {
    return (await commsBoardEntry(companyId, agentId))?.ownerUserId ?? null;
  }

  /** Verified email of an ACTIVE member of this company, or null. */
  async function verifiedMemberEmail(companyId: string, userId: string) {
    const [row] = await db
      .select({ email: authUsers.email })
      .from(companyMemberships)
      .innerJoin(authUsers, eq(authUsers.id, companyMemberships.principalId))
      .where(and(
        eq(companyMemberships.companyId, companyId),
        eq(companyMemberships.principalType, "user"),
        eq(companyMemberships.principalId, userId),
        eq(companyMemberships.status, "active"),
        eq(authUsers.emailVerified, true),
      ))
      .limit(1);
    return row?.email?.trim() || null;
  }

  function cardPayload(view: BoardProposalView, ownerUserId: string, viewUrl: string | null) {
    return {
      version: 1 as const,
      prompt: view.title.slice(0, 1000),
      acceptLabel: "Approve",
      rejectLabel: "Reject",
      allowDeclineReason: false,
      supersedeOnUserComment: false,
      boardProposal: {
        version: 1 as const,
        proposalId: view.proposalId,
        kind: view.kind,
        title: view.title,
        preview: view.preview,
        contentDigest: view.contentDigest,
        viewUrl,
        ownerUserId,
      },
    };
  }

  /** Called by the gateway after a successful tool call. Never throws: a failure here must not fail the agent's call. */
  async function recordSubmit(input: RecordSubmitInput): Promise<void> {
    try {
      if (!input.agentId || !input.issueId || !input.runId) return;
      if (input.toolName !== "proposals_submit") return;
      if (!(await enabled())) return;
      // The submit response is the board's proposal dict. A failed submit has none.
      const view = parseBoardProposal(input.result);
      // The board answers an auto-approved proposal inside the submit call. It gets no card.
      if (!view || view.status !== "pending" || !isDelegableBoardProposal(view)) return;
      if (!getClient()) return; // no service credential: a card with buttons that cannot work is worse than none
      const entry = await commsBoardEntry(input.companyId, input.agentId);
      const ownerUserId = entry?.ownerUserId ?? null;
      // Only the agent's own comms-board connection counts, not another connection that has a tool of the same name.
      if (!ownerUserId || !input.connectionId) return;
      if (entry?.connectionId !== input.connectionId && entry?.binding?.connectionId !== input.connectionId) return;

      const [link] = await db
        .insert(boardProposalLinks)
        .values({
          companyId: input.companyId,
          agentId: input.agentId,
          issueId: input.issueId,
          runId: input.runId,
          proposalId: view.proposalId,
          kind: view.kind,
          status: "pending",
          contentDigest: view.contentDigest,
          lastCheckedAt: now(),
        })
        .onConflictDoNothing({ target: boardProposalLinks.proposalId })
        .returning();
      if (!link) return; // resubmission of a proposal that already has its link and card
      const interaction = await interactions.create(
        { id: input.issueId, companyId: input.companyId },
        {
          kind: "request_confirmation",
          idempotencyKey: `board-proposal:${view.proposalId}`,
          title: "Proposal waiting for your approval",
          summary: view.title,
          resolverPolicy: "human_only",
          continuationPolicy: "none",
          sourceRunId: input.runId,
          payload: cardPayload(view, ownerUserId, boardProposalViewUrl(view.proposalId)),
        },
        { agentId: input.agentId },
      );
      await db.update(boardProposalLinks).set({ interactionId: interaction.id }).where(eq(boardProposalLinks.id, link.id));
    } catch (error) {
      logger.warn({ err: error instanceof Error ? error.message : "unknown" }, "board proposal link not recorded");
    }
  }

  /**
   * Writes what the board says now onto the link and the card. `fresh` is the board's current proposal dict when the
   * caller has one (a poll); it refreshes the shown text and digest while the proposal is still pending.
   */
  async function applyBoardStatus(link: LinkRow, status: string, fresh?: BoardProposalView | null): Promise<void> {
    const at = now();
    if (link.status !== "pending" || !link.interactionId) return;
    if (status === "pending") {
      await db.update(boardProposalLinks).set({ lastCheckedAt: at, ...(fresh ? { contentDigest: fresh.contentDigest } : {}) }).where(eq(boardProposalLinks.id, link.id));
      if (fresh && fresh.contentDigest !== link.contentDigest) {
        const patch = { title: fresh.title, preview: fresh.preview, contentDigest: fresh.contentDigest, contentChanged: false };
        await db.update(issueThreadInteractions)
          .set({
            summary: fresh.title,
            payload: sql`jsonb_set(${issueThreadInteractions.payload}, '{boardProposal}', ${issueThreadInteractions.payload}->'boardProposal' || ${JSON.stringify(patch)}::jsonb)`,
            updatedAt: at,
          })
          .where(and(eq(issueThreadInteractions.id, link.interactionId), eq(issueThreadInteractions.status, "pending")));
      }
      return;
    }
    const withdrawn = status === "withdrawn";
    const rejected = status === "rejected";
    if (!withdrawn && !rejected && !["applying", "applied", "apply_failed", "stale"].includes(status)) return;
    await settle(link, {
      status: withdrawn ? "cancelled" : rejected ? "rejected" : "accepted",
      boardStatus: status,
      decision: withdrawn ? null : rejected ? "reject" : "approve",
      decidedByUserId: null,
      decidedElsewhere: !withdrawn,
      at,
    });
  }

  /** The proposal changed under the card: stop offering Approve and Reject until the person has looked at it again. */
  async function markContentChanged(link: LinkRow): Promise<void> {
    if (!link.interactionId) return;
    await db.update(issueThreadInteractions)
      .set({
        payload: sql`jsonb_set(${issueThreadInteractions.payload}, '{boardProposal}', ${issueThreadInteractions.payload}->'boardProposal' || '{"contentChanged":true}'::jsonb)`,
        updatedAt: now(),
      })
      .where(and(eq(issueThreadInteractions.id, link.interactionId), eq(issueThreadInteractions.status, "pending")));
  }

  async function settle(link: LinkRow, o: {
    status: "accepted" | "rejected" | "cancelled";
    boardStatus: string;
    decision: "approve" | "reject" | null;
    decidedByUserId: string | null;
    decidedElsewhere: boolean;
    at: Date;
  }): Promise<boolean> {
    const claimed = await db.update(boardProposalLinks)
      .set({
        status: o.boardStatus,
        decision: o.decision,
        decidedByUserId: o.decidedByUserId,
        decidedAt: o.decision ? o.at : null,
        lastCheckedAt: o.at,
      })
      .where(and(eq(boardProposalLinks.id, link.id), eq(boardProposalLinks.status, "pending")))
      .returning({ id: boardProposalLinks.id });
    if (claimed.length === 0) return false;
    if (link.interactionId) {
      await db.update(issueThreadInteractions)
        .set({
          status: o.status,
          resolvedByUserId: o.decidedByUserId,
          resolvedAt: o.at,
          updatedAt: o.at,
          result: {
            version: 1,
            outcome: o.status === "accepted" ? "accepted" : o.status === "rejected" ? "rejected" : "withdrawn",
            boardProposal: {
              version: 1,
              decision: o.decision,
              decidedByUserId: o.decidedByUserId,
              decidedElsewhere: o.decidedElsewhere,
              boardStatus: o.boardStatus,
              decidedAt: o.decision ? o.at.toISOString() : null,
            },
          },
        })
        .where(and(eq(issueThreadInteractions.id, link.interactionId), eq(issueThreadInteractions.status, "pending")));
    }
    return true;
  }

  async function getInteraction(id: string): Promise<IssueThreadInteraction> {
    return (await interactions.getById(id)) as IssueThreadInteraction;
  }

  /**
   * The owner's decision from the chat. Throws HttpError: 404 (flag off, unknown link, or not the owner: never says
   * which), 409 (card expired, already decided, or content changed; the body carries the refreshed card), 502.
   */
  async function decide(input: {
    companyId: string;
    issueId: string;
    interactionId: string;
    userId: string;
    decision: "approve" | "reject";
    expectedContentDigest: string;
  }): Promise<IssueThreadInteraction> {
    if (!(await enabled())) throw notFound("Not found");
    const [link] = await db
      .select()
      .from(boardProposalLinks)
      .where(and(
        eq(boardProposalLinks.interactionId, input.interactionId),
        eq(boardProposalLinks.issueId, input.issueId),
        eq(boardProposalLinks.companyId, input.companyId),
      ))
      .limit(1);
    if (!link || !isDelegableBoardProposal({ kind: link.kind, crossBrain: false })) throw notFound("Not found");
    const ownerUserId = await agentOwnerUserId(link.companyId, link.agentId);
    if (!ownerUserId || ownerUserId !== input.userId) throw notFound("Not found");
    const email = await verifiedMemberEmail(link.companyId, input.userId);
    if (!email) throw notFound("Not found");
    const refreshed = async () => ({ interaction: await getInteraction(input.interactionId) });
    if (link.status !== "pending") throw conflict("This proposal was already decided", { code: "already_decided", ...(await refreshed()) });
    if (now().getTime() - link.createdAt.getTime() > BOARD_PROPOSAL_CARD_MAX_AGE_MS) {
      throw conflict("This proposal is too old to decide here. Open it on the board.", { code: "card_expired", ...(await refreshed()) });
    }
    const client = getClient();
    if (!client) throw new HttpError(502, "Board decisions are not available");
    const outcome = await client.decide({
      proposalId: link.proposalId,
      approverEmail: email,
      decision: input.decision,
      expectedContentDigest: input.expectedContentDigest,
    });
    if (!outcome.ok) {
      if (outcome.reason === "content_changed") {
        await markContentChanged(link);
        throw conflict("The proposal changed. Review it on the board.", { code: "content_changed", ...(await refreshed()) });
      }
      if (outcome.reason === "already_decided") {
        if (outcome.status) await applyBoardStatus(link, outcome.status);
        throw conflict("This proposal was already decided", { code: "already_decided", ...(await refreshed()) });
      }
      if (outcome.reason === "unavailable") throw new HttpError(502, "The board could not be reached");
      // not_found, forbidden, kind_not_delegable: one answer, no detail.
      throw notFound("Not found");
    }
    await settle(link, {
      status: input.decision === "approve" ? "accepted" : "rejected",
      boardStatus: outcome.status,
      decision: input.decision,
      decidedByUserId: input.userId,
      decidedElsewhere: false,
      at: now(),
    });
    return getInteraction(input.interactionId);
  }

  /** Reads the board for these links and settles or refreshes the cards. A board that cannot be read changes nothing. */
  async function refreshLinks(rows: LinkRow[]): Promise<number> {
    if (rows.length === 0) return 0;
    const client = getClient();
    if (!client) return 0;
    const views = await client.readProposals(rows.map((row) => row.proposalId));
    if (!views) return 0;
    const byId = new Map(views.map((view) => [view.proposalId, view]));
    let changed = 0;
    for (const row of rows) {
      const view = byId.get(row.proposalId);
      if (!view) continue;
      await applyBoardStatus(row, view.status, view);
      changed += 1;
    }
    return changed;
  }

  /**
   * Claims pending links (stamping last_checked_at first, so concurrent viewers and the sweep do not read the same
   * link twice) and refreshes them. `where` narrows which links; `olderThan` is the minimum age of the last check.
   */
  async function claimAndRefresh(where: ReturnType<typeof and>, olderThan: number, limit: number): Promise<number> {
    const cutoff = new Date(now().getTime() - olderThan);
    const stale = or(isNull(boardProposalLinks.lastCheckedAt), lt(boardProposalLinks.lastCheckedAt, cutoff));
    const ids = await db
      .select({ id: boardProposalLinks.id })
      .from(boardProposalLinks)
      .where(and(eq(boardProposalLinks.status, "pending"), stale, where))
      .orderBy(asc(boardProposalLinks.lastCheckedAt))
      .limit(limit);
    if (ids.length === 0) return 0;
    const claimed = await db
      .update(boardProposalLinks)
      .set({ lastCheckedAt: now() })
      .where(and(inArray(boardProposalLinks.id, ids.map((row) => row.id)), eq(boardProposalLinks.status, "pending"), stale))
      .returning();
    return refreshLinks(claimed);
  }

  /** On-read refresh for a conversation that is being viewed. Cheap when nothing is pending. */
  async function refreshForIssue(companyId: string, issueId: string): Promise<number> {
    if (!(await enabled())) return 0;
    return claimAndRefresh(and(eq(boardProposalLinks.companyId, companyId), eq(boardProposalLinks.issueId, issueId)), BOARD_PROPOSAL_VIEW_REFRESH_MS, VIEW_REFRESH_BATCH);
  }

  let lastReconcileAt = 0;
  /** Slow reconcile for conversations nobody is viewing. Self-throttled, so a scheduler may call it every tick. */
  async function reconcile(): Promise<number> {
    const at = now().getTime();
    if (at - lastReconcileAt < BOARD_PROPOSAL_RECONCILE_MS / 2) return 0;
    lastReconcileAt = at;
    if (!(await enabled())) return 0;
    return claimAndRefresh(sql`true`, BOARD_PROPOSAL_RECONCILE_MS, RECONCILE_BATCH);
  }

  return { recordSubmit, decide, applyBoardStatus, refreshForIssue, reconcile, enabled, getClient };
}

export type BoardProposalLinksService = ReturnType<typeof boardProposalLinksService>;
