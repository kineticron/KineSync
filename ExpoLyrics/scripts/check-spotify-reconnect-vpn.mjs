import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import esbuild from 'esbuild';

const root = path.resolve(import.meta.dirname, '..');
const outDir = path.join(root, '.tmp-spotify-reconnect-test');
fs.mkdirSync(outDir, { recursive: true });
const policyOut = path.join(outDir, 'reconnect.cjs');
const clientOut = path.join(outDir, 'client.cjs');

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

  const {
    RECONNECT_CAP_MS,
    VPN_ROUTE_DEADLINE_MS,
    VPN_SESSION_DEADLINE_MS,
    VPN_TRANSPORT_DEADLINE_MS,
    reconnectBackoffMs,
    reconnectTimeoutMs,
  } = await import(`file://${policyOut.replace(/\\/g, '/')}`);
  const { SpotifyDetector } = await import(`file://${clientOut.replace(/\\/g, '/')}`);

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

  // Repeated failures must never collapse into a tight loop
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

  // 3. Deterministic virtual-clock tests
  class Clock {
    constructor() { this.now = 1_000_000; this.nextId = 1; this.timers = new Map(); }
    setTimeout(fn, ms = 0) { const id = this.nextId++; this.timers.set(id, { at: this.now + Math.max(0, ms), fn, interval: null }); return id; }
    clearTimeout(id) { this.timers.delete(id); }
    setInterval(fn, ms) { const id = this.nextId++; this.timers.set(id, { at: this.now + Math.max(1, ms), fn, interval: Math.max(1, ms) }); return id; }
    clearInterval(id) { this.timers.delete(id); }
    async flush() { for (let i = 0; i < 6; i++) await Promise.resolve(); }
    async advance(ms) {
      const target = this.now + ms;
      while (true) {
        await this.flush();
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

  // 3a. Slow VPN 6.2s PUT succeeds on attempt 1 (no premature 5s abort)
  {
    const clock = new Clock();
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
    assert.equal(readyCount, 1, 'slow 6.2s VPN PUT must succeed on attempt 1');
    assert.equal(sockets, 1, 'no spurious reconnect on 6.2s VPN PUT');
    d.clear();
  }

  // 3b. Drop mid-handshake + stale completion + cancellation leaves 0 active sockets & ignores stale track
  {
    const clock = new Clock();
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
    // Drop mid-handshake via VPN path flap
    d.setReachability('wifi', 'vpn-2');
    await clock.advance(400);
    // Late stale completion from attempt 1 must be completely ignored
    staleResolve();
    await clock.flush();
    assert.equal(peakSockets, 1, 'never open overlapping reconnect sockets');
    assert.deepEqual(seenTracks, ['spotify:track:bbbbbbbbbbbbbbbbbbbbbb'], 'stale response must never emit');
    // Cancel cleans up everything
    d.clear();
    await clock.flush();
    assert.equal(activeSockets, 0, 'cancellation closes active socket');
  }

  console.log('Spotify VPN reconnect checks passed: single jittered backoff, bounded latency-aware timeouts, slow VPN attempt-1 success, stale rejection, peak concurrency 1, clean cancel.');
} finally {
  fs.rmSync(outDir, { recursive: true, force: true });
}
