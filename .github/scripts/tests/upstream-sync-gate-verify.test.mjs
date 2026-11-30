import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { Fixture } from './upstream-sync-fixture.mjs';
import { computeResolutionDiff } from '../upstream-sync/commands/resolution-diff.mjs';
import { run } from '../upstream-sync/commands/gate-verify.mjs';

async function verify(cwd, head) {
  let out = '';
  const stdout = new Writable({ write(c, _e, cb) { out += String(c); cb(); } });
  await run(['--head', head], { cwd, stdout });
  return JSON.parse(out);
}

const merge = (fx, ref, msg = 'Merge upstream') => fx.git('merge', '--no-ff', '-q', '-m', msg, ref);
const head = (fx) => fx.git('rev-parse', 'HEAD');

test('a clean merge with no fix commits is a sync PR with an empty resolution diff', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, 'upstream');
    const r = await verify(fx.dir, head(fx));
    assert.equal(r.state, 'sync');
    assert.equal(r.empty, true);
    assert.equal(r.merges, 1);
    assert.equal(r.digest, computeResolutionDiff(fx.dir, {}).digest);
  } finally {
    fx.cleanup();
  }
});

test('a fix commit after a clean merge is not empty, and the digest equals the builder digest', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, 'upstream');
    fx.commit({ 'fix.ts': 'export const x = 1;\n' }, 'fix: follow-up');
    const r = await verify(fx.dir, head(fx));
    assert.equal(r.state, 'sync');
    assert.equal(r.empty, false);
    assert.equal(r.fix_commits, 1);
    assert.equal(r.digest, computeResolutionDiff(fx.dir, {}).digest);
  } finally {
    fx.cleanup();
  }
});

test('a hand edit inside the merge commit makes the diff non-empty', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    fx.git('merge', '--no-ff', '--no-commit', 'upstream');
    fx.write('evil.ts', 'x\n');
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'Merge upstream');
    const r = await verify(fx.dir, head(fx));
    assert.equal(r.state, 'sync');
    assert.equal(r.empty, false);
  } finally {
    fx.cleanup();
  }
});

test('a chain of merges (one per upstream commit, as merge-clean builds it) is a sync PR', async () => {
  const { fx, upstreamShas } = Fixture.scenario({
    base: { 'a.txt': 'a\n' },
    upstream: [[{ 'u1.txt': '1\n' }, 'one (#1)'], [{ 'u2.txt': '2\n' }, 'two (#2)']],
  });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, upstreamShas[0]);
    merge(fx, upstreamShas[1]);
    const r = await verify(fx.dir, head(fx));
    assert.equal(r.state, 'sync');
    assert.equal(r.merges, 2);
    assert.equal(r.empty, true);
    assert.equal(r.digest, computeResolutionDiff(fx.dir, {}).digest);
  } finally {
    fx.cleanup();
  }
});

test('a second parent that is not on upstream master is not a sync PR', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'side', 'master');
    fx.commit({ 'side.ts': 'side\n' }, 'side work');
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, 'side');
    const r = await verify(fx.dir, head(fx));
    assert.equal(r.state, 'not-sync');
    assert.equal(r.reason, 'SECOND_PARENT_NOT_ON_UPSTREAM');
    assert.equal(r.digest, undefined);
  } finally {
    fx.cleanup();
  }
});

test('one bad second parent among several merges makes the whole chain not sync', async () => {
  const { fx, upstreamShas } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'u1.txt': '1\n' }, 'one (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'side', 'master');
    fx.commit({ 'side.ts': 'side\n' }, 'side work');
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, upstreamShas[0]);
    merge(fx, 'side');
    assert.equal((await verify(fx.dir, head(fx))).state, 'not-sync');
  } finally {
    fx.cleanup();
  }
});

test('a first parent that is not on master is not a sync PR', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    fx.commit({ 'unreviewed.ts': 'x\n' }, 'own work below the merge');
    merge(fx, 'upstream');
    const r = await verify(fx.dir, head(fx));
    assert.equal(r.state, 'not-sync');
    assert.equal(r.reason, 'BASE_NOT_MERGE');
  } finally {
    fx.cleanup();
  }
});

test('ordinary PRs, a head on master, and a merge of master into a branch are not sync PRs', async () => {
  const { fx } = Fixture.scenario({
    base: { 'a.txt': 'a\n' },
    fork: [[{ 'f.txt': 'f\n' }, 'fork work']],
    upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']],
  });
  try {
    const masterTip = fx.git('rev-parse', 'master');
    assert.equal((await verify(fx.dir, masterTip)).reason, 'HEAD_ON_MASTER');
    fx.git('checkout', '-q', '-b', 'feature', 'master');
    fx.commit({ 'c.ts': 'c\n' }, 'feature');
    assert.equal((await verify(fx.dir, head(fx))).reason, 'NO_MERGE');
    fx.git('checkout', '-q', '-b', 'old', 'master~1');
    fx.commit({ 'd.ts': 'd\n' }, 'old feature');
    merge(fx, 'master', 'Merge master');
    const r = await verify(fx.dir, head(fx));
    assert.equal(r.state, 'not-sync');
  } finally {
    fx.cleanup();
  }
});

test('an old sync merge in master history is never mistaken for the PR shape', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  try {
    fx.git('checkout', '-q', 'master');
    merge(fx, 'upstream');
    fx.git('update-ref', 'refs/remotes/origin/master', head(fx));
    fx.git('checkout', '-q', '-b', 'feature', 'master');
    fx.commit({ 'c.ts': 'c\n' }, 'feature');
    assert.equal((await verify(fx.dir, head(fx))).reason, 'NO_MERGE');
  } finally {
    fx.cleanup();
  }
});

test('a missing head or a tool error throws instead of answering', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  try {
    await assert.rejects(() => verify(fx.dir, 'c'.repeat(40)));
    await assert.rejects(() => run(['--head', 'HEAD'], { cwd: fx.dir }), /40-hex/);
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, 'upstream');
    fx.git('update-ref', '-d', 'refs/remotes/upstream/master');
    await assert.rejects(() => verify(fx.dir, head(fx)), /cannot resolve/);
  } finally {
    fx.cleanup();
  }
});

test('the digest ignores gitattributes in the PR head and matches a bare scratch clone and the builder', async () => {
  const s = Fixture.scenario({
    base: { 'f.txt': 'one\ntwo\nthree\n' },
    fork: [[{ 'f.txt': 'one\nFORK\nthree\n' }, 'fork']],
    upstream: [[{ 'f.txt': 'one\nUP\nthree\n' }, 'up (#1)']],
  });
  const { fx } = s;
  const bare = mkdtempSync(join(tmpdir(), 'gate-verify-bare-'));
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    try { fx.git('merge', '--no-ff', '--no-commit', 'upstream'); } catch { /* conflict expected */ }
    fx.write('f.txt', 'one\nFORK AND UP\nthree\n');
    // Hostile attributes in the PR: a union merge driver would hide the conflict, -diff would hide the hunks.
    fx.write('.gitattributes', '* merge=union\nf.txt -diff\n');
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'Merge upstream');
    fx.commit({ 'f.txt': 'one\nFORK AND UP 2\nthree\n' }, 'fix');
    const h = head(fx);

    // In the checkout (attributes are live in the work tree) and in a bare scratch clone: same digest.
    const inCheckout = await verify(fx.dir, h);
    execFileSync('git', ['init', '-q', '--bare', bare]);
    execFileSync('git', ['-C', bare, 'fetch', '-q', fx.dir, `+${h}:refs/remotes/pr/head`, '+refs/remotes/origin/master:refs/remotes/origin/master', '+refs/remotes/upstream/master:refs/remotes/upstream/master']);
    const inBare = await verify(bare, h);
    assert.equal(inCheckout.state, 'sync');
    assert.equal(inCheckout.digest, inBare.digest);

    // The builder (plain computeResolutionDiff in the checkout) is pinned the same way, so it agrees with the gate even
    // though the checkout's work tree holds the hostile attributes.
    assert.equal(computeResolutionDiff(fx.dir, { head: h, base: inCheckout.base }).digest, inCheckout.digest);
  } finally {
    fx.cleanup();
    rmSync(bare, { recursive: true, force: true });
  }
});

test('a sync step that brings in a changed .gitattributes gives the builder and the gate the same digest', async () => {
  const { fx } = Fixture.scenario({
    base: { 'f.txt': 'one\ntwo\nthree\n', 'g.txt': 'g1\ng2\n' },
    fork: [[{ 'f.txt': 'one\nFORK\nthree\n', 'g.txt': 'g1\nFORKG\n' }, 'fork']],
    // Upstream adds attributes that affect the conflicted file (merge driver), a changed file (-diff) and a fix target.
    upstream: [[{ '.gitattributes': '* merge=union\nf.txt -diff\ng.txt -merge\n', 'f.txt': 'one\nUP\nthree\n', 'g.txt': 'g1\nUPG\n' }, 'up (#1)']],
  });
  const bare = mkdtempSync(join(tmpdir(), 'gate-verify-attrs-'));
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    try { fx.git('merge', '--no-ff', '--no-commit', 'upstream'); } catch { /* conflicts expected */ }
    fx.write('f.txt', 'one\nFORK AND UP\nthree\n');
    fx.write('g.txt', 'g1\nFORKG AND UPG\n');
    fx.git('add', '-A');
    fx.git('commit', '-q', '-m', 'Merge upstream');
    fx.commit({ 'f.txt': 'one\nFORK AND UP 2\nthree\n', '.gitattributes': '* -diff\n' }, 'fix touching attributes');
    const h = head(fx);

    // Builder path: a normal checkout at the head, attributes live in its work tree.
    const builder = computeResolutionDiff(fx.dir, {});
    assert.ok(/\n@@ /.test(builder.document) && !builder.document.includes('Binary files'), 'diff text is not changed by the PR attributes');
    assert.match(builder.document, /\n-<<<<<<< /, 'the conflict markers of the marker tree show (merge=union was not applied)');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    execFileSync('git', ['-C', bare, 'fetch', '-q', fx.dir, `+${h}:refs/remotes/pr/head`, '+refs/remotes/origin/master:refs/remotes/origin/master', '+refs/remotes/upstream/master:refs/remotes/upstream/master']);
    const gate = await verify(bare, h);
    assert.equal(gate.state, 'sync');
    assert.equal(gate.digest, builder.digest);
    assert.equal((await verify(fx.dir, h)).digest, builder.digest);
  } finally {
    fx.cleanup();
    rmSync(bare, { recursive: true, force: true });
  }
});

test('the process environment is restored after a verification', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  try {
    fx.git('checkout', '-q', '-b', 'sync', 'master');
    merge(fx, 'upstream');
    const before = JSON.stringify([process.env.GIT_CONFIG_COUNT, process.env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_NOSYSTEM]);
    await verify(fx.dir, head(fx));
    assert.equal(JSON.stringify([process.env.GIT_CONFIG_COUNT, process.env.GIT_CONFIG_GLOBAL, process.env.GIT_CONFIG_NOSYSTEM]), before);
  } finally {
    fx.cleanup();
  }
});

// The fetch script plus the CLI, end to end against a local origin (file:// so --depth is honoured).
const FETCH = fileURLToPath(new URL('../sync-fetch.sh', import.meta.url));
const CLI = fileURLToPath(new URL('../upstream-sync/cli.mjs', import.meta.url));

function pipeline(fx, h, { pr = 7 } = {}) {
  const origin = mkdtempSync(join(tmpdir(), 'gate-origin-'));
  const scratch = join(mkdtempSync(join(tmpdir(), 'gate-scratch-')), 'repo');
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['-C', fx.dir, 'push', '-q', origin, 'master:refs/heads/master', `${h}:refs/pull/${pr}/head`]);
  const env = { ...process.env, SCRATCH: scratch, PR_NUMBER: String(pr), EXPECTED_HEAD_SHA: h, SYNC_ORIGIN_URL: `file://${origin}`, GITHUB_TOKEN: '' };
  return { origin, scratch, env, cleanup: () => { rmSync(origin, { recursive: true, force: true }); rmSync(join(scratch, '..'), { recursive: true, force: true }); } };
}

test('sync-fetch fetches objects only, then gate-verify answers from the scratch repo', () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  fx.git('checkout', '-q', '-b', 'sync', 'master');
  merge(fx, 'upstream');
  fx.commit({ 'fix.ts': 'x\n' }, 'fix');
  const h = head(fx);
  const p = pipeline(fx, h);
  try {
    const out = execFileSync('bash', [FETCH], { env: p.env, encoding: 'utf8' });
    assert.match(out, /FETCHED/);
    // no work tree, no hooks, no index: only objects and refs
    assert.equal(execFileSync('git', ['-C', p.scratch, 'rev-parse', '--is-bare-repository'], { encoding: 'utf8' }).trim(), 'true');
    assert.ok(!existsSync(join(p.scratch, 'hooks')), 'no hooks directory (empty template)');
    execFileSync('git', ['-C', p.scratch, 'fetch', '-q', fx.dir, '+refs/remotes/upstream/master:refs/remotes/upstream/master']); // stands in for --fetch-upstream
    const json = execFileSync('node', [CLI, 'gate-verify', '--head', h], { cwd: p.scratch, encoding: 'utf8', env: { ...process.env, NODE_TEST_CONTEXT: '' } });
    const r = JSON.parse(json);
    assert.equal(r.state, 'sync');
    assert.equal(r.digest, computeResolutionDiff(fx.dir, {}).digest);
  } finally {
    p.cleanup();
    fx.cleanup();
  }
});

test('sync-fetch stops after the shallow slice for a PR with no merge commit, and refuses a moved head', () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b (#1)']] });
  fx.git('checkout', '-q', '-b', 'feature', 'master');
  fx.commit({ 'c.ts': 'c\n' }, 'feature');
  const h = head(fx);
  const p = pipeline(fx, h);
  try {
    assert.match(execFileSync('bash', [FETCH], { env: p.env, encoding: 'utf8' }), /NO_MERGE_COMMIT/);
  } finally {
    p.cleanup();
  }
  const q = pipeline(fx, h);
  try {
    assert.throws(() => execFileSync('bash', [FETCH], { env: { ...q.env, EXPECTED_HEAD_SHA: 'd'.repeat(40) }, stdio: 'pipe' }), /classified head/);
    assert.throws(() => execFileSync('bash', [FETCH], { env: { ...q.env, PR_NUMBER: '7; rm -rf /' }, stdio: 'pipe' }), /bad PR number/);
  } finally {
    q.cleanup();
    fx.cleanup();
  }
});
