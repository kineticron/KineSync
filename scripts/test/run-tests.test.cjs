const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const { copyFileSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, posix } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { test } = require('node:test');
const { runChecks } = require('../run-tests.cjs');

function fixture(t) {
  const cwd = mkdtempSync(join(tmpdir(), 'kinesync-run-tests-'));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  return cwd;
}

test('deduplicates exact invocations and preserves cwd, arguments and environment variants', async t => {
  const cwd = fixture(t);
  const other = join(cwd, 'other');
  mkdirSync(other);
  const log = join(cwd, 'runs.jsonl');
  const script = join(cwd, 'fixture.cjs');
  writeFileSync(script, `
    const fs = require('node:fs');
    fs.appendFileSync(process.argv[2], JSON.stringify([
      fs.realpathSync(process.cwd()), process.env.RUNNER_FIXTURE, process.argv[3]
    ]) + '\\n');
  `);
  const base = { cwd, args: [script, log, 'first'], env: { RUNNER_FIXTURE: 'base', EXTRA: 'value' }, label: 'base' };
  const report = await runChecks([
    base,
    { ...base, env: { EXTRA: 'value', RUNNER_FIXTURE: 'base' }, label: 'duplicate' },
    { ...base, cwd: other, label: 'cwd' },
    { ...base, args: [script, log, 'second'], label: 'args' },
    { ...base, env: { RUNNER_FIXTURE: 'alternative' }, label: 'env' },
  ], { jobs: 1, timeoutMs: 5000 });
  assert.deepEqual(report.counts, { pass: 4, fail: 0, timeout: 0 });
  assert.deepEqual(report.results.map(result => result.label), ['base', 'cwd', 'args', 'env']);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n').map(line => JSON.parse(line)), [
    [realpathSync(cwd), 'base', 'first'],
    [realpathSync(other), 'base', 'first'],
    [realpathSync(cwd), 'base', 'second'],
    [realpathSync(cwd), 'alternative', 'first'],
  ]);
});

test('reports failure and spawn errors in manifest order and continues queued checks', async t => {
  const cwd = fixture(t);
  const report = await runChecks([
    { cwd, label: 'failure', args: ['-e', 'setTimeout(() => { console.error("fixture failed"); process.exit(7); }, 100)'] },
    { cwd: join(cwd, 'missing'), label: 'spawn error', args: ['-e', ''] },
    { cwd, label: 'later pass', args: ['-e', ''] },
  ], { jobs: 2, timeoutMs: 5000 });
  assert.deepEqual(report.counts, { pass: 1, fail: 2, timeout: 0 });
  assert.deepEqual(report.results.map(result => result.label), ['failure', 'spawn error', 'later pass']);
  assert.equal(report.results[0].code, 7);
  assert.match(report.results[0].output, /fixture failed/);
  assert.match(report.results[1].error, /ENOENT/);
});

test('times out and kills a subprocess and its descendant before continuing', async t => {
  const cwd = fixture(t);
  const ready = join(cwd, 'ready');
  const marker = join(cwd, 'leaked');
  const descendant = `
    const fs = require('node:fs');
    fs.writeFileSync(${JSON.stringify(ready)}, '');
    setTimeout(() => fs.writeFileSync(${JSON.stringify(marker)}, ''), 1500);
  `;
  const parent = `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(descendant)}]);
    setInterval(() => {}, 1000);
  `;
  const report = await runChecks([
    { cwd, label: 'timeout', args: ['-e', parent] },
    { cwd, label: 'later pass', args: ['-e', ''] },
  ], { jobs: 1, timeoutMs: 900 });
  assert.deepEqual(report.counts, { pass: 1, fail: 0, timeout: 1 });
  assert.equal(report.results[0].status, 'timeout');
  assert.ok(existsSync(ready), 'the descendant ran before the timeout');
  await delay(850);
  assert.equal(existsSync(marker), false);
});

// The pre-runner npm test entrypoints define the default scope. Expand the
// current named scripts so edits to any of their leaves also require parity.
const legacyMobileDefault = [
  'npm run test:optimistic-playback',
  'npm run test:lifetime',
  'npm run test:lyrics',
  'npm run test:vault',
  'npm run test:tour',
  'npm run test:artwork',
  'npm run test:launch',
  'npm run test:security',
  'npm run test:spotify-browser',
  'npm run test:spotify-detector',
  'npm run test:touch-feedback',
  'npm run test:rust-frame-trace',
  'node scripts/check-android-frame-metrics.cjs',
];
const manifest = require('../test-manifest.json');

test('the mobile manifest matches legacy named-script leaves plus the ordered onboarding style check', () => {
  const { scripts } = require('../../ExpoLyrics/package.json');
  function expand(command) {
    return command.split(/\s*&&\s*/).flatMap(part => {
      const tokens = part.trim().split(/\s+/);
      if (tokens[0] === 'npm') {
        const [, verb, name] = tokens;
        assert.equal(verb, 'run');
        assert.equal(tokens.length, 3, part);
        assert.equal(typeof scripts[name], 'string', part);
        return expand(scripts[name]);
      }
      assert.equal(tokens[0], 'node', part);
      return [tokens.slice(1).map(token => token.startsWith('./') ? posix.normalize(token) : token)];
    });
  }
  const commands = legacyMobileDefault.flatMap(expand);
  const styleCheck = ['scripts/check-onboarding-style-previews.cjs'];
  assert.equal(commands.some(args => JSON.stringify(args) === JSON.stringify(styleCheck)), false);
  const trackerIndex = commands.findIndex(args =>
    args.length === 1 && args[0] === 'scripts/check-tour-tracker.cjs');
  assert.notEqual(trackerIndex, -1, 'legacy tour tracker must anchor the added style check');
  commands.splice(trackerIndex, 0, styleCheck);
  const unique = new Map(commands.map(args => [JSON.stringify(args), { args }]));
  assert.deepEqual(manifest.ExpoLyrics, [...unique.values()]);
});

function cliFixture(t, suites) {
  const root = fixture(t);
  const scripts = join(root, 'scripts');
  mkdirSync(scripts);
  const runner = join(scripts, 'run-tests.cjs');
  copyFileSync(join(__dirname, '../run-tests.cjs'), runner);
  writeFileSync(join(scripts, 'test-manifest.json'), JSON.stringify(suites));
  for (const suite of Object.keys(suites)) mkdirSync(join(root, suite));
  return { root, runner };
}

function runCli(runner) {
  const result = spawnSync(process.execPath, [runner, '--jobs=1', '--timeout-ms=5000', '--json'], {
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.ifError(result.error);
  assert.equal(result.stderr, '');
  return { code: result.status, report: JSON.parse(result.stdout) };
}

test('the desktop manifest matches the legacy top-level test/*.test.js glob', t => {
  const { root, runner } = cliFixture(t, { DesktopBridge: manifest.DesktopBridge });
  const testDir = join(root, 'DesktopBridge', 'test');
  mkdirSync(join(testDir, 'nested'), { recursive: true });
  for (const name of ['a.test.js', 'z.test.js']) writeFileSync(join(testDir, name), '');
  for (const name of ['.hidden.test.js', 'helper.js', 'nested/hidden.test.js']) {
    writeFileSync(join(testDir, name), 'throw new Error("outside legacy glob");');
  }
  const { code, report } = runCli(runner);
  assert.equal(code, 0);
  assert.deepEqual(report.results.map(result => result.label), [
    'DesktopBridge: --test test/a.test.js',
    'DesktopBridge: --test test/z.test.js',
  ]);
  assert.deepEqual(report.counts, { pass: 2, fail: 0, timeout: 0 });
});

test('the CLI exits with failure and still runs queued checks', t => {
  const { runner } = cliFixture(t, {
    Fixture: [
      { args: ['-e', 'process.exitCode = 7'] },
      { args: ['-e', ''] },
    ],
  });
  const { code, report } = runCli(runner);
  assert.equal(code, 1);
  assert.deepEqual(report.counts, { pass: 1, fail: 1, timeout: 0 });
  assert.deepEqual(report.results.map(result => result.code), [7, 0]);
});

test('the CLI retains only the last 64 KiB of ASCII failure output', t => {
  const { runner } = cliFixture(t, {
    Fixture: [{ args: ['-e', 'process.stderr.write("start" + "x".repeat(100000) + "end"); process.exitCode = 7'] }],
  });
  const { code, report } = runCli(runner);
  assert.equal(code, 1);
  assert.equal(report.results[0].output, 'x'.repeat(64 * 1024 - 3) + 'end');
});

for (const [signal, exitCode] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  test(`the CLI handles ${signal} and cleans up its descendant process`, {
    skip: process.platform === 'win32' && 'Requires POSIX signal delivery to the CLI process',
  }, async t => {
    const { root, runner } = cliFixture(t, { Fixture: [{ args: ['parent.cjs'] }] });
    const childScript = `
      const fs = require('node:fs');
      fs.writeFileSync('ready', '');
      setTimeout(() => fs.writeFileSync('leaked', ''), 1500);
    `;
    writeFileSync(join(root, 'Fixture', 'parent.cjs'), `
      require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childScript)}]);
    `);
    const child = spawn(process.execPath, [runner, '--timeout-ms=5000'], {
      stdio: 'ignore',
      timeout: 7000,
    });
    const closed = once(child, 'close');
    const ready = join(root, 'Fixture', 'ready');
    for (let attempt = 0; attempt < 300 && !existsSync(ready) && child.exitCode === null; attempt++) {
      await delay(10);
    }
    assert.ok(existsSync(ready), 'the descendant started before signalling the CLI');
    assert.ok(child.kill(signal));
    assert.deepEqual(await closed, [exitCode, null]);
    await delay(1600);
    assert.equal(existsSync(join(root, 'Fixture', 'leaked')), false);
  });
}
