// @vitest-environment jsdom

import { act as reactAct } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { RequestConfirmationInteraction } from "@paperclipai/shared";
import { ApiError } from "../api/client";
import { BoardProposalCard, boardProposalCardView } from "./BoardProposalCard";
import { IssueThreadInteractionCard } from "./IssueThreadInteractionCard";
import { ThemeProvider } from "../context/ThemeContext";
import { TooltipProvider } from "./ui/tooltip";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const decideBoardProposal = vi.hoisted(() => vi.fn());
vi.mock("../api/issues", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/issues")>()),
  issuesApi: { decideBoardProposal },
}));

const OWNER = "user-owner";
const NOW = new Date("2026-12-01T12:00:00Z");

function card(over: Omit<Partial<RequestConfirmationInteraction>, "payload"> & { payload?: Record<string, unknown> } = {}): RequestConfirmationInteraction {
  const { payload, ...rest } = over;
  return {
    id: "interaction-1",
    companyId: "company-1",
    issueId: "issue-1",
    kind: "request_confirmation",
    status: "pending",
    continuationPolicy: "none",
    createdAt: new Date(NOW.getTime() - 60_000).toISOString(),
    updatedAt: new Date(NOW.getTime() - 60_000).toISOString(),
    resolvedAt: null,
    result: null,
    payload: {
      version: 1,
      prompt: "Do comment on RED-1",
      boardProposal: {
        version: 1, proposalId: "hold-1", kind: "linear_progress_update", title: "Do comment on RED-1",
        preview: "Progress note", contentDigest: "sha256:one", viewUrl: "https://decide.example.test/hold-1", ownerUserId: OWNER,
        ...payload,
      },
    },
    ...rest,
  } as unknown as RequestConfirmationInteraction;
}

const decided = (decision: "approve" | "reject", by: string | null, elsewhere = false) => card({
  status: decision === "approve" ? "accepted" : "rejected",
  resolvedAt: new Date(NOW.getTime() - 30_000).toISOString() as never,
  result: { version: 1, outcome: decision === "approve" ? "accepted" : "rejected", boardProposal: { version: 1, decision, decidedByUserId: by, decidedElsewhere: elsewhere, boardStatus: "applied", decidedAt: null } } as never,
});

let root: Root | null = null;
let container: HTMLDivElement | null = null;
const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });

async function render(interaction: RequestConfirmationInteraction, currentUserId: string | null = OWNER, viaCard = false) {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await reactAct(async () => {
    root!.render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ThemeProvider>
            {viaCard
              ? <IssueThreadInteractionCard interaction={interaction} currentUserId={currentUserId} />
              : <BoardProposalCard interaction={interaction} currentUserId={currentUserId} />}
          </ThemeProvider>
        </TooltipProvider>
      </QueryClientProvider>,
    );
  });
  return container;
}
const buttons = (el: HTMLElement) => [...el.querySelectorAll("button")].map((b) => b.textContent);

afterEach(async () => {
  await reactAct(async () => root?.unmount());
  container?.remove();
  root = null; container = null;
  decideBoardProposal.mockReset();
  vi.useRealTimers();
});

describe("boardProposalCardView", () => {
  it("is waiting only for the owner, within 7 days, unchanged", () => {
    expect(boardProposalCardView(card(), OWNER, NOW.getTime())).toEqual({ state: "waiting" });
    expect(boardProposalCardView(card(), "someone-else", NOW.getTime())).toEqual({ state: "greyed", reason: "not_owner" });
    expect(boardProposalCardView(card({ payload: { contentChanged: true } }), OWNER, NOW.getTime())).toEqual({ state: "greyed", reason: "changed" });
    expect(boardProposalCardView(card(), OWNER, NOW.getTime() + 8 * 24 * 3600_000)).toEqual({ state: "greyed", reason: "expired" });
  });
});

describe("BoardProposalCard", () => {
  it("waiting: one block with the sentence, one preview line, Approve, Reject and View", async () => {
    const el = await render(card());
    const group = el.querySelector('[role="group"]')!;
    expect(group.textContent).toContain("Do comment on RED-1");
    expect(group.textContent).toContain("Progress note");
    expect(buttons(el)).toEqual(["Approve", "Reject"]);
    const view = el.querySelector("a")!;
    expect(view.getAttribute("href")).toBe("https://decide.example.test/hold-1");
    expect(view.getAttribute("rel")).toContain("noopener");
  });

  it("Approve and Reject send the digest the card showed", async () => {
    decideBoardProposal.mockResolvedValue(card());
    const el = await render(card());
    await reactAct(async () => { (el.querySelectorAll("button")[0] as HTMLButtonElement).click(); });
    expect(decideBoardProposal).toHaveBeenLastCalledWith("issue-1", "interaction-1", { decision: "approve", contentDigest: "sha256:one" });
    await reactAct(async () => { (el.querySelectorAll("button")[1] as HTMLButtonElement).click(); });
    expect(decideBoardProposal).toHaveBeenLastCalledWith("issue-1", "interaction-1", { decision: "reject", contentDigest: "sha256:one" });
  });

  it("a stale digest refusal says so and does not claim a decision", async () => {
    decideBoardProposal.mockRejectedValue(new ApiError("conflict", 409, { details: { code: "content_changed" } }));
    const el = await render(card());
    await reactAct(async () => { (el.querySelectorAll("button")[0] as HTMLButtonElement).click(); });
    expect(el.querySelector('[role="alert"]')?.textContent).toContain("changed or was already decided");
  });

  it("decided by you: collapses to one line with the title, time and View, and no buttons", async () => {
    const el = await render(decided("approve", OWNER));
    expect(buttons(el)).toEqual([]);
    const line = el.querySelector('[role="status"]')!;
    expect(line.textContent).toContain("You approved");
    expect(line.textContent).toContain("Do comment on RED-1");
    expect(line.querySelector("time")).not.toBeNull();
    expect(line.querySelector("a")?.getAttribute("href")).toBe("https://decide.example.test/hold-1");
    await reactAct(async () => root?.unmount());
    container?.remove();
    const rejected = await render(decided("reject", OWNER));
    expect(rejected.querySelector('[role="status"]')?.textContent).toContain("You rejected");
  });

  it("greyed and button-less when old, withdrawn, decided elsewhere, changed, or not yours", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(NOW.getTime() + 8 * 24 * 3600_000));
    const old = await render(card());
    expect(buttons(old)).toEqual([]);
    expect(old.textContent).toContain("Too old to decide here");
    vi.setSystemTime(NOW);
    for (const [interaction, text] of [
      [card({ status: "cancelled" as never }), "Withdrawn by the agent"],
      [decided("approve", null, true), "Already decided on the board"],
      [card({ payload: { contentChanged: true } }), "changed after it was shown"],
    ] as const) {
      await reactAct(async () => root?.unmount());
      container?.remove();
      const el = await render(interaction);
      expect(buttons(el)).toEqual([]);
      expect(el.textContent).toContain(text);
      expect(el.querySelector('[role="group"]')?.className).toContain("opacity-70");
    }
    await reactAct(async () => root?.unmount());
    container?.remove();
    const other = await render(card(), "someone-else");
    expect(buttons(other)).toEqual([]);
  });

  it("renders through the interaction card dispatch", async () => {
    const el = await render(card(), OWNER, true);
    expect(buttons(el)).toEqual(["Approve", "Reject"]);
  });
});
