/* global __dirname */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');

const root = path.resolve(__dirname, '..');
const cache = new Map();
const effects = [], focusEffects = [], timings = [], jsQueue = [], styles = [];
const listeners = new Set(), appListeners = new Set();
let state = { lyrics: [], playbackPosition: 2000, anchorPositionMs: 2000, anchorMonotonicMs: 2000, isPlaying: true };
let gesture;
let playbackTime = 3000;
const clock = { now: () => playbackTime };
const timing = Symbol('timing');
function sharedValue(initial) {
  let current = initial;
  let animation;
  return {
    get value() {
      if (!animation) return current;
      const progress = Math.min(1, (clock.now() - animation.startAt) / animation.duration);
      return animation.from + (animation.to - animation.from) * progress;
    },
    set value(next) {
      // Assigning withTiming starts a tween at the current value on the UI thread.
      if (next?.[timing]) {
        animation = { from: this.value, to: next.value, duration: next.options.duration, startAt: clock.now() };
      } else {
        current = next;
        animation = undefined;
      }
    },
  };
}
const appState = { currentState: 'active', addEventListener: (_, cb) => {
  appListeners.add(cb);
  return { remove: () => appListeners.delete(cb) };
} };
const update = (patch) => {
  const previous = state;
  state = { ...state, ...patch };
  listeners.forEach((cb) => cb(state, previous));
};
const foreground = (value) => { appState.currentState = value; appListeners.forEach((cb) => cb(value)); };
const ui = vm.createContext({});
function worklet(fn) {
  assert.ok(fn.__workletHash, 'execute the production-transformed UI callback');
  // Worklets 0.13 (SDK 58) serializes closures as arrays; older versions used
  // named objects. Preserve the production representation in the test runtime.
  const arrayClosure = Array.isArray(fn.__closure);
  const names = arrayClosure ? /(?:var|let|const)\s*\[([^\]]*)\]\s*=\s*this\.__closure/.exec(fn.__initData.code)?.[1].split(',') ?? [] : [];
  const closure = arrayClosure ? [] : {};
  for (const [key, value] of Object.entries(fn.__closure ?? {})) {
    assert.ok(!React.isValidElement(value) && !(Array.isArray(value) && value.some(React.isValidElement)),
      'Worklets must not capture React elements or their Fiber owners');
    const name = arrayClosure ? names[Number(key)]?.trim() : key;
    // Non-worklet functions cross as opaque remote references; only runOnJS
    // can call them. Direct invocation on the UI runtime would fail this test.
    closure[key] = ['cancelAnimation', 'runOnJS', 'withTiming'].includes(name) ? value : typeof value === 'function'
      ? value.__workletHash ? worklet(value) : { remote: value }
      : value;
  }
  return vm.runInContext(`(${fn.__initData.code})`, ui).bind({ __closure: closure });
}
const flushJS = () => { while (jsQueue.length) jsQueue.shift()(); };
const Primitive = ({ children }) => React.createElement('div', null, children);
const mocks = {
  react: { ...React, useEffect: (effect) => effects.push(effect) },
  'react-native': { AppState: appState, View: Primitive, Text: Primitive, TextInput: Primitive, Pressable: Primitive,
    StyleSheet: { create: (value) => value } },
  'expo-router': { useFocusEffect: (effect) => focusEffects.push(effect) },
  'expo-haptics': { selectionAsync: async () => {} },
  '@react-native-vector-icons/ionicons': Primitive,
  '@/store/playback-store': { usePlaybackStore: Object.assign(select => select(state), {
    getState: () => state,
    subscribe: (cb) => { listeners.add(cb); return () => listeners.delete(cb); },
  }) },
  '@/components/ui/native-touchable': { NativeTouchable: Primitive },
  'react-native-gesture-handler': { GestureDetector: Primitive, Gesture: { Pan: () => {
    gesture = {};
    const builder = { minDistance: () => builder, enabled: value => { gesture.enabled = value; return builder; } };
    for (const name of ['onTouchesDown', 'onBegin', 'onUpdate', 'onFinalize']) builder[name] = (cb) => {
      gesture[name] = worklet(cb); return builder;
    };
    return builder;
  } } },
  'react-native-reanimated': {
    __esModule: true,
    default: { View: Primitive, createAnimatedComponent: () => Primitive },
    Easing: { linear: (x) => x },
    useReducedMotion: () => true,
    useSharedValue: (value) => React.useRef(sharedValue(value)).current,
    useDerivedValue: (cb) => ({ get value() { return worklet(cb)(); } }),
    useAnimatedStyle: (cb) => { const compute = worklet(cb); styles.push(compute); return compute(); },
    useAnimatedProps: (cb) => worklet(cb)(),
    useEvent: (cb, events, rebuild) => { assert.deepEqual(events, ['onScrollBeginDrag']); assert.equal(rebuild, true); return worklet(cb); },
    cancelAnimation: (shared) => { shared.value = shared.value; },
    withTiming: (value, options) => {
      timings.push({ value, options });
      return { [timing]: true, value, options };
    },
    runOnJS: (cb) => (...args) => jsQueue.push(() => (cb.remote ?? cb)(...args)),
  },
};
// Dispatch a native-shaped touch-down and state-manager failure before starting
// a scrub. Failed or disabled gestures must not run begin/update callbacks.
function beginGesture(event) {
  if (!gesture.enabled) return false;
  let failed = false;
  const touch = { id: 0, x: event.x, y: event.y ?? event.absoluteY,
    absoluteX: event.absoluteX ?? 0, absoluteY: event.absoluteY };
  gesture.onTouchesDown({ allTouches: [touch], changedTouches: [touch], numberOfTouches: 1 }, {
    fail: () => { failed = true; },
  });
  if (failed) {
    gesture.onFinalize(event, false);
    return false;
  }
  gesture.onBegin(event);
  return true;
}

function load(relative) {
  const filename = path.resolve(root, relative);
  if (cache.has(filename)) return cache.get(filename).exports;
  const code = babel.transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, babelrc: false, configFile: false, presets: ['babel-preset-expo'],
    caller: { name: 'metro', platform: 'ios', supportsStaticESM: false }, envName: 'production',
  }).code;
  const module = { exports: {} };
  cache.set(filename, module);
  const localRequire = (name) => {
    if (mocks[name]) return mocks[name];
    if (name.startsWith('@/lib/')) return load(name.replace('@/', '') + '.ts');
    if (name.startsWith('.')) return load(path.relative(root, path.resolve(path.dirname(filename), name + '.ts')));
    return require(name);
  };
  vm.runInThisContext(`(function(require,module,exports,performance){${code}\n})`)(localRequire, module, module.exports, clock);
  return module.exports;
}

// Native scroll interruption hook was removed with the AMLL native port;
// both lyrics styles are WebViews now and own their scroll natively.
const { usePlaybackTimelineClock } = load('components/lyrics/use-playback-timeline-clock.ts');
let position;
renderToStaticMarkup(React.createElement(() => { ({ position } = usePlaybackTimelineClock(100000)); return null; }));
const stopClock = focusEffects.pop()();
assert.equal(timings.at(-1).options.duration, 97000, 'project the anchor before starting the UI clock');
const anchorAnimations = timings.length;
for (let i = 0; i < 120; i++) update({ playbackPosition: 3000 + i * 64 });
assert.equal(timings.length, anchorAnimations, '120 store ticks do not restart the animation');
update({ isPlaying: false, anchorPositionMs: 4000 });
assert.equal(position.value, 4000, 'pause freezes at the new anchor');
foreground('background');
update({ isPlaying: true, anchorPositionMs: 5000 });
assert.equal(timings.length, anchorAnimations, 'background playback does not animate the timeline');
foreground('active');
assert.equal(timings.at(-1).options.duration, 94000, 'foreground projects the latest anchor');
stopClock();
assert.equal(listeners.size + appListeners.size, 0, 'unfocused/unmounted timeline releases subscriptions');

const beforeParkedClock = timings.length;
renderToStaticMarkup(React.createElement(() => { usePlaybackTimelineClock(100000, undefined, false); return null; }));
const stopParkedClock = focusEffects.pop()();
assert.equal(listeners.size + appListeners.size, 0, 'a clipped clock subscribes to neither playback nor AppState');
update({ isPlaying: false, anchorPositionMs: 7500 });
assert.equal(timings.length, beforeParkedClock, 'a clipped clock schedules no tween');
stopParkedClock();
renderToStaticMarkup(React.createElement(() => { ({ position } = usePlaybackTimelineClock(100000)); return null; }));
const stopResumedClock = focusEffects.pop()();
assert.equal(position.value, 7500, 'showing again reads the latest paused position');
assert.equal(timings.length, beforeParkedClock, 'resuming a paused clock does not animate');
stopResumedClock();
update({ isPlaying: true, anchorPositionMs: 5000 });

{
  const reactMock = mocks.react;
  const animationMock = mocks['react-native-reanimated'];
  const originalRef = reactMock.useRef, originalLayout = reactMock.useLayoutEffect;
  const originalShared = animationMock.useSharedValue;
  const refs = [], layout = [];
  let index = 0;
  const shared = sharedValue(0);
  reactMock.useRef = current => refs[index++] ??= { current };
  reactMock.useLayoutEffect = effect => layout.push(effect);
  animationMock.useSharedValue = () => shared;
  const renderWake = enabled => {
    index = 0;
    renderToStaticMarkup(React.createElement(() => { usePlaybackTimelineClock(100000, undefined, enabled); return null; }));
    layout.splice(0).forEach(effect => effect());
    return focusEffects.pop();
  };
  update({ isPlaying: false, anchorPositionMs: 1000 });
  const closeParked = renderWake(false)();
  const attach = renderWake(true);
  assert.equal(shared.value, 1000, 'same-instance wake samples in layout');
  assert.equal(listeners.size, 0, 'passive subscription has deliberately not run');
  update({ anchorPositionMs: 9000 });
  closeParked();
  const closeActive = attach();
  assert.equal(shared.value, 9000, 'attach reconciles a paused seek between layout and passive setup');
  closeActive();
  reactMock.useRef = originalRef;
  reactMock.useLayoutEffect = originalLayout;
  animationMock.useSharedValue = originalShared;
  update({ isPlaying: true, anchorPositionMs: 5000 });
}

const { PlaybackControls } = load('components/lyrics/playback-controls.tsx');
// Find the timeline through the actual controls tree. The fullscreen action
// is also passed through the real render so the worklet boundary sees any
// accidental JSX capture.
const fullscreenActions = React.createElement('button', null, 'Show lyrics');
function findTimeline(node) {
  if (!React.isValidElement(node)) return undefined;
  if (node.props.interactionAllowed && Object.hasOwn(node.props, 'seekEpoch') && node.props.durationMs) return node.type;
  for (const child of React.Children.toArray(node.props.children)) {
    const found = findTimeline(child);
    if (found) return found;
  }
}
let PlaybackTimeline;
function ObserveControls(props) {
  const tree = PlaybackControls.type(props);
  PlaybackTimeline = findTimeline(tree);
  return tree;
}
assert.match(renderToStaticMarkup(React.createElement(ObserveControls, {
  durationMs: 100000, fullscreenAlbumMode: true, fullscreenAlbumProgress: { value: 1 }, fullscreenActions,
})), /Show lyrics/);
assert.ok(PlaybackTimeline, 'Playback controls render the scrub timeline');
let sought = null, preview = null;
let previewAnchor;
const previewListeners = new Set();
const previewPlaybackSource = {
  getSnapshot: () => previewAnchor,
  subscribe(listener) {
    previewListeners.add(listener);
    return () => previewListeners.delete(listener);
  },
};
const interactionAllowed = { value: true };
const interactionCoverage = { value: { originY: 0, top: 0, bottom: 100 } };
styles.length = 0;
renderToStaticMarkup(React.createElement(PlaybackTimeline, {
  durationMs: 100000, seekEpoch: 4, previewPlaybackSource, interactionAllowed, interactionCoverage, onSeek: (value, epoch) => {
    sought = value;
    assert.equal(epoch, 4, 'the transformed release carries the starting playback epoch');
    previewAnchor = { anchorPositionMs: value, anchorMonotonicMs: clock.now(), isPlaying: true };
    previewListeners.forEach(listener => listener());
  }, onScrubPreview: (value, gesture) => { preview = value; assert.equal(gesture.seekEpoch, 4); },
}));
const stopGestureClock = focusEffects.pop()();
let gestureTime = 0;
ui.Date = { now: () => gestureTime };
// Exercise the production-transformed guards rather than just accepting the
// new chain method. An invisible native touch must not queue previews or seeks.
interactionAllowed.value = false;
assert.equal(beginGesture({ x: .1, absoluteY: 50 }), false);
gesture.onBegin({ x: .1, absoluteY: 50 }); // Even a queued native begin is guarded.
assert.equal(jsQueue.length, 0);
assert.equal(preview, null); assert.equal(sought, null);
interactionAllowed.value = true;
interactionCoverage.value = { originY: 0, top: 80, bottom: 100 };
assert.equal(beginGesture({ x: .1, absoluteY: 50 }), false, 'a touch outside the backing coverage fails even if the row has visible pixels');
gesture.onBegin({ x: .1, absoluteY: 50 });
assert.equal(jsQueue.length, 0); assert.equal(preview, null); assert.equal(sought, null);
interactionCoverage.value = { originY: 0, top: 0, bottom: 100 };
// The initial test track is 1px wide; coordinates are normalized ratios.
assert.equal(beginGesture({ x: 0.1, absoluteY: 50 }), true);
assert.equal(styles[1]().transform[0].scaleX, 0.1, 'thumb follows input before JS begins the scrub');
assert.ok(!('width' in styles[1]()), 'scrubbing never animates a layout width');
flushJS();
assert.equal(preview, 10000);
for (let frame = 1; frame <= 120; frame++) {
  gestureTime = frame * 1000 / 120;
  gesture.onUpdate({ x: 0.1 + frame / 240 });
}
assert.equal(jsQueue.length, 4, '120 visual scrub frames queue only four lyric previews on RN');
assert.equal(styles[1]().transform[0].scaleX, 0.6, 'UI thumb movement stays continuous while the preview queue waits');
flushJS();
gesture.onUpdate({ x: 0.6 });
gesture.onFinalize({ x: 0.9 }, true);
assert.equal(styles[1]().transform[0].scaleX, 0.9, 'release is painted before the seek crosses to JS');
flushJS();
assert.equal(sought, 90000, 'seek uses release position even when final preview was throttled');
assert.equal(preview, null);
assert.notEqual(state.anchorPositionMs, sought, 'seeking leaves the authoritative anchor alone');
assert.equal(styles[1]().transform[0].scaleX, 0.9, 'the optimistic clock takes over without a React render');
playbackTime += 100;
assert.equal(styles[1]().transform[0].scaleX, 0.901, 'the optimistic clock advances while confirmation is pending');
update({ anchorPositionMs: 90100, anchorMonotonicMs: clock.now() });
previewAnchor = undefined;
previewListeners.forEach(listener => listener());
assert.equal(styles[1]().transform[0].scaleX, 0.901, 'confirmation hands off to the source clock at the same position');
playbackTime += 100;
assert.equal(styles[1]().transform[0].scaleX, 0.902, 'accepted seeks immediately resume following playback without a 1.2s hold');
sought = null;
assert.equal(beginGesture({ x: 0.2, absoluteY: 50 }), true);
gesture.onFinalize({ x: 0.3 }, false);
flushJS();
assert.equal(sought, null, 'cancelled gestures do not seek');
assert.equal(beginGesture({ x: .2, absoluteY: 50 }), true); flushJS();
interactionAllowed.value = false;
gesture.onFinalize({ x: .3, absoluteY: 50 }, true); flushJS();
assert.equal(sought, null, 'losing row eligibility cancels a native success instead of seeking invisibly');
assert.equal(preview, null);
interactionAllowed.value = true;
for (const success of [false, true]) {
  assert.equal(beginGesture({ x: .2, absoluteY: 50 }), true); flushJS();
  gestureTime += 220;
  gesture.onUpdate({ x: .25 });
  gesture.onFinalize({ x: .3 }, success);
  assert.equal(jsQueue.length, 2);
  const delayedUpdate = jsQueue.shift();
  const delayedFinal = jsQueue.shift();
  assert.equal(beginGesture({ x: .4, absoluteY: 50 }), true); flushJS();
  delayedUpdate();
  delayedFinal();
  assert.equal(preview, 40000, 'Old callbacks cannot change or clear the newer preview');
  assert.equal(sought, null, 'An old release cannot dispatch a seek');
  gesture.onFinalize({ x: .5 }, true); flushJS();
  assert.equal(sought, 50_000, 'Only the current drag seeks, at its exact release coordinate');
  assert.equal(preview, null);
  sought = null;
}
stopGestureClock();
assert.equal(previewListeners.size, 0, 'the timeline unsubscribes from optimistic anchors on blur');
// Exercise production-transformed disabled timeline callbacks as well as the
// native gesture gate. A stale queued finalization must never submit a seek.
sought = null;
renderToStaticMarkup(React.createElement(PlaybackTimeline, {
  controlsDisabled: true, durationMs: 100000, onSeek: value => { sought = value; },
  onScrubPreview: value => { preview = value; },
}));
const stopDisabledClock = focusEffects.pop()();
assert.equal(gesture.enabled, false, 'unavailable playback disables the native seek gesture');
assert.equal(beginGesture({ x: .9, absoluteY: 50 }), false, 'disabled native gesture never dispatches begin');
gesture.onFinalize({ x: 0.9 }, true); flushJS();
assert.equal(sought, null, 'queued accessibility/gesture finalization cannot submit disabled seek');
assert.equal(preview, null);
stopDisabledClock();


const { addHighRefreshRate } = require('../plugins/with-high-refresh-rate');
const template = 'class MainActivity : ReactActivity() {\n  override fun onCreate(savedInstanceState: Bundle?) { super.onCreate(null) }\n}\n';
const generated = addHighRefreshRate(template);
assert.equal(addHighRefreshRate(generated), generated, 'Android prebuild is idempotent');
assert.ok(generated.includes('super.onWindowFocusChanged(hasFocus)'));
assert.ok(generated.includes('attributes.preferredRefreshRate = 0f'));

// Exercise the actual Zustand packet handler with deterministic wall/monotonic
// clocks. Only platform/persistence services and the timeout scheduler are stubbed.
const packetTime = { wall: 100000, mono: 1000 };
const storeFilename = path.join(root, 'store/playback-store.ts');
const storeCode = babel.transformSync(fs.readFileSync(storeFilename, 'utf8'), {
  filename: storeFilename, babelrc: false, configFile: false, presets: ['babel-preset-expo'],
  caller: { name: 'metro', platform: 'ios', supportsStaticESM: false }, envName: 'production',
}).code;
const storeModule = { exports: {} };
let scheduledClock;
const storeRequire = (name) => {
  if (name === 'react-native') return { AppState: { currentState: 'active' }, Platform: { OS: 'web' } };
  if (name === '@/lib/lyrics-enrich') return { enrichLyrics: (lines) => lines };
  if (name === '@/lib/network' || name === '@/lib/bridge-settings') return {};
  if (name.startsWith('@/lib/')) return load(name.replace('@/', '') + '.ts');
  return require(name);
};
vm.runInThisContext(`(function(require,module,exports,Date,performance,setTimeout,clearTimeout,__DEV__){${storeCode}\n})`)(
  storeRequire, storeModule, storeModule.exports, { now: () => packetTime.wall },
  { now: () => packetTime.mono }, (callback, delay) => {
    scheduledClock = { callback, delay };
    return scheduledClock;
  }, handle => { if (scheduledClock === handle) scheduledClock = undefined; }, false,
);
const actualStore = storeModule.exports.usePlaybackStore;
const ingest = (patch = {}) => actualStore.getState().ingestPacket({
  type: 'playback', trackId: 'song-a', title: 'Test', artist: 'Test', durationMs: 180000,
  positionMs: 2000 + packetTime.mono - 1000, isPlaying: true, timestamp: packetTime.wall, ...patch,
}, 'desktop');
assert.equal(ingest().trackChanged, true);
for (let i = 0; i < 20; i++) {
  packetTime.wall += 1000;
  packetTime.mono += 1000;
  const expected = 2000 + packetTime.mono - 1000;
  ingest({ positionMs: expected + (i % 2 ? -60 : 60) });
  assert.equal(actualStore.getState().anchorPositionMs, 2000, 'packet jitter preserves the render anchor');
  assert.equal(actualStore.getState().anchorMonotonicMs, 1000);
  assert.equal(actualStore.getState().playbackPosition, expected, 'packet jitter cannot snap the clock');
}
ingest({ positionMs: 22120 });
assert.equal(actualStore.getState().anchorPositionMs, 22120, 'real drift beyond the deadband updates the anchor');
assert.equal(ingest({ positionMs: 60000 }).seekDetected, true);
assert.equal(actualStore.getState().playbackPosition, 60000, 'large seeks apply immediately');
ingest({ positionMs: 60020, isPlaying: false });
assert.equal(actualStore.getState().playbackPosition, 60020, 'pause applies even a small correction exactly');
ingest({ positionMs: 60030 });
assert.equal(actualStore.getState().anchorPositionMs, 60030, 'resume creates a fresh anchor');
assert.equal(ingest({ trackId: 'song-b', positionMs: 60040 }).trackChanged, true);
assert.equal(actualStore.getState().anchorPositionMs, 60040, 'new tracks bypass the old clock deadband');
storeModule.exports.stopPlaybackClock();
storeModule.exports.startPlaybackClock();
assert.equal(scheduledClock, undefined, 'A track past the previous cutoff needs no timer');
storeModule.exports.stopPlaybackClock();
const startedAt = packetTime.mono;
actualStore.setState({ isPlaying: true, anchorPositionMs: 0, playbackPosition: 0,
  anchorMonotonicMs: startedAt, currentTrack: { id: 'long-song', durationMs: 720000 } });
let clockNotifications = 0;
const unsubscribeClock = actualStore.subscribe(() => clockNotifications++);
storeModule.exports.startPlaybackClock();
assert.equal(scheduledClock.delay, 3001);
storeModule.exports.stopPlaybackClock();
assert.equal(scheduledClock, undefined, 'Background clears the threshold timer');
storeModule.exports.startPlaybackClock();
packetTime.mono = startedAt + 3000;
assert.equal(storeModule.exports.getLivePlaybackPosition(), 3000);
assert.equal(clockNotifications, 0);
packetTime.mono = startedAt + 3001;
assert.equal(storeModule.exports.getLivePlaybackPosition(), 3001, 'Actions project even before the scheduled update');
scheduledClock.callback();
assert.equal(actualStore.getState().playbackPosition, 3001);
assert.equal(scheduledClock, undefined, 'Cutoff publication does not schedule recurring work');
packetTime.mono = startedAt + 600000;
assert.equal(clockNotifications, 1, 'Ten virtual minutes have one cutoff notification and zero diagnostic ticks');
assert.equal(storeModule.exports.getLivePlaybackPosition(), 600000, 'Fresh time remains available on demand');
unsubscribeClock();
storeModule.exports.stopPlaybackClock();
assert.equal(ingest({ trackId: 'long-song', durationMs: 720000, positionMs: 1000 }).seekDetected, true);
storeModule.exports.startPlaybackClock();
assert.equal(scheduledClock.delay, 2001, 'Backward seek rearms the cutoff');
storeModule.exports.stopPlaybackClock();
packetTime.mono += 2001;
storeModule.exports.startPlaybackClock();
assert.equal(actualStore.getState().playbackPosition, 3001, 'Foreground reconciliation publishes a crossed cutoff immediately');
assert.equal(scheduledClock, undefined);
storeModule.exports.stopPlaybackClock();
console.log('Measured virtual-time budget: one previous-track cutoff publication and zero diagnostic clock updates per ten minutes.');
const scrub = load('lib/scrub-preview.ts').createScrubPreview();
let shellUpdates = 0;
let rendererUpdates = 0;
const stopShell = scrub.subscribeToActivity(() => shellUpdates++);
const stopRenderer = scrub.subscribe(() => rendererUpdates++);
const previewInterval = 220;
scrub.setPosition(0);
assert.equal(scrub.isActive(), true, 'Zero is a valid drag position');
for (let elapsed = previewInterval; elapsed <= 10000; elapsed += previewInterval) {
  scrub.setPosition(elapsed);
}
scrub.setPosition(9900);
assert.equal(scrub.getSnapshot(), 9900);
scrub.setPosition(null);
assert.equal(scrub.isActive(), false);
assert.equal(scrub.getSnapshot(), null);
assert.equal(rendererUpdates, 47);
assert.equal(shellUpdates, 2);
stopShell();
stopRenderer();
scrub.setPosition(1);
assert.equal(shellUpdates, 2, 'Unmounted controls receive no more drag events');
assert.equal(rendererUpdates, 47);
let epoch = 1;
let pendingSeek;
const pendingSeekListeners = new Set();
const scoped = load('lib/scrub-preview.ts').createScrubPreview(() => epoch === 1, {
  getSnapshot: () => pendingSeek,
  subscribe(listener) {
    pendingSeekListeners.add(listener);
    return () => pendingSeekListeners.delete(listener);
  },
});
const snapshots = [];
let latest = scoped.getSnapshot();
const unsubscribeScoped = scoped.subscribe(() => {
  const next = scoped.getSnapshot();
  if (next !== latest) snapshots.push(next);
  latest = next;
});
scoped.setPosition(10_000);
pendingSeek = 12_000;
pendingSeekListeners.forEach(listener => listener());
scoped.setPosition(null);
assert.deepEqual(snapshots, [10_000, 12_000],
  'A release exposes the pending seek directly without publishing a real-clock gap');
pendingSeek = undefined;
pendingSeekListeners.forEach(listener => listener());
assert.deepEqual(snapshots, [10_000, 12_000, null], 'Confirmation or rejection releases the preview');
scoped.setPosition(20_000);
epoch++;
assert.equal(scoped.getSnapshot(), null, 'An old same-track seek epoch cannot expose its drag before an effect');
scoped.setPosition(25_000);
assert.equal(scoped.getSnapshot(), null, 'A queued old-epoch callback cannot publish');
unsubscribeScoped();
assert.equal(pendingSeekListeners.size, 0);
const sameEpoch = load('lib/scrub-preview.ts').createScrubPreview();
const event = (token, phase) => ({ token, phase, seekEpoch: 4 });
assert.equal(sameEpoch.fromGesture(10_000, event('one', 'begin')), true);
assert.equal(sameEpoch.fromGesture(20_000, event('two', 'begin')), true);
assert.equal(sameEpoch.fromGesture(null, event('one', 'end')), false);
assert.equal(sameEpoch.fromGesture(15_000, event('one', 'update')), false);
assert.equal(sameEpoch.owns('one'), false);
assert.equal(sameEpoch.getSnapshot(), 20_000);
assert.equal(sameEpoch.owns('two'), true);
assert.equal(sameEpoch.fromGesture(null, event('two', 'end')), true);
assert.equal(sameEpoch.getSnapshot(), null);
console.log('Synthetic 10-second scrub: 47 renderer position notifications and two player-shell activity notifications (prior value-per-sample state: 47 updates).');
console.log('Playback performance checks passed: anchor-only clock, focus/background cleanup, immediate scrub feedback, exact release seek, cancellation, transform fill, Android prebuild, and real packet jitter/seek/track changes.');
