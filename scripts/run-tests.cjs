#!/usr/bin/env node
const { spawn, spawnSync } = require('node:child_process');
const { readdirSync } = require('node:fs');
const { availableParallelism } = require('node:os');
const { join, resolve } = require('node:path');
const { performance } = require('node:perf_hooks');

const root = resolve(__dirname, '..');
const manifest = require('./test-manifest.json');
const activeChildren = new Set();

function collectChecks(suites) {
  return suites.flatMap(suite => {
    const cwd = join(root, suite);
    return manifest[suite].flatMap(({ args, testDirectory, testSuffix }) => {
      if (!testDirectory) return { cwd, args, label: suite + ': ' + args.join(' ') };
      const files = readdirSync(join(cwd, testDirectory))
        .filter(file => !file.startsWith('.') && file.endsWith(testSuffix))
        .sort();
      if (!files.length) throw new Error(`No ${testSuffix} files in ${suite}/${testDirectory}`);
      return files.map(file => {
        const fileArgs = [...args, testDirectory + '/' + file];
        return { cwd, args: fileArgs, label: suite + ': ' + fileArgs.join(' ') };
      });
    });
  });
}

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill.exe', ['/pid', String(child.pid), '/T', '/F'], {
      stdio: 'ignore',
      timeout: 5000,
    });
    child.kill('SIGKILL');
    return;
  }
  try {
    process.kill(-child.pid, 'SIGKILL');
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

function runCheck({ cwd, args, env, label }, timeoutMs) {
  return new Promise(done => {
    const start = performance.now();
    const child = spawn(process.execPath, args, {
      cwd,
      env: { ...process.env, ...env },
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    activeChildren.add(child);
    let output = '';
    let timedOut = false;
    let spawnError;
    function capture(chunk) {
      output = (output + chunk).slice(-64 * 1024);
    }
    child.stdout.setEncoding('utf8').on('data', capture);
    child.stderr.setEncoding('utf8').on('data', capture);
    child.once('error', error => { spawnError = error.message; });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, timeoutMs);
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      activeChildren.delete(child);
      const status = timedOut ? 'timeout' : !spawnError && code === 0 ? 'pass' : 'fail';
      done({
        label, status, code, signal, durationMs: Math.round(performance.now() - start),
        ...(spawnError ? { error: spawnError } : {}),
        ...(status === 'pass' ? {} : { output }),
      });
    });
  });
}

async function runChecks(checks, { jobs, timeoutMs }) {
  const unique = new Map();
  for (const check of checks) {
    const env = Object.entries(check.env ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    const key = JSON.stringify([resolve(check.cwd), check.args, env]);
    if (!unique.has(key)) unique.set(key, check);
  }

  const queue = [...unique.values()];
  const results = new Array(queue.length);
  let next = 0;
  const start = performance.now();
  async function worker() {
    while (next < queue.length) {
      const index = next++;
      results[index] = await runCheck(queue[index], timeoutMs);
    }
  }
  await Promise.all(Array.from({ length: Math.min(jobs, queue.length) }, worker));
  const counts = { pass: 0, fail: 0, timeout: 0 };
  for (const result of results) counts[result.status]++;
  return { counts, durationMs: Math.round(performance.now() - start), results };
}

async function main(argv) {
  const options = { jobs: Math.min(3, availableParallelism()), timeoutMs: 60000 };
  const suites = [];
  let json = false;
  for (const arg of argv) {
    if (Object.hasOwn(manifest, arg)) suites.push(arg);
    else if (arg === '--json') json = true;
    else {
      const match = /^--(jobs|timeout-ms)=(\d+)$/.exec(arg);
      const value = Number(match?.[2]);
      if (!Number.isSafeInteger(value) || value < 1 || value > 2147483647) {
        throw new Error(`Invalid argument: ${arg}. Use [ExpoLyrics|DesktopBridge] [--jobs=N] [--timeout-ms=N] [--json]`);
      }
      options[match[1] === 'jobs' ? 'jobs' : 'timeoutMs'] = value;
    }
  }

  const report = await runChecks(collectChecks(suites.length ? suites : Object.keys(manifest)), options);
  if (json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    for (const result of report.results) {
      console.log(`${result.status.toUpperCase()} ${result.label} (${result.durationMs} ms)`);
      if (result.error) console.log(result.error);
      if (result.output) console.log(result.output.trimEnd());
    }
    const { pass, fail, timeout } = report.counts;
    console.log(`${pass} passed, ${fail} failed, ${timeout} timed out (${report.durationMs} ms wall)`);
  }
  if (report.counts.fail || report.counts.timeout) process.exitCode = 1;
}

if (require.main === module) {
  for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(signal, () => {
      for (const child of activeChildren) killTree(child);
      process.exit(code);
    });
  }
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { runChecks };
