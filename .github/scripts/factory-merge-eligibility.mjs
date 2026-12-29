/**
 * Eligibility check for factory auto-merge (.github/workflows/factory-auto-merge.yml,
 * TECH-11016, rolled out from rh-data-platform's TECH-9802). Pure function: the workflow
 * gathers PR facts and this decides.
 *
 * A PR is merged automatically ONLY if every condition holds. Anything else is left alone
 * (`action: "skip"`), left for a person with a comment (`action: "hold"`), or retried on the
 * next run (`action: "retry"`).
 *
 * Ownership needs ALL of: a `factory/` head branch in this repository, an author that is the
 * rh-code-factory GitHub App, and a base of master. Everything else is never touched.
 *
 * "Argus APPROVE at the head commit" and "CI green" are read from the `argus-gate` and
 * `ci-aggregate` check runs published by the RH PR Approval Gate App (5166579). Those checks
 * are the repo's required checks (ruleset "master: human review (bootstrap)"); the gate
 * publishes `argus-gate` success only for a service-run Argus APPROVE at the exact head SHA
 * (docs/merge-policy.md). A same-named check from any other app is ignored, so a forged check
 * cannot make a PR eligible.
 */

import { parseSyncFacts } from "./factory-sync-facts.mjs";

export const FACTORY_BOT_LOGIN = "rh-code-factory[bot]";
export const FACTORY_BRANCH_PREFIX = "factory/";
export const BASE_BRANCH = "master";
export const GATE_APP_ID = 5166579;
export const REQUIRED_CHECKS = ["argus-gate", "ci-aggregate"];

// ---------------------------------------------------------------------------------------------------------------
// Upstream-sync PRs (TECH-9833). They must land as MERGE COMMITS: a squash or rebase drops upstream ancestry and makes
// every later sync conflict. Whether a PR is a sync PR is decided from its COMMIT SHAPE (`judgeSync`, the same judge
// the gate uses, run by the unprivileged `inspect` job; see factory-sync-facts.mjs), never from the branch name alone.
//
// Off by default: sync PRs merge only when the repo variable FACTORY_SYNC_AUTO_MERGE_ENABLED is exactly `true`
// (the workflow passes `syncEnabled`). With it unset a sync PR is skipped and a person merges, as before.
//
// Cases (branch name x commit shape), once the PR is factory-owned, open and not a draft:
//   sync-named branch, switch off          -> skip (unchanged from before this ticket; the shape is not even consulted)
//   shape unknown (no result, other head)  -> retry next run (fail closed; never guess a merge method)
//   sync-shaped head, switch off           -> skip. NEVER squashed, whatever the branch is called.
//   sync-shaped head, branch is not exactly factory/upstream-sync/<40 hex> (the name the builder gives it)
//                                          -> skip: unexpected; a person decides. NEVER squashed.
//   sync-shaped head, builder branch name  -> the sync rules below; the only path to a MERGE COMMIT.
//   sync-named branch, head NOT sync-shaped-> skip. NEVER merge-committed and never squashed; a person decides.
//   anything else (not sync-shaped, not sync-named) -> the ordinary factory rules, squash, exactly as before.
// ---------------------------------------------------------------------------------------------------------------
const SYNC_BRANCH = /^factory\/(upstream-)?sync([/-]|$)/i;
// The branch the builder makes (`branchName` in upstream-sync/commands/next.mjs). Its `upstream-sync/` segment is also
// what makes the Kubernetes sandbox test (k8s-sandbox-kind.yml) really run instead of reporting a green no-op, so the
// narrower name is required for a sync merge, not just the broader SYNC_BRANCH.
export const SYNC_MERGE_BRANCH = /^factory\/upstream-sync\/[0-9a-f]{40}$/;
// Checks a sync merge needs, all from the gate App at the exact head: the two required checks plus the scan. `sync-scan`
// is success only when nothing was flagged; failure (flagged) and in_progress (unavailable) both mean a person merges.
// The Kubernetes sandbox test and the rest of CI are inside `ci-aggregate` (docs/merge-policy.md).
export const SYNC_REQUIRED_CHECKS = [...REQUIRED_CHECKS, "sync-scan"];

// PENDING OWNER DECISION (TECH-9828 lists the options): clean upstream changes under `.github/` (workflows, the gate
// itself) would otherwise merge unattended, because the hold list applies to OUR changes only. The safe default holds
// such a PR for a person. To allow them, set this to false (a reviewed change to this file, which is itself under
// `.github/` and so always needs a person). `inspect` computes `upstream_held_changed` over the whole range either way.
export const SYNC_HOLD_UPSTREAM_GITHUB_CHANGES = true;
export const SYNC_UPSTREAM_HOLD_PATTERNS = [/^\.github\//];

// Paths a person must merge: CI and workflow definitions, migrations and schema, auth and
// secrets code, release and image files, dependency lockfile, fork bookkeeping, sync tooling.
export const HOLD_PATH_PATTERNS = [
  // All of .github/: workflows, actions and the gate scripts themselves. A factory PR must
  // never change the rules that decide whether it merges.
  /^\.github\//,
  /(^|\/)(migrations?|drizzle)\//i,
  /^packages\/db\/src\/(migrations|schema)\//,
  /(^|\/)(auth|secrets?)([-_][^/]*)?\//i,
  /(^|\/)(auth|authn|authz|oauth|okta|secrets?)[^/]*\.(py|ts|tsx|js|mjs|cjs|json|ya?ml|sql)$/i,
  /(^|\/)Dockerfile[^/]*$/,
  /^docker\//,
  /^releases?\//,
  /^skills-releases\//,
  /^scripts\/release[^/]*$/,
  /^patches\//,
  /^tools\/upstream-sync\//,
  // Lockfiles at any depth (pnpm, npm, Cargo) and workspace config.
  /(^|\/)(pnpm-lock\.yaml|package-lock\.json|Cargo\.lock)$/,
  /^pnpm-workspace\.yaml$/,
  // Env files and CODEOWNERS anywhere.
  /(^|\/)\.env(rc|\.[^/]*)?$/,
  /(^|\/)CODEOWNERS$/,
  // Schema and protocol definitions outside packages/db.
  /^packages\/paperclip-runner\/protocol\/[^/]*schemas?\//,
  /^FORK_OWNED\.md$/,
  /^docs\/merge-policy\.md$/,
];

export function holdPaths(files) {
  return files.filter((f) => HOLD_PATH_PATTERNS.some((re) => re.test(f)));
}

export function isFactoryOwned(pr, repoFullName) {
  const headRef = pr?.head?.ref ?? "";
  return (
    headRef.startsWith(FACTORY_BRANCH_PREFIX) &&
    pr?.user?.login === FACTORY_BOT_LOGIN &&
    pr?.user?.type === "Bot" &&
    pr?.head?.repo?.full_name === repoFullName &&
    pr?.base?.ref === BASE_BRANCH
  );
}

/**
 * Every required check must have a completed `success` run at the head SHA from the gate App,
 * and the newest such run (a revocation publishes a newer one) must be that success.
 */
export function gateChecksGreen(checkRuns, required = REQUIRED_CHECKS, appId = GATE_APP_ID) {
  return required.every((name) => {
    const runs = (checkRuns ?? [])
      .filter((c) => c.name === name && c.app?.id === appId)
      .sort((a, b) => (b.id ?? 0) - (a.id ?? 0));
    if (runs.length === 0) return false;
    const newest = runs[0];
    return newest.status === "completed" && newest.conclusion === "success";
  });
}

// Merge state is computed lazily by GitHub. Unknown means retry, not skip. Returns null when the state allows a merge.
function mergeStateBlock(pr) {
  if (pr.mergeable === null || pr.mergeable === undefined || pr.mergeable_state === "unknown") {
    return { action: "retry", reason: "merge state unknown" };
  }
  if (pr.mergeable === false || pr.mergeable_state === "dirty") {
    return { action: "skip", reason: "merge conflicts" };
  }
  // Fail closed: only a clean (or hook-only) merge state merges. unstable, behind, blocked and any
  // state GitHub adds later are left alone.
  if (pr.mergeable_state !== "clean" && pr.mergeable_state !== "has_hooks") {
    return { action: "skip", reason: `merge state ${pr.mergeable_state}` };
  }
  return null;
}

/**
 * The rules for a PR the commit shape says is a sync PR, on the builder's branch, with the switch on.
 * The hold list applies to the RESOLUTION DIFF only (our conflict resolutions and fix commits), never to clean upstream
 * files: upstream changes migrations and `.github/` on most days. Mechanical paths (lockfiles, migrations, journal,
 * snapshots) are not in that list: the gate already proved each is exactly what the sync tool derives, and `mechanicalOk`
 * is required here (a generated-file line or a failed check means a person).
 */
function evaluateSyncPr({ pr, facts, checkRuns }) {
  if (!facts.mechanicalOk) return { action: "skip", reason: "sync PR: mechanical paths not verified (failed check or generated-file line); a person merges" };
  if (!facts.withinLimits) return { action: "skip", reason: "sync PR: resolution diff is too large for Argus; a person merges" };
  if (!facts.pathsOk) return { action: "skip", reason: "sync PR: resolution path list unavailable (too many paths or unsafe names); a person merges" };
  const held = holdPaths(facts.resolutionPaths);
  if (held.length > 0) return { action: "hold", reason: "sync PR: our resolution diff touches hold-list paths", paths: held, sync: true };
  if (SYNC_HOLD_UPSTREAM_GITHUB_CHANGES && facts.upstreamHeldChanged) {
    return { action: "hold", reason: "sync PR: upstream changes under .github/ (pending owner decision, TECH-9828); a person merges", paths: [], sync: true };
  }
  if (!gateChecksGreen(checkRuns, SYNC_REQUIRED_CHECKS)) {
    return { action: "skip", reason: "argus-gate, ci-aggregate and sync-scan not all green from the gate App at head SHA" };
  }
  const blocked = mergeStateBlock(pr);
  if (blocked) return blocked;
  return { action: "merge", reason: "all sync conditions hold", paths: [], mergeMethod: "merge" };
}

/**
 * @param {object} input
 * @param {object} input.pr          GitHub PR object (pulls.get)
 * @param {string} input.repo        "owner/name"
 * @param {string[]} input.files     changed file paths (including previous names of renames)
 * @param {object[]} input.checkRuns check runs for the head SHA
 * @param {boolean} input.disabled   global off switch (FACTORY_AUTO_MERGE_DISABLED=true)
 * @param {boolean} [input.syncEnabled] sync merges on (FACTORY_SYNC_AUTO_MERGE_ENABLED is exactly `true`); default off
 * @param {object} [input.sync]      the commit-shape facts for THIS head (factory-sync-facts.mjs); missing, malformed or
 *                                   for another head means unknown, and an unknown shape is retried, never merged
 * @returns {{action: "merge"|"skip"|"hold"|"retry", reason: string, paths?: string[], mergeMethod?: "squash"|"merge"}}
 *   `mergeMethod` is present on every `merge`: "merge" for a sync PR (a merge commit), "squash" otherwise.
 */
export function evaluateFactoryPr({ pr, repo, files, checkRuns, disabled, syncEnabled = false, sync }) {
  if (disabled) return { action: "skip", reason: "off switch is on" };
  if (!isFactoryOwned(pr, repo)) return { action: "skip", reason: "not a factory-owned PR" };
  if (pr.state !== "open" || pr.merged) return { action: "skip", reason: "not open" };
  if (pr.draft) return { action: "skip", reason: "draft" };
  const branchSync = SYNC_BRANCH.test(pr.head.ref);
  if (branchSync && syncEnabled !== true) {
    return { action: "skip", reason: "upstream-sync PR: needs a merge commit, a person merges" };
  }

  // Switch ON only: every other factory PR is squashed, so its shape must be KNOWN not to be a sync shape first.
  // Switch OFF: `sync` is not consulted at all and the rules below are exactly those of master before TECH-9833.
  if (syncEnabled === true) {
    const facts = parseSyncFacts(sync, pr.head.sha);
    if (facts.state === "unknown") return { action: "retry", reason: "commit shape unknown" };
    if (facts.state === "sync") {
      if (!SYNC_MERGE_BRANCH.test(pr.head.ref)) {
        return { action: "skip", reason: "sync-shaped head on a branch that is not factory/upstream-sync/<sha>: never squashed; a person decides" };
      }
      return evaluateSyncPr({ pr, facts, checkRuns });
    }
    if (branchSync) {
      return { action: "skip", reason: "sync-named branch whose head is not sync-shaped: never merge-committed, never squashed; a person decides" };
    }
  }

  const held = holdPaths(files);
  if (held.length > 0) {
    return { action: "hold", reason: "touches hold-list paths", paths: held };
  }

  if (!gateChecksGreen(checkRuns)) {
    return { action: "skip", reason: "argus-gate and ci-aggregate not both green from the gate App at head SHA" };
  }

  const blocked = mergeStateBlock(pr);
  if (blocked) return blocked;
  return { action: "merge", reason: "all conditions hold", paths: [], mergeMethod: "squash" };
}
