const assert = require('node:assert/strict');
const { createLoader } = require('./module.cjs');
const { createComponentHost, jsxRuntime, nodes } = require('./component.cjs');

function mountPlayer({ router = {}, playback, commands, tour, bridge, browser, translate, alert = () => {}, os = 'ios', safeTop = () => 0, now = () => 1000, timers = {} }) {
  const host = createComponentHost();
  const fade = { duration: () => fade, easing: () => fade, reduceMotion: () => fade };
  const noop = () => {};
  const componentMocks = {
    'rust/rust-lyrics-view': 'RustLyricsView', 'spotify-connection-strip': 'SpotifyConnectionStrip',
    'lyrics-type-icon': 'LyricsTypeIcon', 'animated-bridged-artwork': 'AnimatedBridgedArtwork',
    'horizontal-player-panel': 'HorizontalPlayerPanel', 'lyrics-attribution': 'LyricsAttribution',
    'playback-controls': 'PlaybackControls', 'settings-menu': 'SettingsMenu', 'top-bar': 'TopBar',
    'spotify-browser-fallback': 'SpotifyBrowserFallback', 'spotify-native-detector': 'SpotifyNativeDetector',
    'artwork-background': 'ArtworkBackground', 'listening-empty-state': 'ListeningEmptyState',
  };
  const mocks = Object.fromEntries(Object.entries(componentMocks).map(([file, name]) => [
    '@/components/lyrics/' + file, { [name]: name },
  ]));
  const store = Object.assign(select => select({ lyricsMetadata: {}, ...playback }), { getState: () => playback });
  const load = createLoader({
    ...mocks,
    zustand: { create: initialize => {
      const store = require('zustand/vanilla').createStore(initialize);
      return Object.assign((select = value => value) => select(store.getState()), store);
    } },
    react: { ...host.react, cloneElement: (node, props) => ({ ...node, props: { ...node.props, ...props } }) },
    'react/jsx-runtime': jsxRuntime,
    'react-native': {
      Alert: { alert }, AppState: { currentState: 'active' }, Platform: { OS: os }, View: 'View', Text: 'Text', Pressable: 'Pressable',
      StyleSheet: { create: styles => styles, absoluteFill: 'absoluteFill' }, useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    'react-native-reanimated': {
      View: 'AnimatedView', FadeIn: fade, FadeInUp: fade, FadeOut: fade, FadeOutUp: fade,
      Easing: { bezier: noop, out: noop }, useReducedMotion: () => true, useAnimatedReaction: noop,
      cancelAnimation: noop, useAnimatedStyle: () => ({}), useDerivedValue: fn => ({ get value() { return fn(); } }),
      useSharedValue: value => host.react.useRef({ value, get() { return this.value; }, set(next) { this.value = next; } }).current,
    },
    'react-native-safe-area-context': { SafeAreaView: 'SafeArea', useSafeAreaInsets: () => ({ top: safeTop(), bottom: 0, left: 0, right: 0 }) },
    '@react-native-masked-view/masked-view': 'MaskedView', 'expo-modules-core': { requireNativeViewManager: (_, name) => name }, '@react-native-vector-icons/ionicons': 'Ionicons',
    'expo-asset': { Asset: { fromModule: () => ({ uri: 'fixture' }) } },
    'expo-blur': { BlurView: 'BlurView' }, 'expo-linear-gradient': { LinearGradient: 'LinearGradient' },
    'expo-router': { useFocusEffect: noop, useRouter: () => router },
    'expo-keep-awake': { useKeepAwake: noop }, 'expo-haptics': { selectionAsync: async () => {} },
    '@/components/share/share-sheet': { ShareSheet: 'ShareSheet' },
    '@/assets/images/R.png': 1, '@/assets/images/logo-small.png': 1,
    '@/components/ui/native-touchable': { NativeTouchable: 'NativeTouchable' },
    '@/components/ui/marquee-text': { MarqueeText: 'MarqueeText' },
    '@/components/onboarding/player-tour-overlay': { PlayerTourOverlay: 'TourOverlay' },
    '@/store/playback-store': { usePlaybackStore: store },
    '@/store/spotify-connection-store': { useSpotifyConnectionStore: select => select({ health: {} }) },
    '@/store/spotify-session-store': { useSpotifySessionStore: select => select({ signedIn: true }) },
    '@/lib/bridge-client': { bridgeClient: bridge },
    '@/lib/optimistic-playback': commands,
    '@/lib/lyrics-sync': { requestImmediateTranslationForCurrentSource: translate },
    ...(tour ? { '@/store/player-tour-store': tour } : {}),
  }, { ...timers, performance: { now } });
  const Screen = load('app/(tabs)/index.tsx').exports.default;
  const draw = () => {
    const tree = nodes(host.render(Screen, {}));
    const fallback = tree.find(node => node.type === 'SpotifyBrowserFallback' || node.type === 'SpotifyNativeDetector');
    if (fallback) fallback.props.ref.current = browser;
    return tree;
  };
  function find(predicate) {
    const result = draw().find(predicate);
    assert.ok(result, 'Player must render the requested control');
    return result;
  }
  return { draw, find, tour: tour ?? load('store/player-tour-store.ts').exports };
}

module.exports = { mountPlayer };
