const assert = require('node:assert/strict');
const { createLoader } = require('./module.cjs');
const { createComponentHost, jsxRuntime, nodes } = require('./component.cjs');

function lyric(start, end, text = 'fixture') {
  return { lineStartTime: start, lineEndTime: end, syllables: [{ text, startTime: start, endTime: end }] };
}

function mountNativeLyrics({ lyrics, dev = false, fast = false, reveal = 'canvas', onActiveLineChange } = {}) {
  const host = createComponentHost({ effects: true });
  const position = { value: 0 }, running = { value: true }, seekVersion = { value: 0 };
  const reactions = [], commands = [], queued = [];
  const state = { currentTrack: { id: 'fixture', durationMs: 0 }, lyrics, lyricsSource: 'fixture', lyricsMetadata: {}, isPlaying: true };
  const appState = { currentState: 'active', addEventListener: () => ({ remove() {} }) };
  const props = { style: 'amll', list: 'flash', reveal, tapToSeekEnabled: false, onActiveLineChange };
  const context = { Provider: 'Provider' };
  let ready = 0;
  const transition = { onReady: () => ready++, get packet() { return state; } };
  const surface = {
    getLayout: i => ({ y: i * 100, height: 100 }),
    getFirstItemOffset: () => 150,
    getAbsoluteLastScrollOffset: () => 0,
    getFirstVisibleIndex: () => 0,
  };
  const load = createLoader({
    react: { ...host.react, createContext: () => context },
    'react/jsx-runtime': jsxRuntime,
    'react-native': {
      Platform: { OS: 'ios' }, AppState: appState, View: 'View', Text: 'Text', Pressable: 'Pressable',
      StyleSheet: { create: styles => styles },
    },
    'expo-blur': { BlurTargetView: 'BlurTargetView' }, 'expo-image': { Image: 'Image' },
    '@shopify/flash-list': { FlashList: 'FlashList' },
    '@react-native-masked-view/masked-view': 'MaskedView', 'expo-linear-gradient': { LinearGradient: 'LinearGradient' },
    'react-native-reanimated': {
      useAnimatedReaction: (prepare, react) => reactions.push({ prepare, react }),
      useDerivedValue: fn => ({ get value() { return fn(); } }),
      useSharedValue: initial => host.react.useRef({
        current: initial,
        get value() { return this.current; },
        set value(value) { this.current = value; if (value && Object.hasOwn(value, 'serial')) commands.push(value); },
      }).current,
    },
    'react-native-worklets': { scheduleOnRN: (fn, ...args) => queued.push(() => fn(...args)) },
    '@/store/playback-store': { usePlaybackStore: Object.assign(select => select(state), { getState: () => state }) },
    '@/lib/fast-lyric-loading': { useFastLyricLoading: () => fast },
    '@/lib/native-clock-diagnostics': { emitNativeClockDiagnostic() {} },
    '@/lib/lyrics-arrival-context': {
      LyricsArrivalContext: context, LyricsArrivalCommit: 'ArrivalCommit',
      useArrivalIdentity: () => ({ identity: { id: 0 }, producers: {} }), useArrivalGeometry: () => ({}),
    },
    '../lyrics-packet-transition': { withLyricsPacketTransition: fn => fn, useLyricsPacketTransition: () => transition },
    './native-lyrics-fonts': { NativeLyricsFontContext: context, useNativeLyricsFonts: () => null },
    './native-lyric-row': { NativeLyricRowView: 'LyricRow' },
    './amll-layout-cell': { AmllLayoutCell: 'LayoutCell' },
    './use-native-lyrics-clock': { useNativeLyricsClock: () => ({ position, running, seekVersion }) },
    './native-renderer-ready-refresh': {
      NativeRendererReadyRefreshGate: class { begin() { return 0; } setMounted() {} foreground() { return 0; } onReady() {} },
    },
  }, { __DEV__: dev });
  const { NativeLyricsView } = load('components/lyrics/native/native-lyrics-view.tsx').exports;
  const blur = load('components/lyrics/native/native-shared-blur.tsx').exports;
  function render(next = {}) {
    Object.assign(props, next);
    reactions.length = 0;
    const tree = host.render(NativeLyricsView, props);
    const list = nodes(tree).find(node => node.type === 'FlashList');
    assert.ok(list, 'Fixture must render timed lyrics in FlashList');
    list.props.ref.current = surface;
    return tree;
  }
  let tree = render();
  function draw(next) { tree = render(next); return nodes(tree); }
  function viewport(width = 400) {
    tree.props.onLayout({ nativeEvent: { layout: { width, height: 800 } } });
    return draw();
  }
  const list = () => nodes(tree).find(node => node.type === 'FlashList').props;
  const flush = () => { for (const run of queued.splice(0)) run(); };
  function cue(time, { seek = false, defer = false } = {}) {
    const reaction = reactions.at(-1);
    const previous = reaction.prepare();
    position.value = time;
    if (seek) seekVersion.value++;
    reaction.react(reaction.prepare(), previous);
    if (!defer) flush();
  }
  return {
    host, state, surface, props, commands, draw, viewport, list, cue, flush, blur,
    content: () => list().onContentSizeChange(), get ready() { return ready; },
  };
}

module.exports = { mountNativeLyrics, lyric };
