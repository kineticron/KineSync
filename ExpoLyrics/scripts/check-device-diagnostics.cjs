const { execFileSync } = require('node:child_process');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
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
  }, { process: { env: active ? env : {} }, globalThis: {} });
  const diagnostics = load('lib/device-diagnostics.ts').exports;
  diagnostics.initializeDeviceDiagnostics();
  const deviceDiagnostics = diagnostics.getDeviceDiagnostics();
  const { createDeviceDiagnostics } = diagnostics;
  const { DeviceDiagnosticsButton } = load('components/ui/device-diagnostics-button.tsx').exports;
  return {
    deviceDiagnostics, createDeviceDiagnostics, control, writes, shares, deletions, alerts, files,
    render: () => host.render(DeviceDiagnosticsButton, { origin: 'root' }),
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
  assert.equal(JSON.parse(h.deviceDiagnostics.snapshot()).auth.rejected, 3);
  for (let i = 0; i < 140; i++) h.deviceDiagnostics.beginAuth().record('retry');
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
  assert(Buffer.byteLength(h.writes[0]) <= 96 * 1024);
  const snapshot = JSON.parse(h.writes[0]);
  assert.equal(snapshot.build, build);
  assert.equal(snapshot.auth.entries.length, 128);
  assert(snapshot.auth.dropped > 0);
  assert.equal(snapshot.preview.dropped, 0);
  assert.deepEqual(snapshot.preview.entries.map(({ phase, counts }) => [phase, counts]),
    [['packet-present', [5, 5, 5]], ['presented', []]]);
  assert.match(h.deletions[0], /^cache\/kinesync-diagnostics-[0-9a-f]{16}-\d+\.json$/);
  assert.equal(h.deletions.length, 1);
  assert.deepEqual([...h.files.keys()], ['cache/existing-user-file']);
  assert.equal(h.alerts.length, 1);
  assert.equal(h.alerts[0][0], 'Diagnostics are busy');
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
  assert.equal(h.files.size, 1, 'Only the specific capture whose cleanup failed remains');
  assert.equal(h.files.get(h.deletions[1]), h.shares[1]);
  assert.notEqual(h.deletions[1], h.deletions[2]);
  assert.equal(JSON.stringify(h.alerts).includes(secret), false);
});

function authHarness(active = true, { baseline, compiled, platform = 'ios', renderer } = {}) {
  const host = createComponentHost({ effects: true });
  const storage = new Map(), credentials = new Map(), writes = [];
  const cookieReads = [], tokenRequests = [];
  const control = {
    clear: async () => {}, cookie: async () => secret, exchange: async () => false,
    writeStorage: async () => {},
    document: async () => [1, 3, 1, 1],
  };
  const activations = [];
  const injections = {
    AbortController, URL, URLSearchParams, process: { env: active ? env : {} },
    globalThis: renderer ? { nativeFabricUIManager: { loomSettings: { jsRenderer: renderer } } } : {},
  };
  const mocks = {
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': { ...native, Platform: { OS: platform } }, 'react-native-webview': { WebView: 'WebView' },
    '@/components/ui/native-touchable': { NativeTouchable: 'Retry' },
    'zustand': { create: initializer => {
      const store = createStore(initializer);
      return Object.assign(select => select(store.getState()), store);
    } },
    '@react-native-async-storage/async-storage': {
      getItem: async key => storage.get(key) ?? null,
      setItem: async (key, value) => {
        await control.writeStorage(key, value);
        storage.set(key, value);
        writes.push([key, value]);
      },
      removeItem: async key => { storage.delete(key); },
    },
    'expo-secure-store': {
      getItemAsync: async key => credentials.get(key) ?? null,
      setItemAsync: async (key, value) => { credentials.set(key, value); },
      deleteItemAsync: async key => { credentials.delete(key); },
    },
    'expo-modules-core': { requireOptionalNativeModule: () => ({
      spotifyLoginCookie: async (...args) => {
        cookieReads.push(args);
        return control.cookie();
      },
      clearSpotifyLoginCookie: () => control.clear(),
      diagnosticActivateRuntime: async id => { activations.push(['runtime', id]); },
      diagnosticActivateLogin: async (token, active) => { activations.push([active ? 'login' : 'retire', token]); },
      diagnosticWebViewDocument: () => control.document(),
    }) },
    'expo/fetch': { fetch: async (url, options) => {
      tokenRequests.push({ url, options });
      const isAnonymous = (await control.exchange(options.signal)) === true;
      return {
        ok: true, status: 200, url, redirected: false, headers: new Headers(),
        json: async () => ({ isAnonymous, accessToken: secret, accessTokenExpirationTimestampMs: Date.now() + 600_000 }),
      };
    } },
  };
  const load = createLoader(mocks, injections);
  const store = load('store/spotify-session-store.ts').exports;
  const diagnosticsModule = load('lib/device-diagnostics.ts').exports;
  diagnosticsModule.initializeDeviceDiagnostics();
  const diagnostics = diagnosticsModule.getDeviceDiagnostics();
  let previousDiagnostics;
  if (active && baseline) {
    const previousModule = evaluateComponent(transpileBaseline('lib/device-diagnostics.ts', baseline), mocks, load, injections);
    previousDiagnostics = previousModule.deviceDiagnostics;
    mocks['@/lib/device-diagnostics'] = previousModule;
  }
  const { SPOTIFY_COOKIE_CHECK_URL } = load('lib/spotify-detector/session.ts').exports;
  const filename = 'components/spotify-login-webview.tsx';
  const { SpotifyLoginWebView } = baseline || compiled
    ? evaluateComponent(baseline ? transpileBaseline(filename, baseline) : compiled, mocks, load, injections)
    : load(filename).exports;
  let completed = 0;
  const render = () => nodes(host.render(SpotifyLoginWebView, { onMessage: () => completed++ }));
  return {
    control, credentials, writes, store, diagnostics, previousDiagnostics, activations, SPOTIFY_COOKIE_CHECK_URL,
    cookieReads, tokenRequests, storage,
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
  const authPhases = h.phases().filter(phase => phase !== 'web-document' && phase !== 'web-document-requested');
  assert.deepEqual(authPhases.slice(-10), ['load-start', 'load-finished', 'guard-matched', 'cookie-check-matched', 'cookie-start',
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
  assert.deepEqual(h.activations, []);
  h.loadComplete(props);
  await flush();
  assert.equal(h.completed(), 1);
  assert.equal(h.writes.filter(([key]) => key === durableMarker).at(-1)[1], 'false');
});

for (const lane of ['preview', 'player', 'live']) for (const orientation of (lane === 'live' ? ['portrait', 'landscape'] : ['portrait'])) for (const enabled of [true, false]) test(enabled
  ? 'actual Rust ' + lane + ' ' + orientation + ' accepts only current native status and drops stale anchor completion'
  : 'stock Rust ' + lane + ' ' + orientation + ' mounts without sending a diagnostics prop', async () => {
  const host = createComponentHost({ effects: true });
  const responses = [];
  const state = { currentTrack: { id: secret, durationMs: 25000 }, lyrics: [], lyricsStyle: 'spicy', lyricsSource: 'local-vault', positionMs: 0, positionUpdatedAt: performance.now(), isPlaying: true };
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
      requireOptionalNativeModule: () => ({ abiVersion: () => 12, monotonicMs: () => 100 }),
      requireNativeViewManager: () => 'NativeRust',
    },
    '@/store/playback-store': { usePlaybackStore: { getState: () => state, subscribe: () => () => {} } },
  }, { Intl, process: { env: enabled ? env : {} }, globalThis: {} });
  const diagnostics = load('lib/device-diagnostics.ts').exports;
  diagnostics.initializeDeviceDiagnostics();
  const recorder = diagnostics.getDeviceDiagnostics();
  const trace = lane !== 'preview' ? recorder?.beginPlayer() : recorder?.beginPreview();
  const { RustLyricsView } = load('components/lyrics/rust/rust-lyrics-view.tsx').exports;
  const { DEMO_LYRICS } = load('lib/onboarding-demo-lyrics.ts').exports;
  const playback = { anchorPositionMs: 0, anchorMonotonicMs: performance.now(), isPlaying: true };
  state.lyrics = DEMO_LYRICS;
  const render = demoStyle => {
    state.lyricsStyle = demoStyle;
    const nativeView = nodes(host.render(RustLyricsView, {
    active: true, tapToSeekEnabled: false, demoLyrics: lane === 'live' ? undefined : DEMO_LYRICS, demoPlayback: playback, demoStyle,
    ...(lane !== 'preview' ? { diagnosticPlayer: trace, diagnosticOrientation: orientation } : { diagnosticPreview: trace }),
  })).find(n => n.type === 'NativeRust');
    assert(nativeView, 'Compatible ABI12 must mount NativeRust');
    return nativeView.props;
  };
  const old = render('spicy');
  if (!enabled) {
    assert.equal(Object.hasOwn(old, 'diagnosticScope'), false);
    host.unmount();
    return;
  }
  assert.match(old.diagnosticScope, lane !== 'preview'
    ? new RegExp('^[0-9a-f]{16}-[1-9][0-9]{0,6}-' + (orientation === 'portrait' ? 'p' : 'l') + '$') : /^[0-9a-f]{16}-[1-9][0-9]{0,6}$/);
  if (lane !== 'preview') {
    old.onLayout({ nativeEvent: { layout: { width: 390, height: 500 } } });
    assert(JSON.parse(recorder.snapshot()).player.entries.some(event =>
      event.phase === 'native-layout' && event.counts[0] === 25 && event.counts[1] === 32));
    assert.equal(JSON.parse(recorder.snapshot()).preview.entries.length, 0);
  }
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
  const snapshot = () => JSON.parse(recorder.snapshot())[lane === 'preview' ? 'preview' : 'player'].entries;
  assert(!snapshot().some(event => ['presented', 'error', 'anchor-completed'].includes(event.phase)));
  fresh.onStatus({ nativeEvent: { state: 'presented', generation, message: secret } });
  assert.equal(snapshot().at(-1).phase, 'presented');
  assert(Number.isInteger(snapshot().at(-1).parent));
  assert(snapshot().some(event => event.phase === 'packet-present' && event.counts.every(count => count === 5)));
  assert.equal(recorder.snapshot().includes(secret), false);
  host.unmount();
});

for (const platform of ['ios', 'android']) test('ABI11 diagnostics fixture remains unavailable on ' + platform, () => {
  const host = createComponentHost({ effects: true });
  let managerRequests = 0;
  const motion = { addEventListener: () => ({ remove() {} }), isReduceMotionEnabled: async () => false };
  const state = { currentTrack: null, lyrics: [], lyricsStyle: 'spicy', lyricsSource: 'local-vault', positionMs: 0, positionUpdatedAt: performance.now(), isPlaying: false };
  const load = createLoader({
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      ...native, Platform: { OS: platform }, AppState: motion, AccessibilityInfo: motion,
      PanResponder: { create: handlers => ({ panHandlers: handlers }) },
      useWindowDimensions: () => ({ width: 390, height: 844 }),
      useColorScheme: () => 'dark',
    },
    'expo-modules-core': {
      requireOptionalNativeModule: () => ({ abiVersion: () => 11, monotonicMs: () => 100 }),
      requireNativeViewManager: () => { managerRequests++; return 'NativeRust'; },
    },
    '@/store/playback-store': { usePlaybackStore: { getState: () => state, subscribe: () => () => {} } },
  }, { Intl, __DEV__: true, process: { env: {} }, globalThis: {} });
  const { RustLyricsView, rustLyricsAvailable } = load('components/lyrics/rust/rust-lyrics-view.tsx').exports;
  const { DEMO_LYRICS } = load('lib/onboarding-demo-lyrics.ts').exports;
  const tree = nodes(host.render(RustLyricsView, {
    active: true, tapToSeekEnabled: false, demoLyrics: DEMO_LYRICS,
    demoPlayback: { anchorPositionMs: 0, anchorMonotonicMs: performance.now(), isPlaying: false }, demoStyle: 'spicy',
  }));
  assert.equal(rustLyricsAvailable, false);
  assert.equal(managerRequests, 0, 'ABI11 must be rejected before requesting a native manager');
  assert(!tree.some(node => node.type === 'NativeRust'));
  assert(tree.some(node => node.type === 'Text' && [node.props.children].flat(Infinity).join('').includes(
    'Use a KineSync build with the compatible Rust lyrics module. Expo Go is unsupported.')));
  host.unmount();
});

const app = path.resolve(__dirname, '..');
function transpileBaseline(filename, revision) {
  const source = execFileSync('git', ['show', `${revision}:ExpoLyrics/${filename}`], { cwd: app, encoding: 'utf8' });
  return ts.transpileModule(source, {
    fileName: filename,
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.ReactJSX, esModuleInterop: true },
  }).outputText;
}

function evaluateComponent(code, mocks, load, globals) {
  const module = { exports: {} };
  vm.runInNewContext(code, {
    performance, ...globals, module, exports: module.exports,
    require(id) {
      if (Object.hasOwn(mocks, id)) return mocks[id];
      if (id.startsWith('@/')) {
        const filename = id.slice(2);
        for (const suffix of ['.ts', '.tsx', '.js']) {
          if (require('node:fs').existsSync(path.join(app, filename + suffix))) return load(filename + suffix).exports;
        }
      }
      return require(id);
    },
  });
  return module.exports;
}

async function loginSequence(h) {
  h.render();
  await flush();
  const { props } = h.webview();
  const { SPOTIFY_COOKIE_CHECK_URL: endpoint } = h;
  const exchange = deferred();
  let exchangeCalls = 0, reads = 0;
  h.control.exchange = () => { exchangeCalls++; return exchange.promise; };
  const accessor = { nativeEvent: { get url() { reads++; return endpoint; } } };
  for (const url of ['https://accounts.spotify.com/login?' + secret, endpoint + '?' + secret, 'malformed', undefined]) {
    props.onLoad({ nativeEvent: { url } });
  }
  props.onLoad(accessor); // The legacy matched path reads once for the guard and once to spread the native event.
  props.onLoad(accessor); // Pending verification short-circuits and diagnostics must not invoke the getter.
  await flush();
  exchange.resolve();
  await flush();
  props.onLoad(accessor); // Completed short-circuits before the getter.
  props.onLoad({ nativeEvent: { url: endpoint, headers: { secret } } });
  await flush();
  return {
    reads, exchangeCalls, completed: h.completed(),
    durable: h.writes.filter(([key]) => key === durableMarker).map(([, value]) => value),
  };
}

test('actual auth callback preserves baseline exchange, durable writes and URL accessor read counts', async () => {
  const old = authHarness(false, { baseline: '630b3f75146f6dad7f49cd98284f72f1d0cdc0e2' });
  const previous = authHarness(true, { baseline: 'e570f4db099174f4c15b27d7a27b21227d85c0fd' });
  // The previous UI binds to its schema 1 recorder. Provide the actual previous recorder through its import.
  const current = authHarness();
  const expected = { reads: 2, exchangeCalls: 1, completed: 1, durable: ['true', 'false'] };
  assert.deepEqual(await loginSequence(old), expected);
  assert.deepEqual(await loginSequence(previous), expected);
  const previousEvents = JSON.parse(previous.previousDiagnostics.snapshot()).auth.entries;
  assert(previousEvents.filter(event => event.phase === 'cookie-check-skipped').length > 1);
  assert(previousEvents.every(event => !event.phase.startsWith('guard-')));
  assert.deepEqual(await loginSequence(current), expected);
  const data = JSON.parse(current.diagnostics.snapshot());
  const guards = data.auth.entries.filter(event => event.phase.startsWith('guard-'));
  assert.deepEqual(guards.map(({ phase, counts }) => [phase, counts]), [
    ['guard-non-exact', [15, 17, 2]], ['guard-non-exact', [15, 17, 3]],
    ['guard-non-exact', [15, 17, 1]], ['guard-non-exact', [15, 17, 0]],
    ['guard-matched', [15, 25, 3]], ['guard-verifying', [7, 5, 6]],
    ['guard-completed', [3, 3, 6]], ['guard-completed', [3, 27, 3]],
  ]);
  assert(current.activations.length >= 2);
  assert.deepEqual(current.activations[0], ['runtime', data.session]);
  const token = current.activations[1][1];
  assert.equal(current.activations[1][0], 'login');
  assert(token.startsWith(data.session + '-'));
  assert(token.length <= 24 && /^\d+$/.test(token.slice(17)) && Number(token.slice(17)) <= 1_000_000);
  assert.equal(current.webview().props.nativeConfig.props.testID, 'kinesync-login-' + token);
  assert.equal(JSON.stringify(data).includes(secret), false);
});

async function loadLogin(h) {
  h.render();
  await flush();
  return h.webview().props;
}

function finishLoad(props, url) {
  props.onLoad({ nativeEvent: { url } });
}

const playerUrl = 'https://open.spotify.com/';

function assertSignedOut(h) {
  assert.equal(h.store.useSpotifySessionStore.getState().signedIn, false);
  assert.equal(h.storage.get(durableMarker), 'true');
  assert.equal(h.completed(), 0);
}

test('Loom iOS player load enters the fixed cookie exchange and commits once', async () => {
  const baseline = process.env.KINESYNC_AUTH_GUARD_BASELINE;
  const compiled = baseline ? transpileBaseline('components/spotify-login-webview.tsx', baseline) : undefined;
  const settings = { compiled, renderer: 'loom' };
  const exact = authHarness(false, settings);
  exact.loadComplete(await loadLogin(exact));
  await flush();
  assert.equal(exact.completed(), 1, 'exact endpoint is the positive control');
  for (const [active, url] of [[true, playerUrl], [false, 'https://open.spotify.com:443/api/server-time?fixture=1#ready']]) {
    const h = authHarness(active, settings);
    const props = await loadLogin(h);
    const exchange = deferred();
    const cookie = 'fixture-session-cookie';
    h.control.cookie = async () => cookie;
    h.control.exchange = () => exchange.promise;
    finishLoad(props, 'https://accounts.spotify.com/login');
    await flush();
    assert.deepEqual(h.cookieReads, []);
    finishLoad(props, url);
    finishLoad(props, url);
    await flush();
    assert.deepEqual(h.cookieReads, [[]], 'the finished player URL must start one argument-free cookie read');
    assert.equal(h.tokenRequests.length, 1);
    const [{ url: requestUrl, options }] = h.tokenRequests;
    const tokenUrl = new URL(requestUrl);
    assert.equal(tokenUrl.origin + tokenUrl.pathname, 'https://open.spotify.com/api/token');
    assert.equal(options.redirect, 'error');
    assert.equal(options.credentials, 'omit');
    assert.equal(options.headers.Cookie, `sp_dc=${cookie}`);
    assertSignedOut(h);
    if (active) {
      const entries = JSON.parse(h.diagnostics.snapshot()).auth.entries;
      const matched = entries.findIndex(event => event.phase === 'guard-matched');
      assert.deepEqual(entries[matched].counts, [15, 17, 3]);
      const phases = entries.slice(matched + 1).map(event => event.phase);
      assert(phases.indexOf('cookie-check-matched') >= 0);
      assert(phases.indexOf('cookie-start') > phases.indexOf('cookie-check-matched'));
    }
    exchange.resolve(false);
    await flush();
    assert.equal(h.store.useSpotifySessionStore.getState().signedIn, true);
    assert.deepEqual(h.writes.filter(([key]) => key === durableMarker).map(([, value]) => value), ['true', 'false']);
    assert([...h.credentials.values()].some(value => value.includes(secret)));
    finishLoad(props, url);
    await flush();
    assert.deepEqual(h.cookieReads, [[]]);
    assert.equal(h.completed(), 1);
  }
});

test('Loom iOS player guard rejects untrusted finish URLs without falling back to navigation state', async () => {
  const h = authHarness(false, { renderer: 'loom' });
  const props = await loadLogin(h);
  assert(props.onShouldStartLoadWithRequest({ url: playerUrl, isTopFrame: true }));
  props.onNavigationStateChange({ url: playerUrl });
  for (const url of [
    'https://accounts.spotify.com/login', 'https://challenge.spotify.com/verify', 'http://open.spotify.com/',
    'https://open.spotify.com.evil.invalid/', 'https://sub.open.spotify.com/',
    'https://open.spotify.com@evil.invalid/', 'https://user:pass@open.spotify.com/',
    'https://@open.spotify.com/', 'https://open.spotify.com:444/', 'https://open.spotify.com\\@evil.invalid/',
    'https://open.spotify.com/a\\b', 'https://open.spotify.com/a b', 'https://open.spotify.com/a\nb',
    'https://open.spotify.com/\n', 'https://open.spotify.com/a\x7fb', 'https://open.spotify.com/a\x85b',
    'spotify:open.spotify.com', '//open.spotify.com/', 'https:///open.spotify.com',
    'https://open%2espotify.com/', 'https://open.spotify.com./', 'malformed', undefined, '', 10,
  ]) {
    finishLoad(props, url);
    await flush();
    assert.deepEqual(h.cookieReads, [], String(url));
  }
  assert.deepEqual(h.tokenRequests, []);
  assertSignedOut(h);
});

test('player loads cannot sign in with an empty cookie or anonymous bearer', async () => {
  for (const emptyCookie of [true, false]) {
    const h = authHarness(false, { renderer: 'loom' });
    if (emptyCookie) h.control.cookie = async () => null;
    h.control.exchange = async () => true;
    finishLoad(await loadLogin(h), playerUrl);
    await flush();
    assert.deepEqual(h.cookieReads, [[]]);
    assert.equal(h.tokenRequests.length, emptyCookie ? 0 : 1);
    assertSignedOut(h);
  }
});

test('Loom iOS player eligibility retires with retry and unmount', async () => {
  for (const retry of [true, false]) {
    const h = authHarness(false, { renderer: 'loom' });
    const old = await loadLogin(h);
    const exchange = deferred();
    h.control.exchange = () => exchange.promise;
    finishLoad(old, playerUrl);
    await flush();
    assert.equal(h.tokenRequests.length, 1);
    if (retry) {
      h.render().find(node => node.type === 'Retry').props.onPress();
      await loadLogin(h);
    } else {
      assert.equal(h.store.cancelSpotifyLogin(), true);
      h.unmount();
    }
    assert(h.tokenRequests[0].options.signal.aborted);
    exchange.resolve(false);
    await flush();
    finishLoad(old, playerUrl);
    await flush();
    assert.deepEqual(h.cookieReads, [[]], 'retired callback cannot start another cookie read');
    assert.equal(h.tokenRequests.length, 1);
    assertSignedOut(h);
    if (retry) {
      finishLoad(h.webview().props, playerUrl);
      await flush();
      assert.equal(h.store.useSpotifySessionStore.getState().signedIn, true);
      assert.equal(h.completed(), 1);
    }
  }
});

test('a callback retired during the commit lock cannot probe after commit fails', async () => {
  const h = authHarness(false, { renderer: 'loom' });
  const props = await loadLogin(h);
  const markerWrite = deferred();
  h.control.writeStorage = (key, value) => key === durableMarker && value === 'false' ? markerWrite.promise : undefined;
  finishLoad(props, playerUrl);
  await flush();
  assert(h.store.useSpotifySessionStore.getState().loginCommitting);
  h.unmount();
  assert.equal(h.tokenRequests[0].options.signal.aborted, false);
  markerWrite.reject(Error('fixture marker write rejected'));
  await flush();
  assert.equal(h.store.useSpotifySessionStore.getState().loginCommitting, false);
  finishLoad(props, playerUrl);
  await flush();
  assert.deepEqual(h.cookieReads, [[]]);
  assertSignedOut(h);
});

test('Fabric iOS and Android retain exact native auth and web retains message auth', async () => {
  for (const settings of [{ platform: 'ios' }, { platform: 'ios', renderer: 'fabric' }, { platform: 'android', renderer: 'loom' }]) {
    const h = authHarness(false, settings);
    const props = await loadLogin(h);
    finishLoad(props, playerUrl);
    await flush();
    assert.deepEqual(h.cookieReads, []);
    assertSignedOut(h);
    h.loadComplete(props);
    await flush();
    assert.equal(h.completed(), 1);
  }
  const web = authHarness(false, { platform: 'web', renderer: 'loom' });
  const props = await loadLogin(web);
  finishLoad(props, playerUrl);
  web.loadComplete(props);
  await flush();
  assertSignedOut(web);
  props.onMessage({ nativeEvent: { url: playerUrl, data: '{"type":"signedIn","signedIn":true}' } });
  await flush();
  assert.equal(web.store.useSpotifySessionStore.getState().signedIn, true);
  assert.equal(web.completed(), 1);
  assert.deepEqual(web.cookieReads, []);
  assert.deepEqual(web.tokenRequests, []);
});

test('Web browser still skips the native exchange and sends no diagnostic native props', async () => {
  const h = authHarness(true, { platform: 'web' });
  h.render();
  await flush();
  const { props } = h.webview();
  let reads = 0;
  props.onLoad({ get nativeEvent() { reads++; throw Error(secret); } });
  assert.equal(reads, 0);
  assert.equal(props.nativeConfig, undefined);
  assert.deepEqual(h.activations.filter(([phase]) => phase !== 'runtime'), []);
});

test('document probe results from a retired login attempt never attach to a replacement', async () => {
  const h = authHarness();
  const stale = deferred();
  h.control.document = () => stale.promise;
  h.render();
  await flush();
  const old = h.webview().props;
  old.onLoad({ nativeEvent: { url: 'https://accounts.spotify.com/login' } });
  h.render().find(n => n.type === 'Retry').props.onPress();
  h.render();
  await flush();
  h.control.document = async () => [2, 1, 0, 0];
  const replacement = h.webview().props;
  replacement.onLoad({ nativeEvent: { url: 'https://accounts.spotify.com/login' } });
  stale.resolve([1, 3, 1, 1]);
  await flush();
  const snapshot = JSON.parse(h.diagnostics.snapshot());
  const observed = snapshot.auth.entries.filter(event => event.phase === 'web-document');
  assert.deepEqual(observed.map(event => event.counts), [[1, 2, 1, 0, 0]]);
  assert.notEqual(old.nativeConfig.props.testID, replacement.nativeConfig.props.testID);
  assert.deepEqual(h.activations.map(([phase]) => phase), ['runtime', 'login', 'retire', 'retire', 'login']);
});

function loadDiagnostics(globalThis = {}, values = env) {
  const activations = [];
  const load = createLoader({
    'expo-modules-core': { requireOptionalNativeModule: () => ({
      diagnosticActivateRuntime: async id => activations.push(id),
    }) },
  }, { globalThis, process: { env: values } });
  return { load, activations, diagnostics: load('lib/device-diagnostics.ts').exports };
}

test('duplicate module evaluations share early witnesses, one native activation and capture ownership', async () => {
  const global = {};
  const first = loadDiagnostics(global);
  const second = loadDiagnostics(global);
  const isolated = loadDiagnostics();
  const early = first.diagnostics.diagnosticWitness('preview');
  early.entered = true;
  assert.equal(first.diagnostics.getDeviceDiagnostics(), undefined);
  second.diagnostics.initializeDeviceDiagnostics();
  first.diagnostics.initializeDeviceDiagnostics();
  isolated.diagnostics.initializeDeviceDiagnostics();
  const recorder = first.diagnostics.getDeviceDiagnostics();
  assert.equal(recorder, second.diagnostics.getDeviceDiagnostics());
  assert.deepEqual(first.activations, []);
  assert.equal(second.activations.length, 1);
  recorder.beginPreview().record('preview-committed');
  const root = recorder.freeze('root');
  assert(root.boot.preview.evaluated && root.boot.preview.entered);
  assert.equal(root.claims, 2);
  assert.equal(root.preview.entries[0].owner, root.session);
  const isolatedCapture = isolated.diagnostics.getDeviceDiagnostics().freeze('root');
  assert.notEqual(isolatedCapture.session, root.session);
  const mixed = loadDiagnostics(global, { ...env, EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA: 'b'.repeat(40) });
  mixed.diagnostics.initializeDeviceDiagnostics();
  const conflict = mixed.diagnostics.diagnosticsForExport().freeze('settings');
  assert.equal(conflict.ownership, 'conflict');
  assert.equal(conflict.build, 'b'.repeat(40));
  assert.equal(conflict.preview.entries.length, 0);
  assert.equal(conflict.boot, null);
  assert.equal(first.diagnostics.diagnosticsForExport().freeze('root').ownership, 'conflict');
});

test('actual export freezes JS history, bounds malformed native responses and holds busy until late completion', async t => {
  const { diagnostics } = loadDiagnostics();
  diagnostics.initializeDeviceDiagnostics();
  const recorder = diagnostics.getDeviceDiagnostics();
  const trace = recorder.beginPreview();
  recorder.setStep(trace, 1);
  for (let i = 0; i < 256; i++) recorder.beginAuth().fork().record('guard-non-exact', 15, 17, 2);
  for (let i = 0; i < 128; i++) recorder.beginPreview().fork().record('packet-present', 1000, 1000, 1000);
  for (let i = 0; i < 128; i++) recorder.beginPlayer().fork().record('gates', 1, 0, 0, 1, 1, 0, 0, 0);
  const native = deferred();
  const captures = [];
  const boundary = {
    available: async () => true, write: bytes => captures.push(bytes), share: async () => {}, cleanup: () => {},
    probe: () => native.promise,
  };
  const first = diagnostics.exportDeviceDiagnostics(recorder, 'root', undefined, boundary, 1);
  recorder.setStep(trace, 2);
  assert.equal(await first, 'finished');
  assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'scanner', 2, boundary), 'busy');
  const root = JSON.parse(captures[0]);
  assert.equal(root.step, 1);
  assert.equal(root.origin, 'root');
  assert.equal(root.native.state, 'deadline');
  assert.equal(root.auth.entries.length, 128);
  assert.equal(root.preview.entries.length, 64);
  assert(root.auth.dropped && root.preview.dropped && root.player.dropped);
  assert.equal(root.player.entries.length, 64);
  assert(Buffer.byteLength(captures[0]) <= 96 * 1024);
  native.resolve({ url: secret });
  await flush();
  assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'scanner', 2, boundary), 'finished');
  assert.equal(JSON.parse(captures[1]).native.state, 'invalid');
  assert.equal(captures[1].includes(secret), false);
  assert.equal(JSON.parse(captures[1]).origin, 'scanner');
  const tuple = Array(42).fill(0);
  tuple[0] = 2;
  tuple[1] = 1;
  tuple[6] = 1;
  boundary.probe = async () => tuple;
  assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'spotify-modal', undefined, boundary), 'finished');
  const observed = JSON.parse(captures[2]);
  assert.equal(observed.native.values.webAssociation, 'unique-foreground-fallback');
  assert.equal(observed.native.owner, observed.session);
  assert.equal(observed.step, null);
  assert.equal(observed.native.values.rustAssociation, 'unavailable');
  assert.equal(observed.native.values.rustSubmission, 'not-observed');
  for (const [code, association] of [[1, 'preview'], [2, 'main-portrait'], [3, 'main-landscape'], [4, 'ambiguous']]) {
    tuple[33] = code;
    tuple[18] = code === 4 ? 0 : 7;
    assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'root', undefined, boundary), 'finished');
    assert.equal(JSON.parse(captures.at(-1)).native.values.rustAssociation, association);
  }
  tuple[41] = 2; // Truncation is a boolean, not arbitrary native data.
  assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'root', undefined, boundary), 'finished');
  assert.equal(JSON.parse(captures.at(-1)).native.state, 'invalid');
  const size = Buffer.byteLength(captures[2]);
  assert(size <= 96 * 1024);
  t.diagnostic(`Full rings and native fields serialized to ${size} UTF-8 bytes`);
});

function lifecycleHarness({ enabled = true, renderEffects = true } = {}) {
  const hosts = {
    root: createComponentHost({ effects: renderEffects }), provider: createComponentHost({ effects: renderEffects }),
    onboarding: createComponentHost({ effects: renderEffects }), preview: createComponentHost({ effects: renderEffects }),
    button: createComponentHost({ effects: renderEffects }),
  };
  let active = hosts.root;
  const react = new Proxy({}, { get: (_, key) => active.react[key] });
  const gate = deferred();
  const writes = [];
  const fade = { duration: () => fade, reduceMotion: () => fade, delay: () => fade, springify: () => fade, damping: () => fade, stiffness: () => fade };
  const assembleStore = state => Object.assign(select => select(state), { getState: () => state, setState() {} });
  const load = createLoader({
    react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      ...native, Modal: 'Modal', StyleSheet: { ...native.StyleSheet, absoluteFill: {} },
      useWindowDimensions: () => ({ width: 390, height: 844 }), Alert: { alert() {} },
      AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
      BackHandler: { addEventListener: () => ({ remove() {} }) },
    },
    'react-native-gesture-handler': { GestureHandlerRootView: 'GestureRoot', ScrollView: 'GestureScroll' },
    'react-native-reanimated': {
      View: 'AnimatedView', createAnimatedComponent: () => 'AnimatedScroll',
      FadeInUp: fade, FadeInDown: fade, ReduceMotion: { System: 'system' }, Extrapolation: { CLAMP: 'clamp' },
      useReducedMotion: () => true, useAnimatedScrollHandler: handlers => handlers.onScroll,
      useAnimatedStyle: () => ({}), useSharedValue: initial => react.useRef({ value: initial }).current,
    },
    'react-native-safe-area-context': { SafeAreaProvider: 'SafeArea', useSafeAreaInsets: () => ({ top: 40, right: 8, bottom: 12, left: 0 }) },
    'expo-router/react-navigation': { DarkTheme: { colors: {} }, ThemeProvider: 'ThemeProvider' },
    'expo-router': { Stack: Object.assign(() => {}, { Screen: 'Screen' }), router: {}, usePathname: () => '/' },
    'expo-status-bar': { StatusBar: 'StatusBar' },
    '@react-native-vector-icons/ionicons': 'Ionicons',
    'expo-blur': { BlurView: 'BlurView' }, 'expo-image': { Image: 'Image' },
    'expo-linear-gradient': { LinearGradient: 'LinearGradient' },
    'expo-constants': { default: {} },
    'expo-camera': { CameraView: 'Camera', useCameraPermissions: () => [{ granted: true }, async () => {}] },
    '@react-native-async-storage/async-storage': { getItem: () => gate.promise },
    'expo-file-system': {
      Paths: { cache: 'cache' }, File: class {
        create() { this.exists = true; }
        write(data) { writes.push(data); }
        delete() { this.exists = false; }
      },
    },
    'expo-sharing': { isAvailableAsync: async () => true, shareAsync: async () => {} },
    'expo-modules-core': { requireOptionalNativeModule: () => null },
    '@/assets/images/R.png': 1,
    '@/lib/bridge-settings': { saveBridgeSettings: async () => {}, getBridgeSettings: async () => ({ playbackMode: 'mobile' }) },
    '@/lib/bridge-client': { bridgeClient: { disconnect() {} } },
    '@/lib/live-activity': { startLiveActivitySync: () => {} },
    '@/lib/mobile-lyrics-settings': { saveMobileLyricsSettings: async () => {} },
    '@/store/player-tour-store': { usePlayerTourStore: assembleStore({}) },
    '@/store/playback-store': {
      usePlaybackStore: assembleStore({ lyricsStyle: 'amll', serverUrl: '', connectionStatus: 'disconnected' }),
      initPlaybackStoreDefaults: async () => {}, startPlaybackClock() {}, stopPlaybackClock() {},
    },
    '@/store/spotify-session-store': { cancelSpotifyLogin: () => true, useSpotifySessionStore: assembleStore({}) },
    '@/components/ui/launch-transition': { LaunchTransition: 'LaunchTransition' },
    '@/components/ui/motion-pressable': { MotionPressable: 'MotionPressable' },
    '@/components/spotify-login-modal': { SpotifyLoginModal: 'SpotifyLoginModal' },
    '@/components/lyrics/spotify-browser-fallback': {},
    '@/components/lyrics/rust/rust-lyrics-view': { RustLyricsView: 'RustLyricsView' },
    './gradient-word': { GradientWord: 'GradientWord' },
    './setup-motion': { SetupBackground: 'SetupBackground', LyricReveal: 'LyricReveal' },
  }, { process: { env: enabled ? env : {} }, globalThis: {}, URL, setTimeout: () => 1, clearTimeout() {} });
  const Root = load('app/_layout.tsx').exports.default;
  const { BridgeProvider } = load('providers/bridge-provider.tsx').exports;
  const { Onboarding } = load('components/onboarding/onboarding-screen.tsx').exports;
  const { RendererPreview } = load('components/onboarding/renderer-preview.tsx').exports;
  const render = (name, component, props) => {
    active = hosts[name];
    return active.render(component, props);
  };
  return {
    root: () => render('root', Root, {}),
    provider: () => render('provider', BridgeProvider, { children: 'test stack' }),
    onboarding: props => render('onboarding', Onboarding, props),
    preview: props => render('preview', RendererPreview, props),
    clickRoot: tree => {
      const child = nodes(tree).find(node => typeof node.type === 'function' && node.type.name === 'RootDiagnostics');
      if (!child) return;
      const overlay = render('button', child.type, child.props);
      assert.equal(overlay.props.pointerEvents, 'box-none');
      assert.equal(overlay.props.style.top, 92);
      const button = render('button', overlay.props.children.type, overlay.props.children.props);
      assert(button.props.style[0].minHeight >= 44 && button.props.style[0].minWidth >= 44);
      button.props.onPress();
      return true;
    },
    snapshot: () => JSON.parse(load('lib/device-diagnostics.ts').exports.getDeviceDiagnostics().snapshot()),
    hosts, gate, writes,
  };
}

test('root exports before provider setup resolves, then actual provider and preview callers report lifecycle', async () => {
  const h = lifecycleHarness();
  const root = h.root();
  const provider = h.provider();
  assert.equal(provider.props.ready, false);
  assert.equal(nodes(provider).some(node => node.type.name === 'OnboardingScreen'), false);
  assert(h.clickRoot(root));
  await flush();
  const early = JSON.parse(h.writes[0]);
  assert.equal(early.origin, 'root');
  assert.equal(early.step, null);
  assert(early.boot.root.entered && early.boot.provider.entered);
  assert(early.boot.onboarding.evaluated && !early.boot.onboarding.entered);
  assert(early.preview.entries.some(event => event.phase === 'setup-pending'));
  h.gate.resolve('false');
  await flush();
  const setup = h.provider();
  assert.equal(setup.props.ready, true);
  const route = nodes(setup).find(node => node.type.name === 'OnboardingScreen');
  const welcome = h.onboarding(route.props);
  const advance = nodes(welcome).find(node => node.props.onMomentumScrollEnd);
  advance.props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: 390 } } });
  const page = h.onboarding(route.props);
  assert(nodes(page).some(node => node.props.origin === 'onboarding-footer' && node.props.step === 1));
  assert(nodes(page).some(node => node.type === 'SpotifyLoginModal' && node.props.diagnosticStep === 1));
  const previewProps = nodes(page).find(node => node.type.name === 'RendererPreview').props;
  assert.equal(previewProps.active, true);
  // Viewport gating has its own behavioral check (check-onboarding-style-previews); no geometry exists in this harness.
  const preview = h.preview({ ...previewProps, viewport: undefined });
  const rusts = nodes(preview).filter(node => node.type === 'RustLyricsView');
  assert.equal(rusts.length, 2, 'both styles are live');
  assert.equal(rusts[0].props.demoLyrics.length, 5);
  assert.equal(rusts.filter(node => node.props.diagnosticPreview).length, 1, 'diagnostics only on the selected card');
  const during = h.snapshot();
  assert.equal(during.step, 1);
  assert(during.boot.onboarding.entered && during.boot.preview.entered);
  for (const expected of ['setup-show', 'onboarding-committed', 'preview-branch', 'preview-committed', 'fixture-lines', 'preview-initialized', 'rust-selected']) {
    assert(during.preview.entries.some(event => event.phase === expected), expected);
  }
  h.hosts.preview.unmount();
  h.hosts.onboarding.unmount();
  h.hosts.provider.unmount();
  const after = h.snapshot();
  assert.equal(after.step, null);
  for (const expected of ['preview-ended', 'onboarding-unmounted', 'provider-unmounted']) {
    assert(after.preview.entries.some(event => event.phase === expected), expected);
  }
});

test('entry-only witnesses distinguish an attempted render and disabled root exposes no overlay', () => {
  const tentative = lifecycleHarness({ renderEffects: false });
  tentative.root();
  tentative.provider();
  const entry = tentative.snapshot();
  assert(entry.boot.root.entered && entry.boot.provider.entered);
  assert.equal(entry.preview.entries.length, 0);
  const stock = lifecycleHarness({ enabled: false });
  assert.equal(stock.clickRoot(stock.root()), undefined);
});

const loomCompiler = process.env.KINESYNC_DIAGNOSTICS_LOOM_BABEL ?? (() => {
  try { return require.resolve('react-native-loom/babel'); } catch { return undefined; }
})();

test('pinned Loom compiler preserves opted-in recorder behavior and removes disabled probe effects', { skip: !loomCompiler }, async () => {
  const babel = require('@babel/core');
  const sources = [
    'app/_layout.tsx', 'providers/bridge-provider.tsx', 'app/(tabs)/explore.tsx',
    'components/spotify-login-webview.tsx', 'components/spotify-login-modal.tsx',
    'components/ui/device-diagnostics-button.tsx', 'components/onboarding/onboarding-screen.tsx',
    'components/onboarding/renderer-preview.tsx', 'components/lyrics/rust/rust-lyrics-view.tsx',
    'lib/device-diagnostics-bootstrap.ts', 'lib/device-diagnostics.ts',
  ];
  function compile(file, loomOptions = {}) {
    return babel.transformFileSync(path.join(app, file), {
      cwd: app, configFile: false, babelrc: false, envName: 'production',
      caller: { name: 'metro', platform: 'ios', isDev: false, isServer: false },
      presets: [require.resolve('babel-preset-expo')], plugins: [[loomCompiler, loomOptions]],
    }).code;
  }
  const previousEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  let bootstrapCode, ledgerCode, callbackCode, stockCallbackCode;
  try {
    Object.assign(process.env, env);
    const transformed = sources.map(file => [file, compile(file)]);
    bootstrapCode = transformed.find(([file]) => file.endsWith('bootstrap.ts'))[1];
    ledgerCode = transformed.find(([file]) => file.endsWith('device-diagnostics.ts'))[1];
    // Execute the compiler's plain-host output with the external React Native harness.
    // The default folding compilation above is separate and is not a native Loom test.
    callbackCode = compile('components/spotify-login-webview.tsx', { fold: false, listBind: false });
    for (const key of Object.keys(env)) delete process.env[key];
    stockCallbackCode = compile('components/spotify-login-webview.tsx', { fold: false, listBind: false });
  } finally {
    for (const [key, value] of Object.entries(previousEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
  const globals = { process: { env: {} }, globalThis: {}, URL, setTimeout, clearTimeout };
  const boot = evaluateComponent(bootstrapCode, {}, null, globals);
  const ledger = evaluateComponent(ledgerCode, { './device-diagnostics-bootstrap': boot }, null, globals);
  const witness = ledger.diagnosticWitness('provider');
  witness.entered = true;
  ledger.initializeDeviceDiagnostics();
  const recorder = ledger.getDeviceDiagnostics();
  ledger.recordCookieGuard(recorder.beginAuth(), { nativeEvent: { url: 'https://accounts.spotify.com/?' + secret } },
    'https://open.spotify.com/api/server-time', 3, true, false, false, 'https://accounts.spotify.com/?' + secret);
  const frozen = recorder.freeze('root');
  assert.equal(frozen.build, build);
  assert.equal(frozen.boot.provider.entered, true);
  assert.equal(frozen.auth.entries[0].phase, 'guard-non-exact');
  assert.equal(JSON.stringify(frozen).includes(secret), false);
  const enabled = authHarness(true, { compiled: callbackCode });
  const stock = authHarness(false, { compiled: stockCallbackCode });
  const expected = { reads: 2, exchangeCalls: 1, completed: 1, durable: ['true', 'false'] };
  assert.deepEqual(await loginSequence(enabled), expected);
  assert.deepEqual(await loginSequence(stock), expected);
  assert.equal(enabled.activations[1][0], 'login');
  assert.equal(stock.webview().props.nativeConfig, undefined);
  assert.deepEqual(stock.activations, []);
});

test('main-player schema rejects free text and invalid counts without contaminating preview', () => {
  const load = createLoader({}, { process: { env }, globalThis: {} });
  const diagnostics = load('lib/device-diagnostics.ts').exports;
  diagnostics.initializeDeviceDiagnostics();
  const recorder = diagnostics.getDeviceDiagnostics();
  const trace = recorder.beginPlayer();
  trace.record(secret);
  trace.record('branch', 0, 0, 1, 1, 0, 1, 0);
  trace.record('gates', 1, 0, 0, 1, 1, 0, 0, Infinity);
  const snapshot = JSON.parse(recorder.snapshot());
  assert.equal(snapshot.player.rejected, 2);
  assert.equal(snapshot.player.entries.length, 1);
  assert.equal(snapshot.preview.entries.length, 0);
  assert.equal(JSON.stringify(snapshot).includes(secret), false);
  assert.equal(diagnostics.diagnosticDimension(Infinity), 0);
  assert.equal(diagnostics.diagnosticDimension(9000), 128);
});

test('actual export preserves bounded native mount order and rejects malformed hierarchy extensions', async t => {
  const { diagnostics } = loadDiagnostics();
  diagnostics.initializeDeviceDiagnostics();
  const recorder = diagnostics.getDeviceDiagnostics();
  for (let i = 0; i < 256; i++) recorder.beginAuth().fork().record('guard-non-exact', 15, 17, 2);
  for (let i = 0; i < 128; i++) recorder.beginPreview().fork().record('packet-present', 1000, 1000, 1000);
  for (let i = 0; i < 128; i++) recorder.beginPlayer().fork().record('gates', 1, 1, 1, 1, 1, 1, 1, 1);
  const base = Array(42).fill(0);
  base[18] = 7; base[33] = 2; base[34] = 1;
  const event = Array(20).fill(1000000);
  event[2] = 20; event[5] = 3; event[9] = 1; event[12] = 15;
  const hierarchy = Array(10).fill(1000000);
  hierarchy[2] = 2; hierarchy[7] = 1; hierarchy[9] = 15;
  const extension = [1, 1000000, 1, 96, 128, 4, 7, 2, 8, 3, 9, 1, 10, 2,
    ...Array.from({ length: 96 }, (_, i) => { const row = [...event]; row[0] = i + 1; return row; }).flat(),
    ...Array.from({ length: 128 }, () => hierarchy).flat()];
  const captures = [];
  let response = [...base, ...extension];
  const boundary = {
    available: async () => true, write: bytes => captures.push(bytes), share: async () => {}, cleanup: () => {},
    probe: async () => response,
  };
  assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'root', undefined, boundary), 'finished');
  const result = JSON.parse(captures.at(-1));
  assert.equal(result.native.values.rustAssociation, 'main-portrait');
  assert.equal(result.native.mountTrace.events.length, 96);
  assert.equal(result.native.mountTrace.hierarchy.length, 128);
  assert.deepEqual(result.native.mountTrace.events.map(row => row[0]), Array.from({ length: 96 }, (_, i) => i + 1));
  assert.deepEqual(result.native.mountTrace.roots, [[7, 2], [8, 3], [9, 1], [10, 2]]);
  assert.equal(result.native.mountTrace.overwritten, 1000000);
  assert.equal(result.native.mountTrace.truncated, 1);
  assert.equal(result.player.entries.length, 64);
  assert.equal(result.player.dropped, 64);
  assert(Buffer.byteLength(captures.at(-1)) <= 96 * 1024);
  t.diagnostic('Full JS rings plus maximum native mount trace bytes ' + Buffer.byteLength(captures.at(-1)));
  for (const mutate of [
    value => value.push(secret),
    value => { value[42] = 2; },
    value => { value[44] = 2; },
    value => { value[45] = 97; },
    value => { value[46] = 129; },
    value => { value[47] = 5; },
    value => { value[49] = 4; },
    value => { value[56 + 2] = 22; },
    value => { value[56 + 5] = 7; },
    value => { value[56 + 9] = 2; },
    value => { value[56 + 12] = 16; },
    value => { value[56 + 96 * 20 + 2] = 7; },
    value => { value[56 + 96 * 20 + 7] = 4; },
    value => { value[56 + 96 * 20 + 9] = 16; },
    value => { value[56] = NaN; },
    value => { value[56] = -1; },
    value => { value[56] = 1.2; },
    value => { value[56] = { token: secret }; },
    value => value.pop(),
  ]) {
    response = [...base, ...extension]; mutate(response);
    assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'root', undefined, boundary), 'finished');
    assert.equal(JSON.parse(captures.at(-1)).native.state, 'invalid');
    assert.equal(captures.at(-1).includes(secret), false);
  }
  response = base;
  assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'root', undefined, boundary), 'finished');
  assert.equal(JSON.parse(captures.at(-1)).native.state, 'observed');
  assert.equal(JSON.parse(captures.at(-1)).native.mountTrace, undefined);
});

test('coordinator trace preserves only allowlisted manager and presence bits', async () => {
  const { diagnostics } = loadDiagnostics();
  diagnostics.initializeDeviceDiagnostics();
  const recorder = diagnostics.getDeviceDiagnostics();
  recorder.beginPlayer();
  const base = Array(42).fill(0);
  base[18] = 7; base[33] = 2;
  const row = Array(20).fill(0);
  row[0] = 1; row[2] = 21; row[4] = 146; row[5] = 3;
  const captures = [];
  let response;
  const boundary = {
    available: async () => true, write: bytes => captures.push(bytes), share: async () => {}, cleanup: () => {},
    probe: async () => response,
  };
  for (const present of [0, 1]) {
    for (const masked of [0, 1]) {
      row[8] = masked; row[12] = present;
      response = [...base, 1, 0, 0, 1, 0, 0, ...row];
      assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'root', undefined, boundary), 'finished');
      assert.deepEqual(JSON.parse(captures.at(-1)).native.mountTrace.events[0], row);
    }
  }
  for (const [column, value] of [[8, 2], [12, 2], [8, secret]]) {
    row[8] = 1; row[12] = 1; row[column] = value;
    response = [...base, 1, 0, 0, 1, 0, 0, ...row];
    assert.equal(await diagnostics.exportDeviceDiagnostics(recorder, 'root', undefined, boundary), 'finished');
    assert.equal(JSON.parse(captures.at(-1)).native.state, 'invalid');
    assert(!captures.at(-1).includes(secret));
  }
});
