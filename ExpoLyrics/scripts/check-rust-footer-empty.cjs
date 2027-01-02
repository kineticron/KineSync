// Host view and packet behavior plus a Rust first-frame source contract. Native first-frame presentation requires a device.
/* Execute the production Rust view, preparation and gesture callbacks with store
 * snapshots. Native scheduling and GPU pixels are checked separately. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync, transformSync } = require('esbuild');
const app = path.resolve(__dirname, '..');
const preparation = buildSync({ entryPoints: [path.join(app, 'lib/rust-lyrics-preparation.ts')], bundle: true, platform: 'node', format: 'cjs', write: false,
  tsconfig: path.join(app, 'tsconfig.json') }).outputFiles[0].text;
const prepared = { exports: {} };
vm.runInNewContext(preparation, { module: prepared, exports: prepared.exports, require, Intl });
const timingSource = buildSync({ entryPoints: [path.join(app, 'lib/lyrics-timing.ts')], bundle: true, platform: 'node', format: 'cjs', write: false,
  tsconfig: path.join(app, 'tsconfig.json') }).outputFiles[0].text;
const timing = { exports: {} };
vm.runInNewContext(timingSource, { module: timing, exports: timing.exports, require, Intl });
const staticSource = buildSync({ entryPoints: [path.join(app, 'components/lyrics/rust/static-lyrics-view.tsx')],
  bundle: true, platform: 'node', format: 'cjs', jsx: 'automatic', write: false,
  external: ['react', 'react-native'], tsconfig: path.join(app, 'tsconfig.json') }).outputFiles[0].text;
const compiled = transformSync(fs.readFileSync(path.join(app, 'components/lyrics/rust/rust-lyrics-view.tsx'), 'utf8'), { loader: 'tsx', format: 'cjs', jsx: 'automatic' }).code;
let state;
let gesture;
let seek = [];
const opened = [];
const jsx = (type, props) => ({ type, props: props || {} });
const gestureModule = require('../lib/rust-lyrics-gesture.js');
const { createRustLyricsGesture } = gestureModule;
let hooks = [];
let hookIndex = 0;
const storeListeners = new Set();
function subscribeStore(listener) {
  storeListeners.add(listener);
  return () => { storeListeners.delete(listener); };
}
const react = {
  memo: fn => fn,
  useMemo(fn, deps) {
    const index = hookIndex++;
    const previous = hooks[index];
    if (!previous || !deps || previous.deps?.length !== deps.length ||
      deps.some((dep, i) => !Object.is(dep, previous.deps[i]))) {
      hooks[index] = { value: fn(), deps };
    }
    return hooks[index].value;
  },
  useCallback: fn => fn,
  useRef(current) { return hooks[hookIndex++] ??= { current }; },
  useState(initial) {
    const slot = hooks[hookIndex++] ??= { value: typeof initial === 'function' ? initial() : initial };
    return [slot.value, next => { slot.value = typeof next === 'function' ? next(slot.value) : next; }];
  },
  useSyncExternalStore(subscribe, getSnapshot) {
    const index = hookIndex++;
    if (hooks[index]?.subscribe !== subscribe) {
      hooks[index]?.unsubscribe();
      const slot = { subscribe, snapshot: getSnapshot() };
      slot.unsubscribe = subscribe(() => { slot.snapshot = getSnapshot(); });
      hooks[index] = slot;
    }
    return hooks[index].snapshot = getSnapshot();
  },
  useEffect: () => {},
  useLayoutEffect: () => {},
};
const imports = {
  react,
  'react/jsx-runtime': { jsx, jsxs: jsx },
  'react-native': { View: 'View', Text: 'Text', Pressable: 'Pressable', ScrollView: 'ScrollView', Platform: { OS: 'ios' }, AppState: {},
    StyleSheet: { create: x => x }, useWindowDimensions: () => ({ width: 390, height: 640 }),
    Linking: { openURL: url => { opened.push(url); return Promise.resolve(); } }, PanResponder: { create: handlers => ({ panHandlers: handlers }) } },
  'expo-modules-core': { requireOptionalNativeModule: () => ({ abiVersion: () => 14, monotonicMs: () => 1000 }), requireNativeViewManager: () => 'NativeView' },
  '@/store/playback-store': { usePlaybackStore: Object.assign(select => select(state), { getState: () => state, subscribe: subscribeStore }) },
  '@/lib/lrc-red-link': require('../lib/lrc-red-link.js'),
  '@/lib/rust-lyrics-protocol': require('../lib/rust-lyrics-protocol.js'),
  '@/lib/rust-lyrics-preparation': prepared.exports,
  '@/lib/rust-lyrics-follow': require('../lib/rust-lyrics-follow.js'),
  '@/lib/rust-lyrics-gesture': { ...gestureModule, createRustLyricsGesture: options => {
    gesture = createRustLyricsGesture({ ...options, setTimer: () => 1, clearTimer: () => {} }); return gesture;
  } },
  '@/constants/player-layout': { LANDSCAPE_FONT_SCALE: 0.8 },
  '@/lib/lyrics-timing': timing.exports,
  '@/lib/lyrics-arrival-trace': { arrivalHandle: () => undefined },
  '@/lib/rust-frame-trace': {},
  './rust-fps-overlay': { RustFpsOverlay: 'RustFpsOverlay' },
};
const mod = { exports: {} };
const staticView = { exports: {} };
const requireStub = id => { assert.ok(imports[id], id); return imports[id]; };
let holdTimer = null;
vm.runInNewContext(staticSource, { module: staticView, exports: staticView.exports, require: requireStub, Intl, performance, URL,
  setTimeout: (run, ms) => (holdTimer = { run, ms }), clearTimeout: timer => { if (timer && timer === holdTimer) holdTimer = null; } });
imports['./static-lyrics-view'] = staticView.exports;
vm.runInNewContext(compiled, { module: mod, exports: mod.exports, require: requireStub, process: { env: {} }, __DEV__: true, performance, console });
function nodes(node) {
  if (node == null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  return [node, ...nodes(node.props?.children)];
}
const line = { lineStartTime: 0, lineEndTime: 1000, syllables: [{ text: 'Word', startTime: 0, endTime: 1000 }] };
const initial = { currentTrack: { id: 'fixture' }, lyrics: [], lyricsMetadata: {}, lyricsSource: '', lyricsStatusMessage: '', lyricsStyle: 'spicy', showTranslatedText: true, showRustDebugOverlay: false };
const staticLine = { lineStartTime: 0, lineEndTime: 0, syllables: [{ text: 'Plain text', startTime: 0, endTime: 0 }] };
const partialLine = { lineStartTime: 0, lineEndTime: 4000, syllables: [{ text: 'First', startTime: 0, endTime: 4000 }] };
let renderedState;
const render = (props = {}) => {
  if (renderedState !== state) {
    for (const hook of hooks) hook?.unsubscribe?.();
    hooks = [];
  }
  renderedState = state;
  hookIndex = 0;
  return nodes(mod.exports.RustLyricsView({ active: true, tapToSeekEnabled: false,
    onCreditsTimestampPress: position => seek.push(position), ...props }));
};
const renderPortrait = (props = {}) => render({
  renderContainer: (content, hasTimedNativeSurface) => jsx('PortraitContainer', { hasTimedNativeSurface, children: content }),
  ...props,
});
assert.equal(timing.exports.shouldHideTimedRenderer([staticLine], 'spicy-lyrics-static', undefined), true, 'zero timing hides without an untimed flag');
assert.equal(timing.exports.shouldHideTimedRenderer([partialLine, staticLine], 'spicy-lyrics-syllable', undefined), false, 'one valid line keeps partial timing usable');
assert.equal(timing.exports.selectTimedLyricLines([partialLine, staticLine]).length, 1, 'invalid rows are filtered from partial timing');
state = { ...initial, lyrics: [staticLine], lyricsSource: 'spicy-lyrics-static' };
const staticRender = renderPortrait();
assert.equal(staticRender[0].props.hasTimedNativeSurface, false, 'plain lyrics keep their exit');
const plainView = staticRender.find(n => n.type === staticView.exports.StaticLyricsView);
assert.ok(plainView, 'static Spicy lyrics use the React Native view');
assert.equal(plainView.props.lines, state.lyrics);
assert.ok(!staticRender.some(n => n.type === 'NativeView'), 'static Spicy lyrics do not mount the Rust surface');
const plainContent = nodes(plainView.type(plainView.props));
assert.equal(plainContent[0].type, 'ScrollView');
assert.ok(plainContent.some(n => n.type === 'Text' && n.props.children === 'Plain text'));
assert.equal(plainView.props.translationScale, 1);
{
  const held = [];
  const draw = props => nodes(plainView.type({ ...renderPortrait({ onLineLongPress: line => held.push(line), shouldRevealTap: y => y > 600, ...props })
    .find(n => n.type === staticView.exports.StaticLyricsView).props }));
  const at = (pageX, pageY) => ({ nativeEvent: { pageX, pageY } });
  for (const [move, y, props, expected] of [[9, 100, {}, 1], [11, 100, {}, 0], [0, 700, {}, 0], [0, 100, { onLineLongPress: undefined }, 0]]) {
    const view = draw(props);
    held.length = 0;
    holdTimer = null;
    view.find(n => n.type === 'View' && n.props.onTouchStart).props.onTouchStart(at(50, y));
    view[0].props.onTouchStart(at(50, y));
    view[0].props.onTouchMove(at(50, y + move));
    if (expected) assert.equal(holdTimer.ms, 2000);
    holdTimer?.run();
    view[0].props.onTouchEnd(at(50, y + move));
    assert.equal(held.length, expected, `plain lyric hold moved ${move} at ${y}`);
    if (expected) assert.equal(held[0], state.lyrics[0]);
  }
}
const translationTheme = (translationSize, translationWholeLine) =>
  ({ theme: { highlight: '', size: 100, surrounding: 60, translationSize, translationWholeLine } });
const resizedStatic = renderPortrait(translationTheme(140, false)).find(n => n.type === staticView.exports.StaticLyricsView);
assert.equal(resizedStatic.props.translationScale, 1.4, 'plain lyrics use the saved translation size');
for (const lyricsStyle of ['spicy', 'amll']) {
  state = { ...initial, lyricsStyle, lyrics: [{ ...partialLine, translatedText: 'Premier' }] };
  const packet = theme => JSON.parse(render(theme).find(n => n.type === 'NativeView').props.trackJson);
  const before = packet();
  assert.deepEqual(before.settings.translation, { scale: 1, whole_line: false });
  const larger = packet(translationTheme(140, false));
  assert.deepEqual(larger.settings.translation, { scale: 1.4, whole_line: false }, 'a saved size reaches a mounted view');
  const whole = packet(translationTheme(140, true));
  assert.deepEqual(whole.settings.translation, { scale: 1.4, whole_line: true });
  assert.ok(before.generation < larger.generation && larger.generation < whole.generation, 'each change revises the packet');
}
state = { ...initial, lyrics: [partialLine, staticLine], lyricsSource: 'spicy-lyrics-syllable' };
const partialPacket = JSON.parse(render().find(n => n.type === 'NativeView').props.trackJson);
assert.ok(partialPacket.lines.length > 0, 'partial timed data remains renderable');
let previousGeneration = 0;
for (const debug of [false, true]) {
  for (const snapshot of [
    { lyricsStatusMessage: 'Loading best lyrics source on mobile...' },
    { lyricsMetadata: { instrumental: true }, lyricsSource: 'Spicy' },
    { lyricsStatusMessage: 'Lyrics unavailable' },
    {},
    { lyrics: [line] },
    { lyricsMetadata: { instrumental: true } },
  ]) {
    state = { ...initial, ...snapshot, showRustDebugOverlay: debug };
    const portrait = renderPortrait();
    const view = portrait.find(n => n.type === 'NativeView');
    assert.ok(view, 'native content must mount with FPS overlay on or off, including zero rows');
    const packet = JSON.parse(view.props.trackJson);
    assert.ok(packet.generation > previousGeneration, 'status-only changes replace native state');
    previousGeneration = packet.generation;
    if (!state.lyrics.length) {
      assert.equal(portrait[0].props.hasTimedNativeSurface, false, 'the empty native scene keeps its exit');
      assert.equal(packet.lines.length, 0);
      assert.equal(packet.empty.title, state.lyricsMetadata.instrumental ? 'This song is an instrumental' : 'No synced lyrics yet');
      assert.equal(packet.empty.subtitle, state.lyricsStatusMessage || `Source: ${state.lyricsSource || 'unavailable'}`);
    } else {
      assert.equal(portrait[0].props.hasTimedNativeSurface, true, 'a mounted timed surface opts out before native readiness');
      assert.equal(packet.empty, undefined);
    }
  }
}
state = { ...initial, lyrics: [line] };
const playerFallback = jsx('ListeningEmptyState', {});
const fallback = renderPortrait({ fallbackContent: playerFallback });
assert.equal(fallback[0].props.children, playerFallback, 'player fallback renders through the same container');
assert.equal(fallback[0].props.hasTimedNativeSurface, false);
assert.ok(!fallback.some(n => n.type === 'NativeView'), 'player fallback ignores retained timed packets');
const failingSurface = renderPortrait().find(n => n.type === 'NativeView');
failingSurface.props.onStatus({ nativeEvent: { state: 'error', generation: JSON.parse(failingSurface.props.trackJson).generation } });
const failure = renderPortrait();
assert.equal(failure[0].props.hasTimedNativeSurface, false, 'the error fallback keeps its exit');
assert.ok(!failure.some(n => n.type === 'NativeView'), 'a native error removes the timed surface');

async function tap(target, url, provider = undefined, songUrl = undefined) {
  state = { ...initial, lyrics: [line], lyricsMetadata: { attribution: { provider, url: songUrl, maker: { username: 'maker', url }, uploader: { username: 'uploader', url } } } };
  const rendered = render();
  const view = rendered.find(n => n.type === 'NativeView');
  const packet = JSON.parse(view.props.trackJson);
  assert.equal(packet.credits.attribution.maker_url, url);
  assert.equal(packet.credits.attribution.uploader_url, url);
  let point;
  assert.ok(!rendered.some(n => n.props.onPanResponderGrant), 'gestures wait for native readiness');
  view.props.ref.current = {
    hitTest: (x, y) => { point = [x, y]; return Promise.resolve(target); },
    setFollowing: () => Promise.resolve(),
    setAnchor: () => Promise.resolve(),
  };
  view.props.onStatus({ nativeEvent: { state: 'ready', generation: packet.generation, message: 'ready' } });
  const ready = render();
  assert.equal(JSON.parse(ready.find(n => n.type === 'NativeView').props.trackJson).generation, packet.generation);
  const wrap = ready.find(n => n.props.onPanResponderGrant);
  assert.ok(wrap, 'the ready surface accepts gestures');
  wrap.props.onPanResponderGrant({ nativeEvent: { locationX: 45, locationY: 120 } });
  wrap.props.onPanResponderRelease();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(point, [45, 120]);
  gesture.terminate();
}
(async () => {
  await tap(-3, 'https://example.org/maker');
  await tap(-4, 'https://example.org/uploader');
  assert.deepEqual(opened, ['https://example.org/maker', 'https://example.org/uploader']);
  assert.deepEqual(seek, [], 'profile must not bubble to footer seek');
  await tap(-3, 'http://example.org/maker');
  await tap(-4, 'javascript:bad');
  assert.equal(opened.length, 2);
  await tap(-2, 'https://example.org/maker');
  assert.deepEqual(seek, [1000], 'footer seeks to max line end even with line tap-to-seek disabled');
  await tap(-1, 'https://example.org/maker');
  assert.deepEqual(seek, [1000]);
  const song = 'https://lrc.red/s/USABC1234567';
  await tap(-5, 'https://example.org/maker', 'lrc.red', song);
  await tap(-5, 'https://example.org/maker', 'lrc.red');
  await tap(-5, 'https://example.org/maker', 'lrc.red', 'javascript:bad');
  await tap(-5, 'https://example.org/maker', 'other', song);
  assert.deepEqual(opened.slice(2), [song, 'https://lrc.red', 'https://lrc.red']);
  assert.deepEqual(seek, [1000], 'provider link must not bubble to footer seek');
  for (const url of ['https://other.example/s/X', 'https://lrc.red.evil.test/', 'https://lrc.red@evil.test',
    'https://evil@lrc.red/', 'https://lrc.red:8443', 'https:///lrc.red', 'https://', 'http://lrc.red',
    'https://lrc.red\\@example.org/', 'https://lrc.red/%xz', 'https://lrc.red/has space']) {
    const count = opened.length;
    await tap(-5, undefined, 'lrc.red', url);
    assert.deepEqual(opened.slice(count), ['https://lrc.red'], url);
  }
  for (const [provider, url, expected] of [
    ['lrc.red', song, [song]],
    ['lrc.red', 'https://example.org', ['https://lrc.red']],
    ['other', song, []],
  ]) {
    const before = opened.length;
    const footer = nodes(plainView.type({ ...plainView.props, providerUrl: url, credits: { attribution: { provider } } }));
    const links = footer.filter(n => n.props.accessibilityRole === 'link');
    assert.equal(links.length, expected.length);
    if (links.length) {
      assert.equal(links[0].props.children, 'lrc.red');
      assert.ok(footer.some(n => n.props.children?.[0] === 'Provided By: '));
      links[0].props.onPress();
    }
    assert.deepEqual(opened.slice(before), expected);
  }
  const attempts = [];
  const { openLrcRed } = require('../lib/lrc-red-link.js');
  const reject = async url => { attempts.push(url); throw new Error('No browser'); };
  await openLrcRed(song, reject);
  await openLrcRed(null, reject);
  assert.deepEqual(attempts, [song, 'https://lrc.red', 'https://lrc.red']);
  assert.deepEqual(seek, [1000]);
  const swift = fs.readFileSync(path.join(app, 'modules/kinesync-rust-lyrics/ios/KineSyncRustLyricsModule.swift'), 'utf8');
  const ffi = fs.readFileSync(path.join(app, '../native/lyrics-renderer/src/ffi.rs'), 'utf8');
  const renderBody = ffi.slice(ffi.indexOf('pub extern "C" fn kr_render('));
  assert.ok(renderBody.indexOf('if let Some(scene) = &engine.empty_scene') < renderBody.indexOf('if !engine.timeline.anchored'));
  assert.match(swift, /if event\["state"\] as\? String == "ready" \{\s*self.markDirty\(\)\s*self.lifecycle\(\)/);
  assert.match(swift, /else if result == 0 \{[\s\S]*self.metal.isHidden = false/, 'static present must reveal Metal independently of FPS metrics');
  console.log('Rust footer and empty PASS: real view/store/preparation packets, x/y taps, exact HTTPS links, footer seek, loading/instrumental/status/source transitions, FPS independence and static first-frame guards.');
})().catch(error => { console.error(error); process.exitCode = 1; });
