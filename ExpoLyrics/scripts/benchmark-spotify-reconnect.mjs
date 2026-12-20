import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, '.tmp-spotify-reconnect-bench');
fs.mkdirSync(outDir, { recursive: true });
const bundlePath = path.join(outDir, 'detector.cjs');

const args = process.argv.slice(2);
const argVal = (flag, fallback = undefined) => {
  const idx = args.indexOf(flag);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : fallback;
};
const positional = args.filter((a, i) => !a.startsWith('--') && (i === 0 || !args[i - 1].startsWith('--')));
const targetClientPath = path.resolve(argVal('--client', path.join(root, 'lib/spotify-detector/client.ts')));
const seedSetName = argVal('--seed-set', 'primary');
const seedBase = seedSetName === 'heldout' ? 77112233 : 20261220;
const seedStep = seedSetName === 'heldout' ? 977 : 131;
const seedLenMult = seedSetName === 'heldout' ? 53 : 17;

esbuild.buildSync({
  entryPoints: [targetClientPath],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundlePath,
  logLevel: 'silent',
  nodePaths: [path.join(root, 'node_modules')],
});

const { SpotifyDetector } = await import(`file://${bundlePath.replace(/\\/g, '/')}`);

// Deterministic mulberry32 PRNG
function makeRng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Virtual monotonic clock with macro/microtask settling before timer advance
class VirtualClock {
  constructor(drainTurns = 4) {
    this.now = 1_000_000;
    this.nextId = 1;
    this.timers = new Map();
    this.drainTurns = drainTurns;
    this.drainViolations = 0;
  }
  setTimeout(fn, ms = 0) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + Math.max(0, ms), fn, interval: null });
    return id;
  }
  clearTimeout(id) { this.timers.delete(id); }
  setInterval(fn, ms) {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + Math.max(1, ms), fn, interval: Math.max(1, ms) });
    return id;
  }
  clearInterval(id) { this.timers.delete(id); }
  async flushSettled() {
    for (let i = 0; i < this.drainTurns; i++) {
      await new Promise(resolve => setImmediate(resolve));
    }
  }
  async runUntil(limitMs, stopWhen) {
    const end = this.now + limitMs;
    let steps = 0;
    while (steps++ < 30000) {
      const beforeNow = this.now;
      await this.flushSettled();
      if (stopWhen()) return true;
      await new Promise(resolve => setImmediate(resolve));
      if (stopWhen() || this.now !== beforeNow) this.drainViolations++;
      if (stopWhen()) return true;
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at < nextAt) { nextAt = t.at; nextId = id; }
      }
      if (nextId === null || nextAt > end) {
        this.now = end;
        await this.flushSettled();
        return stopWhen();
      }
      this.now = nextAt;
      const t = this.timers.get(nextId);
      if (!t) continue;
      if (t.interval !== null) t.at = this.now + t.interval;
      else this.timers.delete(nextId);
      t.fn();
    }
    await this.flushSettled();
    return stopWhen();
  }
}

const VALID_SAMPLE = (id = '1111111111111111111111', pos = 1000, ts = 1_000_000) => JSON.stringify({
  player_state: {
    track: { uri: `spotify:track:${id}`, metadata: { title: 'Test', artist_name: 'Artist' } },
    position_as_of_timestamp: pos,
    timestamp: ts,
    is_paused: false,
    is_playing: true,
    duration: 180000,
  },
  active_device_id: 'dev1',
});

async function runTrial(scenario, seed, drainTurns = 4) {
  // Separate policy jitter RNG from network latency/drop RNG so policy changes never shift network draws
  const networkRng = makeRng(seed);
  const policyRng = makeRng(seed ^ 0x517cc1b7);
  const clock = new VirtualClock(drainTurns);
  const stats = {
    recovered: false,
    recoveryMs: null,
    attempts: 0,
    socketAttempts: 0,
    httpPuts: 0,
    logicalAcquires: 0,
    activeSockets: 0,
    peakSockets: 0,
    activeFetches: 0,
    peakFetches: 0,
    peakCombined: 0,
    activeGenerations: new Set(),
    peakGenerations: 0,
    minRetryGapMs: Infinity,
    tightLoops: 0,
    lastAttemptAt: null,
    staleEmitted: 0,
    cancelledCleanly: true,
    timersAfterClear: 0,
  };
  let dropCount = 0;
  let staleInjected = false;
  let detector;

  const track = () => {
    const combined = stats.activeSockets + stats.activeFetches;
    if (combined > stats.peakCombined) stats.peakCombined = combined;
    if (stats.activeGenerations.size > stats.peakGenerations) stats.peakGenerations = stats.activeGenerations.size;
  };

  const runtime = {
    wall: () => clock.now,
    mono: () => clock.now,
    random: policyRng,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: id => clock.clearTimeout(id),
    setInterval: (fn, ms) => clock.setInterval(fn, ms),
    clearInterval: id => clock.clearInterval(id),
    socket: () => {
      const gen = detector.health.generation;
      stats.attempts++;
      stats.socketAttempts++;
      if (stats.lastAttemptAt !== null) {
        const gap = clock.now - stats.lastAttemptAt;
        if (gap < stats.minRetryGapMs) stats.minRetryGapMs = gap;
        if (gap < 250) stats.tightLoops++;
      }
      stats.lastAttemptAt = clock.now;
      stats.activeSockets++;
      if (stats.activeSockets > stats.peakSockets) stats.peakSockets = stats.activeSockets;
      stats.activeGenerations.add(gen);
      track();

      let closed = false;
      const ws = {
        readyState: 0,
        onopen: null, onmessage: null, onerror: null, onclose: null,
        send(raw) {
          try {
            const msg = JSON.parse(String(raw));
            if (msg.type === 'ping') {
              const rtt = Math.max(50, Math.round(scenario.wsLatencyMs(networkRng) * 0.5));
              clock.setTimeout(() => {
                if (!closed) ws.onmessage?.({ data: JSON.stringify({ type: 'pong' }) });
              }, rtt);
            }
          } catch {}
        },
        close() {
          if (closed) return;
          closed = true;
          ws.readyState = 3;
          stats.activeSockets--;
          stats.activeGenerations.delete(gen);
        },
      };

      const latency = scenario.wsLatencyMs(networkRng);
      const dropSocket = scenario.dropSocket(networkRng, ++dropCount);
      clock.setTimeout(() => {
        if (closed) return;
        if (dropSocket) {
          ws.onerror?.({});
          ws.onclose?.({});
          return;
        }
        ws.readyState = 1;
        ws.onopen?.();
        clock.setTimeout(() => {
          if (closed) return;
          ws.onmessage?.({ data: JSON.stringify({ type: 'message', headers: { 'Spotify-Connection-Id': `conn-${stats.socketAttempts}` } }) });
        }, Math.round(latency * 0.4));
      }, latency);
      return ws;
    },
    fetch: (_url, opts) => {
      if (opts?.method === 'PUT') stats.httpPuts++;
      stats.activeFetches++;
      if (stats.activeFetches > stats.peakFetches) stats.peakFetches = stats.activeFetches;
      track();
      let done = false;
      const finish = () => { if (!done) { done = true; stats.activeFetches--; } };
      return new Promise((resolve, reject) => {
        const abort = () => { finish(); reject(Object.assign(new Error('AbortError'), { name: 'AbortError' })); };
        opts?.signal?.addEventListener('abort', abort, { once: true });
        if (opts?.signal?.aborted) { abort(); return; }

        const lat = scenario.httpLatencyMs(networkRng);
        const fail = scenario.dropHttp(networkRng, stats.socketAttempts);
        clock.setTimeout(() => {
          if (done) return;
          if (scenario.name === 'flapping-vpn-stale-completion' && !staleInjected && stats.socketAttempts === 1) {
            staleInjected = true;
            detector.setReachability('wifi', 'vpn-2');
            clock.setTimeout(() => {
              finish();
              resolve({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(VALID_SAMPLE('aaaaaaaaaaaaaaaaaaaaaa', 500, clock.now)).buffer });
            }, 300);
            return;
          }
          finish();
          if (fail) { reject(new Error('network drop')); return; }
          resolve({
            ok: true,
            status: 200,
            arrayBuffer: async () => new TextEncoder().encode(VALID_SAMPLE('1111111111111111111111', 1000, clock.now)).buffer,
          });
        }, lat);
      });
    },
  };

  const startWall = clock.now;
  detector = new SpotifyDetector({
    httpSession: true,
    sample: sample => {
      if (scenario.name === 'flapping-vpn-stale-completion' && sample.uri.includes('aaaaaaaaaaaaaaaaaaaaaa')) {
        stats.staleEmitted++;
      }
    },
    status: () => {},
    authenticated: () => {},
    sessionNeeded: id => {
      stats.logicalAcquires++;
      const capDelay = scenario.sessionLatencyMs(networkRng);
      clock.setTimeout(() => {
        detector.completeHttpSession(id, {
          token: 'valid-token-abc',
          expiresAt: clock.now + 3600_000,
          spclient: 'https://gew1-spclient.spotify.com',
          dealer: 'wss://gew1-dealer.g2.spotify.com/',
        });
      }, capDelay);
    },
    ready: () => {
      if (!stats.recovered) {
        stats.recovered = true;
        stats.recoveryMs = clock.now - startWall;
      }
    },
  }, runtime);

  detector.setReachability('wifi', 'vpn-1');
  detector.setEnabled(true);
  const ok = await clock.runUntil(scenario.budgetMs, () => stats.recovered);
  detector.clear();
  await clock.flushSettled();
  stats.timersAfterClear = clock.timers.size;
  stats.cancelledCleanly = stats.activeSockets === 0 && stats.activeFetches === 0 && stats.timersAfterClear === 0;
  return {
    recovered: ok,
    recoveryMs: stats.recoveryMs,
    attempts: stats.attempts,
    httpPuts: stats.httpPuts,
    logicalAcquires: stats.logicalAcquires,
    peakCombined: stats.peakCombined,
    peakSockets: stats.peakSockets,
    peakFetches: stats.peakFetches,
    peakGenerations: stats.peakGenerations,
    tightLoops: stats.tightLoops,
    staleEmitted: stats.staleEmitted,
    cancelledCleanly: stats.cancelledCleanly,
    timersAfterClear: stats.timersAfterClear,
    drainViolations: clock.drainViolations,
  };
}

const SCENARIOS = [
  {
    name: 'vpn-high-latency',
    description: 'Slow VPN RTT 3.5s-6.5s HTTP PUT, 1.5s-2.5s WS open, 0% packet loss, 45s budget',
    trials: 30,
    budgetMs: 45_000,
    sessionLatencyMs: rng => Math.round(400 + rng() * 600),
    wsLatencyMs: rng => Math.round(1500 + rng() * 1000),
    httpLatencyMs: rng => Math.round(3500 + rng() * 3000),
    dropSocket: () => false,
    dropHttp: () => false,
  },
  {
    name: 'packet-loss-35pct',
    description: 'RTT 150ms-400ms, 35% random socket/HTTP drops, 30s budget',
    trials: 30,
    budgetMs: 30_000,
    sessionLatencyMs: rng => Math.round(100 + rng() * 200),
    wsLatencyMs: rng => Math.round(150 + rng() * 250),
    httpLatencyMs: rng => Math.round(150 + rng() * 250),
    dropSocket: rng => rng() < 0.35,
    dropHttp: rng => rng() < 0.35,
  },
  {
    name: 'drop-mid-handshake',
    description: 'WS opens & identifies, registration PUT drops on attempts 1-2, succeeds on 3, 30s budget',
    trials: 30,
    budgetMs: 30_000,
    sessionLatencyMs: rng => Math.round(150 + rng() * 150),
    wsLatencyMs: rng => Math.round(250 + rng() * 250),
    httpLatencyMs: rng => Math.round(300 + rng() * 300),
    dropSocket: () => false,
    dropHttp: (_rng, attempt) => attempt <= 2,
  },
  {
    name: 'flapping-vpn-stale-completion',
    description: 'Path flap during attempt-1 PUT + stale late response + cancel/clear verification, 30s budget',
    trials: 30,
    budgetMs: 30_000,
    sessionLatencyMs: rng => Math.round(150 + rng() * 150),
    wsLatencyMs: rng => Math.round(200 + rng() * 200),
    httpLatencyMs: rng => Math.round(400 + rng() * 300),
    dropSocket: () => false,
    dropHttp: () => false,
  },
];

function avg(arr) { return arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null; }
function pct(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const k = (s.length - 1) * p;
  const f = Math.floor(k);
  const c = Math.ceil(k);
  return Math.round((f === c ? s[k] : s[f] + (s[c] - s[f]) * (k - f)) * 100) / 100;
}

const results = [];
let invariantFailed = false;
try {
  for (const sc of SCENARIOS) {
    const rows = [];
    const perSeed = [];
    for (let i = 0; i < sc.trials; i++) {
      const seed = seedBase + i * seedStep + sc.name.length * seedLenMult;
      const r = await runTrial(sc, seed, 4);
      rows.push(r);
      perSeed.push({
        trial: i,
        seed,
        recovered: r.recovered,
        timedOut: !r.recovered,
        recoveryMs: r.recoveryMs,
        censoredRecoveryMs: r.recovered ? r.recoveryMs : sc.budgetMs,
        attempts: r.attempts,
        httpPuts: r.httpPuts,
        logicalAcquires: r.logicalAcquires,
      });
    }
    const recs = rows.filter(r => r.recovered).map(r => r.recoveryMs);
    const cens = rows.map(r => r.recovered ? r.recoveryMs : sc.budgetMs);
    const entry = {
      scenario: sc.name,
      description: sc.description,
      samples: sc.trials,
      budgetMs: sc.budgetMs,
      successCount: recs.length,
      timeoutCount: sc.trials - recs.length,
      successRatePct: Math.round((recs.length / sc.trials) * 1000) / 10,
      recoveryP50Ms: pct(recs, 0.5),
      recoveryP95Ms: pct(recs, 0.95),
      recoveryMaxMs: recs.length ? Math.max(...recs) : null,
      censoredP50Ms: pct(cens, 0.5),
      censoredP95Ms: pct(cens, 0.95),
      censoredMaxMs: Math.max(...cens),
      attemptsMean: avg(rows.map(r => r.attempts)),
      httpPutsMean: avg(rows.map(r => r.httpPuts)),
      logicalAcquiresMean: avg(rows.map(r => r.logicalAcquires)),
      peakSocketsMax: Math.max(...rows.map(r => r.peakSockets)),
      peakFetchesMax: Math.max(...rows.map(r => r.peakFetches)),
      peakCombinedMax: Math.max(...rows.map(r => r.peakCombined)),
      peakGenerationsMax: Math.max(...rows.map(r => r.peakGenerations)),
      tightLoopsTotal: rows.reduce((a, r) => a + r.tightLoops, 0),
      staleEmittedTotal: rows.reduce((a, r) => a + r.staleEmitted, 0),
      allCancelledCleanly: rows.every(r => r.cancelledCleanly),
      timersAfterClearMax: Math.max(...rows.map(r => r.timersAfterClear)),
      drainViolationsTotal: rows.reduce((a, r) => a + r.drainViolations, 0),
      perSeed,
    };
    if (
      !entry.allCancelledCleanly ||
      entry.peakSocketsMax > 1 ||
      entry.peakFetchesMax > 1 ||
      entry.peakGenerationsMax > 1 ||
      entry.tightLoopsTotal > 0 ||
      entry.staleEmittedTotal > 0 ||
      entry.timersAfterClearMax > 0 ||
      entry.drainViolationsTotal > 0
    ) {
      invariantFailed = true;
    }
    results.push(entry);
  }

  const label = positional[0] || argVal('--label', 'run');
  const outFile = positional[1] || argVal('--out');
  const payload = {
    label,
    seedSet: seedSetName,
    clientEntry: targetClientPath,
    generatedAt: new Date().toISOString(),
    drainTurns: 4,
    scenarios: results,
  };
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(payload, null, 2) + '\n');
  console.log(JSON.stringify(payload, null, 2));
  if (invariantFailed) {
    console.error('Spotify reconnect benchmark invariant check failed.');
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
