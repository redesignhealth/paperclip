// `gate-verify`: for the merge gate (TECH-9828). Judge whether a PR head is a sync PR and, if so, recompute its
// resolution diff digest from git objects alone. Run by the unprivileged `verify-sync` job from the default branch,
// in a scratch repository that holds only objects the job fetched itself.
//   gate-verify --head <40-hex> [--master <ref>] [--upstream <ref>] [--fetch-upstream]
// Prints one JSON object (see lib/syncshape.mjs judgeSync) and exits 0 for both "sync" and "not-sync". Any error exits
// non-zero with no JSON: the caller must treat that as "unavailable", never as either answer.
import { parseArgs } from "../lib/args.mjs";
import { fetchUpstream, judgeSync, FULL_SHA } from "../lib/syncshape.mjs";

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
  });
  stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}
