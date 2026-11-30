import { and, eq, gte, or, sql, type SQL } from "drizzle-orm";
import type { Db } from "@paperclipai/db";
import { heartbeatRuns } from "@paperclipai/db";

// Latest-run lookups used by the recovery sweep.
//
// RLS RULE (do not "simplify" back to `context_snapshot ->> 'issueId' = $n`):
// heartbeat_runs has row-level security ENABLED and FORCED and the app role is
// neither superuser nor BYPASSRLS. Under RLS, Postgres only uses a user qual as
// an index condition when every function in it is LEAKPROOF. `uuid_eq` and the
// IS NULL test are; jsonb `->>` (jsonb_object_field_text) is not, and RDS does
// not let us mark it so. An expression index over context_snapshot ->>
// 'issueId' is therefore never usable by the app role: the planner falls back
// to company_id alone and filters (and detoasts) every run of the company.
//
// So the lookup is split in two branches that are index-usable under RLS:
//  - main:     company_id = $1 AND issue_id = $2::uuid
//              (heartbeat_runs_company_issue_created_id_idx)
//  - fallback: company_id = $1 AND issue_id IS NULL
//              AND context_snapshot ->> 'issueId' = $2
//              for legacy rows that never got issue_id set. The jsonb test is
//              only a filter, and the partial index
//              heartbeat_runs_company_null_issue_created_id_idx only holds the
//              null-issue_id rows that have a snapshot issueId.
// The two winners are merged in code with the same order as the SQL ORDER BY.
//
// The ORDER BY must stay spelled `created_at desc nulls last, id desc nulls
// last` to match both index definitions. Both columns are NOT NULL, so `nulls
// last` does not change which row wins versus the default `desc` ordering.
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

export function buildLatestIssueRunQuery(db: Db, conditions: SQL[]) {
  return db
    .select(latestRunColumns)
    .from(heartbeatRuns)
    .where(and(...conditions))
    .orderBy(latestRunOrder)
    .limit(1);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Exported so tests can EXPLAIN the exact production queries.
export function issueMainConditions(companyId: string, issueId: string): SQL[] | null {
  if (!UUID_RE.test(issueId)) return null; // avoid a uuid cast error for non-uuid keys
  issueId = issueId.toLowerCase();
  return [
    eq(heartbeatRuns.companyId, companyId),
    sql`${heartbeatRuns.issueId} = ${issueId}::uuid`,
  ];
}

export function issueFallbackConditions(companyId: string, issueId: string): SQL[] {
  return [
    eq(heartbeatRuns.companyId, companyId),
    sql`${heartbeatRuns.issueId} is null`,
    sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`,
  ];
}

type LatestRun = Awaited<ReturnType<typeof buildLatestIssueRunQuery>>[number];

function isNewer(a: LatestRun, b: LatestRun) {
  const at = a.createdAt?.getTime() ?? -Infinity;
  const bt = b.createdAt?.getTime() ?? -Infinity;
  if (at !== bt) return at > bt;
  return a.id > b.id;
}

async function selectLatestIssueRun(
  db: Db,
  companyId: string,
  issueId: string,
  extra: SQL[] = [],
) {
  // issue_id and the snapshot's issueId are stored lowercase; match both branches on that.
  if (UUID_RE.test(issueId)) issueId = issueId.toLowerCase(); // non-uuid keys (e.g. PAP-1) stay as given
  const main = issueMainConditions(companyId, issueId);
  const [mainRows, fallbackRows] = await Promise.all([
    main ? buildLatestIssueRunQuery(db, [...main, ...extra]) : Promise.resolve([] as LatestRun[]),
    buildLatestIssueRunQuery(db, [...issueFallbackConditions(companyId, issueId), ...extra]),
  ]);
  const a = mainRows[0];
  const b = fallbackRows[0];
  if (!a) return b ?? null;
  if (!b) return a;
  return isNewer(b, a) ? b : a;
}

export function getLatestIssueRun(db: Db, companyId: string, issueId: string) {
  return selectLatestIssueRun(db, companyId, issueId);
}

export function getLatestIssueRunForAgent(
  db: Db,
  companyId: string,
  issueId: string,
  agentId: string,
) {
  return selectLatestIssueRun(db, companyId, issueId, [eq(heartbeatRuns.agentId, agentId)]);
}

export function getLatestIssueRunSince(
  db: Db,
  companyId: string,
  issueId: string,
  agentId: string,
  since: Date,
) {
  return selectLatestIssueRun(db, companyId, issueId, [
    eq(heartbeatRuns.agentId, agentId),
    or(gte(heartbeatRuns.createdAt, since), gte(heartbeatRuns.finishedAt, since))!,
  ]);
}
