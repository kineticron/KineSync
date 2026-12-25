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

const BASE_RECIPE = "name: Android APK\non:\n  workflow_dispatch:\n    inputs:\n      build_variant: {default: release, type: string}\nenv:\n  NATIVE_MODE: release\njobs:\n  prepare-android-matrix:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo plan\n  build-android-abi:\n    needs: prepare-android-matrix\n    runs-on: ubuntu-24.04\n    env: {NATIVE_FLAG: baseline}\n    strategy:\n      matrix: {abi: [arm64-v8a, x86]}\n    steps:\n      - run: echo native\n  build-android-apk:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo package\n  publish-android-apk:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo publish\n";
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
  const current = tree.commit('docs/merger.md', 'corrected merger documentation\n');
  const reports = [];
  const result = await runWithTree(fixture(), tree, current, diff => reports.push(diff));
  assert.equal(result.commit, tree.source);
  assert.deepEqual(reports[0].files, ['docs/merger.md']);
  assert.equal(reports[0].blocked.length, 0);
  assert.match(reports[0].summary, /merger.md/);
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
function recipeFixture(t, workflow = BASE_RECIPE) {
  const tree = gitFixture(t);
  if (workflow !== BASE_RECIPE) tree.source = tree.commit(RECIPE_PATH, workflow);
  return tree;
}
function validateRecipeDiff(tree, current) {
  return validateSourceTree(tree.source, { cwd: tree.cwd, currentSha: current });
}
test('real Git rejects the actual Android producer versionCode recipe change', t => {
  const actual = fs.readFileSync(path.join(__dirname, '../../', RECIPE_PATH), 'utf8');
  assert.ok(actual.includes('const versionCode = 100000 + runNumber;'));
  const tree = recipeFixture(t, actual);
  const current = tree.commit(RECIPE_PATH,
    actual.replace('const versionCode = 100000 + runNumber;', 'const versionCode = 200000 + runNumber;'));
  assert.throws(() => validateRecipeDiff(tree, current), /recipe changed after YAML normalization/);
});
for (const [label, before, after] of [
  ['workflow-level env', 'NATIVE_MODE: release', 'NATIVE_MODE: development'],
  ['workflow inputs', 'default: release', 'default: development'],
  ['ABI env', 'NATIVE_FLAG: baseline', 'NATIVE_FLAG: different'],
  ['ABI matrix', 'abi: [arm64-v8a, x86]', 'abi: [x86]'],
  ['ABI steps', 'echo native', 'echo different-native'],
  ['matrix planner', 'echo plan', 'echo different-plan'],
]) {
  test('real Git rejects changed ' + label, t => {
    const tree = recipeFixture(t);
    assert.ok(BASE_RECIPE.includes(before));
    const current = tree.commit(RECIPE_PATH, BASE_RECIPE.replace(before, after));
    assert.throws(() => validateRecipeDiff(tree, current), /recipe changed after YAML normalization/);
  });
}
test('real Git allows only packaging/publishing job changes after YAML normalization', t => {
  const tree = recipeFixture(t);
  const changed = BASE_RECIPE.replace('echo package', 'echo repaired-package')
    .replace('echo publish', 'echo repaired-publish')
    .replace('name: Android APK', 'name: "Android APK" # formatting only');
  const current = tree.commit(RECIPE_PATH, changed);
  assert.deepEqual(validateRecipeDiff(tree, current).files, [RECIPE_PATH]);
});
test('real Git allows unrelated workflow changes', t => {
  const tree = recipeFixture(t);
  const current = tree.commit('.github/workflows/other.yml', 'name: Unrelated\non: push\njobs:\n  other:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo unrelated\n');
  assert.doesNotThrow(() => validateRecipeDiff(tree, current));
});
for (const broken of [
  'name: Android\njobs: [\n',
  BASE_RECIPE.replace('  NATIVE_MODE: release', '  NATIVE_MODE: release\n  NATIVE_MODE: different'),
  BASE_RECIPE + '\n---\nname: Second\n',
  BASE_RECIPE.replace('NATIVE_MODE: release', 'NATIVE_MODE: !unknown value'),
  BASE_RECIPE.replace('NATIVE_MODE: release', 'NATIVE_MODE: &mode release'),
]) {
  test('real Git rejects invalid or unsupported recipe YAML', t => {
    const tree = recipeFixture(t);
    const current = tree.commit(RECIPE_PATH, broken);
    assert.throws(() => validateRecipeDiff(tree, current), /producer recipe or dependency validation failed/);
  });
}
test('real Git rejects an unparseable source workflow even if current workflow is valid', t => {
  const tree = recipeFixture(t, 'jobs: [\n');
  const current = tree.commit(RECIPE_PATH, BASE_RECIPE);
  assert.throws(() => validateRecipeDiff(tree, current), /producer recipe or dependency validation failed/);
});
const REUSABLE_RECIPE = 'name: Native\non: workflow_call\njobs:\n  compile:\n    runs-on: ubuntu-24.04\n    steps:\n      - run: echo old-native\n';
const CALL_RECIPE = BASE_RECIPE.replace('      - run: echo native', '      - uses: ./.github/actions/native');
test('real Git rejects changes in nested local reusable workflow recipes', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('      - run: echo native',
    '      - run: echo unchanged'));
  const root = BASE_RECIPE.replace('    steps:\n      - run: echo native',
    '    uses: ./.github/workflows/native.yml');
  tree.write(RECIPE_PATH, root);
  tree.write('.github/workflows/native.yml',
    'on: workflow_call\njobs:\n  nested:\n    uses: ./.github/workflows/toolchain.yml\n');
  tree.source = tree.commit('.github/workflows/toolchain.yml', REUSABLE_RECIPE);
  const current = tree.commit('.github/workflows/toolchain.yml',
    REUSABLE_RECIPE.replace('old-native', 'changed-native'));
  assert.throws(() => validateRecipeDiff(tree, current), /recipe changed after YAML normalization/);
});
test('real Git rejects composite-action changes even behind unchanged ABI steps', t => {
  const tree = recipeFixture(t, CALL_RECIPE);
  tree.source = tree.commit('.github/actions/native/action.yml',
    'name: Native\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo old-native\n');
  const current = tree.commit('.github/actions/native/action.yml',
    'name: Native\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: echo changed-native\n');
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs|dependencies changed/);
});
test('real Git rejects an unparseable unchanged composite-action dependency', t => {
  const tree = recipeFixture(t, CALL_RECIPE);
  tree.source = tree.commit('.github/actions/native/action.yml', 'runs: [\n');
  const current = tree.commit(RECIPE_PATH, CALL_RECIPE.replace('echo package', 'echo repaired-package'));
  assert.throws(() => validateRecipeDiff(tree, current), /producer recipe or dependency validation failed/);
});
test('real Git rejects transitive script edits, including files under scripts/test', t => {
  const root = BASE_RECIPE.replace('echo native', 'bash scripts/native.sh');
  const tree = recipeFixture(t, root);
  tree.write('scripts/native.sh', 'node scripts/test/native-helper.cjs\n');
  tree.source = tree.commit('scripts/test/native-helper.cjs', 'console.log("old-native");\n');
  const current = tree.commit('scripts/test/native-helper.cjs', 'console.log("changed-native");\n');
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs|dependencies changed/);
});
test('real Git rejects a local reusable workflow cycle', t => {
  const root = BASE_RECIPE.replace('    steps:\n      - run: echo native',
    '    uses: ./.github/workflows/native.yml');
  const tree = recipeFixture(t, root);
  tree.source = tree.commit('.github/workflows/native.yml',
    'on: workflow_call\njobs:\n  native:\n    uses: ./.github/workflows/native.yml\n');
  const current = tree.commit(RECIPE_PATH, root.replace('echo package', 'echo repaired-package'));
  assert.throws(() => validateRecipeDiff(tree, current), /Cyclic local recipe reference/);
});
test('real Git rejects a missing local dependency or an unpinned remote producer action', t => {
  for (const uses of ['./.github/workflows/missing.yml', 'actions/checkout@main']) {
    const root = BASE_RECIPE.replace('      - run: echo native', '      - uses: ' + uses);
    const tree = recipeFixture(t, root);
    const current = tree.commit(RECIPE_PATH, root.replace('echo package', 'echo repaired-package'));
    assert.throws(() => validateRecipeDiff(tree, current), /producer recipe or dependency validation failed/);
  }
});
test('recipe parser failures never fall back to allowing a changed workflow', t => {
  const tree = recipeFixture(t);
  const current = tree.commit(RECIPE_PATH, BASE_RECIPE.replace('echo package', 'echo repaired-package'));
  const previous = process.env.REUSE_RECIPE_PYTHON;
  process.env.REUSE_RECIPE_PYTHON = path.join(tree.cwd, 'missing-python');
  try {
    assert.throws(() => validateRecipeDiff(tree, current), /producer recipe or dependency validation failed/);
  } finally {
    if (previous === undefined) delete process.env.REUSE_RECIPE_PYTHON;
    else process.env.REUSE_RECIPE_PYTHON = previous;
  }
});
test('workflow installs the pinned YAML parser only for reuse and before provenance/signing', () => {
  const workflow = fs.readFileSync(path.join(__dirname, '../../', RECIPE_PATH), 'utf8');
  const parser = workflow.indexOf('      - name: Install Android reuse YAML parser');
  const guard = workflow.indexOf('      - name: Validate reused Android run');
  const secrets = workflow.indexOf('      - name: Configure release signing and version');
  assert.ok(parser > 0 && parser < guard && guard < secrets);
  assert.match(workflow.slice(parser, guard), /if: inputs.reuse_run_id != ''/);
  assert.match(workflow.slice(parser, guard), /PyYAML==6\.0\.5/);
  assert.match(workflow.slice(parser, guard), /REUSE_RECIPE_PYTHON=/);
  const ci = fs.readFileSync(path.join(__dirname, '../../.github/workflows/ci.yml'), 'utf8');
  assert.ok(ci.indexOf('Install YAML parser for reuse regression tests')
    < ci.indexOf('Check documentation, versions, and workflow policy'));
  assert.match(ci, /PyYAML==6\.0\.5/);
  assert.match(ci, /REUSE_RECIPE_PYTHON=/);
});

test('packaging exception lists stay explicit, short and synchronized', () => {
  const expected = [
    'scripts/merge-android-apks.py',
    'scripts/android-reuse-run.cjs',
    'scripts/android-reuse-recipe.py',
    'scripts/test/android-reuse-run.test.cjs',
    'scripts/test/merge-android-apks.test.cjs',
  ].sort();
  assert.deepEqual([...PACKAGING_ONLY_FILES].sort(), expected);
  const python = process.env.REUSE_RECIPE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  const code = 'import ast,json,sys; module=ast.parse(open(sys.argv[1],encoding="utf8").read()); '
    + 'value=next(n.value for n in module.body if isinstance(n,ast.Assign) '
    + 'and any(isinstance(t,ast.Name) and t.id=="PACKAGING_ONLY_FILES" for t in n.targets)); '
    + 'print(json.dumps(sorted(ast.literal_eval(value))))';
  const actual = JSON.parse(execFileSync(python,
    ['-c', code, path.join(__dirname, '../android-reuse-recipe.py')], { encoding: 'utf8' }));
  assert.deepEqual(actual, expected);
});
test('real Git accepts an actual merge-script-only packaging fix', t => {
  const tree = recipeFixture(t);
  const file = 'scripts/merge-android-apks.py';
  const original = fs.readFileSync(path.join(__dirname, '../merge-android-apks.py'), 'utf8');
  tree.source = tree.commit(file, original);
  const current = tree.commit(file, original + '\n# Packaging-only repair regression.\n');
  assert.deepEqual(validateRecipeDiff(tree, current).files, [file]);
});
for (const file of [
  'scripts/android-reuse-run.cjs',
  'scripts/android-reuse-recipe.py',
  'scripts/test/android-reuse-run.test.cjs',
  'scripts/test/merge-android-apks.test.cjs',
]) {
  test('real Git permits isolated packaging helper/test change in ' + file, t => {
    const tree = recipeFixture(t);
    tree.source = tree.commit(file, '# original packaging fixture\n');
    const current = tree.commit(file, '# changed packaging fixture\n');
    assert.deepEqual(validateRecipeDiff(tree, current).files, [file]);
  });
}
test('real Git rejects a native build-script change through both validators', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'bash scripts/build-rust-lyrics-android.sh'));
  tree.source = tree.commit('scripts/build-rust-lyrics-android.sh', 'echo original-native\n');
  const current = tree.commit('scripts/build-rust-lyrics-android.sh', 'echo changed-native\n');
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
  const python = process.env.REUSE_RECIPE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
  assert.throws(() => execFileSync(python,
    [path.join(__dirname, '../android-reuse-recipe.py'), tree.source, current],
    { cwd: tree.cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }),
  /script\/action dependencies changed/);
});
for (const file of [
  'scripts/merge-android-apks.py',
  'scripts/android-reuse-run.cjs',
  'scripts/android-reuse-recipe.py',
  'scripts/test/android-reuse-run.test.cjs',
  'scripts/test/merge-android-apks.test.cjs',
]) {
  test('packaging exception rejects a protected producer reference to ' + file, t => {
    const root = BASE_RECIPE.replace('echo native', 'python ' + file);
    const tree = recipeFixture(t, root);
    tree.source = tree.commit(file, '# original packaging fixture\n');
    const current = tree.commit(file, '# changed packaging fixture\n');
    assert.throws(() => validateRecipeDiff(tree, current), /referenced by producer dependency/);
  });
}
test('packaging exception rejects a transitive script dependency on the merger', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'bash scripts/native.sh'));
  tree.write('scripts/native.sh', 'bash scripts/inner.sh\n');
  tree.write('scripts/inner.sh', 'python scripts/merge-android-apks.py\n');
  tree.source = tree.commit('scripts/merge-android-apks.py', '# original merger\n');
  const current = tree.commit('scripts/merge-android-apks.py', '# changed merger\n');
  assert.throws(() => validateRecipeDiff(tree, current), /referenced by producer dependency/);
});
test('packaging exception rejects build-hook references outside the root scripts tree', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'node ExpoLyrics/scripts/native.cjs'));
  tree.write('ExpoLyrics/scripts/native.cjs', 'require("../../scripts/android-reuse-run.cjs");\n');
  tree.source = tree.commit('scripts/android-reuse-run.cjs', '// original validator\n');
  const current = tree.commit('scripts/android-reuse-run.cjs', '// changed validator\n');
  assert.throws(() => validateRecipeDiff(tree, current), /referenced by immutable repository dependency/);
});
test('packaging exception rejects a transitive reusable-workflow reference to the merger', t => {
  const root = BASE_RECIPE.replace('    steps:\n      - run: echo native',
    '    uses: ./.github/workflows/native.yml');
  const tree = recipeFixture(t, root);
  tree.write('.github/workflows/native.yml',
    'on: workflow_call\njobs:\n  inner:\n    uses: ./.github/workflows/inner.yml\n');
  tree.write('.github/workflows/inner.yml',
    REUSABLE_RECIPE.replace('echo old-native', 'python scripts/merge-android-apks.py'));
  tree.source = tree.commit('scripts/merge-android-apks.py', '# original merger\n');
  const current = tree.commit('scripts/merge-android-apks.py', '# changed merger\n');
  assert.throws(() => validateRecipeDiff(tree, current), /referenced by producer dependency/);
});
test('packaging exception rejects a composite-action dependency on the merger', t => {
  const tree = recipeFixture(t, CALL_RECIPE);
  tree.write('.github/actions/native/action.yml',
    'name: Native\nruns:\n  using: composite\n  steps:\n    - shell: bash\n      run: python scripts/merge-android-apks.py\n');
  tree.source = tree.commit('scripts/merge-android-apks.py', '# original merger\n');
  const current = tree.commit('scripts/merge-android-apks.py', '# changed merger\n');
  assert.throws(() => validateRecipeDiff(tree, current), /referenced by producer dependency/);
});
for (const selector of [
  'scripts/*.py', 'scripts/merge-*', 'scripts/' + '$' + '{HELPER}.py',
  'scripts/"' + '$' + '{HELPER}".py', 'scripts/%HELPER%.py', 'scripts/$env:HELPER.py',
]) {
  test('packaging exception fails closed on an ambiguous producer selector ' + selector, t => {
    const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'python ' + selector));
    tree.source = tree.commit('scripts/merge-android-apks.py', '# original merger\n');
    const current = tree.commit('scripts/merge-android-apks.py', '# changed merger\n');
    assert.throws(() => validateRecipeDiff(tree, current), /Ambiguous packaging-file selector/);
  });
}
test('packaging allowlist never admits matching basenames at other paths', t => {
  const tree = recipeFixture(t);
  const current = tree.commit('scripts/extra/merge-android-apks.py', '# not an allowed exception\n');
  assert.throws(() => validateRecipeDiff(tree, current), /APK inputs/);
});

test('packaging exception rejects ambiguous selectors in a transitive producer script', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'bash scripts/native.sh'));
  tree.write('scripts/native.sh', 'bash scripts/inner.sh\n');
  tree.write('scripts/inner.sh', 'python scripts/' + '$' + '{HELPER}.py\n');
  tree.source = tree.commit('scripts/merge-android-apks.py', '# original merger\n');
  const current = tree.commit('scripts/merge-android-apks.py', '# changed merger\n');
  assert.throws(() => validateRecipeDiff(tree, current), /Ambiguous packaging-file selector/);
});

test('unreachable setup selectors and documentation examples do not block packaging-only fixes', t => {
  const tree = recipeFixture(t);
  tree.write('scripts/setup.sh', 'sudo sh "$downloaded_setup"\n');
  tree.write('scripts/README.md', 'Examples only.\nnode --test scripts/test/*.test.cjs\n');
  tree.write('scripts/native.cjs', 'const platform = "android-*"; const regex = ".*";\n');
  tree.source = tree.commit('scripts/merge-android-apks.py', '# original merger\n');
  const current = tree.commit('scripts/merge-android-apks.py', '# changed merger\n');
  assert.deepEqual(validateRecipeDiff(tree, current).files, ['scripts/merge-android-apks.py']);
});

test('packaging exception rejects a document actually sourced by a producer', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'bash scripts/native.md'));
  tree.write('scripts/native.md', 'python scripts/merge-android-apks.py\n');
  tree.source = tree.commit('scripts/merge-android-apks.py', '# original merger\n');
  const current = tree.commit('scripts/merge-android-apks.py', '# changed merger\n');
  assert.throws(() => validateRecipeDiff(tree, current), /referenced by producer dependency/);
});

test('packaging exception rejects dynamic interpreter arguments in a reachable script', t => {
  const tree = recipeFixture(t, BASE_RECIPE.replace('echo native', 'bash scripts/native.sh'));
  tree.write('scripts/native.sh', 'python "$HELPER"\n');
  tree.source = tree.commit('scripts/merge-android-apks.py', '# original merger\n');
  const current = tree.commit('scripts/merge-android-apks.py', '# changed merger\n');
  assert.throws(() => validateRecipeDiff(tree, current), /Ambiguous packaging-file selector/);
});

test('packaging exception rejects a dynamic selector in an action outside the standard action tree', t => {
  const tree = recipeFixture(t, CALL_RECIPE.replace('./.github/actions/native', './ci/native'));
  tree.write('ci/native/action.yml', 'name: Native\nruns:\n  using: node24\n  main: index.cjs\n');
  tree.write('ci/native/index.cjs', 'require("node:child_process").execSync("python scripts/*.py");\n');
  tree.source = tree.commit('scripts/merge-android-apks.py', '# original merger\n');
  const current = tree.commit('scripts/merge-android-apks.py', '# changed merger\n');
  assert.throws(() => validateRecipeDiff(tree, current), /Ambiguous packaging-file selector/);
});
