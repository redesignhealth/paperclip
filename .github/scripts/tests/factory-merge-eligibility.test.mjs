import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  evaluateFactoryPr,
  gateChecksGreen,
  holdPaths,
  isFactoryOwned,
  SYNC_HOLD_UPSTREAM_GITHUB_CHANGES,
  SYNC_REQUIRED_CHECKS,
} from '../factory-merge-eligibility.mjs';

const REPO = 'redesignhealth/paperclip';
const SHA = 'a'.repeat(40);

const pr = (over = {}) => ({
  state: 'open',
  merged: false,
  draft: false,
  mergeable: true,
  mergeable_state: 'clean',
  user: { login: 'rh-code-factory[bot]', type: 'Bot' },
  head: { ref: 'factory/DAN-1', sha: SHA, repo: { full_name: REPO } },
  base: { ref: 'master' },
  ...over,
});
const check = (name, over = {}) => ({
  id: 1, name, status: 'completed', conclusion: 'success', app: { id: 5166579 }, ...over,
});
const green = () => [check('argus-gate', { id: 1 }), check('ci-aggregate', { id: 2 })];
const notSync = (head = SHA) => ({ state: 'not-sync', head, reason: 'NO_MERGE_COMMIT' });
const base = (over = {}) => ({
  pr: pr(), repo: REPO, files: ['packages/shared/src/x.ts'], checkRuns: green(), disabled: false, ...over,
});

test('a clean factory PR with both gate checks green is merged', () => {
  assert.equal(evaluateFactoryPr(base()).action, 'merge');
});

test("a person's PR is never touched", () => {
  const r = evaluateFactoryPr(base({ pr: pr({ user: { login: 'purpleCowOnWheels', type: 'User' }, head: { ref: 'fix/x', sha: SHA, repo: { full_name: REPO } } }) }));
  assert.equal(r.action, 'skip');
});

test("a person's PR on a factory/ branch is never touched", () => {
  const r = evaluateFactoryPr(base({ pr: pr({ user: { login: 'purpleCowOnWheels', type: 'User' } }) }));
  assert.equal(r.action, 'skip');
  assert.match(r.reason, /not a factory-owned/);
});

test('the factory bot on a non-factory branch is never touched', () => {
  const r = evaluateFactoryPr(base({ pr: pr({ head: { ref: 'bump/pin', sha: SHA, repo: { full_name: REPO } } }) }));
  assert.equal(r.action, 'skip');
});

test('a bot-named user that is not type Bot is not owned', () => {
  assert.equal(isFactoryOwned(pr({ user: { login: 'rh-code-factory[bot]', type: 'User' } }), REPO), false);
});

test('a factory PR from another repository or a non-master base is not owned', () => {
  assert.equal(isFactoryOwned(pr({ head: { ref: 'factory/x', sha: SHA, repo: { full_name: 'evil/paperclip' } } }), REPO), false);
  assert.equal(isFactoryOwned(pr({ base: { ref: 'release' } }), REPO), false);
});

test('argus-gate published by another app (forged check) does not count', () => {
  const runs = [check('argus-gate', { app: { id: 15368 } }), check('ci-aggregate')];
  assert.equal(gateChecksGreen(runs), false);
  assert.equal(evaluateFactoryPr(base({ checkRuns: runs })).action, 'skip');
});

test('a missing, pending or failed gate check blocks the merge', () => {
  assert.equal(evaluateFactoryPr(base({ checkRuns: [check('ci-aggregate')] })).action, 'skip');
  assert.equal(evaluateFactoryPr(base({ checkRuns: [check('argus-gate', { status: 'in_progress', conclusion: null }), check('ci-aggregate')] })).action, 'skip');
  assert.equal(evaluateFactoryPr(base({ checkRuns: [check('argus-gate', { conclusion: 'failure' }), check('ci-aggregate')] })).action, 'skip');
});

test('a newer revoking gate run beats an older success', () => {
  const runs = [check('argus-gate', { id: 5 }), check('argus-gate', { id: 9, conclusion: 'failure' }), check('ci-aggregate')];
  assert.equal(gateChecksGreen(runs), false);
});

test('hold-list paths are held for a person', () => {
  for (const f of ['.github/workflows/x.yml', 'packages/db/src/migrations/0400_x.sql', 'server/src/auth/x.ts', 'server/src/secrets/x.ts', 'docker/x', 'Dockerfile', 'pnpm-lock.yaml', 'packages/plugins/x/pnpm-lock.yaml', 'docker/.env.example', 'CODEOWNERS', 'docs/CODEOWNERS', 'FORK_OWNED.md', 'docs/merge-policy.md', 'server/src/services/authorization.ts', 'ui/src/lib/authorizationUrl.ts', 'server/src/secretary-x.ts', 'package-lock.json', 'docker/x/package-lock.json', 'Cargo.lock', '.env', '.envrc', 'pnpm-workspace.yaml', 'packages/paperclip-runner/protocol/schemas/a.json', 'packages/paperclip-runner/protocol/provider-schemas/a.json', 'patches/x.patch', 'tools/upstream-sync/x.mjs']) {
    const r = evaluateFactoryPr(base({ files: ['ui/src/a.ts', f] }));
    assert.equal(r.action, 'hold', f);
    assert.deepEqual(r.paths, [f]);
  }
  assert.deepEqual(holdPaths(['ui/src/a.ts', 'packages/shared/src/b.ts']), []);
});

test('an upstream-sync branch is skipped (needs a merge commit)', () => {
  for (const ref of ['factory/sync-123', 'factory/upstream-sync/x']) {
    const r = evaluateFactoryPr(base({ pr: pr({ head: { ref, sha: SHA, repo: { full_name: REPO } } }) }));
    assert.equal(r.action, 'skip', ref);
  }
});

test('draft, closed and merged PRs are skipped', () => {
  assert.equal(evaluateFactoryPr(base({ pr: pr({ draft: true }) })).action, 'skip');
  assert.equal(evaluateFactoryPr(base({ pr: pr({ state: 'closed' }) })).action, 'skip');
  assert.equal(evaluateFactoryPr(base({ pr: pr({ merged: true }) })).action, 'skip');
});

test('merge state unknown retries; conflicts, behind and blocked skip', () => {
  assert.equal(evaluateFactoryPr(base({ pr: pr({ mergeable: null, mergeable_state: 'unknown' }) })).action, 'retry');
  assert.equal(evaluateFactoryPr(base({ pr: pr({ mergeable: false, mergeable_state: 'dirty' }) })).action, 'skip');
  assert.equal(evaluateFactoryPr(base({ pr: pr({ mergeable_state: 'behind' }) })).action, 'skip');
  assert.equal(evaluateFactoryPr(base({ pr: pr({ mergeable_state: 'blocked' }) })).action, 'skip');
  assert.equal(evaluateFactoryPr(base({ pr: pr({ mergeable_state: 'unstable' }) })).action, 'skip');
  assert.equal(evaluateFactoryPr(base({ pr: pr({ mergeable_state: 'has_hooks' }) })).action, 'merge');
});

test('a rename away from a held path is held through previous_filename', () => {
  // the workflow passes both names of a rename
  assert.equal(evaluateFactoryPr(base({ files: ['ui/new.ts', '.github/workflows/old.yml'] })).action, 'hold');
});

test('a PR with no user is not owned', () => {
  assert.equal(isFactoryOwned(pr({ user: null }), REPO), false);
});

test('the off switch stops everything', () => {
  assert.equal(evaluateFactoryPr(base({ disabled: true })).action, 'skip');
});

// ---------------------------------------------------------------------------------------------------------------
// TECH-9833: upstream-sync PRs, merge commits only, behind FACTORY_SYNC_AUTO_MERGE_ENABLED.
const SYNC_REF = `factory/upstream-sync/${'b'.repeat(40)}`;
const syncPr = (over = {}) => pr({ head: { ref: SYNC_REF, sha: SHA, repo: { full_name: REPO } }, ...over });
const syncFacts = (over = {}) => ({
  state: 'sync', head: SHA, mechanical_ok: true, within_limits: true, paths_ok: true,
  resolution_paths: ['packages/shared/src/x.ts'], upstream_held_changed: false, ...over,
});
const syncGreen = () => [...green(), check('sync-scan', { id: 3 })];
const syncBase = (over = {}) => ({
  pr: syncPr(), repo: REPO, files: [], checkRuns: syncGreen(), disabled: false, syncEnabled: true, sync: syncFacts(), ...over,
});

test('sync: enable switch unset -> a sync PR is skipped exactly as before, whatever the facts say', () => {
  for (const sync of [syncFacts(), notSync(), undefined]) {
    const r = evaluateFactoryPr(syncBase({ syncEnabled: undefined, sync }));
    assert.equal(r.action, 'skip');
    assert.equal(r.reason, 'upstream-sync PR: needs a merge commit, a person merges');
  }
  assert.equal(evaluateFactoryPr(syncBase({ syncEnabled: false })).action, 'skip');
  assert.equal(evaluateFactoryPr(syncBase({ syncEnabled: 'true' })).action, 'skip'); // only boolean true counts here
});

test('sync: enabled and every condition holds -> a MERGE COMMIT merge', () => {
  const r = evaluateFactoryPr(syncBase());
  assert.equal(r.action, 'merge');
  assert.equal(r.mergeMethod, 'merge');
});

test('sync: switch off and NO facts -> an ordinary factory PR squashes exactly as on master (sync is never consulted)', () => {
  for (const extra of [{}, { syncEnabled: false }, { syncEnabled: undefined, sync: undefined }, { sync: 'garbage' }, { sync: syncFacts() }]) {
    const r = evaluateFactoryPr(base(extra));
    assert.equal(r.action, 'merge', JSON.stringify(extra));
    assert.equal(r.mergeMethod, 'squash');
    assert.equal(r.reason, 'all conditions hold');
  }
});

test('sync: switch on and NO facts -> retry; with known not-sync facts an ordinary PR squashes', () => {
  assert.equal(evaluateFactoryPr(base({ syncEnabled: true })).action, 'retry');
  const r = evaluateFactoryPr(base({ syncEnabled: true, sync: notSync() }));
  assert.equal(r.action, 'merge');
  assert.equal(r.mergeMethod, 'squash');
});

test('sync: an ordinary hold carries no sync marker (so its comment marker is unchanged); a sync hold does', () => {
  const ordinary = evaluateFactoryPr(base({ files: ['.github/x.yml'] }));
  assert.equal(ordinary.action, 'hold');
  assert.equal(ordinary.sync, undefined);
  const syncHold = evaluateFactoryPr(syncBase({ sync: syncFacts({ upstream_held_changed: true }) }));
  assert.equal(syncHold.sync, true);
});

test('sync: global off switch wins over the enable switch', () => {
  assert.equal(evaluateFactoryPr(syncBase({ disabled: true })).action, 'skip');
  assert.match(evaluateFactoryPr(syncBase({ disabled: true })).reason, /off switch/);
});

test('sync: with the switch ON a sync-shaped head is never squashed, on any branch', () => {
  // (With the switch off the shape is not inspected at all, so this protection exists only with it on.)
  const branches = [SYNC_REF, 'factory/DAN-1', 'factory/sync-123', 'factory/upstream-sync/x', 'factory/upstream-sync/' + 'B'.repeat(40)];
  for (const ref of branches) {
    const r = evaluateFactoryPr(syncBase({ pr: syncPr({ head: { ref, sha: SHA, repo: { full_name: REPO } } }) }));
    assert.notEqual(r.mergeMethod, 'squash', ref);
    if (ref !== SYNC_REF) assert.equal(r.action, 'skip', ref);
  }
});

test('sync: a non-sync head never gets a merge commit (switch on or off), on a sync-named branch or any other', () => {
  for (const syncEnabled of [false, true]) {
    for (const ref of [SYNC_REF, 'factory/sync-123', 'factory/upstream-sync/x', 'factory/DAN-1']) {
      const r = evaluateFactoryPr(syncBase({ pr: syncPr({ head: { ref, sha: SHA, repo: { full_name: REPO } } }), sync: notSync(), syncEnabled }));
      assert.notEqual(r.mergeMethod, 'merge', ref);
      if (ref.startsWith('factory/DAN')) assert.equal(r.mergeMethod, 'squash');
      else {
        assert.equal(r.action, 'skip', ref);
        if (syncEnabled) assert.match(r.reason, /not sync-shaped/);
      }
    }
  }
});

test('sync: a held path in the resolution diff -> hold, naming it', () => {
  for (const f of ['.github/workflows/x.yml', 'server/src/auth/x.ts', 'Dockerfile', 'docker/x', 'packages/db/src/migrations/0400_x.sql', 'pnpm-lock.yaml']) {
    const r = evaluateFactoryPr(syncBase({ sync: syncFacts({ resolution_paths: ['ui/a.ts', f] }) }));
    assert.equal(r.action, 'hold', f);
    assert.deepEqual(r.paths, [f]);
  }
});

test('sync: clean upstream changes are not a hold (the full file list is not consulted)', () => {
  // Upstream's migration and lockfile changes are not in the resolution diff; the PR's file list may contain anything.
  const r = evaluateFactoryPr(syncBase({
    files: ['packages/db/src/migrations/0400_x.sql', 'pnpm-lock.yaml', 'Dockerfile', 'server/src/auth/x.ts'],
    sync: syncFacts({ resolution_paths: [] }),
  }));
  assert.equal(r.action, 'merge');
});

test('sync: upstream changes under .github/ hold the PR under the pending-decision rule', () => {
  assert.equal(SYNC_HOLD_UPSTREAM_GITHUB_CHANGES, true); // flipping this is the owner's decision (TECH-9828), a reviewed change
  const r = evaluateFactoryPr(syncBase({ sync: syncFacts({ upstream_held_changed: true }) }));
  assert.equal(r.action, 'hold');
  assert.match(r.reason, /\.github\//);
  assert.match(r.reason, /pending owner decision/);
  assert.deepEqual(r.paths, []);
});

test('sync: failed mechanical verification, an oversize diff or an unusable path list -> a person', () => {
  for (const over of [{ mechanical_ok: false }, { within_limits: false }, { paths_ok: false, resolution_paths: [] }]) {
    const r = evaluateFactoryPr(syncBase({ sync: syncFacts(over) }));
    assert.equal(r.action, 'skip', JSON.stringify(over));
    assert.notEqual(r.action, 'merge');
  }
});

test('sync: the sync-scan check must be a success from the gate App at the head', () => {
  assert.deepEqual(SYNC_REQUIRED_CHECKS, ['argus-gate', 'ci-aggregate', 'sync-scan']);
  const cases = {
    missing: green(),
    flagged: [...green(), check('sync-scan', { id: 3, conclusion: 'failure' })],
    'in progress': [...green(), check('sync-scan', { id: 3, status: 'in_progress', conclusion: null })],
    'other app': [...green(), check('sync-scan', { id: 3, app: { id: 15368 } })],
    'newer flagged': [...green(), check('sync-scan', { id: 3 }), check('sync-scan', { id: 8, conclusion: 'failure' })],
    'argus pending': [check('argus-gate', { status: 'in_progress', conclusion: null }), check('ci-aggregate'), check('sync-scan')],
  };
  for (const [name, checkRuns] of Object.entries(cases)) {
    assert.equal(evaluateFactoryPr(syncBase({ checkRuns })).action, 'skip', name);
  }
  // sync-scan is not required of an ordinary factory PR
  assert.equal(evaluateFactoryPr(base()).action, 'merge');
});

test('sync: merge state gates a sync merge like any other', () => {
  assert.equal(evaluateFactoryPr(syncBase({ pr: syncPr({ mergeable: null, mergeable_state: 'unknown' }) })).action, 'retry');
  for (const mergeable_state of ['behind', 'blocked', 'unstable', 'dirty']) {
    assert.equal(evaluateFactoryPr(syncBase({ pr: syncPr({ mergeable_state }) })).action, 'skip', mergeable_state);
  }
});

test('sync: only the exact builder branch may merge-commit; other sync-shaped branch names are left to a person', () => {
  for (const ref of ['factory/upstream-sync/abc', 'factory/upstream-sync/' + 'b'.repeat(39), 'factory/upstream-sync/' + 'b'.repeat(40) + '/x', 'factory/sync-1', 'factory/DAN-1']) {
    const r = evaluateFactoryPr(syncBase({ pr: syncPr({ head: { ref, sha: SHA, repo: { full_name: REPO } } }) }));
    assert.equal(r.action, 'skip', ref);
  }
});

test('sync: a person-authored or foreign PR on the sync branch name is never touched', () => {
  assert.equal(evaluateFactoryPr(syncBase({ pr: syncPr({ user: { login: 'purpleCowOnWheels', type: 'User' } }) })).action, 'skip');
  assert.equal(evaluateFactoryPr(syncBase({ pr: syncPr({ head: { ref: SYNC_REF, sha: SHA, repo: { full_name: 'evil/paperclip' } } }) })).action, 'skip');
  assert.equal(evaluateFactoryPr(syncBase({ pr: syncPr({ draft: true }) })).action, 'skip');
});
