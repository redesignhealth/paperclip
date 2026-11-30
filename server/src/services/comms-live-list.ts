import { agents, type Db } from "@paperclipai/db";
import { composeCommsBoardIdentity } from "./comms-board-provisioner-client.js";
import { readDefaultMcpState } from "./default-mcp-spec.js";

export type CommsLiveStatus = "active" | "archived" | "terminated";
export interface CommsLiveEntry {
  sub: string;
  status: CommsLiveStatus;
}

interface AgentRow {
  id: string;
  metadata: Record<string, unknown> | null;
  lifecycleState: string;
  status: string;
}

/**
 * Live list for the registry drift report. The sub is the one the registry holds as comms_sub: the `boardSub` stored when the
 * agent was registered, else the current `identityGeneration` (on the `comms-board` default-MCP entry in agents.metadata) fed
 * to composeCommsBoardIdentity.
 * Only agents already registered on the board (binding.boardAgentId) count. `rejected` agents never become usable, so they
 * map to "terminated"; a mid-termination agent is still "active". Paperclip has no archived agent state.
 */
export function toCommsLiveList(rows: AgentRow[]): CommsLiveEntry[] {
  const list: CommsLiveEntry[] = [];
  for (const row of rows) {
    const entry = readDefaultMcpState(row.metadata)?.entries["comms-board"];
    if (!entry?.binding?.boardAgentId) continue;
    const sub = entry.binding.boardSub ?? composeCommsBoardIdentity(row.id, entry.identityGeneration ?? 0)?.boardSub;
    if (!sub) continue;
    const gone = row.lifecycleState === "terminated" || row.lifecycleState === "rejected" || row.status === "terminated";
    list.push({ sub, status: gone ? "terminated" : "active" });
  }
  return list;
}

export async function exportCommsLiveList(db: Db): Promise<CommsLiveEntry[]> {
  return toCommsLiveList(
    await db.select({ id: agents.id, metadata: agents.metadata, lifecycleState: agents.lifecycleState, status: agents.status }).from(agents),
  );
}
