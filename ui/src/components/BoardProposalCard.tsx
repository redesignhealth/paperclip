import { useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { RequestConfirmationInteraction } from "@paperclipai/shared";
import { issuesApi } from "../api/issues";
import { ApiError } from "../api/client";
import { queryKeys } from "../lib/queryKeys";
import { relativeTime } from "../lib/utils";
import { cn } from "../lib/utils";
import { Button } from "./ui/button";

/** Cards older than this are greyed out and offer no buttons. The server refuses them too. */
export const BOARD_PROPOSAL_CARD_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;

export type BoardProposalCardView =
  | { state: "waiting" }
  | { state: "decided"; decision: "approve" | "reject"; byYou: boolean }
  | { state: "greyed"; reason: "expired" | "withdrawn" | "decided_elsewhere" | "changed" | "not_owner" };

/** The three things a person can see, worked out from the server's card alone. */
export function boardProposalCardView(
  interaction: RequestConfirmationInteraction,
  currentUserId: string | null | undefined,
  now: number = Date.now(),
): BoardProposalCardView {
  const proposal = interaction.payload.boardProposal!;
  const result = interaction.result?.boardProposal;
  if (interaction.status === "cancelled") return { state: "greyed", reason: "withdrawn" };
  if (interaction.status === "accepted" || interaction.status === "rejected") {
    const decision = result?.decision ?? (interaction.status === "accepted" ? "approve" : "reject");
    if (!result || result.decidedElsewhere || !currentUserId || result.decidedByUserId !== currentUserId) {
      return { state: "greyed", reason: "decided_elsewhere" };
    }
    return { state: "decided", decision, byYou: true };
  }
  if (interaction.status !== "pending") return { state: "greyed", reason: "expired" };
  if (now - new Date(interaction.createdAt).getTime() > BOARD_PROPOSAL_CARD_MAX_AGE_MS) return { state: "greyed", reason: "expired" };
  if (proposal.contentChanged) return { state: "greyed", reason: "changed" };
  if (!currentUserId || proposal.ownerUserId !== currentUserId) return { state: "greyed", reason: "not_owner" };
  return { state: "waiting" };
}

const GREYED_TEXT: Record<Extract<BoardProposalCardView, { state: "greyed" }>["reason"], string> = {
  expired: "Too old to decide here.",
  withdrawn: "Withdrawn by the agent.",
  decided_elsewhere: "Already decided on the board.",
  changed: "This changed after it was shown. Review it on the board.",
  not_owner: "Waiting for the agent's owner.",
};

function ViewLink({ href }: { href: string | null }) {
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-sm text-muted-foreground underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
    >
      View<span className="sr-only"> this proposal on the board</span>
    </a>
  );
}

export function BoardProposalCard({
  interaction,
  currentUserId,
}: {
  interaction: RequestConfirmationInteraction;
  currentUserId?: string | null;
}) {
  const proposal = interaction.payload.boardProposal!;
  const queryClient = useQueryClient();
  const [error, setError] = useState<string | null>(null);
  const view = boardProposalCardView(interaction, currentUserId);

  const decide = useMutation({
    mutationFn: (decision: "approve" | "reject") =>
      issuesApi.decideBoardProposal(interaction.issueId, interaction.id, { decision, contentDigest: proposal.contentDigest }),
    onSuccess: () => setError(null),
    onError: (err) => {
      setError(
        err instanceof ApiError && err.status === 409
          ? "This proposal changed or was already decided. It has been refreshed."
          : "That did not go through. Try again, or open it on the board.",
      );
    },
    // Success, a stale digest and a decision made elsewhere all end the same way: show the server's card.
    onSettled: () => queryClient.invalidateQueries({ queryKey: queryKeys.issues.interactions(interaction.issueId) }),
  });

  if (view.state === "decided") {
    const when = interaction.resolvedAt ?? interaction.updatedAt;
    return (
      <p id={`interaction-${interaction.id}`} role="status" className="my-2 text-sm text-muted-foreground">
        {view.decision === "approve" ? "✓ You approved" : "✗ You rejected"} {"“"}{proposal.title}{"”"}
        {when ? <> {"·"} <time dateTime={new Date(when).toISOString()}>{relativeTime(when)}</time></> : null}
        {proposal.viewUrl ? <> {"·"} <ViewLink href={proposal.viewUrl} /></> : null}
      </p>
    );
  }

  const greyed = view.state === "greyed";
  return (
    <div
      id={`interaction-${interaction.id}`}
      role="group"
      aria-label={`Proposal: ${proposal.title}`}
      className={cn("my-2 rounded-lg border border-border bg-card p-3", greyed && "bg-transparent text-muted-foreground opacity-70")}
    >
      <div className="text-sm font-semibold">{proposal.title}</div>
      {proposal.preview ? <div className="mt-0.5 truncate text-sm text-muted-foreground">{proposal.preview}</div> : null}
      <div className="mt-2.5 flex items-center gap-2">
        {view.state === "waiting" ? (
          <>
            <Button size="sm" disabled={decide.isPending} onClick={() => decide.mutate("approve")}>Approve</Button>
            <Button size="sm" variant="outline" disabled={decide.isPending} onClick={() => decide.mutate("reject")}>Reject</Button>
          </>
        ) : (
          <span className="text-sm">{GREYED_TEXT[view.reason]}</span>
        )}
        <span className="ml-auto"><ViewLink href={proposal.viewUrl} /></span>
      </div>
      {error ? <p role="alert" className="mt-2 text-sm text-destructive">{error}</p> : null}
    </div>
  );
}
