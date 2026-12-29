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
  `factory-merge-eligibility.mjs` and `docs/merge-policy.md` accordingly. Separately, the unattended sync merge (below) already
  requires a `success` `sync-scan` from the gate App for that merge, without making it a ruleset check.

What this does not cover:

- The scan above catches accidents and known-bad patterns only. It does not catch a deliberate backdoor, obfuscated or
  encoded payloads, a malicious but ordinary-looking change, logic bugs or vulnerable dependencies (dependency review
  runs on every PR in `commitperclip-review.yml` and covers sync PRs; it is not duplicated). It reads added lines of text
  files only, so a secret in a binary file is not seen, and secrets in test fixtures are flagged like any other.
- Clean upstream code is unreviewed by design, including clean upstream changes under `.github/`. The unattended sync merge
  holds a PR with upstream `.github/` changes for a person until the owner decides otherwise (below).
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

Upstream-sync pull requests are merged by this workflow only when sync auto-merge is switched on, and only as merge
commits; see the next section. With the switch off (the default) a sync PR is skipped and a person merges it.

A merge made with `GITHUB_TOKEN` does not start push-triggered workflows on `master`. For an ordinary (squash) merge that
means no lockfile refresh, canary or image for it. For a sync merge the workflow dispatches `refresh-lockfile.yml` itself
(next section).

Operating it: set the repository variable `FACTORY_AUTO_MERGE_DISABLED` to `true` to stop all factory
merges at once (sync merges included; it wins over everything). Dispatch the workflow with `dry_run=true` (and optionally `pr_number`) to see its
decisions without merging. Everything in this document about people's pull requests, the human
fallback, and rollback is unchanged.

## Unattended merge of upstream-sync pull requests (TECH-9833)

**Off by default.** Sync PRs are merged by `Factory Auto-Merge` only when the repository variable
`FACTORY_SYNC_AUTO_MERGE_ENABLED` is exactly `true`. Unset, or any other value, keeps today's behaviour: a sync PR is
skipped and a person merges it. `FACTORY_AUTO_MERGE_DISABLED=true` still stops everything. Merging the change that
introduced this rule turns nothing on; setting the variable is a separate, deliberate act.

**Merge commits only.** A sync PR is merged with `merge_method: merge`, pinned to the evaluated head SHA (GitHub refuses it
if the head moved). The workflow never squashes or rebases a sync-shaped head and never merge-commits anything else:
the method comes from the pure decision (`evaluateFactoryPr`), which returns `mergeMethod` `merge` only on the sync path.

**With the switch off, nothing here applies.** The `inspect` job does not run (it is gated on the variable), the commit shape is
never consulted, and ordinary factory merges follow the rules of the previous section exactly: squash, the same hold list over
the PR's full file list, no dependency on `inspect`. Only a sync-NAMED branch is skipped, as before. The commit-shape
protections below (a sync-shaped head on another branch name is never squashed; a sync-named branch that is not sync-shaped is
never merged) need `inspect`, so they hold only with the switch on.

**What is a sync PR.** The commit shape decides, not the branch name. A new unprivileged `inspect` job (read-only token) fetches
git objects with the gate's own `sync-fetch.sh` and runs `upstream-sync/cli.mjs gate-merge-facts`, which calls the gate's
`judgeSync` (so there is one definition). No PR code is checked out or run. Only strictly validated facts reach the merge job
(`factory-sync-facts.mjs`: the exact head sha, booleans, and path names of plain characters). A missing, malformed or
other-head result means the shape is unknown and the PR is retried, never merged: with the switch on, if `inspect` fails, nothing
merges that run, ordinary PRs included. The cases, for a factory-owned, open, non-draft PR:

| Branch | Commit shape | Switch off (shape not consulted) | Switch on |
| --- | --- | --- | --- |
| sync-named (`factory/sync...`, `factory/upstream-sync...`) | any | skip (as before) | see below |
| sync-named | not sync-shaped | skip (sync-named) | skip: never merge-committed, never squashed; a person decides |
| not sync-named | sync-shaped | ordinary rules, squash (not detected) | skip: never squashed; a person decides |
| `factory/upstream-sync/<40 hex>` (the builder's name) | sync-shaped | skip (sync-named) | the rules below |
| other | not sync-shaped | ordinary rules, squash | ordinary rules, squash |

The branch must be exactly `factory/upstream-sync/<40 hex>` for a sync merge. That is also what makes the Kubernetes sandbox
test really run (its branch filter matches `upstream-sync/`; on a `factory/sync-...` branch the job reports a green no-op).

**Conditions for a sync merge** (all must hold; anything unknown retries on the next run):

1. Factory-owned (as for any factory PR), open, not a draft, base `master`; merge state `clean` or `has_hooks`.
2. `argus-gate`, `ci-aggregate` and `sync-scan` are each a `success` from the gate App (`5166579`) at the exact head, newest run
   wins. A flagged scan (`failure`), an unfinished one (`in_progress`), a missing one or one from another app is a person.
3. The gate's mechanical check passed (`mechanical_ok`): a generated-file line, a failed lockfile, migration, journal or
   snapshot check is a person.
4. The resolution diff is within Argus's limits (`within_limits`): a diff too large for Argus is a person.
5. **The hold list applies to the resolution diff, not to clean upstream files.** The paths are those OUR side changed: for each
   merge commit, the diff from git's automatic merge of its parents to the commit (conflict resolutions), and for each fix
   commit, every path it changes. Any of them matching `HOLD_PATH_PATTERNS` is a hold with a comment naming it. Upstream
   changes migrations and `.github/` most days; holding on the full file list would stop the sync daily, so the full list
   is not consulted. More than 500 such paths, or a name outside the plain-character set, is a person (a masked name could
   never match the list).
6. **Mechanical paths do not count toward the hold.** Lockfiles, migrations, the journal and snapshots are exactly the paths
   the gate has already proved equal to what the sync tool derives (see above); counting them would hold every sync that
   settles a migration number. This holds only because condition 3 is required, and a fix commit touching any of them fails
   that check.
7. **Pending the owner's decision (TECH-9828): upstream changes under `.github/` hold the PR.** Clean upstream changes to
   workflows or to the gate itself would otherwise merge unattended. The safe default is to hold such a PR for a person.
   The rule is one constant, `SYNC_HOLD_UPSTREAM_GITHUB_CHANGES` in `factory-merge-eligibility.mjs` (with
   `SYNC_UPSTREAM_HOLD_PATTERNS`); the decision is a reviewed change of that file, which is itself under `.github/`. The inspect
   job computes the fact (any path under `.github/` differs between the chain's base and the head) whatever the constant says.

**What the checks cover.** The Kubernetes sandbox test (`k8s-sandbox-kind.yml`) has an unfiltered `pull_request` trigger, so
`path_filter.py` requires it for every PR and `ci_aggregate.py` requires the latest run at the head to be a success;
`ci-aggregate` therefore covers it (and the rest of `pr.yml`), and it is not required a second time. "The fork feature suite" could
not be identified in this repository (no workflow, document or script by that name); nothing is added for it. If it is a
separate workflow, it is covered by `ci-aggregate` only if it triggers on `pull_request`.

**After a sync merge.** The merge uses `GITHUB_TOKEN`, so GitHub starts no push-triggered workflow for it. The sync restores
the lockfile to ours, and `refresh-lockfile.yml` (push on `master`) is what regenerates it, so after a sync merge a separate
`refresh-lockfile` job (only `actions: write`) dispatches that workflow on `master` with no inputs; `workflow_dispatch`
events created with `GITHUB_TOKEN` do start runs. That workflow opens a lockfile PR that a person still merges. Not run for
the sync merge, and left as a known gap: `docker.yml` and `release.yml` image and canary jobs (they are gated to the upstream
repository and a `push` event, so they do not run on this fork for any merge), and `agent-runtime-images.yml` (needs a
`version` input and publishes to `ghcr.io/paperclipai`; a person dispatches it if a sync changed `docker/agent-runtime/**`
or `tools/agent-shim/**`). No credential or bypass actor was added.

**What code cannot guarantee.** "A squash or rebase merge of a sync PR is not possible" cannot be made true by code here. The
repository's allowed merge methods are repo-wide settings, and a person (or any other workflow, or the repo-admin bypass)
can still squash a sync PR in the UI. The workflow guarantees only its own behaviour. To make squash and rebase impossible
for everyone, a person with admin rights must disable "Allow squash merging" and "Allow rebase merging" repository-wide (then
every other PR must also use merge commits, which is a policy change in its own right), or set "Allowed merge methods" to merge
commits only in the pull request rule of the `master` ruleset (the live ruleset must be read in full and edited as described
under Activation; it is not changed here). This change touches no setting.

**Still a person:** a sync PR with a generated-file line or a failed mechanical check; a flagged or unfinished `sync-scan`; hold-list
paths in the resolution diff; upstream changes under `.github/` (until decided); a resolution diff too large for Argus; a
sync-shaped head on any other branch name; a sync-named branch whose head is not sync-shaped; an unknown commit shape.

## Rollback and boundary

If the machine gate is unavailable or disputed, set `FACTORY_AUTO_MERGE_DISABLED=true` and restore the human-review requirement first, then
investigate the App or CI path. Do not bypass branch protection or approve under another person's
credentials. This policy does not deploy infrastructure, change IAM, alter application behavior,
or claim that a green Argus-store record is a cryptographic attestation of execution.

The implementation must be checked against the live repository and workflow behavior before
publication of an activation receipt. Documentation of the intended contract must not be treated as
proof that every trusted path is implemented or currently enabled.
