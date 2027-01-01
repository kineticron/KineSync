const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const appRoot = path.join(__dirname, '..');
const read = (file) => fs.readFileSync(path.join(appRoot, file), 'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));

const { createLoader } = require('./test-support/behavior/module.cjs');
const { mountPlayer } = require('./test-support/behavior/player.cjs');
const { mountScanner } = require('./test-support/behavior/scanner.cjs');
const { createComponentHost, jsxRuntime, nodes } = require('./test-support/behavior/component.cjs');

function fixture() {
  const host = createComponentHost();
  const animatedTouchable = Symbol('Animated RNGH Touchable');
  const touchable = Symbol('RNGH Touchable');
  const fill = { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 };
  const fade = { duration: () => fade, reduceMotion: () => fade };
  const load = createLoader({
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      View: 'View', Text: 'Text', TextInput: 'TextInput', Pressable: 'Pressable', Modal: 'Modal',
      Keyboard: { dismiss() {} }, Platform: { OS: 'ios', select: options => options.ios ?? options.default },
      StyleSheet: { create: styles => styles, absoluteFill: fill },
    },
    'react-native-gesture-handler': { Touchable: touchable, ScrollView: 'GestureScroll', GestureHandlerRootView: 'GestureRoot' },
    'react-native-reanimated': {
      createAnimatedComponent(component) {
        if (component === 'TextInput') return 'AnimatedInput';
        assert.equal(component, touchable);
        return animatedTouchable;
      },
      View: 'Animated.View', FadeIn: fade, FadeInDown: fade, ReduceMotion: { System: 'system' },
      useSharedValue: value => host.react.useRef({ value }).current,
      useDerivedValue: create => ({ get value() { return create(); } }),
      useAnimatedProps: create => create(),
      useAnimatedStyle: create => create(), useReducedMotion: () => false, withSpring: target => target,
    },
    '@react-native-vector-icons/ionicons': 'Ionicons',
    'react-native-safe-area-context': { SafeAreaView: 'SafeAreaView', useSafeAreaInsets: () => ({ top: 0, left: 0, right: 0, bottom: 0 }) },
    'expo-blur': { BlurView: 'BlurView' }, 'expo-haptics': {},
    '@/store/playback-store': { usePlaybackStore: select => select({ lyrics: [] }) },
    './use-playback-timeline-clock': {},
  }, {
    setTimeout() { assert.fail('Press targets must delegate timing to RNGH'); },
    setInterval() { assert.fail('Press targets must delegate timing to RNGH'); },
  });
  return { ...host, load, touchable, animatedTouchable, fill };
}

test('gesture handler is pinned to a version that supports RN 0.88', () => {
  const range = pkg.dependencies['react-native-gesture-handler'];
  assert.match(range, /^~3\.4\./);
  assert.equal(
    pkg.expo?.install?.exclude?.includes('react-native-gesture-handler'),
    true,
  );
  assert.equal(
    lock.packages['node_modules/react-native-gesture-handler'].version,
    '3.4.0',
  );
});

test('shared press targets delegate timing and update feedback from native events', () => {
  for (const [file, name, animated] of [
    ['native-touchable', 'NativeTouchable', false], ['motion-pressable', 'MotionPressable', true],
  ]) {
    const host = fixture();
    const component = host.load('components/ui/' + file + '.tsx').exports[name];
    const events = [];
    const event = {};
    const render = (overrides = {}) => host.render(component, {
      children: ({ pressed, hovered }) => [pressed, hovered],
      onPressIn: value => events.push(value),
      onPressOut: value => events.push(value),
      ...overrides,
    });
    const target = render();
    assert.equal(target.type, animated ? host.animatedTouchable : host.touchable);
    assert.equal(target.props.immediatePressOut, false);
    assert.equal(target.props.delayLongPress, 500);
    assert.equal(target.props.accessible, true);
    assert.deepEqual(Array.from(target.props.children), [false, false]);
    target.props.onHoverIn(event);
    target.props.onPressIn(event);
    assert.deepEqual(Array.from(render().props.children), [true, true]);
    if (animated) assert.equal(render().props.style[1].transform[0].scale, 0.97);
    target.props.onPressOut(event);
    target.props.onHoverOut(event);
    assert.deepEqual(Array.from(render().props.children), [false, false]);
    assert.deepEqual(events, [event, event]);
    assert.equal(render({ delayLongPress: 250 }).props.delayLongPress, 250);
    const disabled = render({ disabled: true, accessibilityState: { selected: true } });
    assert.equal(disabled.props.accessibilityState.disabled, true);
    assert.equal(disabled.props.accessibilityState.selected, true);
  }
});

test('scroll and gesture roots are passed to native hosts', () => {
  const onboarding = mountScanner(true);
  const scroller = onboarding.draw().find(node => node.type === 'AnimatedScroll');
  assert.ok(scroller?.props.pagingEnabled);
  assert.ok(onboarding.draw().some(node => node.type === 'GestureRoot'));

  const settings = mountScanner(false);
  const modals = settings.draw().filter(node => node.type === 'Modal');
  assert.equal(modals.length, 2);
  for (const modal of modals) assert.equal(modal.props.children.type, 'GestureRoot');
  assert.ok(nodes(modals[0]).some(node => node.type === 'GestureScroll'));

  const host = fixture();
  const { TranslationLanguagePicker } = host.load('components/lyrics/translation-language-picker.tsx').exports;
  const calls = [];
  const picker = host.render(TranslationLanguagePicker, {
    open: true, selected: 'English', onSelect: language => calls.push(language), onClose: () => calls.push('closed'),
  });
  assert.equal(picker.type, 'Modal');
  assert.equal(picker.props.children.type, 'GestureRoot');
  const languages = nodes(picker).find(node => node.type === 'GestureScroll');
  assert.equal(languages.props.accessibilityRole, 'radiogroup');
  const current = nodes(languages).find(node => node.props.accessibilityState?.checked);
  current.props.onPress();
  assert.deepEqual(calls, ['English', 'closed']);

  const { ListeningEmptyState } = host.load('components/lyrics/listening-empty-state.tsx').exports;
  const empty = ListeningEmptyState({ mobile: true, spotifySession: 'signedOut', onSignIn: () => calls.push('sign in') });
  assert.equal(empty.type, 'GestureScroll');
  nodes(empty).find(node => node.props.accessibilityLabel === 'Sign in with Spotify').props.onPress();
  assert.equal(calls.at(-1), 'sign in');
});

test('the player keeps native touch targets separate from overlay responders', () => {
  const timers = new Map();
  const player = mountPlayer({
    playback: { playbackMode: 'desktop', connectionStatus: 'connected', currentTrack: { id: 'fixture' },
      lyrics: [], autoHidePlaybackControls: true },
    commands: { playbackCommands: { getSnapshot: () => ({}) } },
    timers: {
      setTimeout(fn, delay) { timers.set(fn, delay); return fn; },
      clearTimeout(fn) { timers.delete(fn); },
    },
  });
  const blockers = () => player.draw().filter(node => node.type === 'Pressable');
  const [blocker] = blockers();
  assert.equal(blockers().length, 1);
  assert.equal(blocker.props.accessible, false);
  assert.equal(blocker.props.children, undefined);
  blocker.props.onPress();
  const hide = [...timers].find(([, delay]) => delay === 2500)?.[0];
  assert.ok(hide, 'Overlay interaction arms auto-hide');
  hide();
  const hidden = blockers();
  assert.equal(hidden.length, 2);
  const reveal = hidden.find(node => node.props.hitSlop === 0);
  assert.equal(reveal.props.accessible, false);
  assert.equal(reveal.props.onResponderTerminationRequest(), false);
  reveal.props.onPress();
  assert.equal(blockers().length, 1);

  const fullscreen = player.find(node => node.props.fullscreenActions).props.fullscreenActions;
  assert.deepEqual(nodes(fullscreen).filter(node => node.type === 'NativeTouchable').map(node => node.props.accessibilityLabel),
    ['Share lyrics', 'Open local vault', 'Show lyrics', 'Open settings']);
  player.find(node => node.props.onTrackPress).props.onTrackPress();
  assert.equal(player.find(node => node.props.accessibilityLabel === 'Open player menu').type, 'NativeTouchable');
});

test('playback buttons render native press targets in portrait and landscape', () => {
  for (const layout of ['default', 'landscape-utilities']) {
    const host = fixture();
    const { PlaybackControls } = host.load('components/lyrics/playback-controls.tsx').exports;
    const { NativeTouchable } = host.load('components/ui/native-touchable.tsx').exports;
    let shares = 0;
    const tree = nodes(host.render(PlaybackControls, { layout, onOpenShareMenu: () => shares++, isPlaying: true, fullscreenAlbumProgress: { value: 0 } }));
    const buttonLabels = tree.filter(node => node.type === NativeTouchable).map(node => node.props.accessibilityLabel);
    assert.deepEqual(buttonLabels, layout === 'default'
      ? ['Auto hide playback controls', 'Auto scroll to current lyric', 'Translate lyrics', 'Share lyrics']
      : ['Auto scroll to current lyric', 'Translate lyrics', 'Share lyrics']);
    assert.ok(!tree.some(node => node.type === 'Pressable'));
    tree.find(node => node.props.accessibilityLabel === 'Share lyrics').props.onPress();
    assert.equal(shares, 1);
    if (layout === 'default') for (const label of ['Previous track', 'Pause playback', 'Next track']) {
      const button = tree.find(node => node.props.accessibilityLabel === label);
      const target = host.render(button.type, button.props);
      assert.equal(target.type, NativeTouchable);
    }
  }
});

test('the modal separates the close backdrop from accessible dialog content', () => {
  const host = fixture();
  const { LyricsGlassDialog, LyricsDialogAction } = host.load('components/lyrics/lyrics-glass-dialog.tsx').exports;
  const calls = [];
  const close = () => calls.push('close');
  const tree = host.render(LyricsGlassDialog, { visible: true, closeLabel: 'Close dialog', onClose: close, children: 'Details' });
  assert.equal(tree.type, 'Modal');
  const root = tree.props.children;
  assert.equal(root.type, 'GestureRoot');
  const [backdrop, scrim] = root.props.children;
  assert.equal(backdrop.type, 'Pressable');
  assert.equal(backdrop.props.children, undefined);
  assert.equal(backdrop.props.accessibilityRole, 'button');
  assert.equal(backdrop.props.accessibilityLabel, 'Close dialog');
  assert.equal(backdrop.props.style[0], host.fill);
  assert.equal(scrim.props.pointerEvents, 'box-none');
  const body = nodes(scrim).find(node => node.props.accessibilityViewIsModal);
  assert.ok(body);
  assert.equal(nodes(body).find(node => node.type === 'GestureScroll').props.children, 'Details');
  backdrop.props.onPress();
  body.props.onAccessibilityEscape();
  tree.props.onRequestClose();
  assert.deepEqual(calls, ['close', 'close', 'close']);

  const action = LyricsDialogAction({ label: 'Done', onPress: close });
  const target = host.render(action.type, action.props);
  assert.equal(target.type, host.touchable);
  assert.equal(target.props.accessibilityRole, 'button');
  target.props.onPress();
  assert.equal(calls.length, 4);
});

test('the regression check is part of the default test command', () => {
  if (pkg.scripts.test === 'node ../scripts/run-tests.cjs ExpoLyrics') {
    const manifest = JSON.parse(read('../scripts/test-manifest.json'));
    assert.ok(manifest.ExpoLyrics.some(({ args }) => args.includes('scripts/test-native-touch-feedback.cjs')));
  } else {
    assert.match(pkg.scripts.test, /test:touch-feedback/);
  }
  assert.match(
    pkg.scripts['test:touch-feedback'],
    /test-native-touch-feedback\.cjs/,
  );
});

test('Android Loom delivers native button events under their codegen names exactly once', () => {
  const { eventFile, normalizeButtonEvents } = require('../plugins/with-android-loom-button-events');
  const root = path.dirname(require.resolve('react-native-gesture-handler/package.json'));
  const kotlin = fs.readFileSync(path.join(root, eventFile), 'utf8');
  const spec = fs.readFileSync(path.join(root, 'src/specs/RNGestureHandlerButtonNativeComponent.ts'), 'utf8');
  const props = [...spec.matchAll(/\b(onButton\w+)\?:/g)].map(match => match[1]);
  assert.equal(props.length, 7);
  const original = kotlin.replaceAll('"topButton', '"onButton');
  const normalized = normalizeButtonEvents(original);
  assert.equal(normalizeButtonEvents(normalized), normalized);
  assert.equal(normalized.replaceAll('"topButton', '"onButton'), original);
  for (const prop of props) {
    const key = 'top' + prop.slice(2);
    assert.equal(normalized.split('"' + key + '"').length, 2, key);
    assert.ok(!normalized.includes('"' + prop + '"'), prop);
  }
  assert.throws(() => normalizeButtonEvents(original.replace('"onButtonPress"', '"changed"')), /Review Loom/);
  const appConfig = require('../app.config');
  const previous = process.env.KINESYNC_RENDERER;
  try {
    for (const renderer of ['loom', 'fabric']) {
      process.env.KINESYNC_RENDERER = renderer;
      const { plugins } = appConfig({ config: { plugins: [] } });
      assert.equal(plugins.includes('./plugins/with-android-loom-button-events'), renderer === 'loom');
    }
  } finally {
    if (previous === undefined) delete process.env.KINESYNC_RENDERER;
    else process.env.KINESYNC_RENDERER = previous;
  }
  const plugin = require('../plugins/with-android-loom-button-events');
  const config = plugin({ name: 'test', slug: 'test' });
  assert.equal(typeof config.mods.android.dangerous, 'function');
  assert.equal(config.mods.ios, undefined);
});

test('portrait player buttons regain the live Android inset without double padding on iOS', () => {
  for (const os of ['android', 'ios']) {
    let top = 0;
    const player = mountPlayer({
      os, safeTop: () => top,
      playback: { playbackMode: 'desktop', connectionStatus: 'connected', currentTrack: { id: 'track' }, lyrics: [] },
      commands: { playbackCommands: { getSnapshot: () => ({}) } },
    });
    for (top of [0, 48, 32]) {
      const header = player.draw().find(node => node.type === 'SafeArea' &&
        nodes(node).some(child => child.type === 'TopBar'));
      assert.ok(header);
      assert.deepEqual([...header.props.edges], os === 'android' ? ['left', 'right'] : ['top', 'left', 'right']);
      const style = Object.assign({}, ...[header.props.style].flat());
      assert.equal(style.paddingTop, os === 'android' ? top : undefined);
    }
  }
});
