import { and, asc, eq, gte, isNull, or, sql } from "drizzle-orm";
import { agentWakeupRequests, companies, issues, type Db } from "@paperclipai/db";

// Stranded deferred wakes: deferred wake requests whose issue has no execution
// lock and no live run. Used by the queue-resume sweep.
//
// RLS RULE: agent_wakeup_requests and issues have row-level security ENABLED
// and FORCED, and the app role is not BYPASSRLS. Under RLS a user qual becomes
// an index condition only if every function in it is LEAKPROOF. The wake ->
// issue link `issues.id::text = payload ->> 'issueId'` is not (uuid::text and
// jsonb ->> are not), so on its own it makes the planner nested-loop every
// wake against every issue of the company, detoasting nothing but touching
// ~1M buffers per sweep in production.
//
// The `issues.id = ANY(ARRAY(...))` qual below hands the planner the (few)
// issue ids named by deferred wakes as an init-plan array. `uuid = ANY(param)`
// is leakproof, so the issues scan becomes an index scan on those ids; the
// original text-equality join clause is kept unchanged as the exact match, so
// the result set is identical. The regex guard keeps the uuid cast from ever
// seeing a non-uuid payload value.
//
// The init-plan subselect is bounded by the same cutoff (and company, when the
// caller scopes the sweep to one) as the outer query. That cannot change the
// result: the outer wake row that supplies the issue id already has to satisfy
// the same cutoff and company, so older or foreign deferred wakes never
// contribute a matching id. It only keeps a cross-tenant sweep from
// materialising every deferred wake on the platform.
const UUID_PATTERN = "^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$";

export function buildStrandedQueuesQuery(
  db: Db,
  cutoff: Date | null | undefined,
  companyId?: string | null,
) {
  const deferredWakeBounds = sql`${cutoff ? sql`AND deferred_wake.requested_at >= ${cutoff.toISOString()}::timestamptz` : sql``}
          ${companyId ? sql`AND deferred_wake.company_id = ${companyId}` : sql``}`;
  return db.select({ wake: agentWakeupRequests })
    .from(agentWakeupRequests)
    .innerJoin(issues, and(eq(issues.companyId, agentWakeupRequests.companyId),
      sql`${issues.id}::text = ${agentWakeupRequests.payload}->>'issueId'`,
      sql`${issues.id} = ANY(ARRAY(
        SELECT (deferred_wake.payload->>'issueId')::uuid FROM agent_wakeup_requests deferred_wake
        WHERE deferred_wake.status = 'deferred_issue_execution'
          AND deferred_wake.payload->>'issueId' ~* ${UUID_PATTERN}
          ${deferredWakeBounds}))`,
      or(eq(issues.assigneeAgentId, agentWakeupRequests.agentId),
        sql`${agentWakeupRequests.payload} #>> '{_paperclipWakeContext,wakeReason}' = 'issue_comment_mentioned'`)))
    .innerJoin(companies, and(eq(companies.id, issues.companyId), eq(companies.status, "active")))
    .where(and(eq(agentWakeupRequests.status, "deferred_issue_execution"),
      isNull(issues.executionRunId),
      or(and(
        sql`jsonb_typeof(${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}') = 'array'`,
        sql`${agentWakeupRequests.payload} #> '{_paperclipWakeContext,wakeCommentIds}' <> '[]'::jsonb`,
      ), sql`${agentWakeupRequests.payload}->>'mutation' = 'interaction'`),
      sql`${agentWakeupRequests.payload}->'queuedCommentInterrupt' is null`,
      sql`NOT EXISTS (SELECT 1 FROM heartbeat_runs live_issue_run
        WHERE live_issue_run.company_id = ${issues.companyId}
          AND (live_issue_run.context_snapshot->>'issueId' = ${issues.id}::text
            OR live_issue_run.native_issue_id = ${issues.id})
          AND live_issue_run.status IN ('queued', 'running', 'scheduled_retry'))`,
      cutoff ? gte(agentWakeupRequests.requestedAt, cutoff) : undefined,
      companyId ? eq(agentWakeupRequests.companyId, companyId) : undefined))
    .orderBy(asc(agentWakeupRequests.updatedAt)).limit(50);
}
