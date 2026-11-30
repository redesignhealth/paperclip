/**
 * The ONE module that knows the comms board's wire contract for proposal cards (TECH-11295). A contract change is an
 * edit to this file only. Written against the board's wire contract for TECH-11295 (agent-comms-mcp,
 * `POST /proposals/{hold_id}/decide-delegated`).
 *
 * - Decide: `POST {origin}/proposals/{id}/decide-delegated`, bearer = a service agent token with scope
 *   `proposals:decide_delegated` whose sub the board allowlists. Body `{ decision, on_behalf_of_email,
 *   expected_content_digest, decision_note? }`. 200 = the proposal dict (`status`: rejected, applied, apply_failed,
 *   stale); 404 uniform; 400 `kind_not_delegable`; 409 `content_changed` or `already_decided` (+ `status`); 401/403 service
 *   credential refused.
 * - The board has NO service read route. The submit response and the agent's own `proposals_get` carry the proposal
 *   dict (`proposal_id`, `kind`, `action`, `rationale`, `status`, `content_digest`, `cross_brain`). The card title and
 *   preview are built here from that dict, because the board does not return display text.
 *
 * Credentials: the board origin comes from the existing comms-board MCP URL; the bearer is the optional decision
 * service token captured at boot (secrets/comms-board-provisioner-credentials.ts). Without both, `create` returns null
 * and nothing is called. Tokens are never logged or returned.
 */
import { tailnetAwareFetch } from "./remote-http-fetch.js";
import { readCommsBoardProvisionerSnapshot } from "../secrets/comms-board-provisioner-credentials.js";

/** Phase-1 kinds a person may decide from the chat. Anything else gets no card. */
export const DELEGABLE_BOARD_PROPOSAL_KINDS: readonly string[] = Object.freeze(["linear_progress_update", "arcana_source_add"]);
const REQUEST_TIMEOUT_MS = 10_000;
/** Sent with every chat rejection: the board requires a note or a reason code for a reject. */
export const CHAT_REJECT_NOTE = "Rejected from the Paperclip conversation";

/** What Paperclip needs from a board proposal dict (submit response or `proposals_get`). */
export interface BoardProposalView {
  proposalId: string;
  kind: string;
  /** pending, applied, apply_failed, stale, rejected, withdrawn, applying, ... */
  status: string;
  title: string;
  preview: string;
  contentDigest: string;
  crossBrain: boolean;
}

export type BoardDecideOutcome =
  | { ok: true; status: string }
  | { ok: false; reason: "content_changed" | "already_decided" | "not_found" | "forbidden" | "kind_not_delegable" | "unavailable"; status?: string };

export interface BoardProposalClient {
  /**
   * Current proposals by id for the polling refresh. CONTRACT PENDING: the board's delegated-decision contract names no
   * service read route (the agent reads its own proposals). This calls the route the design proposed
   * (`POST /proposals/service-read`); until the board has it, it answers 404 and this returns null, so polling does
   * nothing and a card only settles from the board's answer to a decision. Null means "could not read".
   */
  readProposals(ids: string[]): Promise<BoardProposalView[] | null>;
  decide(input: { proposalId: string; approverEmail: string; decision: "approve" | "reject"; expectedContentDigest: string }): Promise<BoardDecideOutcome>;
}

export function isDelegableBoardProposal(view: Pick<BoardProposalView, "kind" | "crossBrain">): boolean {
  if (!DELEGABLE_BOARD_PROPOSAL_KINDS.includes(view.kind)) return false;
  return !(view.kind === "arcana_source_add" && view.crossBrain);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}
const str = (v: unknown) => (typeof v === "string" && v.trim().length > 0 ? v.trim() : null);
const oneLine = (v: string, max: number) => v.replace(/\s+/g, " ").trim().slice(0, max);

/** The plain sentence and one preview line for a proposal, after the decision page's own summaries. */
export function summarizeBoardProposal(kind: string, action: unknown): { title: string; preview: string } {
  const a = asRecord(action) ?? {};
  if (kind === "linear_progress_update") {
    const type = str(a.action_type) ?? "an update";
    const target = str(a.target_id) ?? "a Linear item";
    return { title: oneLine(`Do ${type} on ${target}`, 300), preview: oneLine(str(a.comment) ?? "", 300) };
  }
  if (kind === "arcana_source_add") {
    const first = (str(a.content) ?? "").split("\n").find((line) => line.trim().length > 0) ?? "";
    return { title: "Add a document to your agent's memory", preview: oneLine(str(a.filename) ? `${a.filename}${first ? " · " + first : ""}` : first, 300) };
  }
  return { title: "A proposal is waiting for your approval", preview: "" };
}

/**
 * Reads the proposal out of the dict the board returns for `proposals_submit` or `proposals_get`. The gateway result
 * holds the MCP `structuredContent` or a JSON text block. Null when it is not a proposal with an id, kind, status and digest.
 */
export function parseBoardProposal(result: unknown): BoardProposalView | null {
  const candidates: unknown[] = [];
  const record = asRecord(result);
  const data = asRecord(record?.data);
  candidates.push(data?.structuredContent, record?.structuredContent);
  const texts = [record?.content, ...(Array.isArray(data?.content) ? (data!.content as unknown[]).map((c) => asRecord(c)?.text) : [])];
  for (const text of texts) {
    if (typeof text !== "string") continue;
    try { candidates.push(JSON.parse(text)); } catch { /* not JSON */ }
  }
  for (const candidate of candidates) {
    const body = asRecord(candidate);
    const dict = asRecord(body?.proposal) ?? body;
    if (!dict) continue;
    const proposalId = str(dict.proposal_id) ?? str(dict.hold_id);
    const kind = str(dict.kind);
    const status = str(dict.status);
    const contentDigest = str(dict.content_digest);
    if (!proposalId || !kind || !status || !contentDigest) continue;
    return { proposalId, kind, status, contentDigest, crossBrain: dict.cross_brain != null && dict.cross_brain !== false, ...summarizeBoardProposal(kind, dict.action) };
  }
  return null;
}

/**
 * Optional link to the board's decision page. A URL template with `{id}` from `PAPERCLIP_COMMS_BOARD_DECISION_PAGE_URL`
 * (not a secret). Absent or not https: no View link.
 */
export function boardProposalViewUrl(proposalId: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const template = env.PAPERCLIP_COMMS_BOARD_DECISION_PAGE_URL?.trim();
  if (!template || !template.includes("{id}")) return null;
  try {
    const url = new URL(template.replace("{id}", encodeURIComponent(proposalId)));
    return url.protocol === "https:" && !url.username && !url.password ? url.toString() : null;
  } catch {
    return null;
  }
}

function boardOrigin(mcpUrl: string | null): string | null {
  if (!mcpUrl) return null;
  try {
    const url = new URL(mcpUrl);
    const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && loopback)) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function createBoardProposalClient(options: {
  fetchImpl?: typeof fetch;
  config?: { boardMcpUrl: string | null; boardDecisionToken: string | null };
} = {}): BoardProposalClient | null {
  const config = options.config ?? readCommsBoardProvisionerSnapshot();
  const origin = boardOrigin(config.boardMcpUrl);
  const token = config.boardDecisionToken;
  if (!origin || !token) return null;
  const doFetch = options.fetchImpl ?? tailnetAwareFetch;

  return {
    async readProposals(ids) {
      if (ids.length === 0) return [];
      try {
        const response = await doFetch(`${origin}/proposals/service-read`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({ ids: ids.slice(0, 50) }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          redirect: "error",
        });
        if (response.status !== 200) return null;
        const body = asRecord(await response.json().catch(() => null));
        const list = Array.isArray(body?.proposals) ? (body!.proposals as unknown[]) : null;
        if (!list) return null;
        return list.map((item) => parseBoardProposal({ structuredContent: item })).filter((v): v is BoardProposalView => v !== null);
      } catch {
        return null;
      }
    },
    async decide(input) {
      try {
        const response = await doFetch(`${origin}/proposals/${encodeURIComponent(input.proposalId)}/decide-delegated`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
          body: JSON.stringify({
            decision: input.decision,
            on_behalf_of_email: input.approverEmail,
            expected_content_digest: input.expectedContentDigest,
            ...(input.decision === "reject" ? { decision_note: CHAT_REJECT_NOTE } : {}),
          }),
          signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
          redirect: "error",
        });
        const body = asRecord(await response.json().catch(() => null));
        if (response.status === 200) return { ok: true, status: str(body?.status) ?? (input.decision === "approve" ? "applied" : "rejected") };
        if (response.status === 404) return { ok: false, reason: "not_found" };
        if (response.status === 403) return { ok: false, reason: "forbidden" };
        if (response.status === 400 && body?.error === "kind_not_delegable") return { ok: false, reason: "kind_not_delegable" };
        if (response.status === 409) {
          return body?.error === "content_changed"
            ? { ok: false, reason: "content_changed" }
            : { ok: false, reason: "already_decided", ...(str(body?.status) ? { status: str(body?.status)! } : {}) };
        }
        return { ok: false, reason: "unavailable" };
      } catch {
        return { ok: false, reason: "unavailable" };
      }
    },
  };
}
