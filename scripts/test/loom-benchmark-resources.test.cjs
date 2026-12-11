const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync, mkdtempSync } = require('node:fs');
const { spawnSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const monitor = path.join(root, 'scripts/loom-benchmark/resources.py');
const workflow = readFileSync(path.join(root, '.github/workflows/loom-benchmark.yml'), 'utf8');

test('resource snapshot streams actual tools and retains the identical artifact', () => {
  // Retain all test evidence. Do not delete temporary files.
  const directory = mkdtempSync(path.join(tmpdir(), 'loom-resource-sample-'));
  const log = path.join(directory, 'resources.log');
  const result = spawnSync('python3', ['-u', monitor, log, directory, '--once'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(log, 'utf8'), result.stdout);
  assert.match(result.stdout, /RESOURCE_SAMPLE .*\+00:00/);
  assert.match(result.stdout, /Mem:/);
  assert.match(result.stdout, /Filesystem/);
  assert.match(result.stdout, /PID\s+PPID\s+COMMAND\s+RSS/);
});

test('monitor tolerates unavailable resource tools and bounds RSS output', () => {
  const source = readFileSync(monitor, 'utf8');
  assert.match(source, /time\.sleep\(15\)/);
  assert.match(source, /timeout=5/);
  assert.match(source, /output\[:16\]/);
  const code = `import subprocess
from unittest.mock import patch
namespace = {'__name__': 'resource_test'}
exec(compile(${JSON.stringify(source)}, 'resources.py', 'exec'), namespace)
with patch('subprocess.run', side_effect=FileNotFoundError):
    text = namespace['snapshot']('/tmp')
assert text.count('resource command unavailable FileNotFoundError') == 3
with patch('subprocess.run', side_effect=subprocess.TimeoutExpired('ps', 5)):
    text = namespace['snapshot']('/tmp')
assert text.count('resource command unavailable TimeoutExpired') == 3
`;
  const result = spawnSync('python3', ['-c', code], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
});

for (const status of [0, 37]) {
  test('workflow preserves build exit ' + status + ' and reaps its own monitor', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'loom-resource-lifecycle-'));
    const start = workflow.indexOf('          python3 -u harness/scripts/loom-benchmark/resources.py');
    const end = workflow.indexOf('\n      - name: Upload APK', start);
    assert.ok(start > 0 && end > start);
    let shell = workflow.slice(start, end).replace(/^          /gm, '');
    shell = shell.replaceAll('harness/scripts/loom-benchmark/resources.py', JSON.stringify(monitor));
    shell = shell.replace('resource_monitor_pid=$!', 'resource_monitor_pid=$!\nprintf "%s" "$resource_monitor_pid" > "$MONITOR_PID_FILE"');
    shell = shell.replace('bash harness/scripts/loom-benchmark/build.sh build "$VARIANT" "sources/$VARIANT" "apks/$VARIANT"', 'exit ' + status);
    const pidFile = path.join(directory, 'monitor.pid');
    const result = spawnSync('bash', ['-c', 'set -euo pipefail\nmkdir -p apks/test\n' + shell], {
      cwd: directory, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, VARIANT: 'test', GITHUB_WORKSPACE: directory, MONITOR_PID_FILE: pidFile },
    });
    assert.equal(result.status, status, result.stderr);
    assert.match(result.stdout, /RESOURCE_SAMPLE/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
  });
}
