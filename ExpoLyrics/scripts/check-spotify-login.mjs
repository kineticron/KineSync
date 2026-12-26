// Host login and security behavior with mocked native boundaries. Parent modal wiring assertions are source contracts.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import fs from 'node:fs';
import vm from 'node:vm';
import { build } from 'esbuild';
import ts from 'typescript';

const bundled = await build({ entryPoints: ['lib/spotify-browser.ts'], bundle: true, format: 'esm', platform: 'node', write: false });
const { isAllowedSpotifyWebViewNavigation: allowed, isAllowedSpotifyLoginNavigation: loginAllowed, isTrustedSpotifyWebViewMessageUrl: trusted, spotifyAuthProbeScript } =
  await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
assert(allowed('about:blank', false), 'An empty challenge child frame must initialize');
assert(!allowed('about:blank', true), 'Blank documents must not replace the login page');
assert(!trusted('about:blank'), 'An empty challenge frame must not send auth messages');
assert(allowed('https://www.google.com/recaptcha/api2/anchor', false));
assert(!allowed('https://www.google.com/recaptcha/api2/anchor', true));
assert(!allowed('javascript:alert(1)', false));
assert(!allowed('data:text/html,login', false));
assert(!allowed('https://accounts.spotify.com.evil.test/login', true));
assert(!allowed('spotify:login', false));
assert(allowed('https://accounts.spotify.com/en/login/password', true));
assert(allowed('https://open.spotify.com/', true), 'The player must load before confirming sign-in');
assert(loginAllowed('https://challenge.spotify.com/c/www/verify', true), 'A Spotify challenge redirect must continue after email entry');
assert(!trusted('https://challenge.spotify.com/c/www/verify'), 'Challenge pages cannot report auth tokens');
assert(!loginAllowed('https://challenge.spotify.com.evil.test/c/www/verify', true));
assert(!loginAllowed('http://challenge.spotify.com/c/www/verify', true));
assert(!loginAllowed('https://user:password@challenge.spotify.com/c/www/verify', true));

let requests = 0;
vm.runInNewContext(spotifyAuthProbeScript, {
  window: { location: { origin: 'https://accounts.spotify.com' } },
  fetch: () => { requests++; },
});
assert.equal(requests, 0, 'Login pages must not receive web-player token polling');
const posted = [];
vm.runInNewContext(spotifyAuthProbeScript, {
  window: {
    location: { origin: 'https://open.spotify.com' },
    ReactNativeWebView: { postMessage: value => posted.push(JSON.parse(value)) },
    setInterval() {},
  },
  document: { querySelector: () => null },
  fetch: async () => {
    requests++;
    return { ok: true, json: async () => ({ isAnonymous: false, accessToken: 'test-token', accessTokenExpirationTimestampMs: 123 }) };
  },
});
await new Promise(resolve => setTimeout(resolve, 0));
assert.equal(requests, 1);
assert(posted.some(event => event.type === 'signedIn' && event.signedIn));

const changes = [];
let index = 0;
const jsx = (type, props, key) => ({ type, props, key });
const jsxRuntime = { jsx, jsxs: jsx };
const loadComponent = (file, modules) => {
  const source = fs.readFileSync(file, 'utf8');
  const context = {
    exports: {}, AbortController, URL, nativeFabricUIManager: modules.nativeFabricUIManager,
    require: name => { assert(name in modules, name); return modules[name]; },
  };
  vm.runInNewContext(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
  }).outputText, context);
  return context.exports;
};
const modules = {
  react: { useEffect() {}, useRef: current => ({ current }), useState: initial => { const id = index++; return [initial, value => changes.push({ id, value })]; } },
  'react/jsx-runtime': jsxRuntime,
  'react-native': { Platform: { OS: 'ios' }, View: 'View', Text: 'Text', Pressable: 'Pressable', StyleSheet: { create: value => value } },
  'react-native-webview': { WebView: 'WebView' },
  '@/components/ui/native-touchable': { NativeTouchable: 'Pressable' },
  '@/lib/spotify-browser': { isAllowedSpotifyLoginNavigation: loginAllowed, isTrustedSpotifyWebViewMessageUrl: trusted, spotifyAuthProbeScript, SPOTIFY_WEBVIEW_ORIGIN_WHITELIST: ['https://*'] },
};
const cookieCheckUrl = 'https://open.spotify.com/api/server-time';
const clockReturn = cookieCheckUrl + '?flow_ctx=fixture&ubi=fixture';
const homeReturn = 'https://open.spotify.com/?flow_ctx=fixture';
const verifications = [];
const persistedBearers = [];
let preparation;
let preparationCalls = 0;
let resolveVerification;
modules['@/lib/spotify-detector/session'] = {
  SPOTIFY_COOKIE_CHECK_URL: cookieCheckUrl,
  fetchSpotifyBearer: (signal, force, interactive) => {
    verifications.push({ signal, force, interactive });
    return new Promise(resolve => { resolveVerification = resolve; });
  },
};
const loginState = { loginCommitting: false };
const loginStore = Object.assign(selector => selector(loginState), { getState: () => loginState });
modules['@/store/spotify-session-store'] = {
  useSpotifySessionStore: loginStore,
  prepareSpotifyLogin: () => {
    preparationCalls++;
    return new Promise((resolve, reject) => { preparation = { resolve, reject }; });
  },
  finishSpotifyLogin: async (revision, bearer, signal) => {
    assert.equal(revision, 42);
    if (signal.aborted) return false;
    persistedBearers.push(bearer);
    return true;
  },
};
const componentPath = 'components/spotify-login-webview.tsx';
const flatten = node => !node || typeof node !== 'object' ? [] : [node, ...[node.props?.children].flat().flatMap(flatten)];
const flush = () => new Promise(resolve => setImmediate(resolve));
let delivered = 0;
let expectedReturn;
const handler = event => {
  if (modules['react-native'].Platform.OS !== 'web') {
    assert.equal(event.nativeEvent.url, expectedReturn);
    assert.deepEqual(JSON.parse(event.nativeEvent.data), { type: 'signedIn', signedIn: true });
  }
  delivered++;
};
function mountLogin(Component) {
  const states = [], refs = [];
  let stateIndex, refIndex, lastGeneration, cleanup;
  modules.react.useState = initial => {
    const key = stateIndex++;
    if (!(key in states)) states[key] = initial;
    return [states[key], value => {
      changes.push({ id: key, value });
      states[key] = typeof value === 'function' ? value(states[key]) : value;
    }];
  };
  modules.react.useRef = value => refs[refIndex++] ??= { current: value };
  modules.react.useEffect = (effect, [generation]) => {
    if (lastGeneration === generation) return;
    lastGeneration = generation;
    cleanup?.();
    cleanup = effect();
  };
  const render = () => {
    stateIndex = 0;
    refIndex = 0;
    return flatten(Component({ onMessage: handler }));
  };
  render.unmount = () => cleanup?.();
  return render;
}
for (const [platform, returnUrl, loom] of [
  ['ios', cookieCheckUrl], ['android', homeReturn], ['android', clockReturn],
  ['ios', homeReturn, true], ['ios', clockReturn, true],
]) {
  modules.nativeFabricUIManager = loom ? { loomSettings: { jsRenderer: 'loom' } } : undefined;
  expectedReturn = returnUrl;
  modules['react-native'].Platform.OS = platform;
  index = 0;
  const { SpotifyLoginWebView } = loadComponent(componentPath, modules);
  const render = mountLogin(SpotifyLoginWebView);
  const callsBefore = preparationCalls;
  assert(!render().some(node => node.type === 'WebView'), 'no login document loads before cleanup');
  assert.equal(preparationCalls, callsBefore + 1);
  preparation.resolve(42);
  await flush();
  const nodes = render();
  const webview = nodes.find(node => node.type === 'WebView');
  assert.equal(webview.props.userAgent, undefined, 'Accounts uses its native identity for challenges');
  assert.equal(webview.props.sharedCookiesEnabled, true);
  assert.equal(webview.props.injectedJavaScript, undefined);
  assert.equal(new URL(webview.props.source.uri).searchParams.get('continue'), cookieCheckUrl);
  const before = delivered;
  const requestsBefore = verifications.length;
  const challenge = 'https://challenge.spotify.com/c/www/verify';
  assert(webview.props.onShouldStartLoadWithRequest({ url: challenge, isTopFrame: true }));
  webview.props.onMessage({ nativeEvent: { url: cookieCheckUrl, data: '{"type":"signedIn","signedIn":true}' } });
  for (const url of [challenge, 'https://open.spotify.com.evil.invalid/api/server-time',
    'https://open.spotify.com@evil.invalid/api/server-time', 'https://open.spotify.com/api/server-time?other=1']) {
    webview.props.onLoad({ nativeEvent: { url } });
  }
  assert.equal(verifications.length, requestsBefore);
  const load = () => webview.props.onLoad({ nativeEvent: { url: cookieCheckUrl } });
  load();
  load();
  assert.equal(verifications.length, requestsBefore + 1);
  assert.equal(delivered, before, 'redirect and cookie presence cannot complete sign-in');
  resolveVerification(null);
  await flush();
  assert.equal(delivered, before, 'anonymous bearer cannot complete sign-in');
  assert(changes.some(change => change.id === 1 && change.value === true));

  const retry = nodes.find(node => node.type === 'Pressable');
  assert(retry, 'Retry is available during an unreported stall');
  load();
  retry.props.onPress();
  assert.equal(verifications.at(-1).signal.aborted, true);
  resolveVerification({ token: 'discarded-fixture', expiresAt: 123 });
  await flush();
  assert.equal(delivered, before, 'retry retires the old bearer response');
  assert(changes.some(change => change.id === 0 && typeof change.value === 'function' && change.value(0) === 1));
  assert(!render().some(node => node.type === 'WebView'));
  preparation.reject(new Error('cookie deletion failed'));
  await flush();
  assert(!render().some(node => node.type === 'WebView'), 'cleanup failure leaves the login gated');
  render().find(node => node.type === 'Pressable').props.onPress();
  render();
  preparation.resolve(42);
  await flush();
  const fresh = render().find(node => node.type === 'WebView').props;
  const count = verifications.length;
  for (const url of [challenge, 'https://accounts.spotify.com/', 'https://open.spotify.com.evil.test/',
    'https://user@open.spotify.com/', 'http://open.spotify.com/', 'https://open.spotify.com/track/123',
    'https://open.spotify.com.evil.test/api/server-time?flow_ctx=x&ubi=y',
    'https://user@open.spotify.com/api/server-time?flow_ctx=x&ubi=y',
    'https://open.spotify.com/api/server-time/extra?flow_ctx=x&ubi=y']) {
    fresh.onLoadStart?.({ nativeEvent: { url } });
    fresh.onLoad({ nativeEvent: { url } });
  }
  assert.equal(verifications.length, count);
  if (platform === 'android') {
    assert(fresh.onShouldStartLoadWithRequest({ url: returnUrl, isTopFrame: true }));
    assert.equal(verifications.length, count, 'a navigation request alone is insufficient');
    fresh.onLoadStart?.({ nativeEvent: { url: returnUrl } });
    assert.equal(verifications.length, count + 1, 'Android history update must start verification before page finish');
    fresh.onLoad({ nativeEvent: { url: returnUrl } });
  } else if (loom) {
    webview.props.onLoad({ nativeEvent: { url: returnUrl } });
    assert.equal(verifications.length, count, 'retired Loom WebView must not start a login');
    fresh.onLoad({ nativeEvent: { url: returnUrl } });
  } else {
    fresh.onLoad({ nativeEvent: { url: clockReturn } });
    fresh.onLoad({ nativeEvent: { url: homeReturn } });
    assert.equal(verifications.length, count);
    fresh.onLoad({ nativeEvent: { url: cookieCheckUrl } });
  }
  assert.equal(verifications.length, count + 1);
  assert.equal(delivered, before);
  assert.equal(verifications.at(-1).interactive, true);
  resolveVerification({ token: 'validated-fixture', expiresAt: 123 });
  await flush();
  assert.equal(delivered, before + 1);
  assert.equal(persistedBearers.at(-1).token, 'validated-fixture');
  webview.props.onContentProcessDidTerminate();
}

delete modules.nativeFabricUIManager;
modules['react-native'].Platform.OS = 'web';
index = 0;
const { SpotifyLoginWebView } = loadComponent(componentPath, modules);
const renderWeb = mountLogin(SpotifyLoginWebView);
renderWeb();
preparation.resolve(42);
await flush();
const webview = renderWeb().find(node => node.type === 'WebView');
assert.equal(webview.props.injectedJavaScript, spotifyAuthProbeScript);
const beforeWeb = delivered;
webview.props.onMessage({ nativeEvent: { url: 'https://open.spotify.com/' } });
assert.equal(delivered, beforeWeb + 1);
assert(webview.props.onShouldStartLoadWithRequest({ url: 'https://challenge.spotify.com/c/www/verify', isTopFrame: true }));
webview.props.onMessage({ nativeEvent: { url: '' } });
assert.equal(delivered, beforeWeb + 1, 'challenge messages with omitted URLs cannot supply credentials');
webview.props.onMessage({ nativeEvent: { url: 'https://example.com/' } });
assert.equal(delivered, beforeWeb + 1, 'untrusted origins cannot supply credentials');
webview.props.onNavigationStateChange({ url: 'https://open.spotify.com/' });
webview.props.onMessage({ nativeEvent: { url: '', data: '{"type":"signedIn","signedIn":true}' } });
await flush();
assert.equal(delivered, beforeWeb + 2, 'trusted browser messages can omit their URL');

const { SpotifyLoginModal } = loadComponent('components/spotify-login-modal.tsx', {
  'react/jsx-runtime': jsxRuntime,
  'react-native': { Modal: 'Modal', View: 'View', Text: 'Text', StyleSheet: { create: value => value } },
  'react-native-gesture-handler': { GestureHandlerRootView: 'GestureHandlerRootView' },
  'react-native-safe-area-context': { SafeAreaProvider: 'SafeAreaProvider', SafeAreaView: 'SafeAreaView' },
  '@react-native-vector-icons/ionicons': { default: 'Ionicons' },
  '@/components/ui/motion-pressable': { MotionPressable: 'MotionPressable' },
  './spotify-login-webview': { SpotifyLoginWebView },
  '@/store/spotify-session-store': {
    useSpotifySessionStore: loginStore,
    cancelSpotifyLogin: () => !loginState.loginCommitting,
  },
});
let closeCount = 0;
const onClose = () => { closeCount++; };
const modal = SpotifyLoginModal({ visible: true, onClose, onMessage: handler });
assert.equal(modal.type, 'Modal');
assert.equal(modal.props.visible, true);
assert.equal(SpotifyLoginModal({ visible: false, onClose, onMessage: handler }).props.visible, false);
assert.deepEqual(Array.from(modal.props.supportedOrientations), ['portrait', 'landscape-left', 'landscape-right']);
const gestureRoot = modal.props.children;
assert.equal(gestureRoot.type, 'GestureHandlerRootView');
assert.equal(gestureRoot.props.style.flex, 1);
const provider = gestureRoot.props.children;
assert.equal(provider.type, 'SafeAreaProvider');
assert.equal(provider.props.initialMetrics, undefined, 'The modal provider measures its own window');
const safeArea = provider.props.children;
assert.equal(safeArea.type, 'SafeAreaView');
assert.equal(safeArea.props.style.flex, 1);
assert.deepEqual(Array.from(safeArea.props.edges), ['top', 'right', 'bottom', 'left']);

const [header, modalWebView] = safeArea.props.children;
const closeButton = header.props.children.find(child => child.type === 'MotionPressable');
assert(closeButton, 'The close button must be inside the safe-area header');
assert.equal(closeButton.props.accessibilityRole, 'button');
assert.equal(closeButton.props.accessibilityLabel, 'Close Spotify sign in');
assert(closeButton.props.style.width >= 44 && closeButton.props.style.height >= 44);
loginState.loginCommitting = true;
const locked = SpotifyLoginModal({ visible: true, onClose, onMessage: handler });
const lockedClose = flatten(locked).find(node => node.type === 'MotionPressable');
assert.equal(lockedClose.props.disabled, true);
assert.equal(renderWeb().find(node => node.type === 'Pressable').props.disabled, true);
const beforeLockedRetry = preparationCalls;
renderWeb().find(node => node.type === 'Pressable').props.onPress();
assert.equal(preparationCalls, beforeLockedRetry);
modal.props.onRequestClose();
closeButton.props.onPress();
assert.equal(closeCount, 0, 'stale button and native close callbacks respect the live commit lock');
loginState.loginCommitting = false;
modal.props.onRequestClose();
closeButton.props.onPress();
assert.equal(closeCount, 2);
assert.equal(modalWebView.type, SpotifyLoginWebView);
assert.equal(modalWebView.props.onMessage, handler);

// Hold a native verification across programmatic teardown. Once the store
// reports a commit lock, the WebView cleanup must leave its signal alone.
modules['react-native'].Platform.OS = 'ios';
expectedReturn = cookieCheckUrl;
const lockedNative = mountLogin(loadComponent(componentPath, modules).SpotifyLoginWebView);
lockedNative();
preparation.resolve(42);
await flush();
lockedNative().find(node => node.type === 'WebView').props.onLoad({ nativeEvent: { url: cookieCheckUrl } });
const lockedVerification = verifications.at(-1);
loginState.loginCommitting = true;
lockedNative.unmount();
assert.equal(lockedVerification.signal.aborted, false);
loginState.loginCommitting = false;
resolveVerification({ token: 'committed-fixture', expiresAt: 123 });
await flush();

for (const file of ['app/(tabs)/explore.tsx', 'components/onboarding/onboarding-screen.tsx']) {
  const parent = fs.readFileSync(file, 'utf8');
  assert.match(parent, /const closeSpotifyLogin = useCallback\(\(\) => \{\s*if \(cancelSpotifyLogin\(\)\) setLoginOpen\(false\)/);
  assert.match(parent, /<SpotifyLoginModal[\s\S]*?onClose=\{closeSpotifyLogin\}/);
}
const onboardingSource = fs.readFileSync('components/onboarding/onboarding-screen.tsx', 'utf8');
assert.match(onboardingSource, /const selectPlaybackMode = useCallback[^\n]*\n\s*if \(!cancelSpotifyLogin\(\)\) return;/);

console.log('Spotify login checks passed: modal safe-area wiring, challenge frames, native browser identity, native bearer verification, browser message validation, and process recovery.');
