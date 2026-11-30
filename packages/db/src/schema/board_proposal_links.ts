import { foreignKey, index, pgTable, text, timestamp, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { agents } from "./agents.js";
import { companies } from "./companies.js";
import { heartbeatRuns } from "./heartbeat_runs.js";
import { issueThreadInteractions } from "./issue_thread_interactions.js";
import { issues } from "./issues.js";

/**
 * One row per comms-board proposal an agent run submitted (TECH-11295). It ties the board's hold to the conversation
 * (issue) the run was working in, so a decision card can appear there and nowhere else. Written by the tool gateway
 * only, never by an agent-facing route. The board stays the source of truth for status; `status` and `content_digest`
 * are the last values Paperclip read from it. The decider columns are filled from the signed-in person's session,
 * because the board's read path redacts the decider.
 */
export const boardProposalLinks = pgTable(
  "board_proposal_links",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    companyId: uuid("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "cascade" }),
    agentId: uuid("agent_id").notNull(),
    issueId: uuid("issue_id")
      .notNull()
      .references(() => issues.id, { onDelete: "cascade" }),
    runId: uuid("run_id").references(() => heartbeatRuns.id, { onDelete: "set null" }),
    interactionId: uuid("interaction_id").references(() => issueThreadInteractions.id, { onDelete: "set null" }),
    /** The board's proposal (hold) id. Resubmission of the same proposal returns the same id, so it is unique. */
    proposalId: text("proposal_id").notNull(),
    kind: text("kind").notNull(),
    status: text("status").notNull().default("pending"),
    contentDigest: text("content_digest"),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
    decision: text("decision"),
    decidedByUserId: text("decided_by_user_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
  },
  (table) => ({
    agentFk: foreignKey({
      name: "board_proposal_links_company_agent_fk",
      columns: [table.companyId, table.agentId],
      foreignColumns: [agents.companyId, agents.id],
    }).onDelete("cascade"),
    proposalUq: uniqueIndex("board_proposal_links_proposal_uq").on(table.proposalId),
    issueIdx: index("board_proposal_links_issue_idx").on(table.issueId),
    companyStatusCheckedIdx: index("board_proposal_links_company_status_checked_idx").on(
      table.companyId,
      table.status,
      table.lastCheckedAt,
    ),
    interactionIdx: index("board_proposal_links_interaction_idx").on(table.interactionId),
    agentIdx: index("board_proposal_links_agent_idx").on(table.agentId),
  }),
);
