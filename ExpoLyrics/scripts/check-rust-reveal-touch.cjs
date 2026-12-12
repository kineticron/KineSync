const assert = require('node:assert/strict');
const { createRustLyricsGesture, LONG_PRESS_MS, DRAG_SLOP } = require('../lib/rust-lyrics-gesture');
function fixture({ reveal = true, following = true } = {}) {
  let now = 0, hidden = true;
  const calls = { hit: 0, reveal: 0, press: 0, long: 0, footer: 0, follow: [], scroll: [], fling: [], timers: [] };
  const gesture = createRustLyricsGesture({
    shouldRevealTap: pageY => reveal && hidden && pageY >= 600,
    hitTest: () => { calls.hit++; return 0; },
    tapEnabled: () => true,
    setFollowing: value => { following = value; calls.follow.push(value); },
    onAutoFollowChange() {},
    onUserInteraction: () => { hidden = false; calls.reveal++; },
    onLinePress: () => calls.press++, onLineLongPress: () => calls.long++,
    onFooterPress: () => calls.footer++,
    scrollBy: value => calls.scroll.push(value), fling: value => calls.fling.push(value),
    now: () => now, setTimer: fn => { calls.timers.push(fn); return fn; }, clearTimer() {},
  });
  return { gesture, calls, tick: ms => { now += ms; }, show: () => { hidden = false; }, following: () => following };
}
// Exercise the mounted view through the PanResponder and native view props.
const { createLoader } = require('./test-support/behavior/module.cjs');
const { createComponentHost, jsxRuntime, nodes } = require('./test-support/behavior/component.cjs');

function mountView(os, abiVersion = 12) {
  let nativeViewLoads = 0;
  const { react, render } = createComponentHost();
  const line = { lineStartTime: 1000, lineEndTime: 1500, syllables: [{ text: 'Test', startTime: 1000, endTime: 1500 }] };
  const calls = { hit: [], reveal: 0, press: [], follow: [], fling: [], reserve: [] };
  const loaded = createLoader({
    react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      Platform: { OS: os }, View: 'View', Text: 'Text', StyleSheet: { create: styles => styles },
      useWindowDimensions: () => ({ width: 390, height: 844 }),
      PanResponder: { create: panHandlers => ({ panHandlers }) },
    },
    'expo-modules-core': {
      requireOptionalNativeModule: () => ({ abiVersion: () => abiVersion }),
      requireNativeViewManager: name => {
        nativeViewLoads++;
        assert.equal(name, 'KineSyncRustLyrics');
        return 'RustSurface';
      },
    },
    '@/store/playback-store': {},
    './static-lyrics-view': {},
    './rust-fps-overlay': {},
  }, { process: { env: {} }, __DEV__: abiVersion === 11 })('components/lyrics/rust/rust-lyrics-view.tsx').exports;
  const { RustLyricsView } = loaded;
  const props = {
    active: true, demoInteractive: true, demoLyrics: [line], tapToSeekEnabled: true,
    shouldRevealTap: pageY => pageY >= 600,
    onUserInteraction: () => calls.reveal++,
    onLinePress: value => calls.press.push(value),
  };
  const draw = () => nodes(render(RustLyricsView, props));
  const rendered = draw();
  if (abiVersion === 11) {
    assert.equal(loaded.rustLyricsAvailable, false, 'ABI11 must remain incompatible');
    assert.equal(nativeViewLoads, 0, 'ABI11 must not request a native view manager');
    assert.ok(!rendered.some(node => node.type === 'RustSurface'), 'ABI11 must not render a native surface');
    assert.ok(!rendered.some(node => node.props.onPanResponderGrant), 'ABI11 must not attach responder handlers');
    const message = rendered.filter(node => node.type === 'Text')
      .flatMap(node => [node.props.children].flat(Infinity)).filter(value => typeof value === 'string').join('');
    assert.ok(message.includes('Use a KineSync build with the compatible Rust lyrics module. Expo Go is unsupported.'),
      'ABI11 must show the compatible-build error');
    return;
  }
  assert.equal(loaded.rustLyricsAvailable, true, 'ABI12 must be available');
  assert.equal(nativeViewLoads, 1, 'ABI12 must request the native view manager exactly once');
  const surface = rendered.find(node => node.type === 'RustSurface');
  assert.ok(surface, 'Timed demo must render the native surface');
  surface.props.ref.current = {
    hitTest: async (...coords) => { calls.hit.push(coords); return 0; },
    setFollowing: async value => calls.follow.push(value),
    reserveTouchEpoch: async (...args) => calls.reserve.push(args),
    scrollBy: async () => {},
    fling: async value => calls.fling.push(value),
  };
  assert.ok(!draw().some(node => node.props.onPanResponderGrant), 'Touch waits for a ready surface');
  surface.props.onStatus({ nativeEvent: { state: 'ready', generation: JSON.parse(surface.props.trackJson).generation } });
  calls.follow.length = 0;
  const target = draw().find(node => node.props.onPanResponderGrant);
  assert.ok(target, 'Ready surface must attach its PanResponder handlers');
  return { handlers: target.props, calls, line };
}
module.exports = (async () => {
  for (const enabled of [true, false]) {
    const { createRustLyricsFollow } = require('../lib/rust-lyrics-follow');
    const follow = createRustLyricsFollow(); follow.sync('track', true);
    const before = follow.issue(enabled, 1);
    const nativeFloor = before.epoch + 1; // touchesBegan invalidates prior releases.
    const sent = [];
    const gesture = createRustLyricsGesture({
      shouldRevealTap: () => true,
      reserveTouchEpoch: () => { follow.issue(follow.desired, 1, true); },
      hitTest: () => { throw Error('reveal tap must not hit-test'); },
      setFollowing: value => sent.push(value), scrollBy() {}, tapEnabled: () => true,
      onLinePress() {}, onLineLongPress() {}, onAutoFollowChange() {}, onUserInteraction() {},
    });
    gesture.grant(100, 0, 700); gesture.release();
    assert.equal(follow.desired, enabled);
    assert.deepEqual(sent, [], 'epoch reservation sends no native follow/grace command');
    assert.ok(follow.issue(true, 1).epoch > nativeFloor, 'next explicit resume passes the native epoch floor');
  }
  for (const following of [true, false]) for (const y of [600, 601, 999]) {
    const h = fixture({ following });
    h.gesture.grant(100, 0, y);
    assert.equal(h.calls.hit, 0, 'reveal touches never query rows or footer hit targets');
    assert.deepEqual(h.calls.follow, [], 'grant never changes the prior follow/grace state');
    h.show(); // Another event can reveal controls before this touch releases.
    h.tick(LONG_PRESS_MS - 1); h.gesture.release();
    assert.equal(h.calls.reveal, 1, 'latched bottom tap only reveals controls');
    assert.equal(h.following(), following);
    assert.deepEqual([h.calls.press, h.calls.long, h.calls.footer], [0, 0, 0]);
  }
  for (const duration of [LONG_PRESS_MS, LONG_PRESS_MS + 1000]) {
    const h = fixture(); h.gesture.grant(100, 0, 600); h.tick(duration); h.gesture.release();
    assert.deepEqual([h.calls.reveal, h.calls.hit, h.calls.press, h.calls.long, h.calls.footer], [0, 0, 0, 0, 0]);
    assert.deepEqual(h.calls.follow, [], 'a bottom hold does not disable autoscroll');
    assert.equal(h.calls.timers.length, 0, 'no delayed row-selection callback exists');
  }
  for (const [dx, dy] of [[0, 10], [10, 0], [3, 3], [-10, -10]]) {
    const h = fixture(); h.gesture.grant(100, 0, 700); h.gesture.move(dy, dx);
    assert.deepEqual(h.calls.follow, [false], 'actual move takes normal drag ownership');
    h.gesture.release();
    assert.equal(h.calls.fling.length, 1, 'drag follows the existing release path');
    assert.equal(h.calls.reveal, 1, 'only drag ownership reports interaction, never a second tap');
    assert.deepEqual([h.calls.hit, h.calls.press, h.calls.long, h.calls.footer], [0, 0, 0, 0]);
  }
  for (const os of ['ios', 'android']) {
    mountView(os, 11);
    const event = { nativeEvent: { locationY: 100, locationX: 20, pageY: 700 } };
    const { handlers, calls } = mountView(os);
    handlers.onPanResponderGrant(event);
    handlers.onPanResponderMove({}, { dy: 0, dx: 10 });
    handlers.onPanResponderRelease();
    assert.deepEqual(calls.hit, [], 'Reveal policy receives page coordinates');
    assert.deepEqual(calls.follow, [false], 'Horizontal movement takes drag ownership');
    assert.equal(calls.fling.length, os === 'android' ? 1 : 0, 'UIKit owns the iOS fling');
    assert.equal(calls.reserve.length, os === 'android' ? 1 : 0);

    const terminated = mountView(os);
    terminated.handlers.onPanResponderGrant(event);
    terminated.handlers.onPanResponderTerminate();
    terminated.handlers.onPanResponderRelease();
    assert.equal(terminated.calls.reveal, 0);
    assert.deepEqual(terminated.calls.follow, []);

    const seek = mountView(os);
    seek.handlers.onPanResponderGrant({ nativeEvent: { ...event.nativeEvent, pageY: 599 } });
    for (let i = 0; i < 10; i++) await Promise.resolve();
    seek.handlers.onPanResponderRelease();
    assert.deepEqual(seek.calls.hit, [[20, 100]], 'Native hit testing receives local coordinates');
    assert.deepEqual(seek.calls.press, [seek.line]);
  }
  const slight = fixture(); slight.gesture.grant(100, 0, 600); slight.gesture.move(0, DRAG_SLOP); slight.gesture.release();
  assert.equal(slight.calls.reveal, 1, 'movement at the slop boundary remains a tap');
  assert.deepEqual(slight.calls.follow, []);
  const cancel = fixture(); cancel.gesture.grant(100, 0, 700); cancel.gesture.terminate(); cancel.gesture.release(); cancel.tick(1000);
  assert.equal(cancel.calls.reveal, 0); assert.deepEqual(cancel.calls.follow, []);
  const dragCancel = fixture(); dragCancel.gesture.grant(100, 0, 700); dragCancel.gesture.move(10, 0); dragCancel.gesture.terminate(); dragCancel.gesture.release();
  assert.deepEqual(dragCancel.calls.fling, [0], 'drag cancellation retains the normal rebound handoff');
  for (const reveal of [true, false]) {
    const h = fixture({ reveal }); h.gesture.grant(100, 0, 599);
    await Promise.resolve(); await Promise.resolve();
    h.gesture.release();
    assert.equal(h.calls.press, 1, 'taps above the boundary retain normal seek');
    assert.deepEqual(h.calls.follow, [false, true]);
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
