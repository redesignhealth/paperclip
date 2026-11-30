# Machine merge policy

This repository uses a two-check merge policy for eligible pull requests. The policy is an
operator contract; the live ruleset and workflow runs must be verified before treating a pull
request as machine-approved.

## Required checks

- **`argus-gate`** must report `APPROVE` for the exact pull request and exact current head SHA.
  The newest completed Argus result is authoritative; missing, stale, malformed, revoked, or
  API-error data fails closed.
- **`ci-aggregate`** must report successful trusted CI for the exact current head SHA. It selects
  workflows from the trusted default-branch definitions and requires the selected run and jobs to
  succeed. Intentional skips are allowed only where the workflow defines them.

The checks are expected to be emitted by the RH PR Approval Gate App (`5166579`). A generic Actions
check is not equivalent. The gate may use PR metadata to support fork-based changes; that does not
make arbitrary commit SHAs, arbitrary workflows, or all fork credentials trusted. Qualification
comes from the verified PR, canonical workflow and head-SHA checks described above.

## Activation and current review guard

Activation is an administrative ruleset change, not an application deployment. Read the complete
live ruleset, add the App-bound checks, and preserve all unrelated repository policy. In particular,
preserve the existing repository-admin bypass actor (repository role 5, always); do not add a new
bypass, grant a new privilege, or enable an automatic merge or merge queue.

Human review remains the fallback until the App checks have been proven against positive, negative,
wrong-App, outage, revocation, and fork-SHA cases. Keep the current human requirement in place
while those checks are being validated. A temporary human-approved bootstrap is not evidence that
the machine gate is live.

## Upstream-sync pull requests (TECH-9828)

`argus-gate` also passes a sync PR when Argus approved only the resolution diff (verdict `APPROVE-DIFF`,
`review_kind` `supplied_diff`). The gate must prove that the reviewed document is exactly the one the head implies:

- **Shape.** The `verify-sync` job (unprivileged: `contents: read`, no AWS, no App token) fetches git objects only
  (fork master, the head via `refs/pull/N/head`, upstream `master` from its fixed URL). The head is a sync PR only when
  its first-parent chain down to fork master is fix commits and merge commits, the oldest commit is a merge (so its first
  parent is on fork master), no commit is an octopus, and the second parent of every merge is on upstream master.
  A chain of several merges is accepted (`merge-clean` builds one merge per upstream commit). The branch name and
  anything else the PR supplies are never consulted.
- **Recompute.** The same `resolution-diff` library the builder uses runs from the trusted default-branch checkout over
  the scratch repo, with git pinned (no system or global config, no hooks, gitattributes taken from fork master). Only
  `state`, head sha, `sha256:` digest and an `empty` flag, strictly validated and bound to the classified head, reach
  the privileged gate.
- **Match.** Ordinary Argus rounds for the exact head decide alone when any exist. Otherwise the newest supplied-diff
  round for the exact head must be a completed `APPROVE-DIFF` whose `diff_digest` equals the recomputed digest; the PR
  then gets the supplied-diff disclosure comment. A null, malformed or different digest, a failed fetch or any tool
  error is non-success. An `APPROVE-DIFF` never counts for a PR that is not sync-shaped.
- **Mechanical paths (TECH-11383).** The same recompute checks every mechanical path, with the rules read from the trusted
  checkout. For each merge commit (P1 fork side, P2 upstream): no lockfile path differs between P1 and the merge; the
  migration `.sql` files are exactly P1's plus upstream's new ones under the names `planRenumber` gives them, with
  upstream's bytes (none of ours changed, moved or gone); a journal or snapshot that differs from git's automatic merge
  must equal what the sync tool's own pure derivation (`deriveSettlement`, `mergeJournal`, shared with the builder) yields
  from P1 and P2. A fix commit touching a lockfile, migration, journal or snapshot fails. Any failure, an unknown
  mechanical rule, or a generated-file line sets `mechanical_ok` false: the empty and supplied-diff paths are then closed
  (`MECHANICAL_NOT_VERIFIED`, pending; an ordinary full-diff `APPROVE` is unaffected). A git error is `unavailable`.
  A clean merge whose upstream migration would need renumbering (its number is not above the fork's highest) is refused
  with `MIGRATION_MISMATCH`: `merge-clean` routes real collisions to `start-conflict` because both journals conflict, so it
  only arises from a hand-built merge, and it needs `start-conflict`'s settlement or a person.
  Generated files: the gate cannot run generators, so it does not accept a generated-file line. The
  `verify-generated` command regenerates and fails on any difference for a merge-shaped head, but no workflow runs it
  yet: a `pull_request` workflow reads its definition from the PR's own copy, so the gate could not rely on it.
- **Empty.** A merge-only head whose recomputed document is byte-equal to the empty document (clean merges, no fix
  commits, no mechanical lines) passes `argus-gate` without a review, provided no ordinary Argus round exists for that
  head: a `BLOCKING` or unfinished ordinary round still decides. `ci-aggregate` still applies.

- **Upstream scan (TECH-9829).** A cheap, no-model check over everything the sync PR brings in: the diff from fork master's
  base (the chain's base) to the head, not only our resolution diff. In `verify-sync`, after the shape check, `gate-scan`
  (`upstream-sync/lib/syncscan.mjs`) reads the same scratch repo's objects (no checkout, no binary, nothing executed) and matches
  the ADDED lines against a few high-precision rules: committed secrets (private keys, AWS, GitHub, Slack, Stripe, Anthropic,
  Google and npm tokens), risky GitHub Actions changes (`pull_request_target` with a checkout of the PR head, untrusted event
  text in a `run:` line, a non-first-party action not pinned by SHA, `permissions: write-all`), `curl | sh` in workflows,
  Dockerfiles and shell scripts, and `preinstall`/`install`/`postinstall` scripts in `package.json`. It also lists the
  sensitive paths the range changed: the factory auto-merge hold list (`HOLD_PATH_PATTERNS` in
  `factory-merge-eligibility.mjs`, the one source of truth: `.github/`, Dockerfiles and `docker/`, auth and secrets code,
  migrations, release files, lockfiles, env files) plus install scripts and network egress code. Only a head `gate-verify`
  judged to be a sync PR is scanned; an ordinary PR skips the step and gets no check.
  The result crosses to the privileged job only as strictly validated JSON (`sync_scan.py`: fixed states, bounded integers,
  slug rule ids; a file name outside a plain-character set is replaced by a masked id, so a hostile name cannot alter the
  summary), and a separate `gate` step publishes it as the `sync-scan` check on the head, with the App token, whatever
  `argus-gate` and `ci-aggregate` concluded and without influencing either. `success` means nothing was flagged; `failure`
  means at least one file was flagged (the summary names each file, line and rule, and the sensitive paths); an unavailable
  scan stays in progress, never success. **The path a flagged file takes:** today it goes to a person, who reads the
  summary and the file; routing flagged files to Argus as part of the supplied diff is not built (a later change).
  The Argus precheck scanners were not reused: they wrap seven external binaries (trivy, zizmor, squawk, actionlint, eslint,
  semgrep, checkov), need a worktree on disk and fail open, which a merge gate cannot rest on.
  **`sync-scan` is not a required check.** It is advisory until its run time is measured on a real day of upstream and the
  owner decides; the decision is to require it before the unattended schedule turns on, not before the first hand-run
  steps. To make it required a later change must: add `sync-scan` to the required checks of the master ruleset
  (`.github/rulesets/`, bound to the gate App id 5166579); make `sync-scan` also publish for ordinary PRs (a required check
  that never appears blocks every non-sync PR), for example a `success` "not a sync PR" run; make a missing check for a sync
  head (fetch failure) hold the PR rather than pass; decide whether `unavailable` should conclude `failure`; and tell
  `factory-merge-eligibility.mjs` and `docs/merge-policy.md` accordingly.

What this does not cover:

- The scan above catches accidents and known-bad patterns only. It does not catch a deliberate backdoor, obfuscated or
  encoded payloads, a malicious but ordinary-looking change, logic bugs or vulnerable dependencies (dependency review
  runs on every PR in `commitperclip-review.yml` and covers sync PRs; it is not duplicated). It reads added lines of text
  files only, so a secret in a binary file is not seen, and secrets in test fixtures are flagged like any other.
- Clean upstream code is unreviewed by design, including clean upstream changes under `.github/`.
- Registered generated files: a sync PR whose merge settles one cannot pass by the sync paths until the
  `verify-generated` check runs in CI and is bound to the gate (see above). Content that is exactly git's automatic merge is clean
  upstream code and is not re-derived.
- The repo-admin bypass on the master ruleset (TECH-9840) is unchanged.

## Factory auto-merge exception (TECH-11016)

The code factory's own pull requests merge without a person. This is the one narrow exception to
"do not enable an automatic merge". It is not the GitHub auto-merge setting (that stays off) and not
a merge queue: the `Factory Auto-Merge` workflow (`.github/workflows/factory-auto-merge.yml`) merges a
pull request with its own `GITHUB_TOKEN` only when all of these hold, and the ruleset stays fully in
force as the backstop (the workflow is not a bypass actor):

- the head branch is `factory/...` in this repository, the author is `rh-code-factory[bot]`, and the
  base is `master`;
- `argus-gate` and `ci-aggregate` are both green at the exact head SHA and were published by the
  RH PR Approval Gate App (`5166579`); a same-named check from another app does not count;
- the pull request is not a draft, its merge state is `clean` (or `has_hooks`; `unstable`, `behind` and `blocked` are left for a person), and it touches none of the hold-list
  paths: anything under `.github/`, migrations and schema, auth and secrets code, release and image
  files (`docker/`, Dockerfiles, `releases/`, `skills-releases/`, `scripts/release*`), lockfiles,
  `pnpm-workspace.yaml`, env files, CODEOWNERS, `patches/`, `tools/upstream-sync/`, `FORK_OWNED.md`
  and this document. A person merges those.

The Pi builder guard lets a builder run `gh pr merge <number> --auto --squash` and `gh pr merge <number> --disable-auto`
(and no other merge command), because `arcadia` uses GitHub's native auto-merge. In this repository that command does
nothing: the GitHub auto-merge setting stays off, so GitHub refuses it, and the workflow above with its hold list
remains the only unattended merge path.

Upstream-sync pull requests (`factory/sync...` and `factory/upstream-sync...`) are never merged by
it: they need merge commits, and the workflow always squashes. A merge made with `GITHUB_TOKEN` does
not start push-triggered workflows on `master` (no lockfile refresh, canary or image for that merge).

Operating it: set the repository variable `FACTORY_AUTO_MERGE_DISABLED` to `true` to stop all factory
merges at once. Dispatch the workflow with `dry_run=true` (and optionally `pr_number`) to see its
decisions without merging. Everything in this document about people's pull requests, the human
fallback, and rollback is unchanged.

## Rollback and boundary

If the machine gate is unavailable or disputed, set `FACTORY_AUTO_MERGE_DISABLED=true` and restore the human-review requirement first, then
investigate the App or CI path. Do not bypass branch protection or approve under another person's
credentials. This policy does not deploy infrastructure, change IAM, alter application behavior,
or claim that a green Argus-store record is a cryptographic attestation of execution.

The implementation must be checked against the live repository and workflow behavior before
publication of an activation receipt. Documentation of the intended contract must not be treated as
proof that every trusted path is implemented or currently enabled.
