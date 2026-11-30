-- Keep the per-conversation live-wake probe in externalConversationStateSql bounded under row-level security: the payload issue-id test is a heap filter (jsonb ->> is not LEAKPROOF), so index only the rows it can match (queued/claimed/deferred) instead of every wake request of the company. Built CONCURRENTLY so agent_wakeup_requests writes are not blocked.
SET lock_timeout = '5s';--> statement-breakpoint
SET statement_timeout = '15min';--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "agent_wakeup_requests_company_active_idx" ON "agent_wakeup_requests" USING btree ("company_id") WHERE "status" IN ('queued', 'claimed', 'deferred_issue_execution');--> statement-breakpoint
RESET statement_timeout;--> statement-breakpoint
RESET lock_timeout;
