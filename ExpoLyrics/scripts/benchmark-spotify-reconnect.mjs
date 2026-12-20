import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, '.tmp-spotify-reconnect-bench');
fs.mkdirSync(outDir, { recursive: true });
const bundlePath = path.join(outDir, 'detector.cjs');

esbuild.buildSync({
  entryPoints: [path.join(root, 'lib/spotify-detector/client.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  outfile: bundlePath,
  logLevel: 'silent',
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

// Virtual monotonic clock with deterministic timer queue
class VirtualClock {
  constructor() {
    this.now = 1_000_000;
    this.nextId = 1;
    this.timers = new Map();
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
  async flushMicrotasks() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }
  async runUntil(limitMs, stopWhen) {
    const end = this.now + limitMs;
    let steps = 0;
    while (steps++ < 20000) {
      await this.flushMicrotasks();
      if (stopWhen()) return true;
      let nextId = null;
      let nextAt = Infinity;
      for (const [id, t] of this.timers) {
        if (t.at < nextAt) { nextAt = t.at; nextId = id; }
      }
      if (nextId === null || nextAt > end) {
        this.now = end;
        return stopWhen();
      }
      this.now = nextAt;
      const t = this.timers.get(nextId);
      if (!t) continue;
      if (t.interval !== null) t.at = this.now + t.interval;
      else this.timers.delete(nextId);
      t.fn();
    }
    return stopWhen();
  }
}

const VALID_SAMPLE = JSON.stringify({
  player_state: {
    track: { uri: 'spotify:track:1111111111111111111111', metadata: { title: 'Test', artist_name: 'Artist' } },
    position_as_of_timestamp: 1000,
    timestamp: 1_000_000,
    is_paused: false,
    is_playing: true,
    duration: 180000,
  },
  active_device_id: 'dev1',
});

function runTrial(scenario, seed) {
  const rng = makeRng(seed);
  const clock = new VirtualClock();
  const stats = {
    recovered: false,
    recoveryMs: null,
    attempts: 0,
    socketAttempts: 0,
    activeSockets: 0,
    peakSockets: 0,
    activeFetches: 0,
    peakFetches: 0,
    minRetryGapMs: Infinity,
    tightLoops: 0,
    lastAttemptAt: null,
    staleApplied: 0,
    cancelledCleanly: true,
  };
  let dropCount = 0;
  let staleInjected = false;

  const runtime = {
    wall: () => clock.now,
    mono: () => clock.now,
    random: rng,
    setTimeout: (fn, ms) => clock.setTimeout(fn, ms),
    clearTimeout: id => clock.clearTimeout(id),
    setInterval: (fn, ms) => clock.setInterval(fn, ms),
    clearInterval: id => clock.clearInterval(id),
    socket: () => {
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

      let closed = false;
      const ws = {
        readyState: 0,
        onopen: null, onmessage: null, onerror: null, onclose: null,
        send(raw) {
          try {
            const msg = JSON.parse(String(raw));
            if (msg.type === 'ping') {
              const rtt = Math.max(50, Math.round(scenario.wsLatencyMs(rng) * 0.5));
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
        },
      };

      const latency = scenario.wsLatencyMs(rng);
      const dropSocket = scenario.dropSocket(rng, ++dropCount);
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
      stats.activeFetches++;
      if (stats.activeFetches > stats.peakFetches) stats.peakFetches = stats.activeFetches;
      let done = false;
      const finish = () => { if (!done) { done = true; stats.activeFetches--; } };
      return new Promise((resolve, reject) => {
        const abort = () => { finish(); reject(Object.assign(new Error('AbortError'), { name: 'AbortError' })); };
        opts?.signal?.addEventListener('abort', abort, { once: true });
        if (opts?.signal?.aborted) { abort(); return; }

        const lat = scenario.httpLatencyMs(rng);
        const fail = scenario.dropHttp(rng, stats.socketAttempts);
        clock.setTimeout(() => {
          if (done) return;
          if (scenario.name === 'flapping-vpn-stale-completion' && !staleInjected && stats.socketAttempts === 1) {
            staleInjected = true;
            // Force a path flap while the first registration PUT is in flight
            detector.setReachability('wifi', 'vpn-2');
            // Complete the stale response slightly later; detector must ignore it
            clock.setTimeout(() => {
              finish();
              resolve({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(VALID_SAMPLE).buffer });
            }, 300);
            return;
          }
          finish();
          if (fail) { reject(new Error('network drop')); return; }
          resolve({
            ok: true,
            status: 200,
            arrayBuffer: async () => new TextEncoder().encode(VALID_SAMPLE).buffer,
          });
        }, lat);
      });
    },
  };

  let detector;
  const startWall = clock.now;
  detector = new SpotifyDetector({
    httpSession: true,
    sample: () => {},
    status: () => {},
    authenticated: () => {},
    sessionNeeded: id => {
      const capDelay = scenario.sessionLatencyMs(rng);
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

  return (async () => {
    detector.setReachability('wifi', 'vpn-1');
    detector.setEnabled(true);
    const ok = await clock.runUntil(scenario.budgetMs, () => stats.recovered);
    if (scenario.name === 'flapping-vpn-stale-completion') {
      detector.clear();
      await clock.flushMicrotasks();
      stats.cancelledCleanly = stats.activeSockets === 0 && clock.timers.size === 0;
    } else {
      detector.clear();
    }
    return {
      recovered: ok,
      recoveryMs: stats.recoveryMs,
      attempts: stats.attempts,
      peakConcurrency: Math.max(stats.peakSockets, stats.peakFetches),
      peakSockets: stats.peakSockets,
      peakFetches: stats.peakFetches,
      tightLoops: stats.tightLoops,
      minRetryGapMs: Number.isFinite(stats.minRetryGapMs) ? stats.minRetryGapMs : null,
      cancelledCleanly: stats.cancelledCleanly,
    };
  })();
}

const SCENARIOS = [
  {
    name: 'vpn-high-latency',
    description: 'Slow VPN RTT 3.5s-6.5s HTTP PUT, 1.5s-2.5s WS open, 0% packet loss, 45s budget',
    trials: 20,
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
    trials: 20,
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
    trials: 20,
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
    trials: 20,
    budgetMs: 30_000,
    sessionLatencyMs: rng => Math.round(150 + rng() * 150),
    wsLatencyMs: rng => Math.round(200 + rng() * 200),
    httpLatencyMs: rng => Math.round(400 + rng() * 300),
    dropSocket: () => false,
    dropHttp: () => false,
  },
];

function avg(arr) { return arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 100) / 100 : null; }
function med(arr) {
  if (!arr.length) return null;
  const s = [...arr].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m] : Math.round(((s[m - 1] + s[m]) / 2) * 100) / 100;
}

const results = [];
for (const sc of SCENARIOS) {
  const rows = [];
  for (let i = 0; i < sc.trials; i++) {
    rows.push(await runTrial(sc, 20261220 + i * 97 + sc.name.length * 13));
  }
  const recs = rows.filter(r => r.recovered).map(r => r.recoveryMs);
  results.push({
    scenario: sc.name,
    description: sc.description,
    samples: sc.trials,
    successCount: recs.length,
    successRatePct: Math.round((recs.length / sc.trials) * 1000) / 10,
    recoveryMedianMs: med(recs),
    recoveryMeanMs: avg(recs),
    attemptsMean: avg(rows.map(r => r.attempts)),
    attemptsMax: Math.max(...rows.map(r => r.attempts)),
    peakConcurrencyMax: Math.max(...rows.map(r => r.peakConcurrency)),
    peakSocketsMax: Math.max(...rows.map(r => r.peakSockets)),
    peakFetchesMax: Math.max(...rows.map(r => r.peakFetches)),
    tightLoopsTotal: rows.reduce((a, r) => a + r.tightLoops, 0),
    allCancelledCleanly: rows.every(r => r.cancelledCleanly),
  });
}

const label = process.argv[2] || 'run';
const outFile = process.argv[3];
const payload = { label, generatedAt: new Date().toISOString(), scenarios: results };
if (outFile) fs.writeFileSync(outFile, JSON.stringify(payload, null, 2) + '\n');
console.log(JSON.stringify(payload, null, 2));
fs.rmSync(outDir, { recursive: true, force: true });
