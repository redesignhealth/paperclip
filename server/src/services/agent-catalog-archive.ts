import { logger } from "../middleware/logger.js";
import {
  archiveCatalogAgentForSub,
  resolveCommsBoardProvisionerConfig,
  type FetchLike,
} from "./comms-board-provisioner-client.js";
import { readDefaultMcpState } from "./default-mcp-spec.js";

/**
 * Best effort, after a terminate has committed: tells the agent catalog to archive the agent bound to the entry's
 * CURRENT comms sub (the binding's baseSub, which a reissue replaces), so a reissued agent archives its live
 * generation. Never throws. Only a per-agent sub (`paperclip-agent-<agentId>[-rN]`) is ever sent. If the ownership
 * token lacks `catalog:write:paperclip` the registry answers 403 and ops must mint that scope; the call logs once.
 */
export async function archiveCatalogAgentOnTerminate(
  agent: { id: string; metadata: unknown },
  options: { env?: NodeJS.ProcessEnv; fetchImpl?: FetchLike } = {},
): Promise<void> {
  try {
    const resolved = resolveCommsBoardProvisionerConfig(options.env);
    if (!resolved.ok) return;
    const baseSub = readDefaultMcpState(agent.metadata)?.entries["comms-board"]?.binding?.baseSub;
    if (!baseSub || !baseSub.startsWith(`paperclip-agent-${agent.id}`)) return;
    const result = await archiveCatalogAgentForSub(resolved.config, { baseSub }, options.fetchImpl);
    if (result.outcome === "failed" || (result.outcome === "not_applicable" && result.reason === "catalog_rejected")) {
      logger.warn({ agentId: agent.id, outcome: result.outcome, reason: result.reason }, "catalog archive on terminate did not complete");
    }
  } catch (err) {
    logger.warn({ agentId: agent.id, errorClass: err instanceof Error ? err.constructor.name : typeof err }, "catalog archive on terminate failed");
  }
}
