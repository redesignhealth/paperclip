import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Writable } from 'node:stream';
import { Fixture } from './upstream-sync-fixture.mjs';
import { run as gateVerify } from '../upstream-sync/commands/gate-verify.mjs';
import { run as gateScan } from '../upstream-sync/commands/gate-scan.mjs';
import { lineRules, safePath, sensitiveKind, scanRange } from '../upstream-sync/lib/syncscan.mjs';

// Secrets are assembled at run time so this file itself holds no secret-shaped string.
const GH_TOKEN = 'ghp_' + 'A1b2C3d4'.repeat(5);
const PEM = '-----BEGIN ' + 'RSA PRIVATE KEY-----';

const capture = () => {
  let out = '';
  return { stdout: new Writable({ write(c, _e, cb) { out += String(c); cb(); } }), text: () => out };
};

async function scan(fx) {
  const head = fx.git('rev-parse', 'HEAD');
  const v = capture();
  await gateVerify(['--head', head], { cwd: fx.dir, stdout: v.stdout });
  const dir = mkdtempSync(join(tmpdir(), 'scan-test-'));
  try {
    const file = join(dir, 'sync.json');
    writeFileSync(file, v.text());
    const s = capture();
    await gateScan(['--head', head, '--sync-result', file], { cwd: fx.dir, stdout: s.stdout });
    return JSON.parse(s.text());
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function syncPr(upstreamFiles, base = { 'a.txt': 'a\n' }) {
  const sc = Fixture.scenario({ base, upstream: [[upstreamFiles, 'upstream change (#1)']] });
  sc.fx.git('checkout', '-q', '-b', 'sync', 'master');
  sc.fx.git('merge', '--no-ff', '-q', '-m', 'Merge upstream', 'upstream');
  return sc.fx;
}

test('a planted secret in upstream content is flagged with the rule, file and line, never the value', async () => {
  const fx = syncPr({ 'server/src/config.ts': `const a = 1;\nconst t = "${GH_TOKEN}";\n`, 'keys/id.txt': `${PEM}\nxx\n` });
  try {
    const r = await scan(fx);
    assert.equal(r.state, 'scan');
    const got = r.findings.map((f) => `${f.path}:${f.rule}:${f.line}`).sort();
    assert.deepEqual(got, ['keys/id.txt:secret-private-key:1', 'server/src/config.ts:secret-github-token:2']);
    assert.ok(!JSON.stringify(r).includes(GH_TOKEN));
  } finally {
    fx.cleanup();
  }
});

test('a risky workflow change is flagged: pull_request_target checking out the PR head, unpinned action, injection', async () => {
  const wf = [
    'on:', '  pull_request_target:', 'jobs:', '  x:', '    steps:',
    '      - uses: actions/checkout@v4', '        with:', '          ref: ${{ github.event.pull_request.head.sha }}',
    '      - uses: thirdparty/tool@v1',
    '      - run: echo "${{ github.event.pull_request.title }}"',
    '      - env:', '          TITLE: ${{ github.event.pull_request.title }}', '        run: echo "$TITLE"', '',
  ].join('\n');
  const fx = syncPr({ '.github/workflows/x.yml': wf });
  try {
    const r = await scan(fx);
    const rules = r.findings.map((f) => `${f.rule}:${f.line}`).sort();
    assert.deepEqual(rules, ['wf-pr-target-head-checkout:8', 'wf-script-injection:10', 'wf-unpinned-action:9']);
    assert.deepEqual(r.sensitive.map((s) => s.path), ['.github/workflows/x.yml']);
  } finally {
    fx.cleanup();
  }
});

test('a clean range passes, content already in the base is not flagged, and sensitive paths are listed', async () => {
  const fx = syncPr(
    { 'docs/readme.md': 'hello\n', 'Dockerfile': 'FROM node:22\n', 'packages/db/src/migrations/0001_x.sql': 'select 1;\n', 'scripts/install-cli.sh': 'echo hi\n', 'pnpm-lock.yaml': 'a: 1\n' },
    { 'old.ts': `// ${GH_TOKEN} (already in the base)\n` },
  );
  try {
    const r = await scan(fx);
    assert.equal(r.findings_total, 0);
    const byPath = Object.fromEntries(r.sensitive.map((s) => [s.path, s.kind]));
    assert.deepEqual(byPath, {
      'Dockerfile': 'hold', 'packages/db/src/migrations/0001_x.sql': 'hold', 'pnpm-lock.yaml': 'hold', 'scripts/install-cli.sh': 'install',
    });
    assert.equal(r.files, 5);
  } finally {
    fx.cleanup();
  }
});

test('a head that is not a sync PR is not scanned', async () => {
  const { fx } = Fixture.scenario({ base: { 'a.txt': 'a\n' }, upstream: [[{ 'b.txt': 'b\n' }, 'b']] });
  try {
    fx.git('checkout', '-q', '-b', 'plain', 'master');
    fx.commit({ 'c.txt': GH_TOKEN + '\n' }, 'plain change');
    const r = await scan(fx);
    assert.equal(r.state, 'not-sync');
    assert.equal(r.findings, undefined);
  } finally {
    fx.cleanup();
  }
});

test('hostile file names are masked and cannot reach the output as written', async () => {
  const evil = 'x`\n@team <script>|[a](b).txt';
  const fx = syncPr({ [evil]: `${GH_TOKEN}\n`, 'a b/ok_[id]/f.ts': `${GH_TOKEN}\n` });
  try {
    const r = await scan(fx);
    const paths = r.findings.map((f) => f.path).sort();
    assert.equal(paths.length, 2);
    assert.ok(paths.some((p) => /^\(unsafe-path:[0-9a-f]{12}\)$/.test(p)));
    assert.ok(paths.includes('a b/ok_[id]/f.ts'));
    assert.ok(!JSON.stringify(r).includes('script'));
  } finally {
    fx.cleanup();
  }
  assert.match(safePath('a'.repeat(200)), /^\(unsafe-path:/);
});

test('a tool error is an error, never a clean result', async () => {
  const fx = syncPr({ 'a.ts': 'x\n' });
  try {
    assert.throws(() => scanRange(fx.dir, 'f'.repeat(40), fx.git('rev-parse', 'HEAD')));
    assert.throws(() => scanRange(fx.dir, 'nothex', 'nothex'));
    const head = fx.git('rev-parse', 'HEAD');
    const dir = mkdtempSync(join(tmpdir(), 'scan-test-'));
    try {
      const file = join(dir, 's.json');
      writeFileSync(file, JSON.stringify({ state: 'sync', head, base: 'e'.repeat(40) }));
      await assert.rejects(gateScan(['--head', head, '--sync-result', file], { cwd: fx.dir, stdout: capture().stdout }));
      writeFileSync(file, 'not json');
      await assert.rejects(gateScan(['--head', head, '--sync-result', file], { cwd: fx.dir, stdout: capture().stdout }));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  } finally {
    fx.cleanup();
  }
});

test('rules: precise matches and the safe shapes that must not flag', () => {
  const wf = '.github/workflows/w.yml';
  assert.deepEqual(lineRules(wf, '      - uses: actions/checkout@v4'), []); // first party
  assert.deepEqual(lineRules(wf, '      - uses: some/tool@' + 'a'.repeat(40)), []); // pinned
  assert.deepEqual(lineRules(wf, '      - uses: ./.github/actions/x'), []);
  assert.deepEqual(lineRules(wf, '          TITLE: ${{ github.event.pull_request.title }}'), []); // env mapping
  assert.deepEqual(lineRules(wf, '    permissions: write-all'), ['wf-write-all']);
  assert.deepEqual(lineRules('Dockerfile', 'RUN curl -fsSL https://x.example/i.sh | sh'), ['pipe-to-shell']);
  assert.deepEqual(lineRules('docs/a.md', 'curl https://x | sh'), []);
  assert.deepEqual(lineRules('package.json', '    "postinstall": "node x.js"'), ['pkg-lifecycle-script']);
  assert.deepEqual(lineRules('a.ts', 'AKIAIOSFODNN7EXAMPLE'), []); // the documented example key
  assert.deepEqual(lineRules('a.ts', 'x'.repeat(100000)), []);
  assert.equal(sensitiveKind('.github/workflows/a.yml'), 'hold');
  assert.equal(sensitiveKind('server/src/net/egress-policy.ts'), 'egress');
  assert.equal(sensitiveKind('ui/src/a.tsx'), null);
});
