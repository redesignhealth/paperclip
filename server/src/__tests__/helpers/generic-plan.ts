import postgres from "postgres";

/**
 * Plan helpers for statements that run as prepared statements (createDb uses
 * postgres.js prepared statements, so after a few executions PostgreSQL may switch
 * a statement to a generic plan). A generic plan sees parameters as opaque values:
 *  - a partial index whose WHERE clause is only implied by a parameter cannot be used;
 *  - `= any($1)` and `array[$1, ...]` lose the array's contents for estimates;
 *  - under forced row-level security a non-leakproof qual can never be an index condition.
 */
export type PlanNode = Record<string, any> & { "Node Type": string; Plans?: PlanNode[] };
export type PlanMode = "custom (values visible)" | "generic (force_generic_plan)";
export const PLAN_MODES: PlanMode[] = ["custom (values visible)", "generic (force_generic_plan)"];

export function flattenPlan(rows: unknown[]): { nodes: PlanNode[]; root: PlanNode } {
  const wrapper = (rows[0] as any)["QUERY PLAN"] as Array<{ Plan: PlanNode }>;
  const nodes: PlanNode[] = [];
  const walk = (n: PlanNode) => { nodes.push(n); n.Plans?.forEach(walk); };
  walk(wrapper[0]!.Plan);
  return { nodes, root: wrapper[0]!.Plan };
}

export const buffersOf = (root: PlanNode): number =>
  (root["Shared Hit Blocks"] ?? 0) + (root["Shared Read Blocks"] ?? 0);

const literal = (v: unknown): string =>
  v === null || v === undefined ? "null"
    : v instanceof Date ? `'${v.toISOString()}'`
    : typeof v === "number" || typeof v === "boolean" ? String(v)
    : `'${String(v).replace(/'/g, "''")}'`;

let probeCounter = 0;

/** EXPLAIN ANALYZE `querySql` on `pg` (the RLS app role). Generic mode PREPAREs it and forces a generic plan. */
export async function explainAs(pg: postgres.Sql, querySql: string, params: unknown[], mode: PlanMode) {
  if (mode === "custom (values visible)") {
    return flattenPlan(await pg.unsafe(`explain (analyze, buffers, format json) ${querySql}`, params as never[]));
  }
  const name = `generic_probe_${probeCounter++}`;
  await pg.unsafe(`prepare ${name} as ${querySql}`);
  try {
    await pg.unsafe(`set plan_cache_mode = force_generic_plan`);
    const args = params.length ? `(${params.map(literal).join(", ")})` : "";
    return flattenPlan(await pg.unsafe(`explain (analyze, buffers, format json) execute ${name}${args}`));
  } finally {
    await pg.unsafe(`reset plan_cache_mode`);
    await pg.unsafe(`deallocate ${name}`);
  }
}

export const relationNodes = (nodes: PlanNode[], relation: string) =>
  nodes.filter((n) => n["Relation Name"] === relation);

/** One-line summary used in the audit report. */
export function summarise(nodes: PlanNode[], root: PlanNode) {
  return {
    indexes: [...new Set(nodes.map((n) => n["Index Name"]).filter(Boolean))].sort(),
    seqScans: nodes.filter((n) => String(n["Node Type"]).includes("Seq Scan")).map((n) => n["Relation Name"]),
    removedByFilter: Math.max(0, ...nodes.map((n) => n["Rows Removed by Filter"] ?? 0)),
    runsRemovedByFilter: Math.max(0, ...nodes.filter((n) => n["Relation Name"] === "heartbeat_runs").map((n) => n["Rows Removed by Filter"] ?? 0)),
    buffers: buffersOf(root),
  };
}

