// Opt in with absolute KINESYNC_TEST_CCACHE and KINESYNC_TEST_CLANG paths.
// This tests real local tools, not Xcode or CI performance on an iPhoneOS target.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { test } = require('node:test');
const { compilerCacheEnv } = require('../ios-dev-ci/ci.cjs');

test('real Clang modules miss, hit, and invalidate on header and module-map changes', {
  skip: !process.env.KINESYNC_TEST_CCACHE || !process.env.KINESYNC_TEST_CLANG,
}, t => {
  const ccache = process.env.KINESYNC_TEST_CCACHE, clang = process.env.KINESYNC_TEST_CLANG;
  assert.ok(path.isAbsolute(ccache) && path.isAbsolute(clang), 'explicit absolute tool paths required');
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-ccache-modules-'));
  const evidence = process.env.KINESYNC_TEST_CCACHE_EVIDENCE;
  if (evidence) {
    assert.ok(path.isAbsolute(evidence));
    fs.mkdirSync(evidence, { recursive: true });
  }
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const write = (file, data) => fs.writeFileSync(path.join(root, file), data);
  write('probe.h', '#define PROBE_VALUE 3\n');
  write('module.modulemap', 'module Probe { header "probe.h" export * }\n');
  write('probe.c', '#include "probe.h"\nint probe(void) { return PROBE_VALUE; }\n');
  write('main.c', 'int probe(void); int main(void) { return probe(); }\n');
  write('ccache.conf', ''); // Do not inherit a developer or system configuration.
  // Precreate this path so the first and second command hash identical options.
  fs.mkdirSync(path.join(root, 'modules'));
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('CCACHE_')));
  Object.assign(env, compilerCacheEnv(), {
    CCACHE_DIR: path.join(root, 'cache'), CCACHE_CONFIGPATH: path.join(root, 'ccache.conf'),
    CCACHE_COMPILERCHECK: 'content', CCACHE_LOGFILE: path.join(root, 'ccache.log'),
  });
  const run = (command, args, overrides = {}) => execFileSync(command, args, {
    cwd: root, env: { ...env, ...overrides }, encoding: 'utf8',
  });
  const args = [clang, '-fmodules', '-fimplicit-module-maps',
    '-fmodules-cache-path=' + path.join(root, 'modules'), '-I.',
    '-MMD', '-MF', 'probe.d', '-c', 'probe.c', '-o', 'probe.o'];
  const stats = () => Object.fromEntries(run(ccache, ['--print-stats']).trim().split('\n')
    .map(line => { const [name, count] = line.split(/\s+/); return [name, Number(count)]; }));
  const history = [];
  const compile = (label, expected) => {
    // A cache hit must recreate output, not merely leave a previous object in place.
    fs.rmSync(path.join(root, 'probe.o'), { force: true });
    const before = stats();
    run(ccache, args);
    const after = stats();
    assert.equal(after[expected] - before[expected], 1, label + ' ' + expected);
    assert.equal(after.could_not_use_modules || 0, 0, label + ' accepted modules');
    const deps = fs.readFileSync(path.join(root, 'probe.d'), 'utf8');
    assert.match(deps, /module\.modulemap/);
    assert.match(deps, /probe\.h/);
    history.push({ label, expected, before, after, deps });
  };
  // Preserve the failing baseline with the same real compiler and flags.
  run(ccache, args, { CCACHE_SLOPPINESS: '' });
  const baseline = stats();
  assert.equal(baseline.could_not_use_modules, 1, 'baseline reproduces module rejection');
  run(ccache, ['--zero-stats']);
  compile('first compile', 'cache_miss');
  compile('identical repeat', 'direct_cache_hit');
  // Link and run the actual object on the host. Exit status is the header value.
  const { spawnSync } = require('node:child_process');
  const value = expected => {
    run(clang, ['probe.o', 'main.c', '-o', 'probe']);
    assert.equal(spawnSync(path.join(root, 'probe'), [], { cwd: root }).status, expected);
  };
  value(3);
  write('probe.h', '#define PROBE_VALUE 7\n');
  compile('changed module header', 'cache_miss');
  value(7);
  compile('unchanged updated header', 'direct_cache_hit');
  write('module.modulemap', 'module Probe { header "probe.h" export * /* changed map */ }\n');
  compile('changed module map', 'cache_miss');
  value(7);
  compile('unchanged updated module map', 'direct_cache_hit');
  value(7);
  const versions = { platform: process.platform, arch: process.arch,
    ccache: run(ccache, ['--version']), clang: run(clang, ['--version']) };
  if (evidence) {
    fs.copyFileSync(path.join(root, 'ccache.log'), path.join(evidence, 'ccache.log'));
    fs.writeFileSync(path.join(evidence, 'module-fixture.json'),
      JSON.stringify({ versions, args, config: compilerCacheEnv(), baseline, history }, null, 2) + '\n');
  }
  t.diagnostic(JSON.stringify({ versions, results: history.map(({ label, expected }) => ({ label, expected })) }));
});
