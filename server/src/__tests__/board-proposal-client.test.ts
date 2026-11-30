import { describe, expect, it } from "vitest";
import { snapshotFromEnv } from "../secrets/comms-board-provisioner-credentials.js";
import { boardProposalViewUrl, createBoardProposalClient, isDelegableBoardProposal } from "../services/board-proposal-client.js";

const config = { boardMcpUrl: "https://board.example.test/mcp", boardDecisionToken: "secret-token-value" };
const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });
const decideInput = { proposalId: "p/1", approverEmail: "a@b.test", decision: "approve" as const, expectedContentDigest: "d1" };

describe("board proposal client", () => {
  it("is null without the service credential or a valid board URL, so nothing can be called", () => {
    expect(createBoardProposalClient({ config: { boardMcpUrl: config.boardMcpUrl, boardDecisionToken: null } })).toBeNull();
    expect(createBoardProposalClient({ config: { boardMcpUrl: null, boardDecisionToken: "t" } })).toBeNull();
    expect(createBoardProposalClient({ config: { boardMcpUrl: "http://board.example.test/mcp", boardDecisionToken: "t" } })).toBeNull();
  });

  it("sends the bearer, the digest and the verified email to the board origin, and nothing else leaks into the URL", async () => {
    const seen: Array<{ url: string; init: RequestInit }> = [];
    const client = createBoardProposalClient({ config, fetchImpl: (async (url: string, init: RequestInit) => { seen.push({ url, init }); return json(200, { status: "applied" }); }) as never })!;
    expect(await client.decide(decideInput)).toEqual({ ok: true, status: "applied" });
    expect(seen[0]!.url).toBe("https://board.example.test/proposals/p%2F1/decide-delegated");
    expect((seen[0]!.init.headers as Record<string, string>).authorization).toBe("Bearer secret-token-value");
    expect(JSON.parse(seen[0]!.init.body as string)).toEqual({ decision: "approve", on_behalf_of_email: "a@b.test", expected_content_digest: "d1" });
  });

  it.each([
    [404, { error: "not_found" }, "not_found"], [403, { error: "unauthorized" }, "forbidden"], [400, { error: "kind_not_delegable" }, "kind_not_delegable"],
    [400, { error: "decision_note_required" }, "unavailable"], [409, { error: "content_changed" }, "content_changed"], [500, {}, "unavailable"],
  ])("maps board status %s to %s", async (status, body, reason) => {
    const client = createBoardProposalClient({ config, fetchImpl: (async () => json(status as number, body)) as never })!;
    expect(await client.decide(decideInput)).toEqual({ ok: false, reason });
  });

  it("keeps the status the board names on an already-decided answer", async () => {
    const client = createBoardProposalClient({ config, fetchImpl: (async () => json(409, { error: "already_decided", status: "rejected" })) as never })!;
    expect(await client.decide(decideInput)).toEqual({ ok: false, reason: "already_decided", status: "rejected" });
  });

  it("sends a note with a reject, because the board requires one", async () => {
    const seen: string[] = [];
    const client = createBoardProposalClient({ config, fetchImpl: (async (_u: string, init: RequestInit) => { seen.push(init.body as string); return json(200, { status: "rejected" }); }) as never })!;
    await client.decide({ ...decideInput, decision: "reject" });
    expect(JSON.parse(seen[0]!).decision_note).toBeTruthy();
  });

  it("reports a network failure as unavailable", async () => {
    const client = createBoardProposalClient({ config, fetchImpl: (async () => { throw new Error("down"); }) as never })!;
    expect(await client.decide(decideInput)).toEqual({ ok: false, reason: "unavailable" });
  });

  it("builds the View link only from an https template with {id}", () => {
    expect(boardProposalViewUrl("a b", { PAPERCLIP_COMMS_BOARD_DECISION_PAGE_URL: "https://decide.example.test/p/{id}" })).toBe("https://decide.example.test/p/a%20b");
    expect(boardProposalViewUrl("a", {})).toBeNull();
    expect(boardProposalViewUrl("a", { PAPERCLIP_COMMS_BOARD_DECISION_PAGE_URL: "http://decide.example.test/{id}" })).toBeNull();
    expect(boardProposalViewUrl("a", { PAPERCLIP_COMMS_BOARD_DECISION_PAGE_URL: "https://decide.example.test/" })).toBeNull();
  });

  it("delegates only the phase-1 kinds, and own-brain source adds", () => {
    expect(isDelegableBoardProposal({ kind: "linear_progress_update", crossBrain: false })).toBe(true);
    expect(isDelegableBoardProposal({ kind: "arcana_source_add", crossBrain: false })).toBe(true);
    expect(isDelegableBoardProposal({ kind: "arcana_source_add", crossBrain: true })).toBe(false);
    for (const kind of ["gmail_send", "routine_rule_change", "linear_restructure_suggestion", "catalog_candidate"]) {
      expect(isDelegableBoardProposal({ kind, crossBrain: false })).toBe(false);
    }
  });

  it("reads the optional decision token into the boot snapshot", () => {
    expect(snapshotFromEnv({ PAPERCLIP_COMMS_BOARD_DECISION_TOKEN: "  t  " }).boardDecisionToken).toBe("t");
    expect(snapshotFromEnv({}).boardDecisionToken).toBeNull();
  });

  it("reads proposals through the service read route, and answers null until the board has one", async () => {
    const dict = { proposal_id: "a", kind: "linear_progress_update", status: "withdrawn", content_digest: "sha256:x", action: { action_type: "comment", target_id: "RED-1", comment: "c" } };
    const ok = createBoardProposalClient({ config, fetchImpl: (async () => json(200, { proposals: [dict, { nope: true }] })) as never })!;
    expect(await ok.readProposals(["a"])).toMatchObject([{ proposalId: "a", status: "withdrawn", contentDigest: "sha256:x" }]);
    const missing = createBoardProposalClient({ config, fetchImpl: (async () => json(404, { error: "not_found" })) as never })!;
    expect(await missing.readProposals(["a"])).toBeNull();
  });
});
