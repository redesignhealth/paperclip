// `gate-scan`: the no-model security scan of a sync PR, for the merge gate (TECH-9829). Run by the unprivileged
// `verify-sync` job from the default branch, in the scratch repository, after `gate-verify` wrote its result file.
//   gate-scan --head <40-hex> --sync-result <file> [--master <ref>]
// Prints one JSON object and exits 0: { state: "not-sync", head } when the gate-verify result is not a sync verdict for
// this head (nothing to scan), else { state: "scan", head, base, ...scanRange }. Any error exits non-zero with no JSON:
// the caller must treat that as "unavailable", never as clean.
import { readFileSync } from "node:fs";
import { parseArgs } from "../lib/args.mjs";
import { scanForGate } from "../lib/syncscan.mjs";
import { FULL_SHA } from "../lib/syncshape.mjs";

export async function run(argv, { cwd = process.cwd(), stdout = process.stdout } = {}) {
  const { opts } = parseArgs(argv);
  if (typeof opts.head !== "string" || !FULL_SHA.test(opts.head)) throw new Error("--head must be a full 40-hex commit sha");
  if (typeof opts.syncResult !== "string") throw new Error("--sync-result <file> is required");
  const syncResult = JSON.parse(readFileSync(opts.syncResult, "utf8"));
  const result = scanForGate(cwd, { head: opts.head, masterRef: opts.master ?? "refs/remotes/origin/master", syncResult });
  stdout.write(`${JSON.stringify(result)}\n`);
  return 0;
}
