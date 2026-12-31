/* The Battery saver switch: off by default, saved, restored, and wired to the native lyric view. */
const assert = require('node:assert/strict');
const { createLoader } = require('./test-support/behavior/module.cjs');
const { createComponentHost, jsxRuntime, nodes } = require('./test-support/behavior/component.cjs');

const KEY = 'kinesync_battery_saver';
const flush = () => new Promise(resolve => setImmediate(resolve));

function start(saved) {
  const host = createComponentHost();
  const fade = { duration: () => fade, reduceMotion: () => fade };
  const load = createLoader({
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      Platform: { OS: 'web' }, AppState: { currentState: 'active' }, Switch: 'Switch',
      Modal: 'Modal', View: 'View', Text: 'Text', StyleSheet: { create: styles => styles },
      useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    '@react-native-async-storage/async-storage': {
      getItem: async name => saved.get(name) ?? null,
      setItem: async (name, value) => { saved.set(name, value); },
    },
    zustand: { create: initialize => {
      const store = require('zustand/vanilla').createStore(initialize);
      return Object.assign(select => select(store.getState()), store);
    } },
    'react-native-gesture-handler': { ScrollView: 'GestureScroll', GestureHandlerRootView: 'GestureRoot' },
    'react-native-reanimated': { View: 'AnimatedView', FadeInDown: fade, ReduceMotion: {}, useReducedMotion: () => true },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) },
    '@react-native-vector-icons/ionicons': 'Icon', 'expo-blur': { BlurView: 'BlurView' }, 'expo-router': { router: {} },
    'expo-camera': { CameraView: 'Camera', useCameraPermissions: () => [null, async () => ({})] },
    '@/components/ui/motion-pressable': { MotionPressable: 'Button' },
    '@/lib/bridge-client': {}, '@/lib/bridge-settings': { getBridgeSettings: async () => ({}) }, '@/lib/lyrics-enrich': {},
  });
  const store = load('store/playback-store.ts').exports.usePlaybackStore;
  const { SettingsMenu } = load('components/lyrics/settings-menu.tsx').exports;
  const menu = open => nodes(host.render(SettingsMenu, { open, playbackMode: 'mobile', lyricsStyle: 'spicy' }));
  function toggle() {
    const row = menu(true).find(node => node.type?.name === 'BatterySaverToggle');
    assert.ok(row, 'The settings menu shows the switch');
    const control = nodes(row.type({})).find(node => node.type === 'Switch').props;
    assert.equal(control.accessibilityLabel, 'Battery saver: limit lyrics to 60 fps');
    return control;
  }
  return { store, toggle };
}

(async () => {
  const saved = new Map();
  const first = start(saved);
  await flush();
  assert.equal(first.toggle().value, false, 'Full rate lyrics unless the user asks otherwise');
  assert.equal(saved.has(KEY), false, 'Opening the menu saves nothing');
  first.toggle().onValueChange(true);
  assert.equal(first.toggle().value, true);
  assert.equal(saved.get(KEY), 'true');

  const second = start(saved);
  await flush();
  assert.equal(second.toggle().value, true, 'On survives a restart');
  second.toggle().onValueChange(false);
  assert.equal(saved.get(KEY), 'false');

  const third = start(saved);
  await flush();
  assert.equal(third.toggle().value, false, 'Off survives a restart');

  saved.set(KEY, 'true');
  const early = start(saved);
  early.store.getState().setBatterySaver(false);
  await flush();
  assert.equal(early.toggle().value, false, 'A choice made before the saved value loads wins');
  console.log('Battery saver passed: off by default, on and off both survive a restart, an early choice wins.');
})().catch(error => { console.error(error); process.exitCode = 1; });
