/* global __dirname */
// Production protocol, packet and store. Only native services and time are modeled.
// This verifies clock arithmetic, not audible latency on a physical device.
const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { execFileSync } = require('node:child_process');
const { build } = require('esbuild');
const root = path.resolve(__dirname, '..');
const baselineIndex = process.argv.indexOf('--baseline-ref');
const baseline = baselineIndex < 0 ? null : process.argv[baselineIndex + 1];
const epoch = 1_800_000_000_000;
const uri = 'spotify:track:0000000000000000000001';
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < 0.001,
  `actual=${actual}, expected=${expected}`);

async function main() {
  const bundle = await build({
    stdin: { resolveDir: root, contents: `
      export { sampleFrom, stateFingerprint } from './lib/spotify-detector/protocol';
      export { detectorPacket } from './lib/spotify-detector/packet';
      export { usePlaybackStore, getLivePlaybackPosition } from './store/playback-store';` },
    bundle: true, platform: 'node', format: 'cjs', write: false,
    plugins: [{ name: 'native-boundaries', setup(b) {
      b.onResolve({ filter: /^(@react-native-async-storage\/async-storage|expo-secure-store|expo-constants|react-native)$/ },
        a => ({ path: a.path, namespace: 'native' }));
      b.onLoad({ filter: /.*/, namespace: 'native' }, a => ({ contents: a.path === 'react-native'
        ? 'export const AppState={currentState:"background",addEventListener:()=>({remove(){}})};export const Platform={OS:"web"};'
        : 'export default {getItem:async()=>null,setItem:async()=>{}};export const getItemAsync=async()=>null;export const setItemAsync=async()=>{};export const deleteItemAsync=async()=>{};' }));
      if (baseline) b.onLoad({ filter: /\.[jt]sx?$/ }, a => {
        if (!a.path.startsWith(root + path.sep) || a.path.includes('/node_modules/')) return;
        const relative = path.relative(path.dirname(root), a.path).split(path.sep).join('/');
        return { contents: execFileSync('git', ['show', `${baseline}:${relative}`], { cwd: root, encoding: 'utf8' }),
          resolveDir: path.dirname(a.path), loader: a.path.endsWith('.tsx') ? 'tsx' : a.path.endsWith('.ts') ? 'ts' : 'js' };
      });
    } }],
  });
  function runtime() {
    let wall = epoch, mono = 1000;
    const module = { exports: {} };
    vm.runInNewContext(bundle.outputFiles[0].text, { module, exports: module.exports, require,
      __DEV__: false, console, process: { env: { NODE_ENV: 'test' } },
      Date: class extends Date { static now() { return wall; } }, performance: { now: () => mono },
      TextEncoder, TextDecoder, URL, setTimeout: () => 1, clearTimeout() {} });
    const api = module.exports;
    const store = api.usePlaybackStore;
    store.getState().setPlaybackMode('mobile');
    function sample(device = 'Web Player (Chrome)', extra = {}) {
      return { title: 'Synthetic', artist: 'Artist', album: 'Album', artworkUrl: '',
        uri, positionMs: 10000, durationMs: 300000, playing: true, device,
        activeDeviceId: 'active-A', playbackSessionId: 'session-A', sourceClockScope: 'test-scope',
        receivedAt: wall, positionTimestampMs: epoch, sourceServerTimestampMs: epoch,
        positionObservedAt: { wallMs: epoch, monotonicMs: 1000 }, ...extra };
    }
    const packet = (device, extra) => api.detectorPacket(sample(device, extra), wall, mono);
    return { ...api, store, sample, packet,
      ingest(device, extra) { const p = packet(device, extra); store.getState().ingestPacket(p, 'mobile'); return p; },
      advance(ms) { wall += ms; mono += ms; } };
  }

  // The real packet/store path is checked first so --baseline-ref demonstrates
  // the missing +200ms behavior without depending on newly added metadata.
  {
    const h = runtime();
    const raw = h.ingest();
    near(raw.positionMs, 10000);
    near(raw.sourcePositionMs, 10000);
    near(h.store.getState().anchorPositionMs, 10200);
    near(h.getLivePlaybackPosition(), 10200);
    h.advance(1000);
    near(h.getLivePlaybackPosition(), 11200);
    h.ingest();
    near(h.getLivePlaybackPosition(), 11200);
    h.advance(1000);
    h.ingest();
    near(h.getLivePlaybackPosition(), 12200);
    assert.equal(h.store.getState().sourceAnchorProof.compensationMs, 200);
    const delayed = h.packet();
    delayed.positionMs -= 1000;
    h.store.getState().ingestPacket(delayed, 'mobile');
    near(h.getLivePlaybackPosition(), 12200);
    near(delayed.sourcePositionMs, 10000);
  }
  for (const device of ['Web Player', ' web player (Chrome) ', 'WEB PLAYER (SAFARI)', 'Web Player (Microsoft Edge)']) {
    const h = runtime();
    assert.equal(h.packet(device).spotifyConnectDeviceType, 'web-player');
    h.ingest(device);
    near(h.getLivePlaybackPosition(), 10200);
  }
  for (const device of ['iPhone', 'Desktop', 'MacBook Pro', '', undefined, null, 'My Web Player speaker', 'Web Playerish']) {
    const h = runtime();
    const value = device === undefined ? { device: undefined } : { device };
    h.ingest('ignored', value);
    near(h.getLivePlaybackPosition(), 10000);
  }
  {
    const h = runtime();
    h.ingest();
    h.advance(1000);
    h.ingest('iPhone', { activeDeviceId: 'active-B' });
    near(h.getLivePlaybackPosition(), 11000);
    h.advance(1000);
    h.ingest('WEB PLAYER (Firefox)', { activeDeviceId: 'active-A' });
    near(h.getLivePlaybackPosition(), 12200);
    // Metadata can arrive after the ID. The fingerprint must publish it.
    assert.notEqual(h.stateFingerprint(h.sample('active-A')), h.stateFingerprint(h.sample('Web Player')));
    h.ingest('active-A');
    near(h.getLivePlaybackPosition(), 12000);
    h.ingest();
    near(h.getLivePlaybackPosition(), 12200);
  }
  {
    const h = runtime();
    h.ingest(undefined, { playing: false });
    near(h.getLivePlaybackPosition(), 10200);
    h.advance(500);
    h.ingest(undefined, { playing: false });
    near(h.getLivePlaybackPosition(), 10200);
    h.ingest('iPhone', { playing: false });
    near(h.getLivePlaybackPosition(), 10000);
    h.ingest();
    near(h.getLivePlaybackPosition(), 10700);
    h.ingest(undefined, { positionMs: 50000, positionTimestampMs: epoch + 500, sourceServerTimestampMs: epoch + 500,
      positionObservedAt: { wallMs: epoch + 500, monotonicMs: 1500 } });
    near(h.getLivePlaybackPosition(), 50200);
  }
  {
    const h = runtime();
    h.store.getState().setPlaybackCompensationMs(-50);
    h.ingest();
    near(h.getLivePlaybackPosition(), 10150);
    h.ingest();
    near(h.getLivePlaybackPosition(), 10150);
    const raw = h.packet();
    h.store.getState().setPlaybackMode('desktop');
    h.store.getState().ingestPacket(raw, 'desktop');
    near(h.getLivePlaybackPosition(), 9950);
    h.store.getState().setPlaybackMode('mobile');
    h.ingest('unknown');
    near(h.getLivePlaybackPosition(), 9950);
  }
  {
    const h = runtime();
    h.ingest(undefined, { positionMs: 299950 });
    near(h.getLivePlaybackPosition(), 300000);
    const raw = h.packet();
    delete raw.spotifyConnectDeviceType;
    h.store.getState().ingestPacket(raw, 'mobile');
    near(h.getLivePlaybackPosition(), 10000);
  }
  {
    const h = runtime();
    const sample = h.sampleFrom({ active_device_id: 'native', devices: {
      observer: { device_info: { name: 'Web Player (Chrome)' } },
      native: { device_info: { name: 'iPhone' } },
    }, player_state: { timestamp: epoch, position_as_of_timestamp: 10000, duration: 300000,
      is_playing: true, track: { uri, metadata: { title: 'Synthetic', artist_name: 'Artist' } } } });
    assert.equal(sample.device, 'iPhone');
    assert.equal(h.detectorPacket(sample).spotifyConnectDeviceType, 'other');
  }
  console.log('PASS Spotify Web Player classification and production playback clock offset');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
