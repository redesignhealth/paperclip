import { describe, expect, it } from "vitest";
import {
  BOARD_PROPOSAL_INTERACTION_KIND,
  RESERVED_BOARD_PROPOSAL_NAMESPACE,
  boardProposalReservedId,
  containsReservedInteractiveName,
  isAgentDeniedInteractionKind,
  isReservedInteractiveId,
  sanitizeAgentSlackMessage,
  stripInteractiveSlackBlocks,
} from "./reserved-interactive-namespace.js";

const button = (action_id: string) => ({
  type: "button",
  text: { type: "plain_text", text: "Approve" },
  action_id,
});

describe("reserved interactive namespace", () => {
  it("exports the reserved names", () => {
    expect(RESERVED_BOARD_PROPOSAL_NAMESPACE).toBe("paperclip.board_proposal.");
    expect(BOARD_PROPOSAL_INTERACTION_KIND).toBe("boardProposal");
    expect(boardProposalReservedId("approve")).toBe("paperclip.board_proposal.approve");
    expect(isReservedInteractiveId(" Paperclip.Board_Proposal.x")).toBe(true);
    expect(isReservedInteractiveId("paperclip.other.x")).toBe(false);
    expect(isAgentDeniedInteractionKind("boardProposal")).toBe(true);
    expect(isAgentDeniedInteractionKind("suggest_tasks")).toBe(false);
  });

  it("detects reserved names deep in a payload", () => {
    expect(containsReservedInteractiveName({ a: [{ b: "paperclip.board_proposal.approve" }] })).toBe(true);
    expect(containsReservedInteractiveName({ x: { kind: "boardProposal" } })).toBe(true);
    expect(containsReservedInteractiveName({ "paperclip.board_proposal.k": 1 })).toBe(true);
    expect(containsReservedInteractiveName({ prompt: "hello" })).toBe(false);
  });

  it("an agent message containing a Slack button arrives without it, keeping text", () => {
    const blocks = [
      { type: "section", text: { type: "mrkdwn", text: "Please review" }, accessory: button("go") },
      { type: "actions", elements: [button("approve"), button("reject")] },
      { type: "context", elements: [{ type: "mrkdwn", text: "note" }, button("ctx")] },
      { type: "section", text: { type: "mrkdwn", text: "Pick" }, accessory: { type: "static_select", action_id: "s" } },
      { type: "input", element: { type: "plain_text_input", action_id: "i" } },
    ];
    const out = stripInteractiveSlackBlocks(blocks);
    expect(JSON.stringify(out)).not.toMatch(/button|actions|static_select|"input"|action_id/);
    expect(out.map((b) => b.type)).toEqual(["section", "context", "section"]);
    expect(JSON.stringify(out)).toContain("Please review");
    expect(JSON.stringify(out)).toContain("note");
  });

  it("an agent message using a reserved action_id or block_id is stripped", () => {
    const out = sanitizeAgentSlackMessage({
      text: "hi",
      blocks: JSON.stringify([
        { type: "section", block_id: "paperclip.board_proposal.card", text: { type: "mrkdwn", text: "fake card" } },
        { type: "section", text: { type: "mrkdwn", text: "kept" }, accessory: button("paperclip.board_proposal.approve") },
      ]),
      attachments: [{ text: "a", callback_id: "paperclip.board_proposal.cb", actions: [{ type: "button", name: "x" }] }],
    });
    const serialized = JSON.stringify(out);
    expect(serialized).not.toContain("paperclip.board_proposal");
    expect(serialized).not.toContain("fake card");
    expect(serialized).toContain("kept");
    expect(out.text).toBe("hi");
  });

  it("fails closed to no blocks for unparseable agent block JSON", () => {
    expect(sanitizeAgentSlackMessage({ text: "t", blocks: "not json" }).blocks).toBe("[]");
  });
});
