const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ABIS, validateReuse, validateSourceTree, writeDiffSummary } = require('../android-reuse-run.cjs');
function fixture() {
  const run = { id: 12345, repository: { full_name: 'kineticron/KineSync' },
    head_repository: { full_name: 'kineticron/KineSync' }, head_sha: 'a'.repeat(40),
    workflow_id: 50, path: '.github/workflows/android-apk.yml',
    event: 'workflow_dispatch', status: 'completed', conclusion: 'failure' };
  const jobs = ABIS.map(abi => ({ name: 'Build Android ABI (' + abi + ')', conclusion: 'success' }));
  const artifacts = ABIS.map((abi, i) => ({ name: 'android-abi-' + abi, id: 100 + i,
    expired: false, size_in_bytes: 200, workflow_run: { id: 12345, head_sha: run.head_sha } }));
  const calls = [];
  const api = async url => {
    calls.push(url);
    if (url.includes('/jobs?')) return { jobs };
    if (url.includes('/artifacts?')) return { artifacts };
    if (url.endsWith('/workflows/android-apk.yml')) return { id: 50 };
    return run;
  };
  return { run, jobs, artifacts, calls, api,
    options: { repository: 'kineticron/KineSync', runId: '12345', architecture: 'universal', verifySource: () => {} } };
}
test('reuse accepts failed packaging when all four trusted ABI jobs succeeded', async () => {
  const f = fixture();
  assert.deepEqual(await validateReuse(f.api, f.options),
    { runId: '12345', commit: 'a'.repeat(40), artifactIds: '100,101,102,103' });
  assert.ok(f.calls.every(url => url.startsWith('/repos/kineticron/KineSync/')));
});
for (const [label, mutate] of [
  ['foreign repo', f => { f.run.repository.full_name = 'other/project'; }],
  ['fork head', f => { f.run.head_repository.full_name = 'fork/KineSync'; }],
  ['wrong run', f => { f.run.id = 6; }],
  ['wrong workflow id', f => { f.run.workflow_id = 4; }],
  ['wrong workflow path', f => { f.run.path = '.github/workflows/other.yml'; }],
  ['pull request', f => { f.run.event = 'pull_request'; }],
  ['in progress', f => { f.run.status = 'in_progress'; }],
  ['bad commit', f => { f.run.head_sha = 'bad\ncommit=x'; }],
  ['failed ABI', f => { f.jobs[0].conclusion = 'failure'; }],
  ['skipped ABI', f => { f.jobs[0].conclusion = 'skipped'; }],
  ['missing ABI job', f => { f.jobs.pop(); }],
  ['duplicate ABI job', f => { f.jobs.push({ ...f.jobs[0] }); }],
  ['missing artifact', f => { f.artifacts.pop(); }],
  ['duplicate artifact', f => { f.artifacts.push({ ...f.artifacts[0] }); }],
  ['expired artifact', f => { f.artifacts[0].expired = true; }],
  ['empty artifact', f => { f.artifacts[0].size_in_bytes = 0; }],
  ['wrong artifact commit', f => { f.artifacts[0].workflow_run.head_sha = 'b'.repeat(40); }],
  ['wrong artifact run', f => { f.artifacts[0].workflow_run.id = 7; }],
  ['invalid artifact id', f => { f.artifacts[0].id = 'bad'; }],
  ['single ABI request', f => { f.options.architecture = 'x86'; }],
]) {
  test('reuse rejects ' + label, async () => {
    const f = fixture(); mutate(f);
    await assert.rejects(() => validateReuse(f.api, f.options));
  });
}
for (const runId of ['', '0', '-1', '1e3', '123\ncommit=bad', '../123', '123?x=y']) {
  test('reuse rejects unsafe id ' + JSON.stringify(runId) + ' before any API call', async () => {
    const f = fixture(); f.options.runId = runId;
    await assert.rejects(() => validateReuse(f.api, f.options));
    assert.equal(f.calls.length, 0);
  });
}
test('reuse paginates source artifacts and jobs', async () => {
  const f = fixture();
  const api = url => {
    if (url.includes('/jobs?') && url.includes('page=1&'))
      return { jobs: Array.from({ length: 100 }, (_, i) => ({ name: 'Other job ' + i })) };
    if (url.includes('/artifacts?') && url.endsWith('page=1'))
      return { artifacts: Array.from({ length: 100 }, (_, i) => ({ name: 'Other artifact ' + i })) };
    return f.api(url);
  };
  assert.equal((await validateReuse(api, f.options)).commit, f.run.head_sha);
  assert.ok(f.calls.some(url => url.includes('/jobs?per_page=100&page=2')));
  assert.ok(f.calls.some(url => url.includes('/artifacts?per_page=100&page=2')));
});
test('reuse fails closed on API errors or malformed pages', async () => {
  const f = fixture();
  await assert.rejects(() => validateReuse(async () => { throw new Error('HTTP 403'); }, f.options), /403/);
  await assert.rejects(() => validateReuse(async url =>
    url.includes('/artifacts?') ? {} : f.api(url), f.options), /Invalid artifacts/);
});
test('workflow connects source validation, exact ids, skipped builds and strict signing gates', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/android-apk.yml'), 'utf8');
  const abi = workflow.split('  build-android-abi:\n')[1].split('  build-android-apk:\n')[0];
  const pack = workflow.split('  build-android-apk:\n')[1].split('  publish-android-apk:\n')[0];
  assert.match(workflow, /reuse_run_id:\n[\s\S]*?type: string\n/);
  assert.match(workflow, /permissions:\n  contents: read\n  actions: read/);
  assert.match(abi, /if: inputs.reuse_run_id == ''/);
  assert.match(pack, /always\(\) && !cancelled\(\)/);
  assert.match(pack, /needs.prepare-android-matrix.result == 'success'/);
  assert.match(pack, /inputs.reuse_run_id == '' && needs.build-android-abi.result == 'success'/);
  assert.match(pack, /inputs.reuse_run_id != '' && needs.build-android-abi.result == 'skipped'/);
  assert.match(pack, /run: node scripts\/android-reuse-run.cjs/);
  const download = pack.split('- name: Download reused per-ABI APK artifacts')[1].split('- name:')[0];
  for (const line of ['repository: $' + '{{ github.repository }}',
    'run-id: $' + '{{ steps.reuse.outputs.run_id }}',
    'github-token: $' + '{{ github.token }}',
    'artifact-ids: $' + '{{ steps.reuse.outputs.artifact_ids }}']) assert.ok(download.includes(line));
  assert.doesNotMatch(download, /continue-on-error/);
  for (const name of ['Download cache metadata staging', 'Read staged cache metadata']) {
    const step = pack.split('- name: ' + name + '\n')[1].split('- name:')[0];
    assert.match(step, /if: success\(\) && inputs.reuse_run_id == ''/);
  }
  for (const gate of ['python3 scripts/merge-android-apks.py', '"$' + '{apksigner}" verify --verbose',
    '"$' + '{zipalign}" -c -P 16 4', 'unzip -t ExpoLyrics/KineSync-Android.apk']) assert.ok(pack.includes(gate), gate);
});

test('reused APK variant guard rejects relabeling release and development binaries', () => {
  const { spawnSync } = require('node:child_process');
  const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/android-apk.yml'), 'utf8');
  const step = workflow.split('- name: Verify reused APK variant\n')[1].split('- name:')[0];
  const branch = step.match(/            case "\$\{BUILD_VARIANT\}" in\n[\s\S]*?            esac/)[0];
  // Inject already-parsed external aapt2/unzip results, exercise the real shell decisions.
  const shell = 'set -euo pipefail\nunzip() { printf "%s\\n" "$TEST_ENTRIES"; }\n' + branch;
  const bash = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
  for (const [BUILD_VARIANT, debuggable, TEST_ENTRIES, ok] of [
    ['release', 'false', 'assets/index.android.bundle', true],
    ['release', 'true', 'assets/index.android.bundle', false],
    ['release', 'false', 'classes.dex', false],
    ['development', 'true', 'classes.dex', true],
    ['development', 'false', 'assets/index.android.bundle', false],
    ['unknown', 'false', 'assets/index.android.bundle', false],
  ]) {
    const result = spawnSync(bash, ['-c', shell], { encoding: 'utf8',
      env: { ...process.env, BUILD_VARIANT, debuggable, TEST_ENTRIES, apk: 'fixture.apk' } });
    assert.ifError(result.error);
    assert.equal(result.status === 0, ok, JSON.stringify({ BUILD_VARIANT, debuggable, TEST_ENTRIES, stderr: result.stderr }));
  }
});

function gitFixture(t) {
  const os = require('node:os');
  const { execFileSync } = require('node:child_process');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'android-reuse-tree-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const config = path.join(cwd, 'empty-git-config');
  fs.writeFileSync(config, '');
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config,
    GIT_AUTHOR_NAME: 'CI Test', GIT_AUTHOR_EMAIL: 'ci@example.invalid',
    GIT_COMMITTER_NAME: 'CI Test', GIT_COMMITTER_EMAIL: 'ci@example.invalid' };
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '--initial-branch=development');
  const write = (file, content) => {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), content);
  };
  const commit = (file, content) => {
    write(file, content); git('add', '--all'); git('-c', 'commit.gpgsign=false', 'commit', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const source = commit('ExpoLyrics/app/index.tsx', 'export default 1;\n');
  return { cwd, git, write, commit, source };
}
function runWithTree(f, tree, currentSha, reportDiff) {
  f.run.head_sha = tree.source;
  for (const artifact of f.artifacts) artifact.workflow_run.head_sha = tree.source;
  delete f.options.verifySource;
  Object.assign(f.options, { cwd: tree.cwd, currentSha, reportDiff });
  return validateReuse(f.api, f.options);
}
test('real git accepts identical commits and a CI-only ancestor with a diff summary', async t => {
  const tree = gitFixture(t);
  const unchanged = validateSourceTree(tree.source, { cwd: tree.cwd, currentSha: tree.source });
  assert.equal(unchanged.summary, '(no changes)');
  const current = tree.commit('scripts/merge-android-apks.py', '# corrected merger\n');
  const reports = [];
  const result = await runWithTree(fixture(), tree, current, diff => reports.push(diff));
  assert.equal(result.commit, tree.source);
  assert.deepEqual(reports[0].files, ['scripts/merge-android-apks.py']);
  assert.equal(reports[0].blocked.length, 0);
  assert.match(reports[0].summary, /merge-android-apks.py/);
});
test('real git rejects a valid-looking wrong source SHA even when the run and artifacts agree', async t => {
  const tree = gitFixture(t), f = fixture();
  const wrong = 'b'.repeat(40);
  tree.source = wrong;
  await assert.rejects(() => runWithTree(f, tree, tree.git('rev-parse', 'HEAD')), /not available/);
  assert.equal(f.calls.some(url => url.includes('/artifacts?')), false);
});
test('real git rejects a non-ancestor source SHA', async t => {
  const tree = gitFixture(t);
  const base = tree.source;
  const current = tree.commit('docs/current.md', 'current\n');
  tree.git('checkout', '-b', 'other-ci-history', base);
  tree.source = tree.commit('docs/other.md', 'other\n');
  tree.git('checkout', 'development');
  await assert.rejects(() => runWithTree(fixture(), tree, current), /not an ancestor/);
});
test('real git rejects an ancestor SHA supplied as the current build instead of HEAD', t => {
  const tree = gitFixture(t);
  tree.commit('docs/new.md', 'new\n');
  assert.throws(() => validateSourceTree(tree.source, { cwd: tree.cwd, currentSha: tree.source }), /checked-out HEAD/);
});
test('real git rejects a source run whose diff touches app code and reports the blocked diff', async t => {
  const tree = gitFixture(t), f = fixture();
  const current = tree.commit('ExpoLyrics/app/index.tsx', 'export default 2;\n');
  const reports = [];
  await assert.rejects(() => runWithTree(f, tree, current, diff => reports.push(diff)), /APK inputs/);
  assert.deepEqual(reports[0].blocked, ['ExpoLyrics/app/index.tsx']);
  assert.match(reports[0].summary, /index.tsx/);
  assert.equal(f.calls.some(url => url.includes('/artifacts?')), false);
  const summary = path.join(tree.cwd, 'job-summary');
  writeDiffSummary(summary, reports[0]);
  assert.match(fs.readFileSync(summary, 'utf8'), /REJECTED[\s\S]*index.tsx/);
});
for (const file of [
  'android/build.gradle', 'ExpoLyrics/modules/native/src/main.cpp',
  'ExpoLyrics/lib/player.ts', 'ExpoLyrics/assets/cover.png', 'ExpoLyrics/package-lock.json',
  'native/lyrics-renderer/src/lib.rs', 'native/lyrics-renderer/Cargo.lock',
  'ExpoLyrics/android/gradle/wrapper/gradle-wrapper.properties', 'ExpoLyrics/app.config.js',
  'ExpoLyrics/app.json', 'VERSION', 'package.json', 'scripts/build-rust-lyrics-android.sh',
  'scripts/set-release-version.js', 'docs/native.cpp',
]) {
  test('real git fails closed on APK input ' + file, t => {
    const tree = gitFixture(t);
    const current = tree.commit(file, 'changed\n');
    assert.throws(() => validateSourceTree(tree.source, { cwd: tree.cwd, currentSha: current }), /APK inputs/);
  });
}
test('real git does not hide an app deletion as a documentation rename', t => {
  const tree = gitFixture(t);
  tree.git('mv', 'ExpoLyrics/app/index.tsx', 'index.md');
  tree.git('-c', 'commit.gpgsign=false', 'commit', '-m', 'rename');
  const current = tree.git('rev-parse', 'HEAD');
  assert.throws(() => validateSourceTree(tree.source, { cwd: tree.cwd, currentSha: current }), /APK inputs/);
});
test('diff summary escapes repository-controlled HTML', t => {
  const tree = gitFixture(t), file = path.join(tree.cwd, 'summary');
  writeDiffSummary(file, { sourceSha: tree.source, currentSha: tree.source,
    summary: '<script>alert(1)</script>', blocked: ['<img>'] });
  const text = fs.readFileSync(file, 'utf8');
  assert.doesNotMatch(text, /<script>|<img>/);
  assert.match(text, /&lt;script&gt;/);
});
test('workflow fetches history only for reuse and keeps current SHA binding enabled', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/android-apk.yml'), 'utf8');
  const pack = workflow.split('  build-android-apk:\n')[1].split('  publish-android-apk:\n')[0];
  assert.ok(pack.includes("fetch-depth: $" + "{{ inputs.reuse_run_id != '' && '0' || '1' }}"));
  const script = fs.readFileSync(path.join(__dirname, '../android-reuse-run.cjs'), 'utf8');
  assert.match(script, /currentSha: process.env.GITHUB_SHA/);
  assert.match(script, /reportDiff: diff => writeDiffSummary/);
});
