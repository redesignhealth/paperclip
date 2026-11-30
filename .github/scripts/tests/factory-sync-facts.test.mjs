import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_RESOLUTION_PATHS, parseSyncFacts, toRecord } from '../factory-sync-facts.mjs';
import { collectFacts, MAX_INSPECTED } from '../factory-sync-inspect.mjs';

const SHA = 'a'.repeat(40);
const good = (over = {}) => ({
  state: 'sync', head: SHA, mechanical_ok: true, within_limits: true, paths_ok: true,
  resolution_paths: ['a/b.ts'], upstream_held_changed: false, ...over,
});

test('a well-formed sync record round-trips', () => {
  const f = parseSyncFacts(good(), SHA);
  assert.equal(f.state, 'sync');
  assert.deepEqual(toRecord(f), good());
});

test('a not-sync record keeps only a plain reason', () => {
  assert.deepEqual(parseSyncFacts({ state: 'not-sync', head: SHA, reason: 'NO_MERGE_COMMIT' }, SHA), { state: 'not-sync', head: SHA, reason: 'NO_MERGE_COMMIT' });
  assert.equal(parseSyncFacts({ state: 'not-sync', head: SHA, reason: 'rm -rf $(x)' }, SHA).reason, '');
});

test('anything doubtful is unknown', { concurrency: false }, () => {
  const cases = {
    'wrong head': good({ head: 'b'.repeat(40) }),
    'bad expected head': good(),
    'unknown state': { ...good(), state: 'maybe' },
    'string bool': good({ mechanical_ok: 'true' }),
    'missing flag': (() => { const g = good(); delete g.upstream_held_changed; return g; })(),
    'too many paths': good({ resolution_paths: Array.from({ length: MAX_RESOLUTION_PATHS + 1 }, (_, i) => `f${i}.ts`) }),
    'unsafe path': good({ resolution_paths: ['a`b`.ts'] }),
    'non-string path': good({ resolution_paths: [1] }),
    'paths not ok but a list': good({ paths_ok: false, resolution_paths: ['x.ts'] }),
    array: [],
    null: null,
  };
  for (const [name, raw] of Object.entries(cases)) {
    const expected = name === 'bad expected head' ? 'zz' : SHA;
    assert.equal(parseSyncFacts(raw, expected).state, 'unknown', name);
  }
});

test('collectFacts keeps successes, drops failures and caps the number inspected', () => {
  const cands = Array.from({ length: MAX_INSPECTED + 5 }, (_, i) => ({ number: i + 1, headSha: SHA }));
  const seen = [];
  const map = collectFacts(cands, (c) => { seen.push(c.number); return c.number % 2 ? { state: 'not-sync', head: SHA, reason: '' } : null; });
  assert.equal(seen.length, MAX_INSPECTED);
  assert.deepEqual(Object.keys(map).map(Number).every((n) => n % 2 === 1), true);
  assert.equal(map['2'], undefined);
});
