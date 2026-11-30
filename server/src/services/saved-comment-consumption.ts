import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { heartbeatRuns, issueComments, type Db } from "@paperclipai/db";
import { issueFallbackConditions, issueMainConditions } from "./recovery/latest-issue-run.js";

/**
 * Runs of one issue whose wake context names a comment, for the "was this saved
 * comment already consumed by a run" check. This used to be a correlated
 * `not exists (select 1 from heartbeat_runs where company_id = $ and
 * context_snapshot->>'issueId' = $ and ...)` evaluated once per candidate
 * comment. jsonb `->>` is not LEAKPROOF, so under row-level security that
 * predicate could never be an index condition: every candidate comment scanned
 * and detoasted every run of the company (~120k buffer hits per call). The
 * runs are now selected once by issue_id (uuid_eq, indexed), plus a legacy
 * fallback for runs whose issue_id was never set (issue_id IS NULL, partial
 * index), and matched against the candidate comments in code.
 */
export function buildConsumedWakeCommentRunsQuery(db: Db, conditions: SQL[]) {
  return db
    .select({
      wakeCommentId: sql<string | null>`${heartbeatRuns.contextSnapshot}->>'wakeCommentId'`,
      wakeCommentIds: sql<string | null>`(${heartbeatRuns.contextSnapshot}->'wakeCommentIds')::text`,
    })
    .from(heartbeatRuns)
    .where(and(
      ...conditions,
      sql`not (${heartbeatRuns.status} = 'cancelled' and ${heartbeatRuns.startedAt} is null)`,
    ));
}

function consumedCommentIdsFromRuns(rows: Array<{ wakeCommentId: string | null; wakeCommentIds: string | null }>) {
  const consumed = new Set<string>();
  for (const row of rows) {
    if (row.wakeCommentId) consumed.add(row.wakeCommentId);
    if (!row.wakeCommentIds) continue;
    try {
      const parsed: unknown = JSON.parse(row.wakeCommentIds);
      // jsonb `@>` against an array only matches array members.
      if (Array.isArray(parsed)) for (const id of parsed) if (typeof id === "string") consumed.add(id);
    } catch { /* not valid JSON text: nothing consumed */ }
  }
  return consumed;
}

export async function selectUnconsumedSavedComments(db: Db, companyId: string, issueId: string, savedIds: string[]) {
  const main = issueMainConditions(companyId, issueId);
  const [mainRuns, fallbackRuns, comments] = await Promise.all([
    main ? buildConsumedWakeCommentRunsQuery(db, main) : Promise.resolve([]),
    buildConsumedWakeCommentRunsQuery(db, issueFallbackConditions(companyId, issueId)),
    db.select({ id: issueComments.id }).from(issueComments).where(and(
      eq(issueComments.companyId, companyId), eq(issueComments.issueId, issueId),
      inArray(issueComments.id, savedIds), eq(issueComments.authorType, "user"), sql`${issueComments.deletedAt} is null`,
    )),
  ]);
  const consumed = consumedCommentIdsFromRuns([...mainRuns, ...fallbackRuns]);
  return comments.filter((comment) => !consumed.has(comment.id));
}
