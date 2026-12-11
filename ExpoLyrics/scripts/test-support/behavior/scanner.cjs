const assert = require('node:assert/strict');
const { createLoader } = require('./module.cjs');
const { createComponentHost, jsxRuntime, nodes } = require('./component.cjs');

function mountScanner(onboarding, { onDismiss = () => {}, serverUrl = '', cameraGranted = false, diagnostics = false, reducedMotion = true } = {}) {
  const host = createComponentHost({ effects: true });
  const viewport = { width: 390, height: 844 };
  const timers = new Map();
  const permissions = [], saves = [], coverage = [], activation = [], alerts = [];
  let timerId = 0;
  const deferred = queue => data => new Promise((resolve, reject) => queue.push({ data, resolve, reject }));
  const setTimeout = (fn, ms) => { timers.set(++timerId, { fn, ms }); return timerId; };
  const clearTimeout = id => timers.delete(id);
  const fade = { duration: () => fade, reduceMotion: () => fade, delay: () => fade, springify: () => fade, damping: () => fade, stiffness: () => fade };
  const state = {
    lyrics: [], driftOffset: 0, bridgeTiming: {}, connectionStatus: 'disconnected', serverUrl,
    setServerUrl: value => activation.push(['url', value]),
    setHandshakeKey: value => activation.push(['key', value]),
    setPlaybackMode: value => activation.push(['mode', value]),
  };
  const load = createLoader({
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      Modal: 'Modal', Text: 'Text', View: 'View', ScrollView: 'ScrollView', StyleSheet: { create: styles => styles },
      useWindowDimensions: () => viewport,
      Alert: { alert: (...args) => alerts.push(args) }, Platform: { OS: 'ios' },
    },
    'react-native-gesture-handler': { GestureHandlerRootView: 'GestureRoot', ScrollView: 'GestureScroll' },
    'react-native-reanimated': {
      View: 'AnimatedView', createAnimatedComponent: type => { assert.equal(type, 'ScrollView'); return 'AnimatedScroll'; },
      FadeInUp: fade, FadeInDown: fade, ReduceMotion: { System: 'system' }, Extrapolation: { CLAMP: 'clamp' },
      useReducedMotion: () => reducedMotion, useAnimatedScrollHandler: handlers => handlers.onScroll,
      useAnimatedStyle: () => ({}), useSharedValue: initial => host.react.useRef({ value: initial }).current,
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) },
    '@react-native-vector-icons/ionicons': 'Ionicons',
    'expo-blur': { BlurView: 'BlurView' }, 'expo-image': { Image: 'Image' },
    'expo-linear-gradient': { LinearGradient: 'LinearGradient' }, 'expo-router': { router: {} },
    'expo-camera': { CameraView: 'Camera', useCameraPermissions: () => [{ granted: cameraGranted }, deferred(permissions)] },
    '@/assets/images/R.png': 1,
    '@/components/ui/device-diagnostics-button': { DeviceDiagnosticsButton: 'DiagnosticsButton' },
    '@/lib/bridge-settings': { saveBridgeSettings: deferred(saves) },
    '@/lib/bridge-client': { bridgeClient: { reconnectNow: () => activation.push(['connect']), disconnect: () => activation.push(['disconnect']) } },
    '@/lib/mobile-lyrics-settings': { saveMobileLyricsSettings: async () => {} },
    '@/store/playback-store': { usePlaybackStore: Object.assign(select => select(state), { getState: () => state }) },
    '@/store/spotify-session-store': { cancelSpotifyLogin: () => true, useSpotifySessionStore: select => select({}) },
    '@/components/ui/motion-pressable': { MotionPressable: 'MotionPressable' },
    '@/components/spotify-login-modal': { SpotifyLoginModal: 'SpotifyLoginModal' },
    '@/components/lyrics/spotify-browser-fallback': {},
    './renderer-preview': { RendererPreview: 'RendererPreview', createPreviewViewport: () => ({}) },
    './gradient-word': { GradientWord: 'GradientWord' },
    './setup-motion': { SetupBackground: 'SetupBackground', LyricReveal: 'LyricReveal' },
  }, { setTimeout, clearTimeout, URL, process: { env: diagnostics ? {
    EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS: '1', EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA: 'a'.repeat(40),
  } : {} }, globalThis: {} });
  if (diagnostics) load('lib/device-diagnostics.ts').exports.initializeDeviceDiagnostics();
  const file = onboarding ? 'onboarding/onboarding-screen' : 'lyrics/settings-menu';
  const Component = load('components/' + file + '.tsx').exports[onboarding ? 'Onboarding' : 'SettingsMenu'];
  const props = {
    open: true, playbackMode: 'desktop', lyricsStyle: 'spicy', onDismiss,
    onClose() { props.open = false; },
    onScannerCoverageChange: value => coverage.push(value),
  };
  const draw = () => nodes(host.render(Component, props));
  const find = predicate => {
    const node = draw().find(predicate);
    assert.ok(node, 'Expected the component to expose the requested control');
    return node;
  };
  const modal = () => find(node => node.type === 'Modal' && node.props.animationType === 'slide');
  const pressLabel = label => find(node => node.props.label === label && node.props.onPress).props.onPress();
  function pressText(text) {
    return find(node => node.props.onPress && nodes(node.props.children).some(child => child.props?.children === text)).props.onPress();
  }
  function open() {
    return onboarding ? pressText('Scan QR code from Desktop Bridge') : pressLabel('Scan QR code');
  }
  function tick(ms) {
    for (const [id, timer] of timers) {
      if (timer.ms !== ms) continue;
      timers.delete(id);
      timer.fn();
    }
  }
  return {
    host, load, props, viewport, permissions, saves, coverage, activation, alerts, timers, modal, open, tick, draw, pressText, pressLabel,
    scan: (data = JSON.stringify({ u: 'ws://localhost:3001', k: '0123456789abcdef0123456789abcdef' })) =>
      find(node => node.type === 'Camera').props.onBarcodeScanned({ data }),
    page: page => find(node => node.type === 'AnimatedScroll').props.onMomentumScrollEnd({ nativeEvent: { contentOffset: { x: page * 390 } } }),
  };
}

module.exports = { mountScanner };
