const assert = require('node:assert/strict');
const { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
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
