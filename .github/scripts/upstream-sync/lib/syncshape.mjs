// The sync shape and the gate's recomputed digest (TECH-9828).
//
// The merge gate may treat an Argus `APPROVE-DIFF` (a review of the resolution diff only) as approval of a PR only if
// two things hold, and both are decided here from git objects alone:
//   1. the PR head is a sync PR: its first-parent chain, from the head down to fork master, is fix commits and merge
//      commits of upstream, and the oldest commit of the chain is such a merge;
//   2. the resolution diff of that exact head hashes to the digest Argus reviewed.
// Then the only content nobody reviewed is clean upstream code, which is the accepted risk of the sync flow.
//
// Shape, precisely. Let T be fork master's tip and U upstream master's tip, both read from refs this process's caller
// fetched itself (nothing that the PR names, its branch included, is consulted). Walk the first-parent chain from the
// head. The walk stops at the first commit that is an ancestor of T (the "base" B; a head that is itself on master is
// not a sync PR). Every commit above B is the chain, oldest first. The PR is sync-shaped when ALL hold:
//   - the chain has at most MAX_CHAIN commits and ends (at its bottom) on B, an ancestor of T: the first parent of the
//     oldest commit is on fork master;
//   - every commit in the chain has one parent (a fix commit) or two (a merge); an octopus merge is refused;
//   - the oldest commit is a merge (so a fix commit never sits between master and the first merge of upstream);
//   - the second parent of EVERY merge in the chain is an ancestor of U (or U itself): on upstream master.
// More than one merge is accepted when it satisfies the above. That is not a loosening: `merge-clean` builds one merge
// per upstream commit, so a multi-step sync PR is a chain of merges, and the resolution diff covers every commit of the
// chain (each merge against the automatic merge of its parents, each fix commit in full). A merge's first parent is
// the previous commit of the chain by construction, so there is nothing else a merge could pull in. Set MAX_MERGES to 1
// to refuse chains.
//
// The recompute is the same buildResolutionDiff the builder runs, with base = B (the builder's merge-base with master
// is B at the time it builds). It reads git objects only: no checkout, no PR code is executed, and git is run with a
// hardened environment (see withHardenedGit).
import { git, gitOut, revParse } from "./git.mjs";
import { verifyMechanical } from "./mechanicalverify.mjs";
import { buildResolutionDiff, emptyDocument } from "./resolutiondiff.mjs";

export const UPSTREAM_URL = "https://github.com/paperclipai/paperclip.git";
export const UPSTREAM_BRANCH = "master";
export const MAX_CHAIN = 200;
export const MAX_MERGES = Infinity;
export const FULL_SHA = /^[0-9a-f]{40}$/;

/** `git merge-base --is-ancestor`: 0 yes, 1 no, anything else is an error, never "no". */
export function isAncestor(cwd, ancestor, descendant) {
  const r = git(cwd, ["merge-base", "--is-ancestor", ancestor, descendant], { allowFail: true });
  if (r.status === 0) return true;
  if (r.status === 1) return false;
  throw new Error(`cannot tell whether ${ancestor} is an ancestor of ${descendant}: ${String(r.stderr).trim()}`);
}

/**
 * Run `fn` with git pinned away from every configuration the PR or the machine could influence, then restore the
 * environment. The scratch repository is made by the gate and holds only fetched objects, so its own config is empty;
 * this also drops the global and system config and any config passed through the environment (for example a credential
 * header used to fetch). Gitattributes are pinned to fork master's commit B inside buildResolutionDiff itself, for the
 * builder and the gate alike; the `attr.tree` here is a second, identical pin for anything else run in this scope. Without
 * the pin, a `.gitattributes` in the PR head (`merge=union`, `-diff`, ...) could change the marker tree or the diff text
 * and so what the digest stands for. Hooks are off, and external diff and textconv are already disabled by the diff
 * flags in resolutiondiff.mjs.
 */
export function withHardenedGit(attrTree, fn) {
  const set = {
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_ATTR_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: "3",
    GIT_CONFIG_KEY_0: "attr.tree",
    GIT_CONFIG_VALUE_0: attrTree,
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: "/dev/null",
    GIT_CONFIG_KEY_2: "gc.auto",
    GIT_CONFIG_VALUE_2: "0",
  };
  const unset = ["GIT_CONFIG_PARAMETERS", "GIT_EXTERNAL_DIFF", "GIT_DIFF_OPTS", "GIT_ATTR_SOURCE", "GIT_INDEX_FILE", "GIT_WORK_TREE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES"];
  const saved = {};
  for (const k of [...Object.keys(set), ...unset]) saved[k] = process.env[k];
  // Any other GIT_CONFIG_KEY_n/VALUE_n left over from the caller's environment is beyond COUNT and is ignored.
  Object.assign(process.env, set);
  for (const k of unset) delete process.env[k];
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/** Fetch upstream master ourselves, anonymously, objects only. The URL is a constant; nothing from the PR reaches it. */
export function fetchUpstream(cwd, url = UPSTREAM_URL, upstreamRef = "refs/remotes/upstream/master") {
  const env = { GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: "2", GIT_CONFIG_KEY_0: "core.hooksPath", GIT_CONFIG_VALUE_0: "/dev/null", GIT_CONFIG_KEY_1: "gc.auto", GIT_CONFIG_VALUE_1: "0" };
  git(cwd, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", url, `+refs/heads/${UPSTREAM_BRANCH}:${upstreamRef}`], { env });
}

const notSync = (head, reason) => ({ state: "not-sync", head, reason });

/**
 * Judge the shape of `head` and, when it is sync-shaped, recompute its resolution diff.
 * Returns { state: "not-sync", head, reason } or { state: "sync", head, base, merges, fix_commits, digest, empty,
 * within_limits, mechanical_ok, mechanical_reason? } (`mechanical_ok` false: a lockfile, migration, journal or snapshot
 * failed its check, or a generated file is present; see lib/mechanicalverify.mjs). Throws on any tool error: an error is never a "not sync" and never a digest.
 * With `includePaths`, a sync result also carries `resolution_paths`.
 * `masterRef` / `upstreamRef` are full ref names in the scratch repository; `ensureUpstream()` (optional) is called
 * only once a chain with a merge is found, so an ordinary PR never pays for the upstream fetch.
 */
export function judgeSync(cwd, { head, masterRef, upstreamRef, ensureUpstream = null, includePaths = false }) {
  const headSha = revParse(cwd, head);
  if (!headSha || headSha !== head || !FULL_SHA.test(head)) throw new Error(`cannot resolve head ${head} to exactly that commit`);
  const master = revParse(cwd, masterRef);
  if (!master) throw new Error(`cannot resolve ${masterRef}`);

  if (isAncestor(cwd, head, master)) return notSync(head, "HEAD_ON_MASTER");

  const listed = gitOut(cwd, ["rev-list", "--first-parent", "--parents", "-n", String(MAX_CHAIN + 1), head]).split("\n").filter(Boolean);
  const chain = []; // newest first while walking
  let base = null;
  for (const line of listed) {
    const [sha, ...parents] = line.split(" ");
    if (isAncestor(cwd, sha, master)) {
      base = sha;
      break;
    }
    chain.push({ sha, parents });
  }
  if (base === null) return notSync(head, listed.length > MAX_CHAIN ? "CHAIN_TOO_LONG" : "NO_MASTER_BASE");
  chain.reverse(); // oldest first

  for (const c of chain) {
    if (c.parents.length === 0 || c.parents.length > 2) return notSync(head, "OCTOPUS_OR_ROOT");
  }
  const merges = chain.filter((c) => c.parents.length === 2);
  if (merges.length === 0) return notSync(head, "NO_MERGE");
  if (chain[0].parents.length !== 2) return notSync(head, "BASE_NOT_MERGE");
  if (chain[0].parents[0] !== base) throw new Error("internal: the oldest chain commit does not sit on the base"); // cannot happen: first-parent walk
  if (merges.length > MAX_MERGES) return notSync(head, "TOO_MANY_MERGES");

  if (ensureUpstream) ensureUpstream();
  const upstream = revParse(cwd, upstreamRef);
  if (!upstream) throw new Error(`cannot resolve ${upstreamRef}`);
  for (const m of merges) {
    if (!isAncestor(cwd, m.parents[1], upstream)) return notSync(head, "SECOND_PARENT_NOT_ON_UPSTREAM");
  }

  // The mechanical paths are verified in the same hardened scope, from the same objects (TECH-11383).
  const { result, mechanical, collected } = withHardenedGit(base, () => {
    const gathered = [];
    const built = buildResolutionDiff(cwd, { head, base }, gathered);
    return { result: built, mechanical: verifyMechanical(cwd, gathered), collected: gathered };
  });
  if (result.head !== head || result.base !== base || result.commits !== chain.length) {
    throw new Error("internal: the recomputed document does not describe the judged chain");
  }
  const empty = result.document === emptyDocument(base, head, merges.map((m) => ({ sha: m.sha, upstream: m.parents[1] })));
  if (!/^sha256:[0-9a-f]{64}$/.test(result.digest)) throw new Error("internal: malformed digest");
  return {
    state: "sync",
    head,
    base,
    merges: merges.length,
    fix_commits: chain.length - merges.length,
    digest: result.digest,
    empty,
    within_limits: result.within_limits,
    mechanical_ok: mechanical.ok,
    ...(mechanical.ok ? {} : { mechanical_reason: mechanical.reason }),
    // TECH-9833, only when asked (the gate's own result is size-bound): the paths OUR side changed, outside the
    // mechanical lines the gate verifies separately. Sorted and de-duplicated.
    ...(includePaths ? { resolution_paths: [...new Set(collected.flatMap((c) => c.hunk_paths))].sort() } : {}),
  };
}
