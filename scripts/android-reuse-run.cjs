const fs = require('node:fs');

const ABIS = ['armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64'];
const WORKFLOW = '.github/workflows/android-apk.yml';

const { execFileSync } = require('node:child_process');
const PACKAGING_ONLY_FILES = Object.freeze([
  'scripts/merge-android-apks.py',
  'scripts/android-reuse-run.cjs',
  'scripts/android-reuse-recipe.py',
  'scripts/test/android-reuse-run.test.cjs',
  'scripts/test/merge-android-apks.test.cjs',
]);

function ciOnlyPath(file) {
  // Default deny. Only these packaging files are exempt, after the recipe dependency guard.
  return PACKAGING_ONLY_FILES.includes(file)
    || /^\.github\/workflows\/.*\.ya?ml$/.test(file)
    || /^docs\/.*\.(md|txt|rst|png|jpg|jpeg|svg)$/i.test(file)
    || /^[^/]+\.md$/i.test(file);
}

function validateSourceTree(sourceSha, { currentSha, cwd = process.cwd(), reportDiff = () => {} }) {
  if (!/^[0-9a-f]{40}$/.test(sourceSha || '') || !/^[0-9a-f]{40}$/.test(currentSha || '')) {
    throw new Error('Source and current commit must be full SHA values');
  }
  const git = args => execFileSync('git', args, { cwd, encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const sha of [sourceSha, currentSha]) {
    let resolved;
    try { resolved = git(['rev-parse', '--verify', sha + '^{commit}']).trim(); }
    catch { throw new Error('Commit is not available in checkout: ' + sha); }
    if (resolved !== sha) throw new Error('Commit resolution mismatch: ' + sha);
  }
  if (git(['rev-parse', 'HEAD']).trim() !== currentSha) {
    throw new Error('Current build SHA does not match checked-out HEAD');
  }
  try { git(['merge-base', '--is-ancestor', sourceSha, currentSha]); }
  catch { throw new Error('Source commit is not an ancestor of the current build'); }
  const args = ['--no-ext-diff', '--no-textconv', '--no-renames', sourceSha, currentSha, '--'];
  const files = git(['diff', '--name-only', '-z', ...args]).split('\0').filter(Boolean);
  const summary = git(['diff', '--stat', ...args]).trim() || '(no changes)';
  const blocked = files.filter(file => !ciOnlyPath(file));
  let recipeError;
  if (!blocked.length) {
    try {
      execFileSync(process.env.REUSE_RECIPE_PYTHON || (process.platform === 'win32' ? 'python' : 'python3'),
        [require('node:path').join(__dirname, 'android-reuse-recipe.py'), sourceSha, currentSha],
        { cwd, encoding: 'utf8', timeout: 120000, maxBuffer: 1024 * 1024,
          stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      recipeError = String(error.stderr || error.message).trim();
      blocked.push(WORKFLOW + ' (producer recipe or dependency validation failed)');
    }
  }
  reportDiff({ sourceSha, currentSha, files, summary, blocked, recipeError });
  if (blocked.length) {
    throw new Error('Source diff touches APK inputs or unapproved paths: ' + blocked.map(JSON.stringify).join(', ')
      + (recipeError ? '\n' + recipeError : ''));
  }
  return { sourceSha, currentSha, files, summary };
}

function writeDiffSummary(file, diff) {
  const escape = text => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  fs.appendFileSync(file,
    '### Android reuse content comparison\n\nSource ' + diff.sourceSha + '\n\nCurrent ' + diff.currentSha
    + '\n\nSource is an ancestor of the checked-out build. Diff result is '
    + (diff.blocked.length ? 'REJECTED' : 'CI/docs only, producer recipe unchanged')
    + '.\n\n<pre>' + escape(diff.summary) + '</pre>\n\n'
    + (diff.blocked.length ? 'Blocked paths\n\n<pre>' + escape(diff.blocked.join('\n')) + '</pre>\n\n' : '')
    + (diff.recipeError ? 'Recipe validation\n\n<pre>' + escape(diff.recipeError) + '</pre>\n\n' : ''));
}


async function validateReuse(api, { repository, runId, architecture, currentSha, cwd,
  verifySource = validateSourceTree, reportDiff }) {
  if (!/^[1-9][0-9]*$/.test(runId || '')) throw new Error('reuse_run_id must be a positive integer');
  if (architecture !== 'universal') throw new Error('reuse_run_id requires universal architecture');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository || '')) throw new Error('Invalid repository');
  const root = '/repos/' + repository;
  const run = await api(root + '/actions/runs/' + runId);
  const workflow = await api(root + '/actions/workflows/android-apk.yml');
  const sameRepo = repo => repo?.full_name?.toLowerCase() === repository.toLowerCase();
  if (!sameRepo(run.repository) || !sameRepo(run.head_repository)) {
    throw new Error('Source run must belong to this repository, not a fork');
  }
  if (String(run.id) !== runId || run.workflow_id !== workflow.id || run.path !== WORKFLOW) {
    throw new Error('Source must be an Android APK workflow run');
  }
  if (!['push', 'workflow_dispatch'].includes(run.event) || run.status !== 'completed') {
    throw new Error('Source run must be completed and trusted (push or workflow_dispatch)');
  }
  if (!/^[0-9a-f]{40}$/.test(run.head_sha)) throw new Error('Invalid source commit');
  await verifySource(run.head_sha, { currentSha, cwd, reportDiff });
  async function list(resource, field, query = '') {
    const values = [];
    for (let page = 1; page <= 100; page++) {
      const result = await api(root + '/actions/runs/' + runId + '/' + resource
        + '?per_page=100&page=' + page + query);
      if (!Array.isArray(result[field])) throw new Error('Invalid ' + resource + ' response');
      values.push(...result[field]);
      if (result[field].length < 100) return values;
    }
    throw new Error('Too many ' + resource + ' pages');
  }
  const jobs = await list('jobs', 'jobs', '&filter=latest');
  const artifacts = await list('artifacts', 'artifacts');
  const selected = [];
  for (const abi of ABIS) {
    const builds = jobs.filter(job => job.name === 'Build Android ABI (' + abi + ')');
    if (builds.length !== 1 || builds[0].conclusion !== 'success') {
      throw new Error('No successful source ABI build: ' + abi);
    }
    const matches = artifacts.filter(artifact => artifact.name === 'android-abi-' + abi);
    if (matches.length !== 1) throw new Error('Missing or duplicate source artifact: ' + abi);
    const artifact = matches[0];
    if (!Number.isSafeInteger(artifact.id) || artifact.id <= 0 || artifact.expired
        || !(artifact.size_in_bytes > 0) || artifact.workflow_run?.head_sha !== run.head_sha
        || String(artifact.workflow_run?.id) !== runId) {
      throw new Error('Expired or invalid source artifact provenance: ' + abi);
    }
    selected.push(artifact.id);
  }
  return { runId, commit: run.head_sha, artifactIds: selected.join(',') };
}

async function main() {
  const token = process.env.GH_TOKEN;
  if (!token) throw new Error('GH_TOKEN is required');
  const api = async path => {
    const response = await fetch('https://api.github.com' + path, {
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28' },
      signal: AbortSignal.timeout(30000),
      redirect: 'error',
    });
    if (!response.ok) throw new Error('GitHub API returned ' + response.status + ' for ' + path);
    return response.json();
  };
  const source = await validateReuse(api, {
    repository: process.env.GITHUB_REPOSITORY,
    runId: process.env.REUSE_RUN_ID,
    architecture: process.env.BUILD_ARCHITECTURE,
    currentSha: process.env.GITHUB_SHA,
    reportDiff: diff => writeDiffSummary(process.env.GITHUB_STEP_SUMMARY, diff),
  });
  fs.appendFileSync(process.env.GITHUB_OUTPUT,
    'run_id=' + source.runId + '\ncommit=' + source.commit
    + '\nartifact_ids=' + source.artifactIds + '\n');
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    '### Reused Android ABI source\n\nRun ' + source.runId + '\n\nCommit ' + source.commit
    + '\n\nAll four successful ABI builds belong to this repository and workflow.'
    + '\n\nThese are source-run binaries. Current-checkout JS and assets are not rebuilt.'
    + '\n\nCurrent strict merge, signing, alignment and signature checks still apply.\n');
}
module.exports = { validateReuse, validateSourceTree, writeDiffSummary, ABIS, PACKAGING_ONLY_FILES };
if (require.main === module) main().catch(error => { console.error(error.message); process.exitCode = 1; });
