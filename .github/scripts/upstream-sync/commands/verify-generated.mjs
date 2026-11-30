// `verify-generated`: the unprivileged CI check for generated files in an upstream-sync PR (TECH-11383).
// Run from a checkout of the PR head with fork master fetched. A head with no merge commit above fork master is not
// sync-shaped: nothing to check. Otherwise every generator the PR could affect is re-run (what `check` does per step,
// here for the whole PR against its merge base) and any difference from the committed file fails.
//   verify-generated [--master <ref>] [--build-cmd <cmd>]
// Exit 0: nothing to check, or every affected generator output matches. Exit 1: a stale or hand-edited generated file.
import { parseArgs } from "../lib/args.mjs";
import { gitOut, revParse } from "../lib/git.mjs";
import { checkGenerated } from "./check.mjs";

export async function run(argv, { cwd = process.cwd(), stdout = process.stdout } = {}) {
  const { opts } = parseArgs(argv, { boolean: [] });
  const masterRef = opts.master || process.env.UPSTREAM_SYNC_MASTER_REF || "origin/master";
  const master = revParse(cwd, masterRef);
  if (!master) throw new Error(`cannot resolve ${masterRef}`);
  const merges = gitOut(cwd, ["rev-list", "--first-parent", "--merges", "-n", "1", "HEAD", "--not", master]);
  if (!merges) {
    stdout.write("not a sync-shaped head (no merge commit above fork master); no generated files to verify\n");
    return 0;
  }
  const mergeBase = gitOut(cwd, ["merge-base", "HEAD", master]);
  const changed = gitOut(cwd, ["diff", "--name-only", "-z", mergeBase, "HEAD"]).split("\0").filter(Boolean);
  const result = checkGenerated(cwd, changed, opts.buildCmd);
  stdout.write(`generated: ${result.status}${result.detail ? `\n${result.detail}` : ""}\n`);
  return result.status === "pass" ? 0 : 1;
}
