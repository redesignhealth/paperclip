import { logger } from "../middleware/logger.js";
import {
  archiveCatalogAgentForPaperclipAgent,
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
