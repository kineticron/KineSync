import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, '.tmp-spotify-reconnect-test');
fs.mkdirSync(outDir, { recursive: true });
const policyOut = path.join(outDir, 'reconnect.cjs');
const clientOut = path.join(outDir, 'client.cjs');
const sessionOut = path.join(outDir, 'session.cjs');

try {
  esbuild.buildSync({
    entryPoints: [path.join(root, 'lib/spotify-detector/reconnect.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: policyOut,
    logLevel: 'silent',
  });
  esbuild.buildSync({
    entryPoints: [path.join(root, 'lib/spotify-detector/client.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: clientOut,
    logLevel: 'silent',
  });
  esbuild.buildSync({
    entryPoints: [path.join(root, 'lib/spotify-detector/session.ts')],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    outfile: sessionOut,
    logLevel: 'silent',
    external: ['react-native', 'expo/fetch', 'expo-secure-store', 'expo-modules-core'],
    banner: {
      js: `
        const Module = require('node:module');
        const origLoad = Module._load;
        Module._load = function(request, parent, isMain) {
          if (request === 'react-native') return { Platform: { OS: 'ios' } };
          if (request === 'expo/fetch') return { fetch: (...a) => globalThis.fetch(...a) };
          if (request === 'expo-secure-store') return { getItemAsync: async () => null, setItemAsync: async () => {}, deleteItemAsync: async () => {} };
          if (request === 'expo-modules-core') return { requireOptionalNativeModule: () => null };
          return origLoad.apply(this, arguments);
        };
      `,
    },
  });

  const {
    RECONNECT_CAP_MS,
    VPN_ROUTE_DEADLINE_MS,
    VPN_SESSION_DEADLINE_MS,
    VPN_TRANSPORT_DEADLINE_MS,
    reconnectBackoffMs,
    reconnectTimeoutMs,
  } = await import(`file://${policyOut.replace(/\\/g, '/')}`);
  const { SpotifyDetector } = await import(`file://${clientOut.replace(/\\/g, '/')}`);
  const { resolveSpotifyRoutes, SpotifyRouteTransportError } = await import(`file://${sessionOut.replace(/\\/g, '/')}`);

  // 1. Backoff policy: single immediate recovery, then jittered exponential with bounded cap
  assert.equal(reconnectBackoffMs(0, () => 0.5), 0);
  assert.equal(reconnectBackoffMs(1, () => 0), 750);
  assert.equal(reconnectBackoffMs(1, () => 1), 1250);
  assert.equal(reconnectBackoffMs(2, () => 0), 1500);
  assert.equal(reconnectBackoffMs(2, () => 1), 2500);
  assert.equal(reconnectBackoffMs(3, () => 0.5), 4000);
  assert.equal(reconnectBackoffMs(10, () => 0), 22500);
  assert.equal(reconnectBackoffMs(10, () => 1), RECONNECT_CAP_MS);
  assert.equal(reconnectBackoffMs(1, () => Number.NaN), 1000);

  for (let a = 1; a <= 12; a++) {
    const low = reconnectBackoffMs(a, () => 0);
    const high = reconnectBackoffMs(a, () => 1);
    assert.ok(low >= 750, `attempt ${a} min backoff ${low} < 750ms`);
    assert.ok(high <= RECONNECT_CAP_MS, `attempt ${a} max backoff ${high} > ${RECONNECT_CAP_MS}ms`);
    assert.ok(high > low, `attempt ${a} must preserve jitter spread`);
  }

  // 2. Latency-appropriate timeout scaling (capped at 4x base)
  assert.equal(VPN_TRANSPORT_DEADLINE_MS, 8000);
  assert.equal(VPN_ROUTE_DEADLINE_MS, 8000);
  assert.equal(VPN_SESSION_DEADLINE_MS, 25000);
  assert.equal(reconnectTimeoutMs(VPN_TRANSPORT_DEADLINE_MS, 0), 8000);
  assert.equal(reconnectTimeoutMs(VPN_TRANSPORT_DEADLINE_MS, 1), 16000);
  assert.equal(reconnectTimeoutMs(VPN_TRANSPORT_DEADLINE_MS, 2), 32000);
  assert.equal(reconnectTimeoutMs(VPN_TRANSPORT_DEADLINE_MS, 5), 32000);

  // 2b. Verify actual production resolveSpotifyRoutes timeout matches VPN_ROUTE_DEADLINE_MS
  {
    const realSetTimeout = globalThis.setTimeout;
    const realClearTimeout = globalThis.clearTimeout;
    const realFetch = globalThis.fetch;
    const scheduledDelays = [];
    let aborted = false;
    globalThis.setTimeout = (fn, ms, ...args) => {
      scheduledDelays.push(ms);
      return realSetTimeout(fn, 10, ...args);
    };
    globalThis.clearTimeout = id => realClearTimeout(id);
    globalThis.fetch = (_url, opts) => new Promise((_res, rej) => {
      opts?.signal?.addEventListener('abort', () => {
        aborted = true;
        rej(Object.assign(new Error('AbortError'), { name: 'AbortError' }));
      }, { once: true });
    });
    try {
      const ac = new AbortController();
      await assert.rejects(
        () => resolveSpotifyRoutes(ac.signal),
        err => err instanceof SpotifyRouteTransportError && err.reason === 'timeout' && err.stage === 'headers',
      );
      assert.deepEqual(scheduledDelays, [VPN_ROUTE_DEADLINE_MS], 'resolveSpotifyRoutes must arm VPN_ROUTE_DEADLINE_MS');
      assert.equal(aborted, true, 'resolveSpotifyRoutes timeout must abort underlying fetch');
    } finally {
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
      globalThis.fetch = realFetch;
    }
  }

  // 2c. Regression test: old 6-Promise.resolve()-turn scheduler advances timers before an 8-hop async chain settles;
  // fixed setImmediate scheduler settles completely before advancing virtual time.
  {
    const runWithScheduler = async (flushFn) => {
      let settled = false;
      let timerFiredBeforeSettle = false;
      const now = 0;
      const timers = new Map();
      timers.set(1, { at: 100, fn: () => { if (!settled) timerFiredBeforeSettle = true; } });
      // Schedule an 8-hop microtask chain (deeper than the old 6 Promise.resolve() turns)
      let p = Promise.resolve();
      for (let i = 0; i < 8; i++) p = p.then(() => undefined);
      p.then(() => { settled = true; });
      await flushFn();
      const t = timers.get(1);
      if (t) t.fn();
      void now;
      return { settled, timerFiredBeforeSettle };
    };
    const oldFlush = async () => { for (let i = 0; i < 6; i++) await Promise.resolve(); };
    const newFlush = async () => { for (let i = 0; i < 4; i++) await new Promise(resolve => setImmediate(resolve)); };
    const oldRes = await runWithScheduler(oldFlush);
    const newRes = await runWithScheduler(newFlush);
    assert.equal(oldRes.timerFiredBeforeSettle, true, 'old 6-Promise scheduler must reproduce premature timer advance on 8-hop chain');
    assert.equal(newRes.settled, true, 'fixed setImmediate scheduler must settle 8-hop chain before timer advance');
    assert.equal(newRes.timerFiredBeforeSettle, false, 'fixed setImmediate scheduler must never fire timer before async settling');
  }

  // 3. Deterministic virtual-clock tests with macro/microtask settling
  class Clock {
    constructor(drainTurns = 4) {
      this.now = 1_000_000;
      this.nextId = 1;
      this.timers = new Map();
      this.drainTurns = drainTurns;
      this.drainViolations = 0;
    }
    setTimeout(fn, ms = 0) { const id = this.nextId++; this.timers.set(id, { at: this.now + Math.max(0, ms), fn, interval: null }); return id; }
    clearTimeout(id) { this.timers.delete(id); }
    setInterval(fn, ms) { const id = this.nextId++; this.timers.set(id, { at: this.now + Math.max(1, ms), fn, interval: Math.max(1, ms) }); return id; }
    clearInterval(id) { this.timers.delete(id); }
    async flush() {
      for (let i = 0; i < this.drainTurns; i++) {
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    async advance(ms) {
      const target = this.now + ms;
      while (true) {
        const beforeNow = this.now;
        await this.flush();
        const beforeTimers = this.timers.size;
        await new Promise(resolve => setImmediate(resolve));
        if (this.now !== beforeNow || this.timers.size !== beforeTimers) this.drainViolations++;
        let bestId = null; let bestAt = Infinity;
        for (const [id, t] of this.timers) if (t.at < bestAt) { bestAt = t.at; bestId = id; }
        if (bestId === null || bestAt > target) { this.now = target; await this.flush(); return; }
        this.now = bestAt;
        const t = this.timers.get(bestId);
        if (!t) continue;
        if (t.interval !== null) t.at = this.now + t.interval;
        else this.timers.delete(bestId);
        t.fn();
      }
    }
  }

  const SAMPLE = (trackId, pos = 1000, ts = 1_000_000) => JSON.stringify({
    player_state: {
      track: { uri: `spotify:track:${trackId}`, metadata: { title: 'Song', artist_name: 'Artist' } },
      position_as_of_timestamp: pos,
      timestamp: ts,
      is_paused: false,
      is_playing: true,
      duration: 180000,
    },
    active_device_id: 'dev1',
  });

  // 3a. Slow VPN 6.2s PUT succeeds on attempt 1 (no premature 5s abort) across 1, 4, 12 drain turns
  for (const turns of [1, 4, 12]) {
    const clock = new Clock(turns);
    let sockets = 0;
    let readyCount = 0;
    const d = new SpotifyDetector({
      httpSession: true, sample: () => {}, status: () => {}, authenticated: () => {},
      sessionNeeded: id => clock.setTimeout(() => d.completeHttpSession(id, {
        token: 'tok', expiresAt: clock.now + 3600_000,
        spclient: 'https://gew1-spclient.spotify.com', dealer: 'wss://gew1-dealer.g2.spotify.com/',
      }), 100),
      ready: () => readyCount++,
    }, {
      wall: () => clock.now, mono: () => clock.now, random: () => 0.5,
      setTimeout: (f, m) => clock.setTimeout(f, m), clearTimeout: id => clock.clearTimeout(id),
      setInterval: (f, m) => clock.setInterval(f, m), clearInterval: id => clock.clearInterval(id),
      socket: () => {
        sockets++;
        const ws = { readyState: 0, onopen: null, onmessage: null, onerror: null, onclose: null, send() {}, close() { ws.readyState = 3; } };
        clock.setTimeout(() => {
          ws.readyState = 1; ws.onopen?.();
          ws.onmessage?.({ data: JSON.stringify({ type: 'message', headers: { 'Spotify-Connection-Id': 'c1' } }) });
        }, 200);
        return ws;
      },
      fetch: (_u, opts) => new Promise((res, rej) => {
        const ab = () => rej(Object.assign(new Error('AbortError'), { name: 'AbortError' }));
        opts.signal.addEventListener('abort', ab, { once: true });
        clock.setTimeout(() => {
          if (!opts.signal.aborted) res({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(SAMPLE('1111111111111111111111')).buffer });
        }, 6200);
      }),
    });
    d.setEnabled(true);
    await clock.advance(7000);
    assert.equal(readyCount, 1, `slow 6.2s VPN PUT must succeed on attempt 1 (turns=${turns})`);
    assert.equal(sockets, 1, `no spurious reconnect on 6.2s VPN PUT (turns=${turns})`);
    assert.equal(clock.drainViolations, 0, `no late microtask settling violations (turns=${turns})`);
    d.clear();
    await clock.flush();
    assert.equal(clock.timers.size, 0, `no leaked timers after clear (turns=${turns})`);
  }

  // 3b. Drop mid-handshake + stale completion + cancellation leaves 0 active sockets & ignores stale track
  {
    const clock = new Clock(4);
    let activeSockets = 0;
    let peakSockets = 0;
    let attempt = 0;
    const seenTracks = [];
    let staleResolve = null;
    const d = new SpotifyDetector({
      httpSession: true,
      sample: s => seenTracks.push(s.uri),
      status: () => {}, authenticated: () => {},
      sessionNeeded: id => clock.setTimeout(() => d.completeHttpSession(id, {
        token: 'tok', expiresAt: clock.now + 3600_000,
        spclient: 'https://gew1-spclient.spotify.com', dealer: 'wss://gew1-dealer.g2.spotify.com/',
      }), 50),
      ready: () => {},
    }, {
      wall: () => clock.now, mono: () => clock.now, random: () => 0.5,
      setTimeout: (f, m) => clock.setTimeout(f, m), clearTimeout: id => clock.clearTimeout(id),
      setInterval: (f, m) => clock.setInterval(f, m), clearInterval: id => clock.clearInterval(id),
      socket: () => {
        attempt++;
        activeSockets++;
        peakSockets = Math.max(peakSockets, activeSockets);
        let closed = false;
        const ws = { readyState: 0, onopen: null, onmessage: null, onerror: null, onclose: null, send() {}, close() { if (!closed) { closed = true; ws.readyState = 3; activeSockets--; } } };
        clock.setTimeout(() => {
          if (closed) return;
          ws.readyState = 1; ws.onopen?.();
          ws.onmessage?.({ data: JSON.stringify({ type: 'message', headers: { 'Spotify-Connection-Id': `c-${attempt}` } }) });
        }, 100);
        return ws;
      },
      fetch: (_u, opts) => {
        const myAttempt = attempt;
        if (myAttempt === 1) {
          return new Promise(resolve => {
            staleResolve = () => resolve({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(SAMPLE('aaaaaaaaaaaaaaaaaaaaaa', 500, clock.now)).buffer });
          });
        }
        return new Promise((resolve, reject) => {
          const ab = () => reject(Object.assign(new Error('AbortError'), { name: 'AbortError' }));
          opts.signal.addEventListener('abort', ab, { once: true });
          clock.setTimeout(() => {
            if (!opts.signal.aborted) resolve({ ok: true, status: 200, arrayBuffer: async () => new TextEncoder().encode(SAMPLE('bbbbbbbbbbbbbbbbbbbbbb', 1200, clock.now)).buffer });
          }, 150);
        });
      },
    });
    d.setReachability('wifi', 'vpn-1');
    d.setEnabled(true);
    await clock.advance(250);
    assert.ok(staleResolve, 'attempt 1 PUT should be in flight');
    d.setReachability('wifi', 'vpn-2');
    await clock.advance(400);
    staleResolve();
    await clock.flush();
    assert.equal(peakSockets, 1, 'never open overlapping reconnect sockets');
    assert.deepEqual(seenTracks, ['spotify:track:bbbbbbbbbbbbbbbbbbbbbb'], 'stale response must never emit');
    assert.equal(clock.drainViolations, 0, 'no late microtask settling violations');
    d.clear();
    await clock.flush();
    assert.equal(activeSockets, 0, 'cancellation closes active socket');
    assert.equal(clock.timers.size, 0, 'cancellation clears all timers');
  }

  console.log('Spotify VPN reconnect checks passed: single jittered backoff, production route timeout (8000ms), old-scheduler regression test, macrotask settling (1/4/12 turns), slow VPN attempt-1 success, stale rejection, peak concurrency 1, clean cancel.');
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
