import { Router } from "express";
import { z } from "zod";
import type { Db } from "@paperclipai/db";
import { forbidden } from "../errors.js";
import { validate } from "../middleware/validate.js";
import { issueService, logActivity } from "../services/index.js";
import { boardProposalLinksService, type BoardProposalLinksService } from "../services/board-proposal-links.js";
import { getAccessibleResource, getActorInfo } from "./authz.js";

const decisionBodySchema = z.object({
  decision: z.enum(["approve", "reject"]),
  /** The digest of the card the person saw. The board refuses the decision if the proposal changed since. */
  contentDigest: z.string().trim().min(1).max(200),
}).strict();

/**
 * Decision endpoint for comms-board proposal cards (TECH-11295). Signed-in board users only: agent tokens, board keys
 * and the local implicit board are refused here, before any lookup. Everything else (flag, owner, delegable kind, age)
 * is decided in boardProposalLinksService.decide, which answers 404 without saying why.
 */
export function boardProposalRoutes(db: Db, opts: { service?: BoardProposalLinksService } = {}) {
  const router = Router();
  const issues = issueService(db);
  const service = opts.service ?? boardProposalLinksService(db);

  router.post(
    "/issues/:id/board-proposals/:interactionId/decision",
    validate(decisionBodySchema),
    async (req, res) => {
      if (req.actor.type !== "board" || req.actor.source !== "session" || !req.actor.userId) {
        throw forbidden("A signed-in board user is required");
      }
      const issue = await getAccessibleResource(req, res, issues.getById(req.params.id as string), "Not found");
      if (!issue) return;
      const interaction = await service.decide({
        companyId: issue.companyId,
        issueId: issue.id,
        interactionId: req.params.interactionId as string,
        userId: req.actor.userId,
        decision: req.body.decision,
        expectedContentDigest: req.body.contentDigest,
      });
      const actor = getActorInfo(req);
      await logActivity(db, {
        companyId: issue.companyId,
        actorType: actor.actorType,
        actorId: actor.actorId,
        agentId: null,
        action: "issue.board_proposal_decided",
        entityType: "issue",
        entityId: issue.id,
        details: { interactionId: interaction.id, decision: req.body.decision },
      });
      res.json(interaction);
    },
  );

  return router;
}
