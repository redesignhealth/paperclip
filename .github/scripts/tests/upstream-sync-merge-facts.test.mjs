import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { Fixture } from './upstream-sync-fixture.mjs';
import { run } from '../upstream-sync/commands/gate-merge-facts.mjs';
import { parseSyncFacts } from '../factory-sync-facts.mjs';
import { evaluateFactoryPr } from '../factory-merge-eligibility.mjs';

async function facts(cwd, head) {
  let out = '';
  const stdout = new Writable({ write(c, _e, cb) { out += String(c); cb(); } });
  await run(['--head', head], { cwd, stdout });
  return JSON.parse(out);
}
const merge = (fx, ref) => fx.git('merge', '--no-ff', '-q', '-m', 'Merge upstream', ref);
const head = (fx) => fx.git('rev-parse', 'HEAD');

test('merge-facts: clean upstream files (workflow, migration, lockfile) are not our paths; only .github/ sets the upstream flag', async () => {
  const { fx } = Fixture.scenario({
    base: { 'a.txt': 'a\n' },
    upstream: [[{ 'packages/db/src/migrations/0400_x.sql': 'select 1;\n', 'pnpm-lock.yaml': 'lock: 2\n', 'b.txt': 'b\n' }, 'u (#1)']],
  });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, 'upstream');
    const r = await facts(fx.dir, head(fx));
    assert.equal(r.state, 'sync');
    assert.deepEqual(r.resolution_paths, []);
    assert.equal(r.upstream_held_changed, false);
    assert.equal(r.paths_ok, true);
    assert.equal(parseSyncFacts(r, head(fx)).state, 'sync');
  } finally { fx.cleanup(); }
});

test('merge-facts: a clean upstream change under .github/ sets upstream_held_changed and the PR is held', async () => {
  const { fx } = Fixture.scenario({
    base: { 'a.txt': 'a\n' },
    upstream: [[{ '.github/workflows/new.yml': 'name: x\n' }, 'u (#1)']],
  });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, 'upstream');
    const h = head(fx);
    const r = await facts(fx.dir, h);
    assert.deepEqual(r.resolution_paths, []);
    assert.equal(r.upstream_held_changed, true);
    const decision = evaluateFactoryPr({
      pr: { state: 'open', merged: false, draft: false, mergeable: true, mergeable_state: 'clean', user: { login: 'rh-code-factory[bot]', type: 'Bot' },
        head: { ref: `factory/upstream-sync/${'c'.repeat(40)}`, sha: h, repo: { full_name: 'o/r' } }, base: { ref: 'master' } },
      repo: 'o/r', files: [], checkRuns: [], disabled: false, syncEnabled: true, sync: r,
    });
    assert.equal(decision.action, 'hold');
  } finally { fx.cleanup(); }
});

test('merge-facts: conflict resolutions and fix commits are our paths; the rest of upstream is not', async () => {
  const { fx } = Fixture.scenario({
    base: { 'conflict.txt': 'one\n', 'a.txt': 'a\n' },
    fork: [[{ 'conflict.txt': 'fork\n' }, 'fork edit']],
    upstream: [[{ 'conflict.txt': 'upstream\n', 'u-only.txt': 'u\n', 'docker/x': 'd\n' }, 'u (#1)']],
  });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    assert.throws(() => fx.git('merge', '--no-ff', '--no-commit', 'upstream')); // the conflict is the point
    fx.write('conflict.txt', 'resolved\n');
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'Merge upstream');
    fx.commit({ 'server/src/auth/fix.ts': 'export {};\n' }, 'fix: follow-up');
    const r = await facts(fx.dir, head(fx));
    assert.equal(r.state, 'sync');
    assert.deepEqual(r.resolution_paths, ['conflict.txt', 'server/src/auth/fix.ts']);
    assert.equal(r.upstream_held_changed, false);
  } finally { fx.cleanup(); }
});

test('merge-facts: a name outside the plain-character set makes the path list unusable, never masked', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'u (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, 'upstream');
    fx.commit({ '.github/workflows/café;x.yml': 'x\n' }, 'fix: odd name');
    const r = await facts(fx.dir, head(fx));
    assert.equal(r.paths_ok, false);
    assert.deepEqual(r.resolution_paths, []);
  } finally { fx.cleanup(); }
});

test('merge-facts: an ordinary branch with no merge, and a merge of a non-upstream branch, are not sync', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'u (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'plain', 'master');
    fx.commit({ 'c.txt': 'c\n' }, 'plain');
    assert.equal((await facts(fx.dir, head(fx))).state, 'not-sync');
    fx.git('checkout', '-q', '-b', 'side', 'master');
    fx.commit({ 'side.txt': 's\n' }, 'side');
    fx.git('checkout', '-q', 'plain');
    fx.git('merge', '--no-ff', '-q', '-m', 'merge side', 'side');
    const r = await facts(fx.dir, head(fx));
    assert.equal(r.state, 'not-sync');
  } finally { fx.cleanup(); }
});
