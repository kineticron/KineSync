const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ABIS, validateReuse } = require('../android-reuse-run.cjs');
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
    options: { repository: 'kineticron/KineSync', runId: '12345', architecture: 'universal' } };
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
