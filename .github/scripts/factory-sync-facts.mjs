/**
 * The facts about a PR head's commit shape that the factory auto-merge needs (TECH-9833), and the strict parser that
 * stands between them and the merge decision.
 *
 * Producer: `upstream-sync/cli.mjs gate-merge-facts`, run by the unprivileged `inspect` job of factory-auto-merge.yml
 * over git objects it fetched itself (no PR code is checked out or run). Its output is derived from PR-controlled
 * data (file names above all), so the merge job accepts nothing from it except what `parseSyncFacts` lets through:
 * a fixed state, the exact head sha, booleans, and path names made only of plain characters. Anything else is
 * `unknown`, which the decision treats as "do not merge; retry next run". Pure; imports nothing.
 */

export const FULL_SHA = /^[0-9a-f]{40}$/;
// Same character set as SAFE_PATH in upstream-sync/lib/syncscan.mjs: nothing that can end a code span, start HTML or a
// link, break a line or be read as a shell or expression metacharacter. A path outside it is never forwarded.
export const SAFE_PATH = /^[A-Za-z0-9._/@+=,~[\]() -]{1,200}$/;
// More resolution paths than this means the sync PR needs a person: the list crosses a job output, and a PR whose
// own changes touch this many files is not the routine sync the unattended merge is for.
export const MAX_RESOLUTION_PATHS = 500;

const UNKNOWN = Object.freeze({ state: "unknown" });
export const NOT_SYNC_REASON = /^[A-Z_]{1,40}$/;

/**
 * @param {unknown} raw       a parsed JSON value (or undefined)
 * @param {string} expectedHead the head sha the caller is deciding on
 * @returns {{state:"unknown"} | {state:"not-sync", head:string, reason:string} |
 *   {state:"sync", head:string, mechanicalOk:boolean, withinLimits:boolean, pathsOk:boolean,
 *    resolutionPaths:string[], upstreamHeldChanged:boolean}}
 */
export function parseSyncFacts(raw, expectedHead) {
  if (typeof expectedHead !== "string" || !FULL_SHA.test(expectedHead)) return UNKNOWN;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return UNKNOWN;
  if (raw.head !== expectedHead) return UNKNOWN; // a result for another head (a push in between) is not evidence
  if (raw.state === "not-sync") {
    const reason = typeof raw.reason === "string" && NOT_SYNC_REASON.test(raw.reason) ? raw.reason : "";
    return { state: "not-sync", head: expectedHead, reason };
  }
  if (raw.state !== "sync") return UNKNOWN;
  const { mechanical_ok: mechanicalOk, within_limits: withinLimits, paths_ok: pathsOk, upstream_held_changed: upstreamHeldChanged } = raw;
  for (const b of [mechanicalOk, withinLimits, pathsOk, upstreamHeldChanged]) if (typeof b !== "boolean") return UNKNOWN;
  let resolutionPaths = [];
  if (pathsOk) {
    const list = raw.resolution_paths;
    if (!Array.isArray(list) || list.length > MAX_RESOLUTION_PATHS) return UNKNOWN;
    for (const p of list) if (typeof p !== "string" || !SAFE_PATH.test(p)) return UNKNOWN;
    resolutionPaths = [...list];
  } else if (raw.resolution_paths !== undefined && !(Array.isArray(raw.resolution_paths) && raw.resolution_paths.length === 0)) {
    return UNKNOWN; // "paths not ok" must not smuggle a list
  }
  return { state: "sync", head: expectedHead, mechanicalOk, withinLimits, pathsOk, resolutionPaths, upstreamHeldChanged };
}

/** Rebuild the canonical wire form (the snake_case JSON the producer prints) from parsed facts. */
export function toRecord(facts) {
  if (facts.state === "not-sync") return { state: "not-sync", head: facts.head, reason: facts.reason };
  if (facts.state !== "sync") throw new Error("only a known shape has a record");
  return {
    state: "sync",
    head: facts.head,
    mechanical_ok: facts.mechanicalOk,
    within_limits: facts.withinLimits,
    paths_ok: facts.pathsOk,
    resolution_paths: facts.resolutionPaths,
    upstream_held_changed: facts.upstreamHeldChanged,
  };
}
