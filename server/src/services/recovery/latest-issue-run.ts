import { and, eq, gte, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";

// Latest-run lookups used by the recovery sweep.
//
// The ORDER BY must stay spelled `created_at desc nulls last, id desc nulls
// last` so it matches the heartbeat_runs_company_ctx_issue_created_id_idx
// definition (company_id, context_snapshot ->> 'issueId', created_at desc,
// id desc). With equality on the first two keys the planner can then answer
// `limit 1` with one index probe instead of walking (company_id, created_at)
// and filtering every run. Both columns are NOT NULL, so `nulls last` does not
// change which row wins versus the default `desc` ordering.
const latestRunColumns = {
  id: heartbeatRuns.id,
  agentId: heartbeatRuns.agentId,
  status: heartbeatRuns.status,
  error: heartbeatRuns.error,
  errorCode: heartbeatRuns.errorCode,
  contextSnapshot: heartbeatRuns.contextSnapshot,
  livenessState: heartbeatRuns.livenessState,
  resultJson: heartbeatRuns.resultJson,
  startedAt: heartbeatRuns.startedAt,
  createdAt: heartbeatRuns.createdAt,
};

const latestRunOrder = sql`${heartbeatRuns.createdAt} desc nulls last, ${heartbeatRuns.id} desc nulls last`;

// Exported so tests can EXPLAIN the exact production query.
export function buildLatestIssueRunQuery(db: Db, conditions: SQL[]) {
  return db
    .select(latestRunColumns)
    .from(heartbeatRuns)
    .where(and(...conditions))
    .orderBy(latestRunOrder)
    .limit(1);
}

async function selectLatestIssueRun(db: Db, conditions: SQL[]) {
  return buildLatestIssueRunQuery(db, conditions).then((rows) => rows[0] ?? null);
}

export function issueConditions(companyId: string, issueId: string) {
  return [
    eq(heartbeatRuns.companyId, companyId),
    sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
  ];
}

export function getLatestIssueRun(db: Db, companyId: string, issueId: string) {
  return selectLatestIssueRun(db, issueConditions(companyId, issueId));
}

export function getLatestIssueRunForAgent(
  db: Db,
  companyId: string,
  issueId: string,
  agentId: string,
) {
  return selectLatestIssueRun(db, [
    ...issueConditions(companyId, issueId),
    eq(heartbeatRuns.agentId, agentId),
  ]);
}

export function getLatestIssueRunSince(
  db: Db,
  companyId: string,
  issueId: string,
  agentId: string,
  since: Date,
) {
  return selectLatestIssueRun(db, [
    ...issueConditions(companyId, issueId),
    eq(heartbeatRuns.agentId, agentId),
    or(gte(heartbeatRuns.createdAt, since), gte(heartbeatRuns.finishedAt, since))!,
  ]);
}
