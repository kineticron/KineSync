const { execFileSync } = require('node:child_process');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { ABIS, validateReuse, validateSourceTree, writeDiffSummary, PACKAGING_ONLY_FILES } = require('../android-reuse-run.cjs');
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

const ISOLATION_BLOCK = "      - name: Remove packaging-only files from ABI workspace\n        shell: bash\n        working-directory: ${{ github.workspace }}\n        run: |\n          set -euo pipefail\n          rm -f -- scripts/android-reuse-recipe.py scripts/android-reuse-run.cjs scripts/merge-android-apks.py scripts/test/android-reuse-run.test.cjs scripts/test/merge-android-apks.test.cjs\n\n";
const BASE_RECIPE = "name: Android APK\non:\n  workflow_dispatch:\n    inputs:\n      build_variant: {default: release, type: string}\nenv:\n  NATIVE_MODE: release\njobs:\n  prepare-android-matrix:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo plan\n  build-android-abi:\n    needs: prepare-android-matrix\n    runs-on: ubuntu-24.04\n    env: {NATIVE_FLAG: baseline}\n    strategy:\n      matrix: {abi: [arm64-v8a, x86]}\n    steps:\n      - name: Checkout\n        uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262\n        with:\n          persist-credentials: false\n      - name: Remove packaging-only files from ABI workspace\n        shell: bash\n        working-directory: ${{ github.workspace }}\n        run: |\n          set -euo pipefail\n          rm -f -- scripts/android-reuse-recipe.py scripts/android-reuse-run.cjs scripts/merge-android-apks.py scripts/test/android-reuse-run.test.cjs scripts/test/merge-android-apks.test.cjs\n\n      - run: echo native\n  build-android-apk:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo package\n  publish-android-apk:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo publish\n";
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
  write('.github/workflows/android-apk.yml', BASE_RECIPE);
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
  const current = tree.commit('scripts/merge-android-apks.py', '# corrected packaging\n');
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


const RECIPE_PATH = '.github/workflows/android-apk.yml';
const PYTHON = process.env.REUSE_RECIPE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const BASH = process.platform === 'win32' ? 'C:\\Program Files\\Git\\bin\\bash.exe' : 'bash';
function recipeFixture(t, workflow = BASE_RECIPE) {
  const tree = gitFixture(t);
  if (workflow !== BASE_RECIPE) tree.source = tree.commit(RECIPE_PATH, workflow);
  return tree;
}
function validateRecipeDiff(tree, current) {
  return validateSourceTree(tree.source, { cwd: tree.cwd, currentSha: current });
}
function directRecipe(tree, source = tree.source, current = tree.git('rev-parse', 'HEAD')) {
  return execFileSync(PYTHON, [path.join(__dirname, '../android-reuse-recipe.py'), source, current],
    { cwd: tree.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
function actualIsolation() {
  const workflow = fs.readFileSync(path.join(__dirname, '../../', RECIPE_PATH), 'utf8');
  const start = workflow.indexOf('      - name: Remove packaging-only files from ABI workspace');
  assert.ok(start > workflow.indexOf('  build-android-abi:\n'));
  const end = workflow.indexOf('      - name:', start + 1);
  const block = workflow.slice(start, end);
  const script = block.split('        run: |\n')[1].trimEnd().split('\n')
    .map(line => line.slice(10)).join('\n') + '\n';
  return { workflow, block, script };
}
function shell(tree, script) {
  const result = require('node:child_process').spawnSync(BASH, ['-c', script],
    { cwd: tree.cwd, env: process.env, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}
function packagingChange(tree) {
  return tree.commit('scripts/merge-android-apks.py', '# packaging repaired\n');
}

test('packaging allowlist remains the same explicit five paths in JS, Python and deletion step', () => {
  const expected = [
    'scripts/merge-android-apks.py', 'scripts/android-reuse-run.cjs',
    'scripts/android-reuse-recipe.py', 'scripts/test/android-reuse-run.test.cjs',
    'scripts/test/merge-android-apks.test.cjs',
  ].sort();
  assert.deepEqual([...PACKAGING_ONLY_FILES].sort(), expected);
  const result = execFileSync(PYTHON, ['-c',
    'import runpy,json,sys; m=runpy.run_path(sys.argv[1]); print(json.dumps(sorted(m["PACKAGING_ONLY_FILES"])))',
    path.join(__dirname, '../android-reuse-recipe.py')], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(result), expected);
  const { block, script } = actualIsolation();
  assert.equal(block, ISOLATION_BLOCK);
  assert.equal(script, 'set -euo pipefail\nrm -f -- ' + expected.join(' ') + '\n');
  const { workflow } = actualIsolation();
  const producer = workflow.split('  build-android-abi:\n')[1].split('  build-android-apk:\n')[0];
  assert.match(producer, /steps:\n      - name: Checkout\n[\s\S]*?persist-credentials: false\n\n      - name: Remove packaging-only files/);
  const stepsBefore = producer.slice(producer.indexOf('    steps:'), producer.indexOf(block));
  assert.equal((stepsBefore.match(/      - /g) || []).length, 1);
});

for (const file of PACKAGING_ONLY_FILES) {
  test('real Git allows a packaging-only edit with the mandatory producer boundary ' + file, t => {
    const tree = recipeFixture(t);
    tree.source = tree.commit(file, '# old packaging\n');
    const current = tree.commit(file, '# new packaging\n');
    assert.deepEqual(validateRecipeDiff(tree, current).files, [file]);
  });
}
test('real Git rejects unrelated non-Android workflow changes', t => {
  const tree = recipeFixture(t);
  const current = tree.commit('.github/workflows/other.yml', 'name: Other\non: push\njobs:\n  other:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo unchanged-ABI\n');
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
  assert.throws(() => directRecipe(tree), /APK inputs/);
});
for (const file of [
  'docs/native.md', 'docs/build.txt', 'docs/image.svg', 'README.md',
  'scripts/extra/merge-android-apks.py', 'scripts/test/native-helper.cjs',
  '.github/actions/native/action.yml', 'ci/native/index.cjs',
  '.github/workflows/subdir/other.yml', '.github/actions/other.yml',
]) {
  test('complete source-tree freeze rejects non-allowlisted input ' + file, t => {
    const tree = recipeFixture(t);
    const current = tree.commit(file, 'changed\n');
    assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
    assert.throws(() => directRecipe(tree), /APK inputs/);
  });
}
for (const [label, before, after] of [
  ['workflow env', 'NATIVE_MODE: release', 'NATIVE_MODE: development'],
  ['inputs', 'default: release', 'default: development'],
  ['ABI env', 'NATIVE_FLAG: baseline', 'NATIVE_FLAG: different'],
  ['ABI matrix', 'abi: [arm64-v8a, x86]', 'abi: [x86]'],
  ['ABI steps', 'echo native', 'echo different-native'],
  ['matrix planner', 'echo plan', 'echo different-plan'],
  ['packaging job', 'echo package', 'echo repaired-package'],
  ['publishing job', 'echo publish', 'echo repaired-publish'],
]) {
  test('Android workflow itself stays frozen, including ' + label, t => {
    const tree = recipeFixture(t);
    const current = tree.commit(RECIPE_PATH, BASE_RECIPE.replace(before, after));
    assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
    assert.throws(() => directRecipe(tree), /APK inputs/);
  });
}
test('actual Android versionCode recipe mutation rejects rather than admitting a workflow diff', t => {
  const actual = fs.readFileSync(path.join(__dirname, '../../', RECIPE_PATH), 'utf8');
  assert.ok(actual.includes('const versionCode = 100000 + runNumber;'));
  const tree = recipeFixture(t, actual);
  const current = tree.commit(RECIPE_PATH,
    actual.replace('const versionCode = 100000 + runNumber;', 'const versionCode = 200000 + runNumber;'));
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
});
for (const [label, transform] of [
  ['absent deletion step', recipe => recipe.replace(ISOLATION_BLOCK, '')],
  ['late deletion step', recipe => recipe.replace(ISOLATION_BLOCK, '').replace('      - run: echo native\n', '      - run: echo native\n' + ISOLATION_BLOCK)],
  ['conditional deletion', recipe => recipe.replace('        shell: bash', '        if: false\n        shell: bash')],
  ['continue-on-error deletion', recipe => recipe.replace('        shell: bash', '        continue-on-error: true\n        shell: bash')],
  ['incomplete file list', recipe => recipe.replace(' scripts/merge-android-apks.py', '')],
  ['wrong working directory', recipe => recipe.replace('github.workspace', 'runner.temp')],
  ['different shell', recipe => recipe.replace('shell: bash', 'shell: sh')],
  ['rerooted checkout', recipe => recipe.replace('persist-credentials: false', 'persist-credentials: false\n          path: elsewhere')],
  ['command before checkout', recipe => recipe.replace('      - name: Checkout', '      - run: echo before-checkout\n      - name: Checkout')],
]) {
  test('source run without the exact structural boundary rejects ' + label, t => {
    const changed = transform(BASE_RECIPE);
    assert.notEqual(changed, BASE_RECIPE);
    const tree = recipeFixture(t, changed);
    const current = packagingChange(tree);
    assert.throws(() => validateRecipeDiff(tree, current), /must delete packaging-only files immediately after checkout/);
  });
}
test('a source run before the new boundary cannot be reused by a current run with the boundary', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace(ISOLATION_BLOCK, ''));
  const current = tree.commit(RECIPE_PATH, BASE_RECIPE);
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
});
test('real deletion step removes every allowlisted file but preserves native inputs and docs', t => {
  const tree = recipeFixture(t);
  for (const file of PACKAGING_ONLY_FILES) tree.write(file, 'packaging\n');
  tree.write('scripts/native.sh', 'native\n');
  tree.write('docs/native.md', 'frozen docs\n');
  const result = shell(tree, actualIsolation().script);
  assert.equal(result.status, 0, result.stderr);
  for (const file of PACKAGING_ONLY_FILES) assert.equal(fs.existsSync(path.join(tree.cwd, file)), false, file);
  assert.equal(fs.readFileSync(path.join(tree.cwd, 'scripts/native.sh'), 'utf8'), 'native\n');
  assert.equal(fs.readFileSync(path.join(tree.cwd, 'docs/native.md'), 'utf8'), 'frozen docs\n');
  assert.equal(shell(tree, actualIsolation().script).status, 0, 'missing packaging files are harmless');
});
test('deletion failure cannot continue to the build', t => {
  const tree = recipeFixture(t);
  fs.mkdirSync(path.join(tree.cwd, 'scripts/merge-android-apks.py'), { recursive: true });
  const result = shell(tree, actualIsolation().script + 'printf BUILD_RAN\n');
  assert.notEqual(result.status, 0);
  assert.doesNotMatch(result.stdout, /BUILD_RAN/);
});
test('quote-split python3 merger reference cannot read mutable packaging after actual deletion', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'python3 scripts/merge-""android-apks.py'));
  tree.source = tree.commit('scripts/merge-android-apks.py', 'print("OLD_NATIVE_MODE")\n');
  const current = tree.commit('scripts/merge-android-apks.py', 'print("MUTATED_NATIVE_MODE")\n');
  assert.deepEqual(validateRecipeDiff(tree, current).files, ['scripts/merge-android-apks.py']);
  // Real shell and real Python. Only the python3 executable location is injected
  // on Windows, whose installed interpreter is named python.exe.
  const prefix = process.platform === 'win32'
    ? 'python3() { "$REUSE_RECIPE_PYTHON" "$@"; }\n' : '';
  const command = prefix + 'python3 scripts/merge-""android-apks.py\n';
  const before = shell(tree, command);
  assert.equal(before.status, 0, before.stderr);
  assert.match(before.stdout, /MUTATED_NATIVE_MODE/);
  const after = shell(tree, actualIsolation().script + command);
  assert.notEqual(after.status, 0);
  assert.doesNotMatch(after.stdout, /MUTATED_NATIVE_MODE/);
  assert.equal(fs.existsSync(path.join(tree.cwd, 'scripts/merge-android-apks.py')), false);
});
test('docs sourced by unchanged producer cannot change across a reused run', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'source docs/native.md'));
  tree.source = tree.commit('docs/native.md', 'echo OLD_NATIVE_MODE\n');
  const current = tree.commit('docs/native.md', 'echo MUTATED_NATIVE_MODE\n');
  assert.match(shell(tree, 'source docs/native.md').stdout, /MUTATED_NATIVE_MODE/);
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs.*docs\/native.md/);
  assert.throws(() => directRecipe(tree), /APK inputs.*docs\/native.md/);
});
test('docs reference is harmless only when the docs input stays identical', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'source docs/native.md'));
  tree.source = tree.commit('docs/native.md', 'echo FROZEN_NATIVE_MODE\n');
  const current = packagingChange(tree);
  assert.deepEqual(validateRecipeDiff(tree, current).files, ['scripts/merge-android-apks.py']);
});
const INVALID_RECIPES = [
  'name: Android\njobs: [\n',
  BASE_RECIPE.replace('  NATIVE_MODE: release', '  NATIVE_MODE: release\n  NATIVE_MODE: different'),
  BASE_RECIPE + '\n---\nname: Second\n',
  BASE_RECIPE.replace('NATIVE_MODE: release', 'NATIVE_MODE: !unknown value'),
  BASE_RECIPE.replace('NATIVE_MODE: release', 'NATIVE_MODE: &mode release'),
];
for (const [index, invalid] of INVALID_RECIPES.entries()) {
  test('unchanged invalid or unsupported source/current YAML still rejects ' + index, t => {
    const tree = recipeFixture(t, invalid);
    const current = packagingChange(tree);
    assert.throws(() => validateRecipeDiff(tree, current), /producer recipe or dependency validation failed/);
  });
}
test('transitive reusable workflow edit and non-semantic formatting both reject', t => {
  const root = BASE_RECIPE + '  native-helper:\n    uses: ./.github/workflows/native.yml\n';
  const tree = recipeFixture(t, root);
  const reusable = 'on: workflow_call\njobs:\n  nested:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo old-native\n';
  tree.source = tree.commit('.github/workflows/native.yml', reusable);
  let current = tree.commit('.github/workflows/native.yml', reusable.replace('old-native', 'changed-native'));
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
  current = tree.commit('.github/workflows/native.yml', reusable.replace('on:', '# comment\non:'));
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
  assert.throws(() => directRecipe(tree), /APK inputs/);
});
test('nested reusable dependency changes reject', t => {
  const tree = recipeFixture(t, BASE_RECIPE + '  native-helper:\n    uses: ./.github/workflows/native.yml\n');
  tree.write('.github/workflows/native.yml', 'on: workflow_call\njobs:\n  nested:\n    uses: ./.github/workflows/toolchain.yml\n');
  const toolchain = 'on: workflow_call\njobs:\n  nested:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo original\n';
  tree.source = tree.commit('.github/workflows/toolchain.yml', toolchain);
  const current = tree.commit('.github/workflows/toolchain.yml', toolchain.replace('original', 'changed'));
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
});
for (const [label, workflow, dependency, contents] of [
  ['cycle', BASE_RECIPE + '  native-helper:\n    uses: ./.github/workflows/native.yml\n',
    '.github/workflows/native.yml', 'on: workflow_call\njobs:\n  loop:\n    uses: ./.github/workflows/native.yml\n'],
  ['invalid action', BASE_RECIPE.replace('      - run: echo native', '      - uses: ./.github/actions/native'),
    '.github/actions/native/action.yml', 'runs: [\n'],
  ['missing local workflow', BASE_RECIPE + '  native-helper:\n    uses: ./.github/workflows/missing.yml\n', null, null],
  ['unpinned remote action', BASE_RECIPE.replace('      - run: echo native', '      - uses: actions/setup-node@main'), null, null],
]) {
  test('unsupported producer dependency fails closed ' + label, t => {
    const tree = recipeFixture(t, workflow);
    if (dependency) tree.source = tree.commit(dependency, contents);
    const current = packagingChange(tree);
    assert.throws(() => validateRecipeDiff(tree, current), /producer recipe or dependency validation failed/);
  });
}
test('parser absence never falls back to allowing a packaging change', t => {
  const tree = recipeFixture(t);
  const current = packagingChange(tree);
  const previous = process.env.REUSE_RECIPE_PYTHON;
  process.env.REUSE_RECIPE_PYTHON = path.join(tree.cwd, 'missing-python');
  try {
    assert.throws(() => validateRecipeDiff(tree, current), /producer recipe or dependency validation failed/);
  } finally {
    if (previous === undefined) delete process.env.REUSE_RECIPE_PYTHON;
    else process.env.REUSE_RECIPE_PYTHON = previous;
  }
});
test('workflow installs pinned YAML parser only for reuse and before provenance/signing', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../../', RECIPE_PATH), 'utf8');
  const parser = workflow.indexOf('      - name: Install Android reuse YAML parser');
  const guard = workflow.indexOf('      - name: Validate reused Android run');
  const secrets = workflow.indexOf('      - name: Configure release signing and version');
  assert.ok(parser > 0 && parser < guard && guard < secrets);
  assert.match(workflow.slice(parser, guard), /if: inputs.reuse_run_id != ''/);
  assert.match(workflow.slice(parser, guard), /PyYAML==6\.0\.5/);
  assert.match(workflow.slice(parser, guard), /REUSE_RECIPE_PYTHON=/);
  const ci = fs.readFileSync(path.join(__dirname, '../../.github/workflows/ci.yml'), 'utf8');
  assert.ok(ci.indexOf('Install YAML parser for reuse regression tests') < ci.indexOf('Check documentation, versions, and workflow policy'));
  assert.match(ci, /PyYAML==6\.0\.5/);
});

test('changed unrelated workflow read by producer rejects reuse despite surviving deletion', t => {
  const file = '.github/workflows/unrelated.yml';
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'cat ' + file));
  tree.source = tree.commit(file, 'name: Unrelated\nenv:\n  NATIVE_MODE: release\n');
  const current = tree.commit(file, 'name: Unrelated\nenv:\n  NATIVE_MODE: debug\n');
  const result = shell(tree, actualIsolation().script + 'cat ' + file);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /NATIVE_MODE: debug/);
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs.*unrelated[.]yml/);
  assert.throws(() => directRecipe(tree), /APK inputs.*unrelated[.]yml/);
});
