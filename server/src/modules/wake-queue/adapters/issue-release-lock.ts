import { sql, type SQL } from "drizzle-orm";

/**
 * Row-lock statement taken when a run releases its issue execution: the
 * context issue (if any) plus every issue that still points at the run, in id
 * order so concurrent finalizations never deadlock on lock order.
 *
 * Every predicate is plain uuid equality (LEAKPROOF), so under row-level
 * security the planner can BitmapOr the three branches over the primary key
 * and the issues_company_execution_run_idx / issues_company_checkout_run_idx
 * partial indexes instead of filtering every issue of the company.
 */
export function buildIssueReleaseLockQuery(companyId: string, runId: string, contextIssueId: string | null): SQL {
  return contextIssueId
    ? sql`
        select id from issues
        where company_id = ${companyId}
          and (
            id = ${contextIssueId}
            or execution_run_id = ${runId}
            or checkout_run_id = ${runId}
          )
        order by id
        for update
      `
    : sql`
        select id from issues
        where company_id = ${companyId}
          and (execution_run_id = ${runId} or checkout_run_id = ${runId})
        order by id
        for update
      `;
}
