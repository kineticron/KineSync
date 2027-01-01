const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');
const React = require('react');
const path = require('node:path');
const compile = file => ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } }).outputText;
const healthExports = {};
vm.runInNewContext(compile('lib/spotify-detector/health.ts'), { exports: healthExports });
let health = healthExports.initialSpotifyHealth;
let playback = { playbackMode: 'mobile', connectionStatus: 'disconnected', showSpotifyStatusBar: false }, tour = { active: false, pending: false };
const actions = [];
const mocks = {
  react: { memo: fn => fn }, 'react/jsx-runtime': require('react/jsx-runtime'),
  'react-native': { View: 'View', Text: 'Text', Pressable: 'Pressable', Linking: { openURL: async url => actions.push(url) }, StyleSheet: { create: s => s } },
  'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 10 }) },
  '@/components/ui/native-touchable': { NativeTouchable: 'Pressable' },
  '@/store/playback-store': { usePlaybackStore: selector => selector(playback) },
  '@/store/player-tour-store': { usePlayerTourStore: selector => selector(tour) },
  '@/store/spotify-connection-store': { useSpotifyConnectionStore: selector => selector({ health }) },
  '@/lib/spotify-detector/health': healthExports,
  '@/lib/spotify-player-actions': { requestOpenSpotifyBrowser: () => actions.push('open'), requestReloadSpotifyBrowser: () => actions.push('retry') },
};
const exportsObject = {};
vm.runInNewContext(compile('components/lyrics/spotify-connection-strip.tsx'), { exports: exportsObject, require: name => { assert(name in mocks, name); return mocks[name]; } });
const render = exportsObject.SpotifyConnectionStrip;
const text = tree => tree == null || typeof tree === 'boolean' ? '' : typeof tree !== 'object' ? String(tree) : React.Children.toArray(tree.props?.children).map(text).join('');

// 1. Default hidden (toggle defaults to false, renders null with no leftover spacer)
assert.equal(render(), null, 'default hidden when toggle is off');

// 2. Healthy connected hidden: even when enabled, healthy connected renders null
playback.showSpotifyStatusBar = true;
health = { ...healthExports.initialSpotifyHealth, phase: 'ready', target: 'available' };
assert.equal(render(), null, 'healthy connected hidden even when enabled');

// 3. Disabled hidden: when toggle is disabled/false, unhealthy states render null
playback.showSpotifyStatusBar = false;
for (const phase of ['connecting', 'registering', 'retryWait', 'offline', 'signInRequired']) {
  health = { ...healthExports.initialSpotifyHealth, phase };
  assert.equal(render(), null, 'disabled hidden for unhealthy phase ' + phase);
}
health = { ...healthExports.initialSpotifyHealth, phase: 'ready', target: 'restricted' };
assert.equal(render(), null, 'disabled hidden for restricted target');

// 4. Unhealthy enabled visible: connecting, reconnecting, error, restricted, no active device
playback.showSpotifyStatusBar = true;
for (const phase of ['idle','suspended','offline','renewingSession','connecting','registering','ready','retryWait','rateLimited','signInRequired','denied']) {
  health = { ...healthExports.initialSpotifyHealth, phase };
  const tree = render(); assert(tree, phase); assert(text(tree).trim(), phase);
  assert.equal(tree.props.style[1].top,14);
  // Visibility has no lyrics, renderer readiness, artwork, browser or track prerequisite.
  assert(!/WebView/.test(text(tree)));
}
health = { ...health, phase: 'retryWait' };
let tree = render();React.Children.toArray(tree.props.children).find(n => n.type === 'Pressable').props.onPress();assert.deepEqual(actions,['retry']);
health = { ...health, phase: 'signInRequired' };tree=render();React.Children.toArray(tree.props.children).find(n => n.type === 'Pressable').props.onPress();assert.deepEqual(actions,['retry','open']);
health = { ...health, phase: 'ready', target: 'restricted' };assert(render(), 'restricted target visible when enabled');
health = { ...health, phase: 'ready', target: 'absent' };tree=render();assert(text(tree).includes('Last known playback')); React.Children.toArray(tree.props.children).find(n => n.type === 'Pressable').props.onPress();assert.equal(actions.at(-1),'spotify://');
playback.connectionStatus='connected';assert.equal(render(),null,'native health is hidden when bridge owns routing');assert.equal(playback.connectionStatus,'connected');
playback.connectionStatus='disconnected';playback.playbackMode='desktop';assert.equal(render(),null);
playback.playbackMode='mobile';tour.pending=true;assert.equal(render(),null);
// Exercise the actual player callbacks and queue with signed-in but unverified Spotify.
const queueExports = {};
vm.runInNewContext(compile('lib/playback-command-queue.ts'), { exports: queueExports });
const commandExports = {};
const session = { signedIn: true, loggedOut: false };
const platform = { OS: 'ios' };
const appState = { currentState: 'active', addEventListener() {} };
const store = getState => ({ getState, subscribe() {} });
let livePosition = 2999;
const commandMocks = {
  'react-native': { AppState: appState, Platform: platform },
  '@/store/playback-store': { usePlaybackStore: store(() => playback), getLivePlaybackPosition: () => livePosition },
  '@/store/player-tour-store': { usePlayerTourStore: store(() => tour) },
  '@/store/spotify-session-store': { useSpotifySessionStore: store(() => session) },
  './playback-command-queue': queueExports,
};
const { mountPlayer } = require('./test-support/behavior/player.cjs');
vm.runInNewContext(compile('lib/optimistic-playback.ts'), {
  exports: commandExports, require: name => commandMocks[name],
  performance: { now: () => 1000 }, setTimeout: () => 1, clearTimeout() {},
});
const { playbackCommands, submitPlaybackCommand, nativePlaybackBlocked, playbackControlPosition } = commandExports;
playback = { ...playback, playbackMode: 'mobile', playbackPosition: 1000, connectionStatus: 'disconnected', isPlaying: true, lyrics: [], currentTrack: { id: 'A', durationMs: 60_000 } };
tour.pending = false;
let commandState = {
  ready: false, targetId: 'phone',
  observation: { trackId: 'A', revision: 1, positionMs: 1000, durationMs: 60_000, playing: true, observedAt: 1000 },
};
const sent = [];
commandExports.registerPlaybackCommandTransport('mobile', {
  read: () => commandState,
  send: command => { sent.push(command.type); return 'sent'; },
});
const browser = {
  togglePlayPause: () => submitPlaybackCommand('toggle'),
  skipPrevious: () => submitPlaybackCommand({ type: 'previous' }),
  skipNext: () => submitPlaybackCommand({ type: 'next' }),
};
const commands = { ...commandExports };
const tourStore = { usePlayerTourStore: Object.assign(() => tour, { getState: () => tour }) };
const player = mountPlayer({ playback, commands, browser, tour: tourStore });
const controls = () => player.find(node => node.props.onPrevious).props;
const renderer = () => player.find(node => node.type === 'RustLyricsView').props;
const readPlayButton = view => {
  const fixture = mountPlayer({
    playback, browser, tour: tourStore, commands: { ...commands, playbackCommands: { getSnapshot: () => view } },
  });
  return fixture.find(node => node.props.onPrevious).props;
};
assert.equal(readPlayButton({}).playPauseDisabled, true, 'Cached Pause waits for a current observation');
assert.equal(readPlayButton({ observedPlaying: false }).isPlaying, false, 'Label follows what the queue will toggle');
const handlers = {
  handlePlaybackPlayPause: () => controls().onPlayPause(),
  handlePlaybackPrevious: () => controls().onPrevious(),
  handlePlaybackNext: () => controls().onNext(),
  handleLyricLinePress: line => renderer().onLinePress(line),
  handleSeek: ms => renderer().onCreditsTimestampPress(ms),
};
handlers.handlePlaybackPlayPause();
handlers.handlePlaybackNext();
handlers.handlePlaybackPrevious();
handlers.handleLyricLinePress({ lineStartTime: 15_000 });
const pending = playbackCommands.getSnapshot();
assert.equal(pending.playing, false);
assert.equal(pending.anchor.anchorPositionMs, 15_000);
assert.equal(pending.seekPreviewPositionMs, 15_000, 'lyric taps publish an immediate renderer preview');
assert.equal(pending.nextPending, true);
assert.equal(pending.previousPending, true);
assert.deepEqual(sent, [], 'controls enqueue while the detector lacks verified dispatch authority');
assert.equal(playback.isPlaying, true, 'the UI preview never changes actual playback');
assert.equal(playback.playbackPosition, 1000);
handlers.handleSeek(19_000);
assert.equal(playbackCommands.getSnapshot().seekPreviewPositionMs, 19_000, 'the credits seek path publishes the same preview');
commandState = { ...commandState, blocked: { next: true, seek: true } };
commandExports.refreshPlaybackCommands();
assert.equal(playbackCommands.getSnapshot().nextPending, false);
assert.equal(playbackCommands.getSnapshot().seekPending, false);
handlers.handlePlaybackNext();
handlers.handleSeek(20_000);
const blockedGesture = { token: 'current', seekEpoch: playbackCommands.getSnapshot().seekEpoch ?? null, phase: 'begin' };
const beforeScrub = renderer().previewPositionSource.getSnapshot();
controls().onScrubPreview(20_000, blockedGesture);
assert.equal(renderer().previewPositionSource.getSnapshot(), beforeScrub, 'A blocked scrub cannot publish preview');
assert.equal(playbackCommands.getSnapshot().nextPending, false);
assert.equal(playbackCommands.getSnapshot().seekPending, false);
assert.equal(nativePlaybackBlocked('next'), true);
session.signedIn = false;
session.loggedOut = true;
assert.equal(nativePlaybackBlocked(), true);
for (const [os, mode, connection] of [['web', 'mobile', 'disconnected'], ['ios', 'desktop', 'disconnected'], ['ios', 'mobile', 'connected']]) {
  platform.OS = os;
  playback.playbackMode = mode;
  playback.connectionStatus = connection;
  assert.equal(nativePlaybackBlocked('next'), false, 'mobile restrictions cannot steal desktop or browser routing');
}
assert.equal(playbackControlPosition(1000, pending), 15_000);
assert.equal(playbackControlPosition(1000, { anchor: null }), 2999);
livePosition = 3001;
assert.equal(playbackControlPosition(1000, { anchor: null }), 3001,
  'Previous must use projected time even before the threshold publication');
const previousActions = [];
Object.assign(playback, { playbackMode: 'desktop', playbackPosition: 1000 });
const previousPlayer = mountPlayer({
  playback, tour: tourStore,
  commands: { ...commands, playbackCommands: { getSnapshot: () => ({}) },
    submitPlaybackCommand: command => { previousActions.push(command.positionMs); return true; } },
  bridge: { skipPrevious: () => previousActions.push('skip') },
});
const previousControls = previousPlayer.find(node => node.props.onPrevious).props;
livePosition = 3000;
previousControls.onPrevious();
livePosition = 3001;
previousControls.onPrevious();
assert.deepEqual(previousActions, ['skip', 0], 'Previous ignores stale snapshots on both sides of its cutoff');
previousControls.onScrubPreview(8000, { token: 'current', seekEpoch: null, phase: 'begin' });
previousControls.onSeek(8000, null, 'stale');
assert.deepEqual(previousActions, ['skip', 0], 'A release with an old gesture token cannot seek');
tour.active = true;
previousControls.onSeek(8000, null, 'current');
assert.deepEqual(previousActions, ['skip', 0], 'A scrub finalized after switching tour scope cannot seek');
tour.active = false;
async function checkStatusBarSetting() {
  const { createLoader } = require('./test-support/behavior/module.cjs');
  const { createComponentHost, jsxRuntime, nodes } = require('./test-support/behavior/component.cjs');
  const host = createComponentHost();
  const key = 'kinesync_spotify_status_bar';
  const values = new Map();
  const writes = [];
  const fade = { duration: () => fade, reduceMotion: () => fade };
  const mocks = {
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      Platform: { OS: 'web' }, AppState: { currentState: 'active' }, Switch: 'Switch',
      Modal: 'Modal', View: 'View', Text: 'Text', StyleSheet: { create: styles => styles },
    },
    '@react-native-async-storage/async-storage': {
      getItem: async name => values.get(name) ?? null,
      setItem: async (name, value) => { writes.push([name, value]); values.set(name, value); },
    },
    zustand: { create: initialize => {
      const store = require('zustand/vanilla').createStore(initialize);
      return Object.assign(select => select(store.getState()), store);
    } },
    'expo-router': { useRouter: () => ({}), useLocalSearchParams: () => ({}) },
    '@react-native-vector-icons/ionicons': 'Icon',
    'expo-image': { Image: 'Image' }, 'expo-blur': { BlurView: 'BlurView' },
    'expo-camera': { useCameraPermissions: () => [] },
    '@/assets/images/logo-small.png': 1,
    'react-native-gesture-handler': { ScrollView: 'GestureScroll', GestureHandlerRootView: 'GestureRoot' },
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView' },
    'react-native-reanimated': { View: 'AnimatedView', FadeInDown: fade, ReduceMotion: {} },
    '@/components/ui/promotional-backdrop': { PromotionalBackdrop: 'Backdrop' },
    '@/components/ui/motion-pressable': { MotionPressable: 'Button' },
    '@/components/spotify-login-modal': { SpotifyLoginModal: 'LoginModal' },
    '@/components/lyrics/translation-language-picker': { TranslationLanguagePicker: 'LanguagePicker' },
    '@/components/lyrics/system-media-tracker': { SystemMediaSetup: 'SystemMediaSetup' },
    '@/components/lyrics/spotify-browser-fallback': {},
    '@/store/spotify-session-store': { useSpotifySessionStore: select => select({}) },
    '@/lib/bridge-client': {}, '@/lib/bridge-settings': {}, '@/lib/mobile-lyrics-settings': {},
    '@/lib/mobile-musixmatch-token': {}, '@/lib/mobile-lyrics-client': {}, '@/providers/bridge-provider': {},
    '@/lib/lyrics-enrich': {},
  };
  const load = createLoader(mocks);
  const store = load('store/playback-store.ts').exports.usePlaybackStore;
  const Screen = load('app/(tabs)/explore.tsx').exports.default;
  store.setState({ serverUrl: '' });
  const flush = () => new Promise(resolve => setImmediate(resolve));
  await flush();
  const renderSettings = () => nodes(host.render(Screen, {}));
  const rendered = renderSettings();
  assert.ok(rendered.some(node => node.type === 'GestureScroll'));
  const scanner = rendered.find(node => node.type === 'Modal' && node.props.onRequestClose);
  assert.equal(scanner.props.children.type, 'GestureRoot');
  assert.equal(scanner.props.children.props.style.flex, 1);
  const toggle = () => renderSettings().find(node =>
    node.type === 'Switch' && node.props.accessibilityLabel === 'Spotify connection status bar').props;
  assert.equal(toggle().value, false);
  toggle().onValueChange(true);
  assert.equal(toggle().value, true);
  assert.deepEqual(writes, [[key, 'true']]);
  const reloaded = createLoader(mocks)('store/playback-store.ts').exports.usePlaybackStore;
  await flush();
  assert.equal(reloaded.getState().showSpotifyStatusBar, true);
  assert.equal(store.getState().showSpotifyStatusBar, true);
  console.log('Spotify status toggle passed through the settings route, store and persistence.');
}

checkStatusBarSetting().catch(error => { console.error(error); process.exitCode = 1; });

const emptyExports = {};
const emptyMocks = {
  '@react-native-vector-icons/ionicons': { default: 'Icon' },
  'expo-blur': { BlurView: 'BlurView' },
  react: { memo: component => component },
  'react/jsx-runtime': mocks['react/jsx-runtime'],
  'react-native': { StyleSheet: { create: value => value }, Text: 'Text' },
  'react-native-gesture-handler': { ScrollView: 'ScrollView' },
  'react-native-reanimated': {
    default: { View: 'AnimatedView' }, ReduceMotion: { System: 'system' },
    FadeInDown: { duration: () => ({ reduceMotion: () => ({}) }) },
  },
  '@/components/ui/motion-pressable': { MotionPressable: 'MotionPressable' },
};
vm.runInNewContext(compile('components/lyrics/listening-empty-state.tsx'), {
  exports: emptyExports,
  require: name => { assert(name in emptyMocks, name); return emptyMocks[name]; },
});
for (const [status, message, login] of [
  ['connecting', 'Connecting to Spotify', false],
  ['signedIn', 'Play a song on Spotify', false],
  ['signedOut', 'No Spotify Login', true],
]) {
  const tree = emptyExports.ListeningEmptyState({ mobile: true, connected: false, spotifySession: status });
  assert(text(tree).includes(message));
  assert.equal(text(tree).includes('Log In'), login);
}
