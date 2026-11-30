// The no-model security scan of everything a sync PR brings in (TECH-9829).
//
// Argus reviews only OUR changes to a sync PR (the resolution diff); clean upstream code is unreviewed by design. This
// is the cheap check over ALL of it: the diff from fork master's base B (the first-parent chain's base, see
// syncshape.mjs) to the PR head. It reads git objects only, in the scratch repository `verify-sync` fetched: no
// checkout, no file is written, no scanner binary is run, nothing from the PR is executed or interpreted beyond being
// matched by the regular expressions below.
//
// What it is: accident and known-bad-pattern detection over ADDED lines (a few high-precision rules), plus a list of
// the sensitive paths the range touched. What it is not: it does not catch a deliberate backdoor, an obfuscated payload,
// a vulnerable dependency (`actions/dependency-review-action` in commitperclip-review.yml covers manifests and
// lockfiles on every PR, sync PRs included) or a logic bug. Do not read a clean result as "upstream is safe".
//
// Why not the Argus precheck scanners: they are async wrappers around seven external binaries (trivy, zizmor, squawk,
// actionlint, eslint plus an npm bundle, semgrep with rule status read from a database, checkov), need a worktree on
// disk, and fail OPEN (a missing binary or a crash returns "no findings"). A merge gate cannot rest on that. See
// docs/merge-policy.md.
//
// Output (`scanRange`): { files, added_lines, findings_total, findings: [{path, rule, line, count}], sensitive_total,
// sensitive: [{path, kind}] }, both lists capped (the totals are exact). Paths with characters outside SAFE_PATH are
// replaced by `(unsafe-path:<12 hex of sha256>)`; the privileged side validates again (sync_scan.py).
import { createHash } from "node:crypto";
import { HOLD_PATH_PATTERNS } from "../../factory-merge-eligibility.mjs";
import { git, gitOut, revParse } from "./git.mjs";
import { FULL_SHA, isAncestor, withHardenedGit } from "./syncshape.mjs";

export const MAX_FINDINGS = 60;
export const MAX_SENSITIVE = 100;
const MAX_LINE = 2000; // a longer line is truncated before matching: bounded regex work per line
const MAX_BLOB = 512 * 1024; // a workflow file larger than this is not read for its trigger
export const SAFE_PATH = /^[A-Za-z0-9._/@+=,~[\]() -]{1,160}$/;

export const safePath = (p) => (SAFE_PATH.test(p) ? p : `(unsafe-path:${createHash("sha256").update(p).digest("hex").slice(0, 12)})`);

// ---------------------------------------------------------------------------------------------------------------
// Sensitive paths. The hold list of the factory auto-merge (factory-merge-eligibility.mjs) is the single source of
// truth for "a person must look at this path": all of .github/, migrations, auth and secrets code, Dockerfiles and
// docker/, release files, lockfiles, env files, patches. The patterns below ADD what the ticket names beyond it
// (install scripts, network egress code, submodule and registry config); they never replace it.
const EXTRA_SENSITIVE = [
  ["install", /(^|\/)(install|setup|bootstrap)[^/]*\.(sh|bash|ps1)$/i],
  ["install", /^scripts\/install/],
  ["install", /(^|\/)\.(npmrc|gitmodules)$/],
  ["install", /(^|\/)\.husky\//],
  ["egress", /(^|\/)[^/]*(egress|ssrf|outbound|net-?guard|network-polic)[^/]*\.(ts|tsx|js|mjs|cjs|py|go|rs)$/i],
];

export function sensitiveKind(path) {
  if (HOLD_PATH_PATTERNS.some((re) => re.test(path))) return "hold";
  for (const [kind, re] of EXTRA_SENSITIVE) if (re.test(path)) return kind;
  return null;
}

// ---------------------------------------------------------------------------------------------------------------
// Content rules, applied to ADDED lines only. Each is a pattern with a low false-positive rate; see
// docs/merge-policy.md for what is deliberately left out.
const AWS_EXAMPLE = /AKIAIOSFODNN7EXAMPLE/;
const SECRET_RULES = [
  ["secret-private-key", /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/],
  ["secret-aws-access-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, (line) => !AWS_EXAMPLE.test(line)],
  ["secret-github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{36,255}|github_pat_[A-Za-z0-9_]{50,255})\b/],
  ["secret-slack-token", /\bxox[abprs]-[0-9A-Za-z-]{20,}\b/],
  ["secret-stripe-live-key", /\b[sr]k_live_[0-9A-Za-z]{24,}\b/],
  ["secret-anthropic-key", /\bsk-ant-[A-Za-z0-9_-]{40,}\b/],
  ["secret-google-api-key", /\bAIza[0-9A-Za-z_-]{35}\b/],
  ["secret-npm-token", /\bnpm_[A-Za-z0-9]{36}\b/],
];

const WORKFLOW_FILE = /^\.github\/(workflows|actions)\/.+\.ya?ml$/;
const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^|;#]*\|\s*(?:sudo\s+)?(?:ba|z|da)?sh\b/;
const SHELLISH_FILE = /(^|\/)Dockerfile[^/]*$|\.(sh|bash)$/;
// Untrusted event text in a workflow expression. An env mapping (`FOO: ${{ ... }}`, upper-case key) is the safe way to
// pass it on, so a line of that shape is not flagged; anything else (a `run:` line, a script body) is.
const UNTRUSTED_EXPR =
  /\$\{\{[^}]*(?:github\.head_ref|github\.event\.(?:pull_request\.(?:title|body|head\.ref|head\.label|head\.repo\.default_branch)|issue\.(?:title|body)|comment\.body|review\.body|review_comment\.body|discussion\.(?:title|body)|head_commit\.(?:message|author\.(?:name|email))|pages\.[^}]*page_name|commits\.[^}]*\.message))[^}]*\}\}/;
const ENV_MAPPING = /^\s*[A-Z_][A-Z0-9_]*:\s/;
const USES = /^\s*-?\s*uses:\s*["']?([A-Za-z0-9_.-]+\/[A-Za-z0-9_.\/-]+)@([^\s#"']+)/;
const FIRST_PARTY_OWNERS = new Set(["actions", "github", "paperclipai", "redesignhealth"]);
const PR_HEAD_REF = /^\s*-?\s*(?:ref|repository):\s*.*(?:github\.event\.pull_request\.head\.(?:sha|ref|repo)|github\.head_ref|refs\/pull\/)/;
const PRT_TRIGGER = /^\s*(?:pull_request_target\s*:|-\s*pull_request_target\b|on:\s*(?:\[[^\]]*)?\bpull_request_target\b)|\[[^\]]*\bpull_request_target\b/m;
const LIFECYCLE = /^\s*"(?:preinstall|install|postinstall)"\s*:/;

/** Rule hits for one ADDED line of `path`. `ctx` carries per-file facts (the workflow's trigger). Returns rule ids. */
export function lineRules(path, rawLine, ctx = {}) {
  const line = rawLine.length > MAX_LINE ? rawLine.slice(0, MAX_LINE) : rawLine;
  const hits = [];
  for (const [id, re, accept] of SECRET_RULES) if (re.test(line) && (!accept || accept(line))) hits.push(id);
  const workflow = WORKFLOW_FILE.test(path);
  if (workflow) {
    if (ctx.prTarget && PR_HEAD_REF.test(line)) hits.push("wf-pr-target-head-checkout");
    if (UNTRUSTED_EXPR.test(line) && !ENV_MAPPING.test(line)) hits.push("wf-script-injection");
    const m = USES.exec(line);
    if (m && !m[1].startsWith("./") && !FIRST_PARTY_OWNERS.has(m[1].split("/")[0]) && !/^[0-9a-f]{40}$/.test(m[2])) hits.push("wf-unpinned-action");
    if (/^\s*permissions:\s*write-all\b/.test(line)) hits.push("wf-write-all");
  }
  if ((workflow || SHELLISH_FILE.test(path)) && PIPE_TO_SHELL.test(line)) hits.push("pipe-to-shell");
  if (/(^|\/)package\.json$/.test(path) && LIFECYCLE.test(line)) hits.push("pkg-lifecycle-script");
  return hits;
}

// ---------------------------------------------------------------------------------------------------------------
// Reading the range.

/** `git diff --raw -z` of base..head as [{status, newMode, newSha, path}], renames off so every path stands alone. */
function rawEntries(cwd, base, head) {
  const out = git(cwd, ["diff", "--raw", "-z", "--no-renames", "--no-abbrev", "--no-ext-diff", "--no-textconv", base, head]).stdout;
  const tok = out.split("\0");
  const entries = [];
  for (let i = 0; i + 1 < tok.length; i += 2) {
    const m = /^:(\d{6}) (\d{6}) ([0-9a-f]{40}) ([0-9a-f]{40}) ([ADMT])$/.exec(tok[i]);
    if (!m) throw new Error(`unexpected raw diff entry: ${JSON.stringify(tok[i].slice(0, 60))}`);
    entries.push({ status: m[5], newMode: m[2], newSha: m[4], path: tok[i + 1] });
  }
  return entries;
}

/** Added lines per diff section, `[[lineNo, text], ...]`, from `git diff -U0`. Hunk counts delimit the body, so a content
 * line can never be mistaken for a header, whatever it says. */
function addedLinesBySection(cwd, base, head) {
  const out = git(cwd, ["diff", "-U0", "--no-color", "--no-renames", "--no-ext-diff", "--no-textconv", base, head]).stdout;
  const lines = out.split("\n");
  const sections = [];
  let i = 0;
  while (i < lines.length) {
    const l = lines[i];
    if (l.startsWith("diff --git ")) {
      sections.push([]);
      i++;
      continue;
    }
    const h = /^@@ -\d+(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (h && sections.length) {
      let oldN = h[1] === undefined ? 1 : Number(h[1]);
      let newN = h[3] === undefined ? 1 : Number(h[3]);
      let at = Number(h[2]);
      i++;
      while (oldN > 0 || newN > 0) {
        const b = lines[i];
        if (b === undefined) throw new Error("diff ended inside a hunk");
        if (b.startsWith("-")) oldN--;
        else if (b.startsWith("+")) {
          newN--;
          sections[sections.length - 1].push([at++, b.slice(1)]);
        } else if (!b.startsWith("\\")) throw new Error("malformed hunk body");
        i++;
      }
      while (lines[i]?.startsWith("\\")) i++; // "\ No newline at end of file"
      continue;
    }
    i++; // header lines of a section (index, mode, ---, +++, "Binary files differ")
  }
  return sections;
}

function blobText(cwd, sha) {
  const size = Number(gitOut(cwd, ["cat-file", "-s", sha]));
  if (!Number.isFinite(size) || size > MAX_BLOB) return "";
  return git(cwd, ["cat-file", "blob", sha]).stdout;
}

/**
 * Scan the range base..head (both full commit shas present in `cwd`). Throws on any tool error: an error is never a
 * clean result. Pure over git objects; gitattributes are pinned to `base`'s tree (fork master), never the PR's.
 */
export function scanRange(cwd, base, head) {
  if (!FULL_SHA.test(base) || !FULL_SHA.test(head)) throw new Error("base and head must be full shas");
  return withHardenedGit(base, () => {
    const entries = rawEntries(cwd, base, head);
    const sections = addedLinesBySection(cwd, base, head);
    if (sections.length !== entries.length) throw new Error(`diff sections (${sections.length}) do not match raw entries (${entries.length})`);

    const findings = [];
    const sensitive = [];
    let added = 0;
    entries.forEach((e, idx) => {
      const kind = sensitiveKind(e.path);
      if (kind) sensitive.push({ path: e.path, kind });
      if (e.status === "D" || e.newMode === "160000") return; // nothing added; a submodule pointer has no content here
      const lines = sections[idx];
      added += lines.length;
      const ctx = {};
      if (WORKFLOW_FILE.test(e.path)) ctx.prTarget = PRT_TRIGGER.test(blobText(cwd, e.newSha));
      const byRule = new Map();
      for (const [no, text] of lines) {
        for (const rule of lineRules(e.path, text, ctx)) {
          const hit = byRule.get(rule);
          if (hit) hit.count++;
          else byRule.set(rule, { path: e.path, rule, line: no, count: 1 });
        }
      }
      findings.push(...byRule.values());
    });

    const order = (a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
    findings.sort((a, b) => order(a, b) || (a.rule < b.rule ? -1 : 1));
    sensitive.sort(order);
    return {
      files: entries.length,
      added_lines: added,
      findings_total: findings.length,
      findings: findings.slice(0, MAX_FINDINGS).map((f) => ({ ...f, path: safePath(f.path) })),
      sensitive_total: sensitive.length,
      sensitive: sensitive.slice(0, MAX_SENSITIVE).map((s) => ({ ...s, path: safePath(s.path) })),
    };
  });
}

/**
 * The gate entry: `syncResult` is the parsed output of `gate-verify` for `head`. Anything but a sync verdict for exactly
 * this head is `not-sync` (nothing to scan, nothing to publish). The base is re-checked here, not trusted: it must be an
 * ancestor of fork master and of the head.
 */
export function scanForGate(cwd, { head, masterRef, syncResult }) {
  if (!FULL_SHA.test(head)) throw new Error("head must be a full sha");
  if (!syncResult || syncResult.state !== "sync" || syncResult.head !== head) return { state: "not-sync", head };
  const { base } = syncResult;
  if (typeof base !== "string" || !FULL_SHA.test(base)) throw new Error("sync result has no valid base");
  const master = revParse(cwd, masterRef);
  if (!master || revParse(cwd, head) !== head || revParse(cwd, base) !== base) throw new Error("cannot resolve master, base or head");
  if (!isAncestor(cwd, base, master) || !isAncestor(cwd, base, head)) throw new Error("base is not on both fork master and the head");
  return { state: "scan", head, base, ...scanRange(cwd, base, head) };
}
