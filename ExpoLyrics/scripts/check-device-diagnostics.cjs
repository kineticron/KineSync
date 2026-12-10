const assert = require('node:assert/strict');
const { test } = require('node:test');
const { createStore } = require('zustand/vanilla');
const { createLoader } = require('./test-support/behavior/module.cjs');
const { createComponentHost, jsxRuntime, nodes } = require('./test-support/behavior/component.cjs');

const build = 'a'.repeat(40);
const secret = 'private-canary-token-cookie-lyrics-url';
const env = {
  EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS: '1',
  EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA: build,
};
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const native = {
  Platform: { OS: 'ios' }, StyleSheet: { create: value => value },
  Pressable: 'Pressable', View: 'View', Text: 'Text',
};
function exportHarness(active = true) {
  const host = createComponentHost();
  const files = new Map();
  const writes = [], shares = [], deletions = [], alerts = [];
  const control = { available: async () => true, share: async () => {}, deletionFails: false };
  class CacheFile {
    constructor(parent, name) { this.uri = parent + name; }
    get exists() { return files.has(this.uri); }
    create() { files.set(this.uri, ''); }
    write(bytes) { writes.push(bytes); files.set(this.uri, bytes); }
    delete() {
      deletions.push(this.uri);
      if (control.deletionFails) throw Error(secret);
      files.delete(this.uri);
    }
  }
  const load = createLoader({
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': { ...native, Alert: { alert: (...args) => alerts.push(args) } },
    'expo-file-system': { File: CacheFile, Paths: { cache: 'cache/' } },
    'expo-sharing': {
      isAvailableAsync: () => control.available(),
      shareAsync: async uri => { shares.push(files.get(uri)); await control.share(); },
    },
  }, { process: { env: active ? env : {} } });
  const { deviceDiagnostics, createDeviceDiagnostics } = load('lib/device-diagnostics.ts').exports;
  const { DeviceDiagnosticsButton } = load('components/ui/device-diagnostics-button.tsx').exports;
  return {
    deviceDiagnostics, createDeviceDiagnostics, control, writes, shares, deletions, alerts, files,
    render: () => host.render(DeviceDiagnosticsButton, {}),
  };
}

test('disabled builds expose no recorder or export action', () => {
  const h = exportHarness(false);
  assert.equal(h.deviceDiagnostics, undefined);
  assert.equal(h.render(), null);
  assert.deepEqual(h.writes, []);
});

test('actual share action freezes bounded redacted bytes, serializes taps and cleans only its file', async () => {
  const h = exportHarness();
  assert.equal(h.createDeviceDiagnostics(build + '\n'), undefined);
  assert.equal(h.createDeviceDiagnostics(secret), undefined);
  h.files.set('cache/existing-user-file', secret);

  const auth = h.deviceDiagnostics.beginAuth();
  auth.record('prepare-requested');
  auth.record('prepare-requested');
  auth.record(secret);
  auth.record('prepare-requested', { url: secret });
  auth.record({ toString() { throw Error(secret); } });
  assert.equal(JSON.parse(h.deviceDiagnostics.snapshot()).auth.coalesced, 1);
  for (let i = 0; i < 70; i++) h.deviceDiagnostics.beginAuth().record('retry');
  for (let i = 0; i < 40; i++) auth.record(i % 2 ? 'load-start' : 'load-finished');
  const preview = h.deviceDiagnostics.beginPreview();
  preview.record('packet-present', Infinity, 5, 5);
  preview.record('packet-present', 1001, 5, 5);
  preview.record('packet-present', 5, 5, 5);
  preview.record('presented');

  const available = deferred();
  h.control.available = () => available.promise;
  h.render().props.onPress();
  h.render().props.onPress();
  preview.record('error');
  available.resolve(true);
  await flush();

  assert.equal(h.writes.length, 1);
  assert.deepEqual(h.shares, h.writes);
  assert.equal(h.writes[0].includes(secret), false);
  assert(Buffer.byteLength(h.writes[0]) <= 32 * 1024);
  const snapshot = JSON.parse(h.writes[0]);
  assert.equal(snapshot.build, build);
  assert.equal(snapshot.auth.entries.length, 64);
  assert(snapshot.auth.dropped > 0);
  assert(snapshot.auth.coalesced >= 1);
  assert.equal(snapshot.preview.dropped, 0);
  assert.deepEqual(snapshot.preview.entries.map(({ phase, counts }) => [phase, counts]),
    [['packet-present', [5, 5, 5]], ['presented', []]]);
  assert.deepEqual(h.deletions, ['cache/kinesync-device-diagnostics.json']);
  assert.deepEqual([...h.files.keys()], ['cache/existing-user-file']);
  assert.deepEqual(h.alerts, []);
});

test('share dismissal, presentation and cleanup failures release the global guard', async () => {
  const h = exportHarness();
  h.control.share = async () => { throw Error(secret); };
  h.render().props.onPress();
  await flush();
  assert.equal(h.files.size, 0);
  assert.equal(h.alerts.length, 1);
  h.control.share = async () => {}; // Expo resolves when the sheet is dismissed, including cancellation.
  h.control.deletionFails = true;
  h.render().props.onPress();
  await flush();
  assert.equal(h.alerts.length, 2);
  h.control.deletionFails = false;
  h.render().props.onPress();
  await flush();
  assert.equal(h.shares.length, 3);
  assert.equal(h.files.size, 0);
  assert.equal(JSON.stringify(h.alerts).includes(secret), false);
});

function authHarness(active = true) {
  const host = createComponentHost({ effects: true });
  const storage = new Map(), credentials = new Map(), writes = [];
  const control = { clear: async () => {}, exchange: async () => {} };
  const load = createLoader({
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': native, 'react-native-webview': { WebView: 'WebView' },
    '@/components/ui/native-touchable': { NativeTouchable: 'Retry' },
    'zustand': { create: initializer => {
      const store = createStore(initializer);
      return Object.assign(select => select(store.getState()), store);
    } },
    '@react-native-async-storage/async-storage': {
      getItem: async key => storage.get(key) ?? null,
      setItem: async (key, value) => { storage.set(key, value); writes.push([key, value]); },
      removeItem: async key => { storage.delete(key); },
    },
    'expo-secure-store': {
      getItemAsync: async key => credentials.get(key) ?? null,
      setItemAsync: async (key, value) => { credentials.set(key, value); },
      deleteItemAsync: async key => { credentials.delete(key); },
    },
    'expo-modules-core': { requireOptionalNativeModule: () => ({
      spotifyLoginCookie: async () => secret,
      clearSpotifyLoginCookie: () => control.clear(),
    }) },
    'expo/fetch': { fetch: async (url, options) => {
      await control.exchange(options.signal);
      return {
        ok: true, status: 200, url, redirected: false, headers: new Headers(),
        json: async () => ({ isAnonymous: false, accessToken: secret, accessTokenExpirationTimestampMs: Date.now() + 600_000 }),
      };
    } },
  }, { AbortController, URL, URLSearchParams, process: { env: active ? env : {} } });
  const store = load('store/spotify-session-store.ts').exports;
  const diagnostics = load('lib/device-diagnostics.ts').exports.deviceDiagnostics;
  const { SPOTIFY_COOKIE_CHECK_URL } = load('lib/spotify-detector/session.ts').exports;
  const { SpotifyLoginWebView } = load('components/spotify-login-webview.tsx').exports;
  let completed = 0;
  const render = () => nodes(host.render(SpotifyLoginWebView, { onMessage: () => completed++ }));
  return {
    control, credentials, writes, store, diagnostics,
    render, webview: () => render().find(n => n.type === 'WebView'),
    unmount: host.unmount, completed: () => completed,
    loadComplete: props => props.onLoad({ nativeEvent: { url: SPOTIFY_COOKIE_CHECK_URL, headers: { secret } } }),
    phases: () => JSON.parse(diagnostics.snapshot()).auth.entries.map(event => event.phase),
  };
}
const durableMarker = 'kinesync_spotify_logged_out';

test('interactive login records delay, cleanup failure and retry while preserving the durable commit', async () => {
  const h = authHarness();
  const cleanup = deferred();
  h.control.clear = () => cleanup.promise;
  assert.equal(h.webview(), undefined);
  await flush();
  assert(h.phases().includes('cleanup-start'));
  assert(!h.phases().includes('webview-requested'));
  cleanup.reject(Error(secret));
  await flush();
  assert.equal(h.webview(), undefined);
  assert(h.phases().includes('cleanup-failed'));
  assert.equal(h.store.useSpotifySessionStore.getState().signedIn, false);
  h.control.clear = async () => {};
  h.render().find(n => n.type === 'Retry').props.onPress();
  h.render();
  await flush();
  const { props } = h.webview();
  props.nativeConfig.props.onLayout({ nativeEvent: { layout: { width: secret, height: 480 } } });
  props.nativeConfig.props.onLayout({ nativeEvent: { layout: { width: 320, height: 480, url: secret } } });
  assert.equal(props.onShouldStartLoadWithRequest({ url: 'https://example.invalid/' + secret, isTopFrame: true }), false);
  props.onLoadStart({ nativeEvent: { url: secret } });
  h.loadComplete(props);
  await flush();

  assert.equal(h.completed(), 1);
  assert.equal(h.store.useSpotifySessionStore.getState().signedIn, true);
  assert.deepEqual(h.writes.filter(([key]) => key === durableMarker).map(([, value]) => value), ['true', 'true', 'false']);
  assert([...h.credentials.values()].some(value => value.includes(secret)));
  assert(h.phases().includes('layout-invalid') && h.phases().includes('layout-positive'));
  assert.deepEqual(h.phases().slice(-9), ['load-start', 'load-finished', 'cookie-check-matched', 'cookie-start',
    'cookie-present', 'exchange-start', 'bearer-present', 'commit-start', 'commit-durable']);
  assert.equal(h.diagnostics.snapshot().includes(secret), false);
  h.unmount();
});

test('unmount aborts verification and stale or aborted attempts cannot commit', async () => {
  const h = authHarness();
  const exchange = deferred();
  let signal;
  h.control.exchange = candidate => { signal = candidate; return exchange.promise; };
  h.render();
  await flush();
  h.loadComplete(h.webview().props);
  await flush();
  assert.equal(signal.aborted, false);
  h.unmount();
  assert.equal(signal.aborted, true);
  exchange.resolve();
  await flush();
  assert.equal(h.completed(), 0);
  assert(!h.phases().includes('commit-start'));
  assert.equal(h.writes.filter(([key]) => key === durableMarker).at(-1)[1], 'true');

  const observer = h.diagnostics.beginAuth();
  const old = await h.store.prepareSpotifyLogin(() => { throw Error(secret); });
  const current = await h.store.prepareSpotifyLogin();
  const candidate = { token: secret, expiresAt: Date.now() + 600_000 };
  assert.equal(await h.store.finishSpotifyLogin(old, candidate, undefined, observer.record), false);
  assert.equal(await h.store.finishSpotifyLogin(current, candidate, signal, observer.record), false);
  assert.equal(h.writes.filter(([key]) => key === durableMarker).at(-1)[1], 'true');
  assert(h.phases().includes('commit-declined'));
});

test('stock interactive path has no diagnostic listeners and preserves login effects', async () => {
  const h = authHarness(false);
  h.render();
  await flush();
  const { props } = h.webview();
  assert.equal(props.nativeConfig, undefined);
  assert.equal(props.onLoadStart, undefined);
  h.loadComplete(props);
  await flush();
  assert.equal(h.completed(), 1);
  assert.equal(h.writes.filter(([key]) => key === durableMarker).at(-1)[1], 'false');
});

test('actual Rust preview accepts only current native status and drops stale anchor completion', async () => {
  const host = createComponentHost({ effects: true });
  const responses = [];
  const nativeView = {
    setFollowing: async () => {},
    setAnchor: value => { const done = deferred(); responses.push({ ...done, generation: JSON.parse(value).generation }); return done.promise; },
  };
  const motion = { addEventListener: () => ({ remove() {} }), isReduceMotionEnabled: async () => false };
  const load = createLoader({
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      ...native, AppState: motion, AccessibilityInfo: motion,
      PanResponder: { create: handlers => ({ panHandlers: handlers }) },
      useWindowDimensions: () => ({ width: 390, height: 844 }),
      useColorScheme: () => 'dark',
    },
    'expo-modules-core': {
      requireOptionalNativeModule: () => ({ abiVersion: () => 11, monotonicMs: () => 100 }),
      requireNativeViewManager: () => 'NativeRust',
    },
    '@/store/playback-store': { usePlaybackStore: { getState: () => ({}), subscribe: () => () => {} } },
  }, { Intl, process: { env } });
  const recorder = load('lib/device-diagnostics.ts').exports.deviceDiagnostics;
  const trace = recorder.beginPreview();
  const { RustLyricsView } = load('components/lyrics/rust/rust-lyrics-view.tsx').exports;
  const { DEMO_LYRICS } = load('lib/onboarding-demo-lyrics.ts').exports;
  const playback = { anchorPositionMs: 0, anchorMonotonicMs: performance.now(), isPlaying: true };
  const render = demoStyle => nodes(host.render(RustLyricsView, {
    active: true, tapToSeekEnabled: false, demoLyrics: DEMO_LYRICS, demoPlayback: playback, demoStyle, diagnosticPreview: trace,
  })).find(n => n.type === 'NativeRust').props;
  const old = render('spicy');
  old.ref.current = nativeView;
  const oldGeneration = JSON.parse(old.trackJson).generation;
  old.onStatus({ nativeEvent: { state: 'ready', generation: oldGeneration, message: secret } });
  assert(responses.some(response => response.generation === oldGeneration));
  const fresh = render('amll');
  const generation = JSON.parse(fresh.trackJson).generation;
  assert.notEqual(oldGeneration, generation);
  old.onStatus({ nativeEvent: { state: 'presented', generation: oldGeneration } });
  fresh.onStatus({ nativeEvent: { state: 'error', generation: oldGeneration } });
  for (const response of responses.filter(response => response.generation === oldGeneration)) response.resolve(true);
  await flush();
  const snapshot = () => JSON.parse(recorder.snapshot()).preview.entries;
  assert(!snapshot().some(event => ['presented', 'error', 'anchor-completed'].includes(event.phase)));
  fresh.onStatus({ nativeEvent: { state: 'presented', generation, message: secret } });
  assert.equal(snapshot().at(-1).phase, 'presented');
  assert(Number.isInteger(snapshot().at(-1).parent));
  assert(snapshot().some(event => event.phase === 'packet-present' && event.counts.every(count => count === 5)));
  assert.equal(recorder.snapshot().includes(secret), false);
  host.unmount();
});
