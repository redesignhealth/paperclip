import { and, eq, gte, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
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

// Branch queries over the two index-usable shapes. `row` selects the full
// heartbeat_runs row instead of the projection. Both variants return one row.
function selectBranch(db: Db, conditions: SQL[], row: boolean) {
  return (row
    ? db.select().from(heartbeatRuns).where(and(...conditions)).orderBy(latestRunOrder).limit(1)
    : buildLatestIssueRunQuery(db, conditions)) as Promise<LatestRun[]>;
}

// `issueFilter` adds the snapshot test to the main branch and the native-issue
// test to both; see getLatestIssueRunRow.
async function selectLatestIssueRun(
  db: Db,
  companyId: string,
  issueId: string,
  extra: SQL[] = [],
  variant: { row?: boolean; strictSnapshot?: boolean } = {},
) {
  // issue_id and the snapshot's issueId are stored lowercase; match both branches on that.
  if (UUID_RE.test(issueId)) issueId = issueId.toLowerCase(); // non-uuid keys (e.g. PAP-1) stay as given
  const main = issueMainConditions(companyId, issueId);
  const strict = variant.strictSnapshot ?? false;
  const mainExtra = strict ? [snapshotIssueCondition(issueId), nativeIssueCondition(issueId), ...extra] : extra;
  const fallbackExtra = strict ? [nativeIssueCondition(issueId), ...extra] : extra;
  const row = variant.row ?? false;
  const [mainRows, fallbackRows] = await Promise.all([
    main ? selectBranch(db, [...main, ...mainExtra], row) : Promise.resolve([] as LatestRun[]),
    selectBranch(db, [...issueFallbackConditions(companyId, issueId), ...fallbackExtra], row),
  ]);
  const a = mainRows[0];
  const b = fallbackRows[0];
  if (!a) return b ?? null;
  if (!b) return a;
  return isNewer(b, a) ? b : a;
}

function snapshotIssueCondition(issueId: string): SQL {
  return sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${issueId}`;
}

// A native_issue_id test written with leakproof operators only (uuid = uuid,
// IS NULL). A non-uuid key can never equal a uuid, so only the IS NULL arm stays.
function nativeIssueCondition(issueId: string): SQL {
  return UUID_RE.test(issueId)
    ? or(isNull(heartbeatRuns.nativeIssueId), sql`${heartbeatRuns.nativeIssueId} = ${issueId}::uuid`)!
    : isNull(heartbeatRuns.nativeIssueId);
}

/**
 * Full run row for the stranded-queue sweep. It replaces
 *   context_snapshot ->> 'issueId' = $2
 *   AND (native_issue_id IS NULL OR native_issue_id::text = $2)
 * whose jsonb test and uuid::text cast are not leakproof, so under forced RLS
 * it scanned every run of the company.
 *
 * Semantics: a run counts for an issue when its snapshot names the issue AND it
 * is not natively bound to another issue AND its issue_id is that issue or NULL.
 * The issue_id equality / IS NULL is the index condition; the snapshot test is
 * only a residual filter on the few rows the index returns. The one old-result
 * case this drops is a run whose issue_id is a DIFFERENT issue than its snapshot
 * issueId: issue_id is the trigger-maintained, immutable binding (migration
 * 0313), so such a run belongs to that other issue. Prod has none of those.
 */
export function getLatestIssueRunRow(db: Db, companyId: string, issueId: string) {
  return selectLatestIssueRun(db, companyId, issueId, [], { row: true, strictSnapshot: true }) as Promise<
    typeof heartbeatRuns.$inferSelect | null
  >;
}

// Exported so tests can EXPLAIN the exact production queries.
export function issueRowMainConditions(companyId: string, issueId: string): SQL[] | null {
  if (UUID_RE.test(issueId)) issueId = issueId.toLowerCase();
  const main = issueMainConditions(companyId, issueId);
  return main ? [...main, snapshotIssueCondition(issueId), nativeIssueCondition(issueId)] : null;
}

export function issueRowFallbackConditions(companyId: string, issueId: string): SQL[] {
  if (UUID_RE.test(issueId)) issueId = issueId.toLowerCase();
  return [...issueFallbackConditions(companyId, issueId), nativeIssueCondition(issueId)];
}

export function buildLatestIssueRunRowQuery(db: Db, conditions: SQL[]) {
  return db.select().from(heartbeatRuns).where(and(...conditions)).orderBy(latestRunOrder).limit(1);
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

// ---------------------------------------------------------------------------
// Batched lookup: the recovery sweep asks for the latest run of EVERY open
// issue on every tick. One query pair per issue made the tick O(open issues)
// round trips against heartbeat_runs; this answers a whole company's issues in
// at most three statements while returning exactly what selectLatestIssueRun
// returns per issue.
//
//  1. main:     unnest(uuid[]) CROSS JOIN LATERAL (... company_id = $1 AND
//               issue_id = i.id ORDER BY created_at desc nulls last, id desc
//               nulls last LIMIT 1) -- one descent of
//               heartbeat_runs_company_issue_created_id_idx per issue, only
//               leakproof quals (uuid = uuid), no company-wide filter. The
//               array must stay uuid[] (no `::uuid` cast on the lateral
//               column: a non-leakproof function over a Var would block the
//               index condition under RLS).
//  2. fallback: ONE scan of the partial null-issue_id index for the company
//               with `context_snapshot ->> 'issueId' = ANY(...)` as a filter
//               (only legacy rows live in that index), DISTINCT ON the
//               snapshot issue id.
//  3. the winning main rows are loaded by primary key with the same columns.
// The per-issue winner is merged with isNewer, same as the single lookup.
// ---------------------------------------------------------------------------
const arrayOf = (values: string[], type: "uuid" | "text") =>
  sql`array[${sql.join(values.map((v) => sql`${v}`), sql`, `)}]::${sql.raw(type)}[]`;

// Exported so tests can EXPLAIN the exact production statements.
export function batchMainWinnersSql(companyId: string, uuidIds: string[]) {
  return sql`
    select r.id as run_id, r.issue_id as issue_id
    from unnest(${arrayOf(uuidIds, "uuid")}) as i(id)
    cross join lateral (
      select hr.id, hr.issue_id
      from heartbeat_runs hr
      where hr.company_id = ${companyId}::uuid and hr.issue_id = i.id
      order by hr.created_at desc nulls last, hr.id desc nulls last
      limit 1
    ) r
  `;
}

export function buildBatchFallbackQuery(db: Db, companyId: string, issueIds: string[]) {
  const snapshotIssueId = sql<string>`${heartbeatRuns.contextSnapshot} ->> 'issueId'`;
  return db
    .selectDistinctOn([snapshotIssueId], { ...latestRunColumns, snapshotIssueId })
    .from(heartbeatRuns)
    .where(and(
      eq(heartbeatRuns.companyId, companyId),
      sql`${heartbeatRuns.issueId} is null`,
      sql`${snapshotIssueId} = any(${arrayOf(issueIds, "text")})`,
    ))
    .orderBy(snapshotIssueId, latestRunOrder);
}

/**
 * Latest run per issue for one company. Keys are the issue ids as given
 * (lowercased for uuids, so pass canonical ids); every requested id is present
 * in the map, `null` when it has no run.
 */
export async function getLatestIssueRunsForIssues(
  db: Db,
  companyId: string,
  issueIds: string[],
): Promise<Map<string, LatestRun | null>> {
  const unique = [...new Set(issueIds)];
  const result = new Map<string, LatestRun | null>(unique.map((id) => [id, null]));
  if (unique.length === 0) return result;

  const uuidIds = [...new Set(unique.filter((id) => UUID_RE.test(id)).map((id) => id.toLowerCase()))];

  const mainWinners = new Map<string, string>();
  if (uuidIds.length > 0) {
    const winners = await db.execute<{ run_id: string; issue_id: string }>(batchMainWinnersSql(companyId, uuidIds));
    for (const w of winners) mainWinners.set(w.issue_id, w.run_id);
  }

  const mainRowsById = new Map<string, LatestRun>();
  if (mainWinners.size > 0) {
    const rows = await db
      .select(latestRunColumns)
      .from(heartbeatRuns)
      .where(and(eq(heartbeatRuns.companyId, companyId), inArray(heartbeatRuns.id, [...mainWinners.values()])));
    for (const row of rows) mainRowsById.set(row.id, row);
  }

  const fallbackRows = await buildBatchFallbackQuery(db, companyId, unique);
  const fallbackByIssue = new Map<string, LatestRun>();
  for (const { snapshotIssueId: key, ...row } of fallbackRows) fallbackByIssue.set(key, row);

  for (const id of unique) {
    const mainId = mainWinners.get(id.toLowerCase());
    const a = mainId ? mainRowsById.get(mainId) : undefined;
    const b = fallbackByIssue.get(id);
    result.set(id, !a ? (b ?? null) : !b ? a : isNewer(b, a) ? b : a);
  }
  return result;
}
