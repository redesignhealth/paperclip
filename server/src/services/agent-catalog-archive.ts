import { logger } from "../middleware/logger.js";
import {
  archiveCatalogAgentForPaperclipAgent,
  syncCatalogCommsSubForPaperclipAgent,
  resolveCommsBoardProvisionerConfig,
  type FetchLike,
} from "./comms-board-provisioner-client.js";

/**
 * Best effort, after a terminate has committed: tells the agent catalog to archive the agent linked to this Paperclip
 * agent id. Never throws. If the ownership token lacks `catalog:write:paperclip` the registry answers 403 and ops must
 * mint that scope.
 */
export async function archiveCatalogAgentOnTerminate(
  agent: { id: string },
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {},
): Promise<void> {
  try {
    const resolved = resolveCommsBoardProvisionerConfig(options.env);
    if (!resolved.ok) return;
    const result = await archiveCatalogAgentForPaperclipAgent(resolved.config, { agentId: agent.id }, options.fetchImpl);
    const reason = "reason" in result ? result.reason : undefined;
    if (result.outcome === "failed" || (result.outcome === "not_applicable" && reason === "catalog_rejected")) {
      logger.warn({ agentId: agent.id, outcome: result.outcome, reason }, "catalog archive on terminate did not complete");
    } else if (reason === "catalog_agent_unknown" || reason === "catalog_refused") {
      logger.info({ agentId: agent.id, outcome: result.outcome, reason }, "catalog archive on terminate skipped");
    }
  } catch (err) {
    logger.warn({ agentId: agent.id, errorClass: err instanceof Error ? err.constructor.name : typeof err }, "catalog archive on terminate failed");
  }
}

/**
 * Best effort, after a comms identity is registered and its credential stored: points the catalog agent's `comms_sub`
 * at the agent's current board sub. Idempotent (the registry treats a repeat as a no-op) and never throws; the caller
 * must not await it inside a transaction. Needs `catalog:write:paperclip` on the ownership token.
 */
export async function syncCatalogCommsSub(
  agent: { id: string; boardSub: string | null | undefined },
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {},
): Promise<void> {
  try {
    if (!agent.boardSub) return;
    const resolved = resolveCommsBoardProvisionerConfig(options.env);
    if (!resolved.ok) return;
    const result = await syncCatalogCommsSubForPaperclipAgent(
      resolved.config,
      { agentId: agent.id, boardSub: agent.boardSub },
      options.fetchImpl,
    );
    const reason = "reason" in result ? result.reason : undefined;
    if (result.outcome === "failed") {
      logger.warn({ agentId: agent.id, outcome: result.outcome, reason }, "catalog comms_sub sync did not complete");
    } else if (result.outcome === "not_applicable") {
      logger.info({ agentId: agent.id, outcome: result.outcome, reason }, "catalog comms_sub sync skipped");
    }
  } catch (err) {
    logger.warn({ agentId: agent.id, errorClass: err instanceof Error ? err.constructor.name : typeof err }, "catalog comms_sub sync failed");
  }
}
