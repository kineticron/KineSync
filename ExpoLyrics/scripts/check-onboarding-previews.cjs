const assert = require('node:assert/strict');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');

const app = path.resolve(__dirname, '..');
const code = buildSync({
  stdin: {
    contents: `export { RustLyricsView } from './components/lyrics/rust/rust-lyrics-view';
      export { DEMO_LYRICS } from './lib/onboarding-demo-lyrics';`,
    resolveDir: app,
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  jsx: 'automatic',
  write: false,
  tsconfig: path.join(app, 'tsconfig.json'),
  external: ['react', 'react/jsx-runtime', 'react-native', 'expo-modules-core', '@/store/playback-store'],
}).outputFiles[0].text;

function load(available, live) {
  const effects = [];
  const hooks = [];
  const layoutEffects = [];
  let hookIndex = 0;
  const jsx = (type, props) => ({ type, props });
  const rejectLiveInput = () => assert.fail('A demo must neither read nor subscribe to the live player');
  const mocks = {
    react: {
      memo: fn => fn, useMemo: fn => fn(), useCallback: fn => fn,
      useRef: current => hooks[hookIndex++] ??= { current },
      useState(initial) {
        const slot = hooks[hookIndex++] ??= { value: typeof initial === 'function' ? initial() : initial };
        return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
      },
      useSyncExternalStore(subscribe, getSnapshot) {
        const index = hookIndex++;
        const previous = hooks[index];
        if (previous?.subscribe !== subscribe) {
          const slot = { subscribe, snapshot: getSnapshot() };
          hooks[index] = slot;
          effects.push(() => {
            previous?.unsubscribe?.();
            slot.unsubscribe = subscribe(() => { slot.snapshot = getSnapshot(); });
          });
        }
        return hooks[index].snapshot = getSnapshot();
      },
      useEffect: fn => effects.push(fn), useLayoutEffect: fn => layoutEffects.push(fn),
    },
    'react/jsx-runtime': { jsx, jsxs: jsx },
    'react-native': {
      View: 'View', Text: 'Text', ScrollView: 'ScrollView', Platform: { OS: 'ios' },
      AccessibilityInfo: { isReduceMotionEnabled: async () => true, addEventListener: () => ({ remove() {} }) },
      AppState: { addEventListener: live ? () => ({ remove() {} }) : rejectLiveInput }, StyleSheet: { create: styles => styles },
      PanResponder: { create: () => ({ panHandlers: {} }) }, useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    'expo-modules-core': {
      requireOptionalNativeModule: () => available ? { abiVersion: () => 12, devTuningAvailable: () => true, monotonicMs: () => 9000, contentTransitionAvailable: () => true } : null,
      requireNativeViewManager: () => 'NativeView',
    },
    '@/store/playback-store': { usePlaybackStore: Object.assign(live ? select => select(live) : rejectLiveInput, {
      getState: live ? () => live : rejectLiveInput, subscribe: live ? () => () => {} : rejectLiveInput,
    }) },
  };
  const module = { exports: {} };
  vm.runInNewContext(code, {
    module, exports: module.exports, require: name => mocks[name] ?? require(name),
    process: { env: {} }, __DEV__: false, performance: { now: () => 3000 }, Intl, setTimeout, clearTimeout,
  });
  return {
    ...module.exports,
    RustLyricsView: props => {
      hookIndex = 0;
      return module.exports.RustLyricsView(props);
    },
    effects,
    commitLayout: () => layoutEffects.splice(0).forEach(effect => effect()),
  };
}

function nodes(node, type) {
  if (!node || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(child => nodes(child, type));
  return [...(node.type === type ? [node] : []), ...nodes(node.props?.children, type)];
}

const options = { active: true, tapToSeekEnabled: false, demoDurationMs: 25000, showTranslatedText: true, fontScale: 0.82 };
for (const demoStyle of ['spicy', 'amll']) {
  const { RustLyricsView, DEMO_LYRICS, effects, commitLayout } = load(true);
  const tree = RustLyricsView({ ...options, demoStyle, demoLyrics: DEMO_LYRICS,
    demoPlayback: { anchorPositionMs: 0, anchorMonotonicMs: 2000, isPlaying: true } });
  const [native] = nodes(tree, 'NativeView');
  const packet = JSON.parse(native.props.trackJson);
  assert.equal(packet.track_id, 'kinesync-demo');
  assert.equal(packet.settings.style, demoStyle);
  assert.equal(packet.settings.font_scale, 0.82);
  assert.equal(packet.lines.length, DEMO_LYRICS.length);
  assert.equal(packet.lines[0].paint.translation, DEMO_LYRICS[0].translatedText);
  assert.equal(packet.credits, undefined);
  assert.equal(nodes(tree, 'ScrollView').length, 0);
  assert.equal(native.props.onMetrics, undefined);

  const anchors = [];
  native.props.ref.current = {
    setAnchor: async value => { anchors.push(JSON.parse(value)); },
    setFollowing: async () => {},
  };
  commitLayout();
  effects.forEach(effect => effect());
  native.props.onStatus({ nativeEvent: { state: 'ready', generation: packet.generation } });
  assert.equal(anchors.length, 2);
  for (const [index, anchor] of anchors.entries()) {
    assert.deepEqual(anchor, { generation: packet.generation, sequence: index + 1, positionMs: 1000,
      nativeMs: 9000, playing: true, rate: 1, snap: true });
  }

  const scrubTree = RustLyricsView({ ...options, demoStyle, demoInteractive: true, demoLyrics: DEMO_LYRICS,
    demoPlayback: { anchorPositionMs: 0, anchorMonotonicMs: 2000, isPlaying: true }, previewPositionMs: 7000 });
  const [scrub] = nodes(scrubTree, 'NativeView');
  const scrubGeneration = JSON.parse(scrub.props.trackJson).generation;
  scrub.props.ref.current = native.props.ref.current;
  commitLayout();
  scrub.props.onStatus({ nativeEvent: { state: 'ready', generation: scrubGeneration } });
  assert.equal(anchors.at(-1).positionMs, 7000);
  assert.equal(anchors.at(-1).playing, false);
}

const { RustLyricsView, DEMO_LYRICS } = load(false);
const unavailable = RustLyricsView({ ...options, demoLyrics: DEMO_LYRICS });
assert.equal(nodes(unavailable, 'NativeView').length, 0);
assert.ok(nodes(unavailable, 'Text').some(({ props }) => [props.children].flat().join('').includes('Lyrics preview unavailable')));

const live = {
  currentTrack: { id: 'live', durationMs: 28000 }, lyrics: DEMO_LYRICS, lyricsMetadata: {}, lyricsSource: '',
  lyricsStyle: 'amll', showTranslatedText: false, showRustDebugOverlay: true,
  anchorPositionMs: 5000, anchorMonotonicMs: 2000, isPlaying: true,
};
const release = load(true, live);
const releaseTree = release.RustLyricsView({ active: true, tapToSeekEnabled: true });
const [releaseNative] = nodes(releaseTree, 'NativeView');
assert.equal(releaseNative.props.onDevTuningOwner, undefined, 'No owner subscription without a tuning endpoint');
assert.equal(typeof releaseNative.props.ref, 'object', 'No tuning callback ref without an endpoint');
const releasePacket = JSON.parse(releaseNative.props.trackJson);
assert.equal(releasePacket.track_id, 'live');
assert.equal(releasePacket.settings.style, 'amll');
assert.equal(releasePacket.lines[0].paint.translation, undefined);
assert.equal(nodes(releaseTree, 'ScrollView').length, 0);
const releaseAnchors = [];
releaseNative.props.ref.current = { setAnchor: async payload => releaseAnchors.push(JSON.parse(payload)), setFollowing: async () => {} };
release.effects.forEach(effect => effect());
assert.equal(releaseAnchors[0].positionMs, 6000);
console.log('Rust previews and release player use independent anchors and the expected style, with native availability feedback.');
