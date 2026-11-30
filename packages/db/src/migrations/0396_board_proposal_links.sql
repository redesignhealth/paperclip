-- TECH-11295: links a comms-board proposal to the conversation (issue) whose agent run submitted it. New table, so its indexes are built in this transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
SET LOCAL statement_timeout = '60s';--> statement-breakpoint
CREATE TABLE "board_proposal_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company_id" uuid NOT NULL,
	"agent_id" uuid NOT NULL,
	"issue_id" uuid NOT NULL,
	"run_id" uuid,
	"interaction_id" uuid,
	"proposal_id" text NOT NULL,
	"kind" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"content_digest" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_checked_at" timestamp with time zone,
	"decision" text,
	"decided_by_user_id" text,
	"decided_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "board_proposal_links" ADD CONSTRAINT "board_proposal_links_company_id_companies_id_fk" FOREIGN KEY ("company_id") REFERENCES "public"."companies"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_proposal_links" ADD CONSTRAINT "board_proposal_links_issue_id_issues_id_fk" FOREIGN KEY ("issue_id") REFERENCES "public"."issues"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_proposal_links" ADD CONSTRAINT "board_proposal_links_run_id_heartbeat_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."heartbeat_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_proposal_links" ADD CONSTRAINT "board_proposal_links_interaction_id_issue_thread_interactions_id_fk" FOREIGN KEY ("interaction_id") REFERENCES "public"."issue_thread_interactions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "board_proposal_links" ADD CONSTRAINT "board_proposal_links_company_agent_fk" FOREIGN KEY ("company_id","agent_id") REFERENCES "public"."agents"("company_id","id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "board_proposal_links_proposal_uq" ON "board_proposal_links" USING btree ("proposal_id");--> statement-breakpoint
CREATE INDEX "board_proposal_links_issue_idx" ON "board_proposal_links" USING btree ("issue_id");--> statement-breakpoint
CREATE INDEX "board_proposal_links_company_status_checked_idx" ON "board_proposal_links" USING btree ("company_id","status","last_checked_at");--> statement-breakpoint
CREATE INDEX "board_proposal_links_interaction_idx" ON "board_proposal_links" USING btree ("interaction_id");--> statement-breakpoint
CREATE INDEX "board_proposal_links_agent_idx" ON "board_proposal_links" USING btree ("agent_id");--> statement-breakpoint
ALTER TABLE "board_proposal_links" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "board_proposal_links" FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "tenant_isolation" ON "board_proposal_links";
CREATE POLICY "tenant_isolation" ON "board_proposal_links" FOR ALL USING (nullif(current_setting('app.current_company_id', true), '') IS NULL OR "company_id" = nullif(current_setting('app.current_company_id', true), '')::uuid) WITH CHECK (nullif(current_setting('app.current_company_id', true), '') IS NULL OR "company_id" = nullif(current_setting('app.current_company_id', true), '')::uuid);
