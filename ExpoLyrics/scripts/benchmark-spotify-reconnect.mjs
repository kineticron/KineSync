import { execSync } from 'node:child_process';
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
const mode = argVal('--mode', 'all'); // 'recovery' | 'lifecycle' | 'all'

let gitRevision = 'unknown';
try {
  gitRevision = execSync('git rev-parse HEAD', { cwd: path.dirname(targetClientPath), encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
} catch {}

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
  setTimeout(fn, ms = 0, owner = 'detector') {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + Math.max(0, ms), fn, interval: null, owner });
    return id;
  }
  clearTimeout(id) { this.timers.delete(id); }
  setInterval(fn, ms, owner = 'detector') {
    const id = this.nextId++;
    this.timers.set(id, { at: this.now + Math.max(1, ms), fn, interval: Math.max(1, ms), owner });
    return id;
  }
  clearInterval(id) { this.timers.delete(id); }
  clearOwner(owner) {
    for (const [id, t] of this.timers) if (t.owner === owner) this.timers.delete(id);
  }
  countOwner(owner) {
    let n = 0;
    for (const t of this.timers.values()) if (t.owner === owner) n++;
    return n;
  }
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

function avg(arr) { return arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null; }
function pct(arr, p) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const k = (s.length - 1) * p;
  const f = Math.floor(k);
  const c = Math.ceil(k);
  return Math.round((f === c ? s[k] : s[f] + (s[c] - s[f]) * (k - f)) * 100) / 100;
}

async function runRecoveryTrial(scenario, seed, drainTurns = 4) {
  // Separate policy jitter RNG from network latency/drop RNG so policy changes never shift network draws
  const networkRng = makeRng(seed);
  const policyRng = makeRng(seed ^ 0x517cc1b7);
  const clock = new VirtualClock(drainTurns);
  const stats = {
    recovered: false,
    recoveryMs: null,
    attempts: 0,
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
    enteredRetryWaitBeforeCancel: false,
    cancelledCleanly: true,
    detectorTimersAfterClear: 0,
    mockTimersAfterClear: 0,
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
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms, 'detector'),
    clearTimeout: id => clock.clearTimeout(id),
    setInterval: (fn, ms) => clock.setInterval(fn, ms, 'detector'),
    clearInterval: id => clock.clearInterval(id),
    socket: () => {
      const gen = detector.health.generation;
      stats.attempts++;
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
      const wsTimers = [];
      const ws = {
        readyState: 0,
        onopen: null, onmessage: null, onerror: null, onclose: null,
        send(raw) {
          try {
            const msg = JSON.parse(String(raw));
            if (msg.type === 'ping') {
              const rtt = Math.max(50, Math.round(scenario.wsLatencyMs(networkRng) * 0.5));
              wsTimers.push(clock.setTimeout(() => {
                if (!closed) ws.onmessage?.({ data: JSON.stringify({ type: 'pong' }) });
              }, rtt, 'mock'));
            }
          } catch {}
        },
        close() {
          if (closed) return;
          closed = true;
          ws.readyState = 3;
          for (const id of wsTimers) clock.clearTimeout(id);
          stats.activeSockets--;
          stats.activeGenerations.delete(gen);
        },
      };

      const latency = scenario.wsLatencyMs(networkRng);
      const dropSocket = scenario.dropSocket(networkRng, ++dropCount);
      wsTimers.push(clock.setTimeout(() => {
        if (closed) return;
        if (dropSocket) {
          ws.onerror?.({});
          ws.onclose?.({});
          return;
        }
        ws.readyState = 1;
        ws.onopen?.();
        wsTimers.push(clock.setTimeout(() => {
          if (closed) return;
          ws.onmessage?.({ data: JSON.stringify({ type: 'message', headers: { 'Spotify-Connection-Id': `conn-${stats.attempts}` } }) });
        }, Math.round(latency * 0.4), 'mock'));
      }, latency, 'mock'));
      return ws;
    },
    fetch: (_url, opts) => {
      if (opts?.method === 'PUT') stats.httpPuts++;
      stats.activeFetches++;
      if (stats.activeFetches > stats.peakFetches) stats.peakFetches = stats.activeFetches;
      track();
      let done = false;
      let fetchTimer = null;
      const finish = () => {
        if (!done) {
          done = true;
          if (fetchTimer !== null) clock.clearTimeout(fetchTimer);
          stats.activeFetches--;
        }
      };
      return new Promise((resolve, reject) => {
        const abort = () => { finish(); reject(Object.assign(new Error('AbortError'), { name: 'AbortError' })); };
        opts?.signal?.addEventListener('abort', abort, { once: true });
        if (opts?.signal?.aborted) { abort(); return; }

        const lat = scenario.httpLatencyMs(networkRng);
        const fail = scenario.dropHttp(networkRng, stats.attempts);
        fetchTimer = clock.setTimeout(() => {
          if (done) return;
          if (scenario.name === 'flapping-vpn-stale-completion' && !staleInjected && stats.attempts === 1) {
            staleInjected = true;
            detector.setReachability('wifi', 'vpn-2');
            fetchTimer = clock.setTimeout(() => {
              finish();
              resolve({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(VALID_SAMPLE('aaaaaaaaaaaaaaaaaaaaaa', 500, clock.now)).buffer });
            }, 300, 'mock');
            return;
          }
          finish();
          if (fail) { reject(new Error('network drop')); return; }
          resolve({
            ok: true,
            status: 200,
            arrayBuffer: async () => new TextEncoder().encode(VALID_SAMPLE('1111111111111111111111', 1000, clock.now)).buffer,
          });
        }, lat, 'mock');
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
      }, capDelay, 'mock');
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
  let ok;
  if (scenario.cancelMidBackoff) {
    stats.enteredRetryWaitBeforeCancel = await clock.runUntil(scenario.budgetMs, () => stats.attempts >= 1 && detector.health.phase === 'retryWait');
    detector.clear();
    clock.clearOwner('mock');
    await clock.flushSettled();
    ok = false;
  } else {
    ok = await clock.runUntil(scenario.budgetMs, () => stats.recovered);
    detector.clear();
    clock.clearOwner('mock');
    await clock.flushSettled();
  }
  stats.detectorTimersAfterClear = clock.countOwner('detector');
  stats.mockTimersAfterClear = clock.countOwner('mock');
  stats.cancelledCleanly =
    stats.activeSockets === 0 &&
    stats.activeFetches === 0 &&
    stats.detectorTimersAfterClear === 0 &&
    stats.mockTimersAfterClear === 0 &&
    (!scenario.cancelMidBackoff || stats.enteredRetryWaitBeforeCancel);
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
    enteredRetryWaitBeforeCancel: stats.enteredRetryWaitBeforeCancel,
    cancelledCleanly: stats.cancelledCleanly,
    detectorTimersAfterClear: stats.detectorTimersAfterClear,
    drainViolations: clock.drainViolations,
  };
}

async function runLifecycleTrial(profile, seed, drainTurns = 4) {
  // Separate RNG streams per phase and policy so cold retries never shift foreground draws
  const coldNetRng = makeRng(seed);
  const fgNetRng = makeRng(seed ^ 0x9e3779b9);
  const polRng = makeRng(seed ^ 0x517cc1b7);
  const clock = new VirtualClock(drainTurns);
  let phase = 'cold';
  const netRng = () => (phase === 'cold' ? coldNetRng() : fgNetRng());
  const s = {
    coldStartMs: null,
    coldOk: false,
    fgStartMs: null,
    fgRestoredMs: null,
    fgOk: false,
    attempts: 0,
    httpPuts: 0,
    logicalAcquires: 0,
    activeSockets: 0,
    peakSockets: 0,
    activeFetches: 0,
    peakFetches: 0,
    peakCombined: 0,
    activeGenerations: new Set(),
    peakGenerations: 0,
    tightLoops: 0,
    lastAttemptAt: null,
    cancelledCleanly: true,
    detectorTimersAfterClear: 0,
  };
  let detector;
  let triggersFired = false;

  const track = () => {
    const c = s.activeSockets + s.activeFetches;
    if (c > s.peakCombined) s.peakCombined = c;
    if (s.activeGenerations.size > s.peakGenerations) s.peakGenerations = s.activeGenerations.size;
  };

  const runtime = {
    wall: () => clock.now,
    mono: () => clock.now,
    random: polRng,
    setTimeout: (f, m) => clock.setTimeout(f, m, 'detector'),
    clearTimeout: id => clock.clearTimeout(id),
    setInterval: (f, m) => clock.setInterval(f, m, 'detector'),
    clearInterval: id => clock.clearInterval(id),
    socket: () => {
      const gen = detector.health.generation;
      s.attempts++;
      if (s.lastAttemptAt !== null && clock.now - s.lastAttemptAt < 250) s.tightLoops++;
      s.lastAttemptAt = clock.now;
      s.activeSockets++;
      if (s.activeSockets > s.peakSockets) s.peakSockets = s.activeSockets;
      s.activeGenerations.add(gen);
      track();
      let closed = false;
      const wsTimers = [];
      const ws = {
        readyState: 0, onopen: null, onmessage: null, onerror: null, onclose: null,
        send() {},
        close() {
          if (!closed) {
            closed = true;
            ws.readyState = 3;
            for (const id of wsTimers) clock.clearTimeout(id);
            s.activeSockets--;
            s.activeGenerations.delete(gen);
          }
        },
      };
      const lat = profile.wsMs(netRng);
      const drop = profile.dropWs(netRng);
      wsTimers.push(clock.setTimeout(() => {
        if (closed) return;
        if (drop) { ws.onerror?.({}); ws.onclose?.({}); return; }
        ws.readyState = 1; ws.onopen?.();
        if (profile.simultaneous && !triggersFired && phase === 'cold') {
          triggersFired = true;
          detector.setActivity('active');
          detector.setReachability('wifi', 'vpn-2');
          detector.refresh(true);
          return;
        }
        wsTimers.push(clock.setTimeout(() => {
          if (closed) return;
          ws.onmessage?.({ data: JSON.stringify({ type: 'message', headers: { 'Spotify-Connection-Id': `c-${s.attempts}` } }) });
        }, Math.round(lat * 0.4), 'mock'));
      }, lat, 'mock'));
      return ws;
    },
    fetch: (_u, opts) => {
      if (opts?.method === 'PUT') s.httpPuts++;
      s.activeFetches++;
      if (s.activeFetches > s.peakFetches) s.peakFetches = s.activeFetches;
      track();
      let done = false;
      let fetchTimer = null;
      const finish = () => {
        if (!done) {
          done = true;
          if (fetchTimer !== null) clock.clearTimeout(fetchTimer);
          s.activeFetches--;
        }
      };
      return new Promise((resolve, reject) => {
        const abort = () => { finish(); reject(Object.assign(new Error('AbortError'), { name: 'AbortError' })); };
        opts?.signal?.addEventListener('abort', abort, { once: true });
        if (opts?.signal?.aborted) { abort(); return; }
        const lat = profile.httpMs(netRng);
        const fail = profile.dropHttp(netRng, s.attempts);
        fetchTimer = clock.setTimeout(() => {
          if (done) return;
          finish();
          if (fail) { reject(new Error('network drop')); return; }
          const trackUri = phase === 'cold' ? '1111111111111111111111' : '2222222222222222222222';
          resolve({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(VALID_SAMPLE(trackUri, phase === 'cold' ? 1000 : 5000, clock.now)).buffer });
        }, lat, 'mock');
      });
    },
  };

  detector = new SpotifyDetector({
    httpSession: true,
    sample: sample => {
      if (phase === 'cold' && !s.coldOk && sample.uri.includes('1111111111111111111111')) {
        s.coldOk = true;
        s.coldStartMs = clock.now - startWall;
      } else if (phase === 'fg' && !s.fgOk && sample.uri.includes('2222222222222222222222')) {
        s.fgOk = true;
        s.fgRestoredMs = clock.now - s.fgStartMs;
      }
    },
    status: () => {},
    authenticated: () => {},
    sessionNeeded: id => {
      s.logicalAcquires++;
      clock.setTimeout(() => {
        detector.completeHttpSession(id, {
          token: 'valid-token-xyz', expiresAt: clock.now + 3600_000,
          spclient: 'https://gew1-spclient.spotify.com', dealer: 'wss://gew1-dealer.g2.spotify.com/',
        });
      }, profile.sessionMs(netRng), 'mock');
    },
    ready: () => {},
  }, runtime);

  const startWall = clock.now;
  detector.setReachability('wifi', 'vpn-1');
  detector.setEnabled(true);
  await clock.runUntil(profile.budgetMs, () => s.coldOk);

  detector.setActivity('background');
  clock.clearOwner('mock');
  await clock.runUntil(5_000, () => false);
  phase = 'fg';
  s.lastAttemptAt = null;
  s.fgStartMs = clock.now;
  detector.setActivity('active');
  detector.setEnabled(true);
  await clock.runUntil(profile.budgetMs, () => s.fgOk);

  detector.clear();
  clock.clearOwner('mock');
  await clock.flushSettled();
  s.detectorTimersAfterClear = clock.countOwner('detector');
  s.cancelledCleanly = s.activeSockets === 0 && s.activeFetches === 0 && s.detectorTimersAfterClear === 0;
  return { ...s, drainViolations: clock.drainViolations };
}

const SCENARIOS = [
  {
    name: 'vpn-high-latency',
    description: 'Slow VPN RTT: 3.5s-6.5s HTTP PUT delay, 1.5s-2.5s WS open, 0% drop, 45s budget',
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
    description: 'Simulated op-drop loss: 150ms-400ms RTT, 35% WS/HTTP drop, 30s budget',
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
  {
    name: 'cancellation-mid-backoff',
    description: 'Wait until detector enters retryWait, then clear() and verify 0 leaked sockets/fetches/timers',
    trials: 30,
    budgetMs: 10_000,
    sessionLatencyMs: rng => Math.round(100 + rng() * 100),
    wsLatencyMs: rng => Math.round(150 + rng() * 150),
    httpLatencyMs: rng => Math.round(200 + rng() * 200),
    dropSocket: () => true,
    dropHttp: () => false,
    cancelMidBackoff: true,
  },
];

const LIFECYCLE_PROFILES = [
  {
    name: 'normal',
    params: 'session 60-120ms, ws 20-60ms, HTTP PUT completion delay 40-100ms, 0% drop',
    budgetMs: 15_000,
    sessionMs: r => Math.round(60 + r() * 60),
    wsMs: r => Math.round(20 + r() * 40),
    httpMs: r => Math.round(40 + r() * 60),
    dropWs: () => false, dropHttp: () => false,
  },
  {
    name: 'throttled-3g-latency',
    params: 'latency-delayed HTTP completion (NOT packet-level bandwidth/throughput shaping): session 400-800ms, ws 250-450ms, HTTP PUT 1200-2400ms, 0% drop',
    budgetMs: 30_000,
    sessionMs: r => Math.round(400 + r() * 400),
    wsMs: r => Math.round(250 + r() * 200),
    httpMs: r => Math.round(1200 + r() * 1200),
    dropWs: () => false, dropHttp: () => false,
  },
  {
    name: 'vpn-high-rtt',
    params: 'session 400-1000ms, ws 1500-2500ms, HTTP PUT completion delay 3500-6500ms, 0% drop',
    budgetMs: 45_000,
    sessionMs: r => Math.round(400 + r() * 600),
    wsMs: r => Math.round(1500 + r() * 1000),
    httpMs: r => Math.round(3500 + r() * 3000),
    dropWs: () => false, dropHttp: () => false,
  },
  {
    name: 'throttled-3g-loss-15pct',
    params: 'latency-delayed HTTP completion (NOT packet-level throughput shaping) + 15% WS/HTTP op drops: session 400-800ms, ws 250-450ms, HTTP PUT 1200-2400ms',
    budgetMs: 35_000,
    sessionMs: r => Math.round(400 + r() * 400),
    wsMs: r => Math.round(250 + r() * 200),
    httpMs: r => Math.round(1200 + r() * 1200),
    dropWs: r => r() < 0.15, dropHttp: r => r() < 0.15,
  },
  {
    name: 'mid-handshake-drop',
    params: 'session 150-300ms, ws 250-500ms, HTTP PUT 300-600ms, PUT drops attempts 1-2',
    budgetMs: 30_000,
    sessionMs: r => Math.round(150 + r() * 150),
    wsMs: r => Math.round(250 + r() * 250),
    httpMs: r => Math.round(300 + r() * 300),
    dropWs: () => false, dropHttp: (_r, att) => att <= 2,
  },
  {
    name: 'simultaneous-triggers',
    params: 'concurrent setActivity(active)+setReachability(wifi,vpn-2)+refresh(true) during handshake',
    budgetMs: 30_000,
    sessionMs: r => Math.round(250 + r() * 250),
    wsMs: r => Math.round(250 + r() * 200),
    httpMs: r => Math.round(600 + r() * 400),
    dropWs: () => false, dropHttp: () => false,
    simultaneous: true,
  },
];

const scenarios = [];
const lifecycle = [];
let invariantFailed = false;

try {
  if (mode === 'recovery' || mode === 'all') {
    for (const sc of SCENARIOS) {
      const rows = [];
      const perSeed = [];
      for (let i = 0; i < sc.trials; i++) {
        const seed = seedBase + i * seedStep + sc.name.length * seedLenMult;
        const r = await runRecoveryTrial(sc, seed, 4);
        rows.push(r);
        perSeed.push({
          trial: i,
          seed,
          recovered: r.recovered,
          timedOut: !sc.cancelMidBackoff && !r.recovered,
          recoveryMs: r.recoveryMs,
          censoredRecoveryMs: sc.cancelMidBackoff ? null : (r.recovered ? r.recoveryMs : sc.budgetMs),
          attempts: r.attempts,
          httpPuts: r.httpPuts,
          logicalAcquires: r.logicalAcquires,
          enteredRetryWaitBeforeCancel: r.enteredRetryWaitBeforeCancel,
          cancelledCleanly: r.cancelledCleanly,
        });
      }
      const recs = rows.filter(r => r.recovered).map(r => r.recoveryMs);
      const cens = sc.cancelMidBackoff ? [] : rows.map(r => r.recovered ? r.recoveryMs : sc.budgetMs);
      const entry = {
        scenario: sc.name,
        description: sc.description,
        samples: sc.trials,
        budgetMs: sc.budgetMs,
        successCount: recs.length,
        timeoutCount: sc.cancelMidBackoff ? 0 : sc.trials - recs.length,
        successRatePct: sc.cancelMidBackoff ? null : Math.round((recs.length / sc.trials) * 1000) / 10,
        recoveryP50Ms: pct(recs, 0.5),
        recoveryP95Ms: pct(recs, 0.95),
        recoveryMaxMs: recs.length ? Math.max(...recs) : null,
        censoredP50Ms: pct(cens, 0.5),
        censoredP95Ms: pct(cens, 0.95),
        censoredMaxMs: cens.length ? Math.max(...cens) : null,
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
        detectorTimersAfterClearMax: Math.max(...rows.map(r => r.detectorTimersAfterClear)),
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
        entry.detectorTimersAfterClearMax > 0 ||
        entry.drainViolationsTotal > 0
      ) {
        invariantFailed = true;
      }
      scenarios.push(entry);
    }
  }

  if (mode === 'lifecycle' || mode === 'all') {
    for (const p of LIFECYCLE_PROFILES) {
      const rows = [];
      const perSeed = [];
      for (let i = 0; i < 30; i++) {
        const seed = seedBase + i * seedStep + p.name.length * seedLenMult;
        const r = await runLifecycleTrial(p, seed, 4);
        rows.push(r);
        perSeed.push({
          trial: i,
          seed,
          coldOk: r.coldOk,
          coldStartMs: r.coldStartMs,
          censoredColdMs: r.coldOk ? r.coldStartMs : p.budgetMs,
          fgOk: r.fgOk,
          fgRestoredMs: r.fgRestoredMs,
          censoredFgMs: r.fgOk ? r.fgRestoredMs : p.budgetMs,
          attempts: r.attempts,
          httpPuts: r.httpPuts,
          logicalAcquires: r.logicalAcquires,
        });
      }
      const stat = (okKey, msKey) => {
        const ok = rows.filter(r => r[okKey]).map(r => r[msKey]);
        const cens = rows.map(r => r[okKey] ? r[msKey] : p.budgetMs);
        return {
          okCount: ok.length,
          timeoutCount: rows.length - ok.length,
          p50Ms: pct(ok, 0.5),
          p95Ms: pct(ok, 0.95),
          maxMs: ok.length ? Math.max(...ok) : null,
          censoredP95Ms: pct(cens, 0.95),
        };
      };
      const entry = {
        profile: p.name,
        params: p.params,
        budgetMs: p.budgetMs,
        cold: stat('coldOk', 'coldStartMs'),
        fg: stat('fgOk', 'fgRestoredMs'),
        attemptsMean: avg(rows.map(r => r.attempts)),
        httpPutsMean: avg(rows.map(r => r.httpPuts)),
        logicalAcquiresMean: avg(rows.map(r => r.logicalAcquires)),
        peakSocketsMax: Math.max(...rows.map(r => r.peakSockets)),
        peakFetchesMax: Math.max(...rows.map(r => r.peakFetches)),
        peakCombinedMax: Math.max(...rows.map(r => r.peakCombined)),
        peakGenerationsMax: Math.max(...rows.map(r => r.peakGenerations)),
        tightLoopsTotal: rows.reduce((a, r) => a + r.tightLoops, 0),
        allCancelledCleanly: rows.every(r => r.cancelledCleanly),
        detectorTimersAfterClearMax: Math.max(...rows.map(r => r.detectorTimersAfterClear)),
        drainViolationsTotal: rows.reduce((a, r) => a + r.drainViolations, 0),
        perSeed,
      };
      if (
        !entry.allCancelledCleanly ||
        entry.peakSocketsMax > 1 ||
        entry.peakFetchesMax > 1 ||
        entry.peakGenerationsMax > 1 ||
        entry.tightLoopsTotal > 0 ||
        entry.detectorTimersAfterClearMax > 0 ||
        entry.drainViolationsTotal > 0
      ) {
        invariantFailed = true;
      }
      lifecycle.push(entry);
    }
  }

  const label = positional[0] || argVal('--label', 'run');
  const outFile = positional[1] || argVal('--out');
  const payload = {
    label,
    gitRevision,
    seedSet: seedSetName,
    clientEntry: targetClientPath,
    measurementScope: 'SIMULATED production SpotifyDetector lifecycle (latency-delayed HTTP completion, NOT packet-level bandwidth/throughput shaping, NOT physical/emulator app launch)',
    generatedAt: new Date().toISOString(),
    drainTurns: 4,
    scenarios,
    lifecycle,
  };
  if (outFile) fs.writeFileSync(outFile, JSON.stringify(payload, null, 2) + '\n');
  console.log(JSON.stringify({ label, gitRevision, seedSet: seedSetName, scenariosCount: scenarios.length, lifecycleCount: lifecycle.length, invariantFailed }));
  if (invariantFailed) {
    console.error('Spotify reconnect benchmark invariant check failed.');
    process.exitCode = 1;
  }
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
