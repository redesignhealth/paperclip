import { chatConversations, issues, type Db } from "@paperclipai/db";
import { and, eq, sql } from "drizzle-orm";

/**
 * Read-only projection; External chat threads do not acquire Agent Chat identities.
 *
 * PERFORMANCE RULES (this runs once per issue, in lists and in recovery sweeps):
 *  - The app role is subject to forced row-level security, so a user qual is only an
 *    index condition when every function over a column of the scanned table is
 *    LEAKPROOF. `->>` and the `coalesce(...)` around it are not, so they can only be
 *    heap filters (detoasting the whole jsonb of each row they see).
 *  - Cheap, selective "not exists" checks are written first, with the jsonb-filtering
 *    ones last. Postgres does not guarantee AND evaluation order (the planner may order
 *    quals by estimated cost), so this is a readability and best-effort hint only:
 *    every probe must stay bounded by an index on its own.
 *  - Runs are matched on the plain uuid `issue_id` (index condition). Only legacy rows
 *    with a null `issue_id` fall back to the jsonb/native expression. The fallback is
 *    split in two so the first branch's predicate (`issue_id IS NULL AND
 *    context_snapshot->>'issueId' IS NOT NULL`) implies the WHERE clause of the partial
 *    index heartbeat_runs_company_null_issue_created_id_idx (migration 0396) and can use
 *    it. The second branch covers rows with no snapshot issueId (taskId / native issue
 *    id only) and is bounded by the handful of queued/running runs.
 *  - Wake requests have no plain issue column yet, so the jsonb test is a filter over
 *    the company's queued/claimed/deferred rows, served by the partial index
 *    agent_wakeup_requests_company_active_idx.
 */
export function externalConversationStateSql() {
  return sql<"active" | "waiting" | null>`(
    select case when c.state = 'waiting' and "issues"."status" = 'in_review'
      and "issues"."execution_run_id" is null
      and "issues"."monitor_next_check_at" is null
      and coalesce("issues"."execution_state"->>'status', '') not in ('pending', 'changes_requested')
      and coalesce("issues"."execution_state"->'monitor'->>'status', '') not in ('scheduled', 'triggered')
      and not exists (select 1 from issue_thread_interactions i
        where i.company_id = c.company_id and i.issue_id = c.issue_id and i.status = 'pending')
      and not exists (select 1 from issue_approvals ia join approvals a on a.id = ia.approval_id and a.company_id = ia.company_id
        where ia.company_id = c.company_id and ia.issue_id = c.issue_id and a.status in ('pending', 'revision_requested'))
      and not exists (select 1 from chat_publications p
        where p.company_id = c.company_id and p.conversation_id = c.id
          and p.state in ('pending', 'streaming', 'retry', 'delivery_unknown', 'failed', 'awaiting_consent'))
      and not exists (select 1 from agent_task_sessions session where session.company_id = c.company_id
        and session.task_key = c.issue_id::text and session.goal_status is not null and session.goal_status <> 'complete')
      and not exists (select 1 from issue_relations edge join issues blocker on blocker.id = edge.issue_id and blocker.company_id = edge.company_id
        where edge.company_id = c.company_id and edge.related_issue_id = c.issue_id and edge.type = 'blocks' and blocker.status <> 'done')
      and not exists (select 1 from heartbeat_runs r where r.company_id = c.company_id
        and r.issue_id = c.issue_id and r.status in ('queued', 'running', 'scheduled_retry'))
      and not exists (select 1 from heartbeat_runs r where r.company_id = c.company_id
        and r.issue_id is null and (r.context_snapshot->>'issueId') is not null
        and r.status in ('queued', 'running', 'scheduled_retry')
        and r.context_snapshot->>'issueId' = c.issue_id::text)
      and not exists (select 1 from heartbeat_runs r where r.company_id = c.company_id
        and r.issue_id is null and (r.context_snapshot->>'issueId') is null
        and r.status in ('queued', 'running', 'scheduled_retry')
        and coalesce(r.context_snapshot->>'taskId', r.native_issue_id::text) = c.issue_id::text)
      and not exists (select 1 from agent_wakeup_requests w where w.company_id = c.company_id
        and w.status in ('queued', 'claimed', 'deferred_issue_execution')
        and coalesce(w.payload->>'issueId', w.payload->>'taskId', w.payload->'_paperclipWakeContext'->>'issueId') = c.issue_id::text
        and not exists (select 1 from heartbeat_runs owner where owner.id = w.run_id
          and owner.company_id = w.company_id and owner.status = 'succeeded'))
      then 'waiting' else 'active' end
    from chat_conversations c join chat_endpoints e on e.id = c.endpoint_id and e.company_id = c.company_id
    where c.company_id = "issues"."company_id" and c.issue_id = "issues"."id"
      and (e.provider = 'slack' or (e.provider = 'speko' and e.id::text = "issues"."origin_id")) and e.assigned_agent_id = "issues"."assignee_agent_id"
      and e.status in ('active', 'verifying') and c.state in ('active', 'waiting')
    order by c.created_at desc, c.id desc limit 1
  )`;
}

export function nonIdleSlackIssueCondition() {
  // Only an in_review issue can be 'waiting'. Test status first so list and
  // queue queries skip the correlated state subquery for every other issue.
  // CASE, unlike OR, guarantees evaluation order in Postgres, so the subquery
  // runs only for in_review rows. The result is unchanged: non-in_review rows
  // are never 'waiting', so they were always "distinct from 'waiting'".
  return sql`(case when "issues"."status" <> 'in_review' then true
    else ${externalConversationStateSql()} is distinct from 'waiting' end)`;
}

/** Called inside message admission while its transaction owns the issue lock. */
export async function resumeExternalConversation(tx: Db, companyId: string, issueId: string) {
  // Only the verified idle convention may leave In Review automatically.
  // A real decision or delivery problem keeps the existing review semantics.
  await tx.update(issues).set({ status: "todo", updatedAt: new Date() })
    .where(and(eq(issues.companyId, companyId), eq(issues.id, issueId),
      sql`${externalConversationStateSql()} = 'waiting'`));
  await tx.update(chatConversations).set({ state: "active", updatedAt: new Date() })
    .where(and(eq(chatConversations.companyId, companyId), eq(chatConversations.issueId, issueId),
      eq(chatConversations.state, "waiting"), sql`exists (select 1 from chat_endpoints e
        where e.id = ${chatConversations.endpointId} and e.company_id = ${chatConversations.companyId} and e.provider in ('slack', 'speko'))`));
}

/** Compatibility name for existing Slack callers. */
export const resumeSlackConversation = resumeExternalConversation;
