const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');

// Check the configured budget ceiling and its success marker independently
// of the workflow's current tuning. Units are explicit at each call site.
function assertBudget(step, comparison, ceiling) {
  const match = step.match(comparison);
  assert.ok(match, 'Expected a measured-size gate and its publication marker');
  const limit = Number(match[1]);
  assert.ok(Number.isSafeInteger(limit) && limit > 0 && limit <= ceiling,
    `Cache budget ${limit} exceeds policy range 1–${ceiling}`);
}

function assertShellCleanup(step, targets) {
  const command = step.match(/^        run: (.*)$/m)?.[1];
  // Accept only a single rm command with fixed variable/path operands.
  // Substitute a shell function for rm so the probe never deletes files.
  assert.match(command ?? '', /^rm -r?f -- "(?:\$[A-Z_]+|\$\{[A-Z_]+:\?\})(?:\/[\w./-]+)?"(?:\/[\w./-]+\*?)?(?: "(?:\$[A-Z_]+|\$\{[A-Z_]+:\?\})(?:\/[\w./-]+)?")*$/);
  const env = Object.fromEntries([
    'CARGO_HOME', 'CARGO_TARGET_DIR', 'GRADLE_USER_HOME', 'CP_CACHE_DIR', 'DERIVED_DATA_PATH',
  ].map(name => [name, `/fixture/${name}`]));
  const result = spawnSync('bash', ['--noprofile', '--norc', '-c',
    `set -u\nrm() { printf '%s\\n' "$@"; }\n${command}`], { env, encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(result.stdout.trim().split('\n').slice(2), targets);
}

module.exports = { assertBudget, assertShellCleanup };
