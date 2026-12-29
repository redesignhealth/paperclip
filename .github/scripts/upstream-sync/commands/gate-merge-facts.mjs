// `gate-merge-facts`: the commit-shape facts the factory auto-merge needs for one PR head (TECH-9833). Run by the
// unprivileged `inspect` job of factory-auto-merge.yml from the default branch, in a scratch repository that holds only
// objects the job fetched itself (sync-fetch.sh), with no credentials in the environment.
//   gate-merge-facts --head <40-hex> [--master <ref>] [--upstream <ref>] [--fetch-upstream]
// Prints one JSON object and exits 0 for both "sync" and "not-sync". Any error exits non-zero with no JSON: the caller
// must treat that as "unknown", never as either answer. The shape is judged by `judgeSync`, the function the merge
// gate uses, so "is this a sync PR" has one definition.
//   not-sync: { state, head, reason }
//   sync:     { state, head, mechanical_ok, within_limits, paths_ok, resolution_paths, upstream_held_changed }
// `resolution_paths`: the paths OUR side changed (conflict resolutions in merges, fix commits in full), excluding the
// mechanical paths (lockfiles, migrations, journal, snapshots) that `mechanical_ok` covers. `paths_ok` is false, and the
// list empty, when there are too many paths or any name is outside the plain-character set (a masked name could never
// match the hold list, so it is not forwarded). `upstream_held_changed`: some path differs between the chain's base and
// the head that matches SYNC_UPSTREAM_HOLD_PATTERNS (`.github/`): upstream's changes included, since it is the whole range.
import { parseArgs } from "../lib/args.mjs";
import { git } from "../lib/git.mjs";
import { SYNC_UPSTREAM_HOLD_PATTERNS } from "../../factory-merge-eligibility.mjs";
import { MAX_RESOLUTION_PATHS, SAFE_PATH } from "../../factory-sync-facts.mjs";
import { fetchUpstream, judgeSync, FULL_SHA, withHardenedGit } from "../lib/syncshape.mjs";

/** Paths that differ between two commits, by name only (git objects, no checkout). */
export function changedPaths(cwd, from, to) {
  const raw = withHardenedGit(from, () => git(cwd, ["diff-tree", "-r", "-z", "--no-renames", "--name-only", from, to]).stdout);
  return raw.split("\0").filter(Boolean);
}

export async function run(argv, { cwd = process.cwd(), stdout = process.stdout } = {}) {
  const { opts } = parseArgs(argv, { boolean: ["fetchUpstream"] });
  if (typeof opts.head !== "string" || !FULL_SHA.test(opts.head)) throw new Error("--head must be a full 40-hex commit sha");
  const masterRef = opts.master ?? "refs/remotes/origin/master";
  const upstreamRef = opts.upstream ?? "refs/remotes/upstream/master";
  const result = judgeSync(cwd, {
    head: opts.head,
    masterRef,
    upstreamRef,
    ensureUpstream: opts.fetchUpstream ? () => fetchUpstream(cwd, undefined, upstreamRef) : null,
    includePaths: true,
  });
  if (result.state !== "sync") {
    stdout.write(`${JSON.stringify({ state: "not-sync", head: result.head, reason: result.reason })}\n`);
    return 0;
  }
  const paths = result.resolution_paths;
  const pathsOk = paths.length <= MAX_RESOLUTION_PATHS && paths.every((p) => SAFE_PATH.test(p));
  const upstreamHeldChanged = changedPaths(cwd, result.base, result.head).some((p) => SYNC_UPSTREAM_HOLD_PATTERNS.some((re) => re.test(p)));
  stdout.write(
    `${JSON.stringify({
      state: "sync",
      head: result.head,
      mechanical_ok: result.mechanical_ok,
      within_limits: result.within_limits,
      paths_ok: pathsOk,
      resolution_paths: pathsOk ? paths : [],
      upstream_held_changed: upstreamHeldChanged,
    })}\n`,
  );
  return 0;
}
