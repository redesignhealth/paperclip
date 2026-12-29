/**
 * Commit-shape inspection for factory auto-merge (TECH-9833). Runs in the unprivileged `inspect` job of
 * factory-auto-merge.yml (contents: read; no write token, no OIDC, no App key) from the default-branch checkout.
 *
 * For one PR head it does what the gate's `verify-sync` job does: fetch git OBJECTS into a fresh bare scratch repository
 * (`sync-fetch.sh`, the gate's own script), then judge the shape and list the paths our side changed with trusted code
 * (`upstream-sync/cli.mjs gate-merge-facts`). No PR code is checked out or run; the only token goes to the fetch, scoped
 * to the origin URL, and the judge runs without it. Nothing here goes through a shell: arguments are validated and passed
 * as an argv. The result is re-parsed by `parseSyncFacts` before it is returned, so only the strict wire form leaves.
 *
 * Any failure returns null ("no facts"): the merge job then retries next run. A failure is never read as "not sync".
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FULL_SHA, parseSyncFacts, toRecord } from "./factory-sync-facts.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
export const MAX_INSPECTED = 20; // a PR beyond this gets no facts and is retried by the next run
const MAX_OUTPUT_BYTES = 800_000; // job outputs are capped (1 MB); a bigger map drops PRs instead of failing the job

/**
 * @param {{prNumber:number, headSha:string, token:string, workDir:string, log?:(s:string)=>void}} a
 * @returns {object|null} the canonical record for this head, or null
 */
export function inspectHead({ prNumber, headSha, token, workDir, log = () => {} }) {
  if (!Number.isInteger(prNumber) || prNumber < 1 || prNumber > 999_999_999) return null;
  if (typeof headSha !== "string" || !FULL_SHA.test(headSha)) return null;
  const scratch = join(resolve(workDir), `sync-scratch-${prNumber}`);
  try {
    mkdirSync(dirname(scratch), { recursive: true });
    rmSync(scratch, { recursive: true, force: true });
    const base = { PATH: process.env.PATH, HOME: process.env.HOME ?? "/tmp", LC_ALL: "C" };
    const fetched = execFileSync("bash", [join(HERE, "sync-fetch.sh")], {
      env: { ...base, GITHUB_TOKEN: token, PR_NUMBER: String(prNumber), EXPECTED_HEAD_SHA: headSha, SCRATCH: scratch },
      encoding: "utf8",
      timeout: 15 * 60_000,
      stdio: ["ignore", "pipe", "inherit"],
    });
    let raw;
    if (fetched.trim().split("\n").pop() === "NO_MERGE_COMMIT") {
      raw = { state: "not-sync", head: headSha, reason: "NO_MERGE_COMMIT" };
    } else {
      const out = execFileSync("node", [join(HERE, "upstream-sync/cli.mjs"), "gate-merge-facts", "--head", headSha, "--fetch-upstream"], {
        cwd: scratch,
        env: base, // no token here
        encoding: "utf8",
        timeout: 15 * 60_000,
        stdio: ["ignore", "pipe", "inherit"],
      });
      raw = JSON.parse(out);
    }
    const facts = parseSyncFacts(raw, headSha);
    if (facts.state === "unknown") {
      log(`PR #${prNumber}: facts failed validation; no record`);
      return null;
    }
    return toRecord(facts);
  } catch (e) {
    log(`PR #${prNumber}: inspection failed (${String(e.message).split("\n")[0]}); no record`);
    return null;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

/**
 * Inspect each candidate ({number, headSha}); returns { "<number>": record } for those that succeeded.
 * `inspect` is injectable for tests. At most MAX_INSPECTED candidates are looked at.
 */
export function collectFacts(candidates, inspect, log = () => {}) {
  const map = {};
  for (const c of candidates.slice(0, MAX_INSPECTED)) {
    const record = inspect(c);
    if (record) map[String(c.number)] = record;
  }
  if (Buffer.byteLength(JSON.stringify(map)) > MAX_OUTPUT_BYTES) {
    log("facts map too large for a job output; dropping it (every PR is retried next run)");
    return {};
  }
  return map;
}
