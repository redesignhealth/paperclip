#!/usr/bin/env bash
# Fetch the git OBJECTS the sync-shape check needs into a fresh bare scratch repository (TECH-9828). Never checks
# anything out, never runs anything from the PR. Run by the unprivileged `verify-sync` job from the default branch.
#
# Inputs (env): SCRATCH (path, must not exist), PR_NUMBER, EXPECTED_HEAD_SHA, GITHUB_TOKEN (contents: read, sent
# only to the origin URL). SYNC_ORIGIN_URL overrides the origin for tests; the workflow never sets it.
# Result: refs/remotes/origin/master and refs/remotes/pr/head in $SCRATCH, or a non-zero exit. When the PR head has no
# merge commit among its own first-parent commits (those not on fork master) it cannot be a sync PR, so only a shallow slice is fetched
# and the script reports it on stdout as NO_MERGE_COMMIT (exit 0); the expensive full fetch is for merge-shaped PRs.
set -euo pipefail

MAX=201
ORIGIN="${SYNC_ORIGIN_URL:-https://github.com/redesignhealth/paperclip.git}"
[[ "$PR_NUMBER" =~ ^[1-9][0-9]{0,8}$ ]] || { echo "bad PR number" >&2; exit 1; }
[[ "$EXPECTED_HEAD_SHA" =~ ^[0-9a-f]{40}$ ]] || { echo "bad head sha" >&2; exit 1; }
[ ! -e "$SCRATCH" ] || { echo "scratch exists" >&2; exit 1; }

# No templates: no hooks, no info/exclude. The scratch config is empty; system and global config are ignored, and the
# credential header travels in the environment (masked), scoped to the origin URL, not in argv or any file.
git init --quiet --bare --template= "$SCRATCH"
export GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_TERMINAL_PROMPT=0
export GIT_CONFIG_COUNT=3
export GIT_CONFIG_KEY_0=core.hooksPath GIT_CONFIG_VALUE_0=/dev/null
export GIT_CONFIG_KEY_1=gc.auto GIT_CONFIG_VALUE_1=0
if [ -n "${GITHUB_TOKEN:-}" ]; then
  AUTH="$(printf 'x-access-token:%s' "$GITHUB_TOKEN" | base64 | tr -d '\n')"
  echo "::add-mask::$AUTH"
  export GIT_CONFIG_KEY_2="http.${ORIGIN}.extraheader" GIT_CONFIG_VALUE_2="AUTHORIZATION: basic ${AUTH}"
else
  export GIT_CONFIG_KEY_2=core.abbrev GIT_CONFIG_VALUE_2=40
fi
g() { git -C "$SCRATCH" "$@"; }
PR_REF="refs/remotes/pr/head"

# Master is fetched shallow alongside the head so the scan below can stop at fork master: only the PR's own
# first-parent commits are looked at. Without that the scan runs into master's history, which almost always holds a
# merge, and every ordinary PR would pay for the full fetch. If the PR's base is older than the shallow slice the
# exclusion does not cut, a merge is found, and the full fetch below decides: slower, never wrong.
g fetch --quiet --no-tags --no-recurse-submodules --depth="$MAX" "$ORIGIN" "+refs/pull/${PR_NUMBER}/head:${PR_REF}" "+refs/heads/master:refs/remotes/origin/master"
[ "$(g rev-parse --verify "${PR_REF}^{commit}")" = "$EXPECTED_HEAD_SHA" ] || { echo "PR head is not the classified head" >&2; exit 1; }

if [ -z "$(g rev-list --first-parent --merges -n 1 "$PR_REF" --not refs/remotes/origin/master)" ]; then
  echo "NO_MERGE_COMMIT"
  exit 0
fi

UNSHALLOW=""
[ ! -e "$SCRATCH/shallow" ] || UNSHALLOW="--unshallow" # a short history is already complete, and git refuses --unshallow then
g fetch --quiet --no-tags --no-recurse-submodules $UNSHALLOW "$ORIGIN" "+refs/pull/${PR_NUMBER}/head:${PR_REF}" "+refs/heads/master:refs/remotes/origin/master"
[ "$(g rev-parse --verify "${PR_REF}^{commit}")" = "$EXPECTED_HEAD_SHA" ] || { echo "PR head moved during fetch" >&2; exit 1; }
[ ! -e "$SCRATCH/shallow" ] || { echo "scratch is still shallow" >&2; exit 1; }
echo "FETCHED"
