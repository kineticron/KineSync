const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { readFileSync, mkdtempSync, writeFileSync, mkdirSync, existsSync, rmSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const helper = path.join(root, 'scripts/loom-benchmark/prepare-foojay.sh');
const build = readFileSync(path.join(root, 'scripts/loom-benchmark/build.sh'), 'utf8');

test('benchmark vendor SHA matches the pinned archive and fails on changed bytes', () => {
  const match = build.match(/echo "([a-f0-9]{64})  (\.\.\/vendor\/react-native-loom-\$loom_commit\.tgz)" \| sha256sum --check/);
  assert.ok(match, 'keep an explicit, fail-closed SHA256 check');
  const commit = build.match(/^loom_commit=([a-f0-9]{40})$/m)[1];
  const archive = readFileSync(path.join(root, 'vendor/react-native-loom-' + commit + '.tgz'));
  assert.equal(createHash('sha256').update(archive).digest('hex'), match[1]);
  const directory = mkdtempSync(path.join(tmpdir(), 'loom-vendor-check-'));
  try {
    const file = path.join(directory, 'vendor.tgz');
    writeFileSync(file, archive);
    const check = () => spawnSync('sha256sum', ['--check'], { input: match[1] + '  ' + file + '\n' });
    assert.equal(check().status, 0);
    writeFileSync(file, Buffer.concat([archive, Buffer.from('tampered')]));
    assert.notEqual(check().status, 0);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Foojay download rejects corrupt bytes before publishing a local artifact', () => {
  const directory = mkdtempSync(path.join(tmpdir(), 'loom-foojay-check-'));
  try {
    const bin = path.join(directory, 'bin');
    mkdirSync(bin);
    // Inject the download boundary only. Execute the actual checksum and staging code.
    writeFileSync(path.join(bin, 'curl'), '#!/usr/bin/env bash\nwhile [[ $# -gt 0 ]]; do\nif [[ "$1" == --output ]]; then printf corrupt > "$2"; exit 0; fi\nshift\ndone\nexit 2\n', { mode: 0o755 });
    const repo = path.join(directory, 'repository');
    const result = spawnSync('bash', [helper, repo], { env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH }, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stdout + result.stderr, /FAILED/);
    assert.equal(existsSync(path.join(repo, 'org/gradle/toolchains/foojay-resolver/1.0.0/foojay-resolver-1.0.0.jar')), false);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('Foojay download failures are fatal and arguments are required', () => {
  assert.equal(spawnSync('bash', [helper]).status, 2);
  const directory = mkdtempSync(path.join(tmpdir(), 'loom-foojay-offline-'));
  try {
    const bin = path.join(directory, 'bin');
    mkdirSync(bin);
    writeFileSync(path.join(bin, 'curl'), '#!/usr/bin/env bash\nexit 22\n', { mode: 0o755 });
    const result = spawnSync('bash', [helper, path.join(directory, 'repository')], { env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } });
    assert.equal(result.status, 22);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('both variants use the harness init script without changing included settings', () => {
  const init = readFileSync(path.join(root, 'scripts/loom-benchmark/foojay.gradle'), 'utf8');
  assert.match(build, /--init-script "\$harness_dir\/scripts\/loom-benchmark\/foojay.gradle"/);
  assert.match(init, /gradle.beforeSettings/);
  assert.match(init, /repositories\.gradlePluginPortal\(\)/);
  assert.match(init, /useModule\('org.gradle.toolchains:foojay-resolver:1.0.0'\)/);
  assert.match(init, /excludeModule\('org.gradle.toolchains', 'foojay-resolver'\)/);
  assert.match(readFileSync(helper, 'utf8'), /version=1.0.0/);
});
