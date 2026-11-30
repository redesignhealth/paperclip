// TECH-11383: the gate re-derives or proves every mechanical path (lockfile, migrations, journal, snapshots) of a sync PR.
// Sync PRs here are built by the real `start-conflict` / `merge-clean` code paths, then the gate's `gate-verify` judges them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Writable } from 'node:stream';
import { Fixture } from './upstream-sync-fixture.mjs';
import { startConflict } from '../upstream-sync/commands/start-conflict.mjs';
import { run as mergeClean } from '../upstream-sync/commands/merge-clean.mjs';
import { run as gateVerify } from '../upstream-sync/commands/gate-verify.mjs';
import { run as verifyGenerated } from '../upstream-sync/commands/verify-generated.mjs';
import { verifyMechanical } from '../upstream-sync/lib/mechanicalverify.mjs';

const MIG = 'packages/db/src/migrations';
const NO_NET = { fetch: false, gh: false };
// The real journal has no trailing newline (drizzle writes it that way); mergeJournal's own output has one.
const journal = (...tags) =>
  JSON.stringify({ version: '7', dialect: 'postgresql', entries: tags.map((tag, idx) => ({ idx, version: '7', when: 1000 + idx, tag, breakpoints: true })) }, null, 2);

async function verify(fx, head = fx.git('rev-parse', 'HEAD')) {
  let out = '';
  const stdout = new Writable({ write(c, _e, cb) { out += String(c); cb(); } });
  await gateVerify(['--head', head], { cwd: fx.dir, stdout });
  return JSON.parse(out);
}

/** Fork and upstream each add a migration (same number), each changes the lockfile, both edit server/real.ts. */
function conflictScenario() {
  return Fixture.scenario({
    base: {
      [`${MIG}/0000_init.sql`]: 'create table a();\n',
      [`${MIG}/meta/_journal.json`]: journal('0000_init'),
      [`${MIG}/meta/0000_snapshot.json`]: '{"id":"base"}\n',
      'pnpm-lock.yaml': 'lock base\n',
      'server/real.ts': 'one\ntwo\nthree\n',
    },
    fork: [[{
      [`${MIG}/0001_fork_table.sql`]: 'create table fork();\n',
      [`${MIG}/meta/_journal.json`]: journal('0000_init', '0001_fork_table'),
      [`${MIG}/meta/0001_snapshot.json`]: '{"id":"fork"}\n',
      'pnpm-lock.yaml': 'lock fork\n',
      'server/real.ts': 'one\nFORK TWO\nthree\n',
    }, 'fork: add table']],
    upstream: [[{
      [`${MIG}/0001_up_table.sql`]: 'create table up();\n',
      [`${MIG}/meta/_journal.json`]: journal('0000_init', '0001_up_table'),
      [`${MIG}/meta/0001_snapshot.json`]: '{"id":"up"}\n',
      'pnpm-lock.yaml': 'lock upstream\n',
      'server/real.ts': 'one\nUP TWO\nthree\n',
    }, 'feat: up table (#42)']],
  });
}

/** Run the real start-conflict, resolve the one real conflict, let `tamper` change the tree, commit the merge. */
async function buildSync(tamper = () => {}, scenario = conflictScenario()) {
  const { fx } = scenario;
  const result = await startConflict(fx.dir, { ...NO_NET, commit: false }, undefined);
  assert.equal(result.kind, 'real-conflicts');
  fx.write('server/real.ts', 'one\nBOTH\nthree\n');
  tamper(fx);
  fx.git('add', '-A');
  fx.git('commit', '-q', '-m', 'Merge upstream');
  return fx;
}

test('a sync built by start-conflict (lockfile, renumbered migration, journal, snapshots) passes, and the builder agrees', async () => {
  const fx = await buildSync();
  try {
    const r = await verify(fx);
    assert.equal(r.state, 'sync');
    assert.equal(r.mechanical_ok, true, r.mechanical_reason);
    assert.equal(r.mechanical_reason, undefined);
    assert.equal(r.empty, false);
  } finally {
    fx.cleanup();
  }
});

test('a sync built by merge-clean (restored lockfile, upstream migrations added cleanly, two steps) passes', async () => {
  const { fx } = Fixture.scenario({
    base: { 'a.txt': 'a\n', 'pnpm-lock.yaml': 'lock fork\n', [`${MIG}/0000_init.sql`]: 'x\n', [`${MIG}/meta/_journal.json`]: journal('0000_init'), [`${MIG}/meta/0000_snapshot.json`]: '{"id":"0"}\n' },
    upstream: [
      [{ 'u1.txt': '1\n', 'pnpm-lock.yaml': 'lock upstream\n', [`${MIG}/0001_up.sql`]: 'create table up();\n', [`${MIG}/meta/_journal.json`]: journal('0000_init', '0001_up'), [`${MIG}/meta/0001_snapshot.json`]: '{"id":"1"}\n' }, 'one (#1)'],
      [{ 'u2.txt': '2\n', 'pnpm-lock.yaml': 'lock upstream 2\n' }, 'two (#2)'],
    ],
  });
  try {
    let out = '';
    const stdout = new Writable({ write(c, _e, cb) { out += String(c); cb(); } });
    await mergeClean(['--no-fetch', '--no-push', '--typecheck-cmd', 'true', '--build-cmd', 'true', '--json'], { cwd: fx.dir, stdout });
    const { branch } = JSON.parse(out);
    const head = fx.git('rev-parse', branch);
    assert.equal(fx.git('show', `${branch}:pnpm-lock.yaml`), 'lock fork'); // really restored, so a lockfile line exists
    const r = await verify(fx, head);
    assert.equal(r.state, 'sync');
    assert.equal(r.merges, 2);
    assert.equal(r.mechanical_ok, true, r.mechanical_reason);
    assert.equal(r.empty, false); // the lockfile restore is a mechanical line
  } finally {
    fx.cleanup();
  }
});

const fails = (reason, tamper) => async () => {
  const fx = await buildSync(tamper);
  try {
    const r = await verify(fx);
    assert.equal(r.state, 'sync');
    assert.equal(r.mechanical_ok, false);
    assert.equal(r.mechanical_reason, reason);
  } finally {
    fx.cleanup();
  }
};

test('a changed lockfile blob fails', fails('LOCKFILE_CHANGED', (fx) => fx.write('pnpm-lock.yaml', 'lock evil\n')));
test('upstream\'s lockfile taken instead of the fork\'s fails', fails('LOCKFILE_CHANGED', (fx) => fx.write('pnpm-lock.yaml', 'lock upstream\n')));
test('a nested lockfile added by the merge fails', fails('LOCKFILE_CHANGED', (fx) => fx.write('sub/package-lock.json', '{}\n')));
test('a migration blob that matches neither parent fails', fails('MIGRATION_MISMATCH', (fx) => fx.write(`${MIG}/0002_up_table.sql`, 'drop table users;\n')));
test('a migration that is not where the renumbering puts it fails', fails('MIGRATION_MISMATCH', (fx) => {
  fx.git('mv', `${MIG}/0002_up_table.sql`, `${MIG}/0009_up_table.sql`);
}));
test('an extra hand-written migration fails', fails('MIGRATION_MISMATCH', (fx) => fx.write(`${MIG}/0003_mine.sql`, 'create table mine();\n')));
test('one of our migrations altered fails', fails('MIGRATION_MISMATCH', (fx) => fx.write(`${MIG}/0001_fork_table.sql`, 'create table fork(evil int);\n')));
test('one of our migrations removed fails', fails('MIGRATION_MISMATCH', (fx) => fx.git('rm', '-q', '-f', `${MIG}/0001_fork_table.sql`)));
test('upstream\'s migration dropped fails', fails('MIGRATION_MISMATCH', (fx) => fx.git('rm', '-q', '-f', `${MIG}/0002_up_table.sql`)));
test('a hand-edited journal fails', fails('JOURNAL_MISMATCH', (fx) => fx.write(`${MIG}/meta/_journal.json`, journal('0000_init', '0001_fork_table', '0002_up_table', '0003_extra'))));
test('a journal with the fork\'s entries only fails', fails('JOURNAL_MISMATCH', (fx) => fx.write(`${MIG}/meta/_journal.json`, journal('0000_init', '0001_fork_table'))));
test('a hand-edited snapshot fails', fails('SNAPSHOT_MISMATCH', (fx) => fx.write(`${MIG}/meta/0002_snapshot.json`, '{"id":"evil"}\n')));
test('a hand-edited fork snapshot fails', fails('SNAPSHOT_MISMATCH', (fx) => fx.write(`${MIG}/meta/0001_snapshot.json`, '{"id":"evil"}\n')));
test('upstream\'s carried snapshot missing fails', fails('SNAPSHOT_MISMATCH', (fx) => fx.git('rm', '-q', '-f', `${MIG}/meta/0002_snapshot.json`)));

test('a fix commit touching a lockfile, migration, journal or snapshot fails; any other fix passes', async () => {
  const touches = [
    { 'pnpm-lock.yaml': 'hand lock\n' },
    { [`${MIG}/0009_hand.sql`]: 'x\n' },
    { [`${MIG}/meta/_journal.json`]: '{}\n' },
    { [`${MIG}/meta/0009_snapshot.json`]: '{}\n' },
  ];
  for (const files of touches) {
    const fx = await buildSync();
    try {
      fx.commit(files, 'fix: by hand');
      const r = await verify(fx);
      assert.equal(r.mechanical_ok, false, Object.keys(files)[0]);
      assert.equal(r.mechanical_reason, 'FIX_TOUCHES_MECHANICAL');
    } finally {
      fx.cleanup();
    }
  }
  const fx = await buildSync();
  try {
    fx.commit({ 'server/fix.ts': 'export const fix = 1;\n' }, 'fix: follow-up');
    assert.equal((await verify(fx)).mechanical_ok, true);
  } finally {
    fx.cleanup();
  }
});

test('a tampered merge anywhere in a chain fails the whole head', async () => {
  const { fx } = Fixture.scenario({
    base: { 'a.txt': 'a\n', 'pnpm-lock.yaml': 'lock fork\n' },
    upstream: [[{ 'u1.txt': '1\n', 'pnpm-lock.yaml': 'lock up 1\n' }, 'one (#1)'], [{ 'u2.txt': '2\n' }, 'two (#2)']],
  });
  try {
    const [u1, u2] = fx.git('rev-list', '--reverse', 'upstream', '^master').split('\n');
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    fx.git('merge', '--no-commit', '--no-ff', u1);
    fx.write('pnpm-lock.yaml', 'lock evil\n');
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'Merge upstream 1');
    fx.git('merge', '--no-ff', '-q', '-m', 'Merge upstream 2', u2);
    const r = await verify(fx);
    assert.equal(r.mechanical_ok, false);
    assert.equal(r.mechanical_reason, 'LOCKFILE_CHANGED');
  } finally {
    fx.cleanup();
  }
});

test('a clean merge that leaves upstream\'s lockfile change in place fails, with or without a mechanical line', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n', 'pnpm-lock.yaml': 'lock fork\n' }, upstream: [[{ 'pnpm-lock.yaml': 'lock up\n' }, 'bump (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    fx.git('merge', '--no-ff', '-q', '-m', 'Merge upstream', 'upstream');
    const r = await verify(fx);
    assert.equal(r.empty, true); // no mechanical line: the document alone would pass as empty
    assert.equal(r.mechanical_ok, false);
    assert.equal(r.mechanical_reason, 'LOCKFILE_CHANGED');
  } finally {
    fx.cleanup();
  }
});

test('a generated file settled in a merge is not accepted by the gate', async () => {
  const gen = 'packages/shared/src/app-definitions.generated.ts';
  const { fx } = Fixture.scenario({
    base: { [gen]: 'base\n', 'a.txt': 'a\n' },
    fork: [[{ [gen]: 'fork\n' }, 'fork']],
    upstream: [[{ [gen]: 'up\n' }, 'up (#1)']],
  });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    try { fx.git('merge', '--no-commit', '--no-ff', 'upstream'); } catch { /* conflict */ }
    fx.write(gen, 'regenerated\n');
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'Merge upstream');
    const r = await verify(fx);
    assert.equal(r.state, 'sync');
    assert.equal(r.mechanical_ok, false);
    assert.equal(r.mechanical_reason, 'GENERATED_NOT_VERIFIED');
  } finally {
    fx.cleanup();
  }
});

test('a clean merge of an upstream migration (journal merged by git, real journal bytes) needs no re-derivation', async () => {
  const { fx } = Fixture.scenario({
    base: { [`${MIG}/0000_init.sql`]: 'x\n', [`${MIG}/meta/_journal.json`]: journal('0000_init') },
    upstream: [[{ [`${MIG}/0001_up.sql`]: 'y\n', [`${MIG}/meta/_journal.json`]: journal('0000_init', '0001_up') }, 'up (#1)']],
  });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    fx.git('merge', '--no-ff', '-q', '-m', 'Merge upstream', 'upstream');
    const r = await verify(fx);
    assert.equal(r.mechanical_ok, true);
    assert.equal(r.empty, true);
  } finally {
    fx.cleanup();
  }
});

test('ordinary PRs are not sync PRs and carry no mechanical verdict', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'feature', 'master');
    fx.commit({ 'pnpm-lock.yaml': 'x\n' }, 'feature');
    const r = await verify(fx);
    assert.equal(r.state, 'not-sync');
    assert.equal(r.mechanical_ok, undefined);
  } finally {
    fx.cleanup();
  }
});

test('an unknown mechanical rule fails closed', () => {
  const verdict = verifyMechanical('/nonexistent', [{ sha: 'a'.repeat(40), parents: ['b'.repeat(40), 'c'.repeat(40)], mechanical: [{ path: 'x', rule: 'brand-new-rule', status: 'M', blob: 'd', mode: '100644' }] }]);
  assert.deepEqual(verdict, { ok: false, reason: 'UNKNOWN_RULE' });
});

test('a git failure while verifying throws instead of passing', () => {
  assert.throws(() => verifyMechanical('/nonexistent', [{ sha: 'a'.repeat(40), parents: ['b'.repeat(40), 'c'.repeat(40)], mechanical: [] }]));
});

test('verify-generated: nothing to do for a head without a merge, a stale generated file fails, a fresh one passes', async () => {
  const gen = 'scripts/ingest-app-definitions.mjs';
  const out = 'packages/shared/src/app-definitions.generated.ts';
  const generator = "import { writeFileSync } from 'node:fs';\nwriteFileSync('packages/shared/src/app-definitions.generated.ts', 'fresh\\n');\n";
  const { fx } = Fixture.scenario({
    base: { [gen]: generator, [out]: 'fresh\n', 'packages/shared/src/app-definitions/a.json': '{}\n' },
    upstream: [[{ 'packages/shared/src/app-definitions/b.json': '{}\n', [out]: 'fresh\n' }, 'add app (#1)']],
  });
  const runIt = async () => {
    let text = '';
    const stdout = new Writable({ write(c, _e, cb) { text += String(c); cb(); } });
    const code = await verifyGenerated([], { cwd: fx.dir, stdout });
    return { code, text };
  };
  try {
    fx.git('checkout', '-q', '-b', 'feature', 'master');
    fx.commit({ 'x.txt': 'x\n' }, 'feature');
    assert.match((await runIt()).text, /not a sync-shaped head/);
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    fx.git('merge', '--no-ff', '-q', '-m', 'Merge upstream', 'upstream');
    assert.equal((await runIt()).code, 0); // up to date: the generator reproduces the committed file
    fx.commit({ [out]: 'hand edited\n' }, 'fix: by hand');
    const stale = await runIt();
    assert.equal(stale.code, 1);
    assert.match(stale.text, /stale generated file packages\/shared\/src\/app-definitions\.generated\.ts/);
    assert.equal(fx.read(out), 'hand edited\n'); // the check leaves the tree as it found it
  } finally {
    fx.cleanup();
  }
});

// Clean merges that bring in upstream migrations (merge-clean never calls settleMigrations).
const cleanChain = async (scenario) => {
  const { fx } = scenario;
  let out = '';
  const stdout = new Writable({ write(c, _e, cb) { out += String(c); cb(); } });
  await mergeClean(['--no-fetch', '--no-push', '--typecheck-cmd', 'true', '--build-cmd', 'true', '--json'], { cwd: fx.dir, stdout });
  return { fx, result: JSON.parse(out) };
};
const baseMig = { [`${MIG}/0000_init.sql`]: 'x\n', [`${MIG}/meta/_journal.json`]: journal('0000_init'), [`${MIG}/meta/0000_snapshot.json`]: '{"id":"0"}\n' };

test('merge-clean: upstream adds a migration, snapshot and journal entry, no fork migration since base: passes and stays empty', async () => {
  const { fx, result } = await cleanChain(Fixture.scenario({
    base: baseMig,
    fork: [[{ 'f.txt': 'f\n' }, 'fork work']],
    upstream: [[{ [`${MIG}/0001_up.sql`]: 'y\n', [`${MIG}/meta/_journal.json`]: journal('0000_init', '0001_up'), [`${MIG}/meta/0001_snapshot.json`]: '{"id":"1"}\n' }, 'up (#1)']],
  }));
  try {
    assert.equal(result.kind, 'merged');
    const r = await verify(fx, fx.git('rev-parse', result.branch));
    assert.equal(r.state, 'sync');
    assert.equal(r.mechanical_ok, true, r.mechanical_reason);
    assert.equal(r.empty, true);
  } finally {
    fx.cleanup();
  }
});

test('merge-clean: both sides add a migration, so the journals conflict and the step is not merged cleanly (it routes to start-conflict)', async () => {
  const { fx, result } = await cleanChain(Fixture.scenario({
    base: baseMig,
    fork: [[{ [`${MIG}/0001_fork.sql`]: 'f\n', [`${MIG}/meta/_journal.json`]: journal('0000_init', '0001_fork') }, 'fork migration']],
    upstream: [[{ [`${MIG}/0001_up.sql`]: 'u\n', [`${MIG}/meta/_journal.json`]: journal('0000_init', '0001_up') }, 'up migration (#1)']],
  }));
  try {
    assert.deepEqual(result.merged, []); // nothing merged: the conflict stops the stretch
    assert.equal(result.kind, 'conflict');
  } finally {
    fx.cleanup();
  }
});

test('a clean merge whose upstream migration keeps a name the renumbering would change is refused, not loosened', async () => {
  // Only possible when the fork's own migration has no journal entry, so git sees no conflict at all.
  const { fx } = Fixture.scenario({
    base: baseMig,
    fork: [[{ [`${MIG}/0001_fork.sql`]: 'f\n' }, 'fork migration without a journal entry']],
    upstream: [[{ [`${MIG}/0001_up.sql`]: 'u\n', [`${MIG}/meta/_journal.json`]: journal('0000_init', '0001_up') }, 'up migration (#1)']],
  });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    fx.git('merge', '--no-ff', '-q', '-m', 'Merge upstream', 'upstream'); // merges clean
    const r = await verify(fx);
    assert.equal(r.mechanical_ok, false);
    assert.equal(r.mechanical_reason, 'MIGRATION_MISMATCH');
  } finally {
    fx.cleanup();
  }
});
