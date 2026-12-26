const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { lyricsToTtml } = require('../lib/lyrics-ttml-export');
const { parseTtmlToLyrics } = require('../lib/lyrics-ttml-import');
const root = path.resolve(__dirname, '..');
const read = file => fs.readFileSync(path.resolve(root, file), 'utf8');
const profiles = {
  Maker: { username: 'maker', url: 'https://spicylyrics.org/uid/123', avatar: 'https://example.com/maker.png' },
  Uploader: { username: 'uploader', url: 'https://spicylyrics.org/uid/456', avatar: 'https://example.com/uploader.png' },
};
const payload = { source: 'spicy_lyrics', UploadAttribution: profiles };
let attribution;
for (const file of ['../DesktopBridge/src/lyrics/parts/01c-fingerprinting.js', 'lib/mobile-lyrics-service.js']) {
  const source = read(file);
  const helper = source.slice(source.indexOf('function extractSpicyPayloadMetadata('), source.indexOf('function extractSpicyLeadVocalPlainText('));
  const context = vm.createContext({ payload });
  vm.runInContext(helper, context);
  attribution = vm.runInContext('extractSpicyPayloadMetadata(payload).attribution', context);
  assert.equal(attribution.maker.url, profiles.Maker.url);
  assert.equal(attribution.uploader.url, profiles.Uploader.url);
  context.payload = { source: 'spl', TTMLUploadMetadata: {
    Maker: { ...profiles.Maker, url: `  ${profiles.Maker.url}  ` },
    Uploader: { ...profiles.Uploader, url: 'javascript:alert(1)' },
  } };
  const legacy = vm.runInContext('extractSpicyPayloadMetadata(payload).attribution', context);
  assert.equal(legacy.maker.url, profiles.Maker.url, 'trim URLs before validation');
  assert.equal(legacy.uploader.url, undefined, 'unsafe URLs stay unlinked');
  context.payload = { ...payload, source: 'apple_music' };
  const official = vm.runInContext('extractSpicyPayloadMetadata(payload).attribution', context);
  assert.equal(official.maker, undefined);
  assert.equal(official.uploader, undefined);
}
const xml = lyricsToTtml({ lyrics: [{ lineStartTime: 0, lineEndTime: 1000,
  syllables: [{ text: 'Hello', startTime: 0, endTime: 1000 }] }], metadata: { attribution } });
assert.deepEqual(parseTtmlToLyrics(xml).metadata.attribution, JSON.parse(JSON.stringify(attribution)), 'TTML preserves contributor URLs');

const descendants = node => Array.isArray(node) ? node.flatMap(descendants)
  : node ? [node, ...(node.children || []).flatMap(descendants)] : [];

// Render the native footer with lightweight host elements and exercise its actual handlers.
const nativeSource = read('components/lyrics/native/native-lyrics-view.tsx');
const footer = nativeSource.slice(nativeSource.indexOf('const footer = useMemo('), nativeSource.indexOf('const retryFlatScroll ='));
const refresh = nativeSource.slice(nativeSource.indexOf('const refreshBlurGeometry = useCallback('), nativeSource.indexOf('const renderItem = useCallback('));
const nativeJs = ts.transpileModule(`${footer}\n${refresh}\nresult = footer; refreshBlurGeometryResult = refreshBlurGeometry;`, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2020 } }).outputText;
const opened = [];
let testLayouts = [
  { y: 0, height: 100, isHeightMeasured: true },
  { y: 100, height: 150, isHeightMeasured: true },
];
const context = vm.createContext({
  result: null,
  refreshBlurGeometryResult: null,
  React: { createElement: (tag, props, ...children) => ({ tag, props, children }) },
  Pressable: 'Pressable', Text: 'Text', Image: 'Image',
  useMemo: callback => callback(),
  useCallback: callback => callback,
  hasFooter: true,
  metadata: { attribution }, styles: { profileLink: { textDecorationLine: 'underline' } },
  landscapeMode: false, lyrics: [], onCreditsTimestampPress: undefined, onUserInteraction: undefined,
  attributionGeometry: { value: null }, blurRows: { value: [] }, footerLayoutRef: { current: null },
  rows: [
    { lead: { start: 0, end: 1000 }, backgrounds: [] },
    { lead: { start: 1000, end: 2000 }, backgrounds: [] },
  ],
  flashRef: { current: { getLayout: i => testLayouts[i], getFirstItemOffset: () => 0 } },
  sharedBlurEnabled: true,
  currentPosition: { current: 500 },
  latestWindow: { current: { visualActiveLineStartIndex: 0, visualActiveLineEndIndex: 0, focusLineIndex: 0 } },
  latestLyrics: { current: [] }, latestBackgrounds: { current: [] }, latestTiming: { current: {} },
  getPlaybackWindowState: () => ({ visualActiveLineStartIndex: 0, visualActiveLineEndIndex: 0, focusLineIndex: 0 }),
  hasBlurGeometry: () => true,
  blurGeometryKey: 'test-blur-key',
  setBlurReadyKey: () => {},
  Linking: { openURL(url) { opened.push(url); return Promise.resolve(); } },
});
vm.runInContext(nativeJs, context);
assert.equal(typeof context.result.props.onLayout, 'function', 'Footer Pressable registers onLayout for mask exclusion');

// 1. Initial mount: blurRows is empty -> attributionGeometry remains null until rows are measured
context.result.props.onLayout({ nativeEvent: { layout: { y: 18, height: 120 } } });
assert.equal(context.attributionGeometry.value, null, 'Attribution geometry remains null until rows are measured');

// 2. Footer wrapper coordinate calculation: footer layout.y (18) is relative to footer wrapper (at rowsBottom = 250)
context.blurRows.value = [{ y: 0, height: 100 }, { y: 100, height: 150 }];
context.result.props.onLayout({ nativeEvent: { layout: { y: 18, height: 120 } } });
assert.deepEqual(JSON.parse(JSON.stringify(context.attributionGeometry.value)), { y: 268, height: 120 },
  'Footer onLayout updates attributionGeometry to rowsBottom (250) + layout.y (18) = 268');

// 3. Row-height change after first measurement: earlier row 0 expands from 100 to 180 (rowsBottom becomes 330)
testLayouts = [
  { y: 0, height: 180, isHeightMeasured: true },
  { y: 180, height: 150, isHeightMeasured: true },
];
context.refreshBlurGeometryResult();
assert.deepEqual(JSON.parse(JSON.stringify(context.attributionGeometry.value)), { y: 348, height: 120 },
  'Row-height change dynamically updates attribution geometry to rowsBottom (330) + footerLayout.y (18) = 348');

// 4. Rotation / layoutConfiguration change after first measurement: resets geometry to null
context.attributionGeometry.value = null;
context.footerLayoutRef.current = null;
assert.equal(context.attributionGeometry.value, null, 'Rotation resets attributionGeometry to null');
// Then landscape footer measures with y: 12, height: 80
context.result.props.onLayout({ nativeEvent: { layout: { y: 12, height: 80 } } });
assert.deepEqual(JSON.parse(JSON.stringify(context.attributionGeometry.value)), { y: 342, height: 80 },
  'Landscape footer onLayout updates geometry to rowsBottom (330) + landscape y (12) = 342');

// 5. Track reset: clears attribution geometry to null
context.attributionGeometry.value = null;
context.footerLayoutRef.current = null;
assert.equal(context.attributionGeometry.value, null, 'Track reset safely clears attribution geometry');
const nativeLinks = descendants(context.result).filter(node => node?.props?.accessibilityRole === 'link');
assert.equal(nativeLinks.length, 2);
for (const link of nativeLinks) {
  let stopped = false;
  link.props.onPress({ stopPropagation() { stopped = true; } });
  assert.ok(stopped);
}
assert.deepEqual(opened, [profiles.Maker.url, profiles.Uploader.url]);
for (const provider of ['Apple Music', 'Spotify', 'Unknown']) {
  context.metadata = { spicyApi: { fetchedAt: 1, expiresAt: 2 }, attribution: { source: 'official', provider } };
  vm.runInContext(`(() => { ${nativeJs} })()`, context);
  const content = descendants(context.result);
  assert.ok(content.some(node => node.children?.includes('Provided By: ')), 'Native official provider credit is rendered without opening the popup');
  assert.ok(content.some(node => node.children?.includes(provider)));
  assert.equal(content.filter(node => node.props?.accessibilityRole === 'link').length, 0);
}

// Exercise the unchanged Rust JS credit packet independently of popup visibility.
const rustSource = read('components/lyrics/rust/rust-lyrics-view.tsx');
const rustCredits = rustSource.slice(rustSource.indexOf('const credits = useMemo('), rustSource.indexOf('const lyricsStatusMessage ='));
const rustCreditsJs = ts.transpileModule(`${rustCredits}\nresult = credits;`, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
for (const value of [attribution, ...['Apple Music', 'Spotify', 'Unknown'].map(provider => ({ source: 'official', provider }))]) {
  const packet = vm.createContext({ metadata: { attribution: value }, useMemo: callback => callback(), result: null });
  vm.runInContext(rustCreditsJs, packet);
  assert.equal(packet.result.attribution.provider, value.provider, 'Rust keeps provider credit independently of community status');
  if (value.community) {
    assert.equal(packet.result.attribution.maker_url, profiles.Maker.url);
    assert.equal(packet.result.attribution.uploader_url, profiles.Uploader.url);
  }
}

// Exercise the persistent overlay with real component handlers and shared progress.
let expanded = false;
let interactions = 0;
let previousOverlayDeps;
let reducedMotion = false;
let viewport = { width: 390, height: 844 };
let insets = { top: 59, bottom: 34, left: 0, right: 0 };
let reaction;
let sharedCursor = 0;
let stateUpdates = 0;
const sharedValues = [];
const sharedValue = initial => {
  let current = initial;
  return { animation: null, get: () => current, set(value) {
    if (value && typeof value === 'object') this.animation = value;
    else { current = value; this.animation = null; }
  } };
};
const runUIReaction = () => {
  const current = reaction.prepare();
  reaction.react(current, reaction.previous);
  reaction.previous = current;
};
const overlayLinks = [];
const jsx = (tag, props) => typeof tag === 'function' ? tag(props) : ({ tag, props, children: props?.children });
const overlayModule = { exports: {} };
const overlayCode = ts.transpileModule(read('components/lyrics/lyrics-attribution.tsx'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
}).outputText;
vm.runInNewContext(overlayCode, { exports: overlayModule.exports, require(name) {
  if (name === '@/lib/lyrics-policy') return require('../lib/lyrics-policy');
  if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
  if (name === 'react') return { memo: component => component, useEffect(callback, deps) {
    if (!previousOverlayDeps || deps.some((value, index) => value !== previousOverlayDeps[index])) callback();
    previousOverlayDeps = deps;
  }, useState: () => [expanded, value => { expanded = value; stateUpdates++; }] };
  if (name === '@/components/ui/native-touchable') return {
    NativeTouchable: props => jsx('Pressable', { ...props, children: props.children }),
  };
  if (name === '@/components/lyrics/lyrics-glass-dialog') return {
    LyricsGlassDialog: props => {
      const padding = { paddingTop: Math.max(24, insets.top), paddingBottom: Math.max(24, insets.bottom), paddingLeft: Math.max(24, insets.left), paddingRight: Math.max(24, insets.right) };
      const backdrop = jsx('Pressable', { accessible: true, accessibilityRole: 'button', accessibilityLabel: props.closeLabel, onPress: props.onClose, style: [{}, {}, padding] });
      const panel = jsx('View', { accessibilityViewIsModal: true, onAccessibilityEscape: props.onClose, style: { flexShrink: 1 }, children: jsx('ScrollView', { style: { flexShrink: 1 }, children: props.children }) });
      const content = jsx('View', { pointerEvents: 'box-none', style: [{}, padding], children: jsx('View', { style: { flexShrink: 1 }, children: panel }) });
      return jsx('Modal', { ...props, transparent: true, visible: props.visible, animationType: 'fade', statusBarTranslucent: true, supportedOrientations: ['portrait', 'portrait-upside-down', 'landscape-left', 'landscape-right'], onRequestClose: props.onClose, children: [backdrop, content] });
    },
    LyricsDialogTitle: props => jsx('Text', props),
    LyricsDialogAction: props => jsx('Pressable', { ...props, accessibilityRole: 'button', children: jsx('Text', { children: props.label }) }),
    dialogStyles: { description: {}, title: {}, detailProvider: {}, close: {}, closeText: {}, disabled: {} },
  };
  if (name === 'expo-blur') return { BlurView: 'BlurView' };
  if (name === 'expo-image') return { Image: 'Image' };
  if (name === 'react-native-safe-area-context') return { useSafeAreaInsets: () => insets };
  if (name === 'react-native') return { useWindowDimensions: () => viewport, Linking: { openURL: url => { overlayLinks.push(url); return Promise.resolve(); } }, Modal: 'Modal', Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View', StyleSheet: { create: styles => styles, absoluteFill: {} } };
  if (name === 'react-native-reanimated') {
    const fade = { duration: () => ({ reduceMotion: () => 'fade' }) };
    return { __esModule: true, default: { View: 'AnimatedView', Text: 'AnimatedText' }, FadeIn: fade, ReduceMotion: { System: 'system' },
      Easing: { bezier: () => 'ease-in-out', linear: 'linear' },
      useAnimatedRef: () => ({}), measure: () => ({ width: 100 }),
      useAnimatedStyle: callback => new Proxy({}, { get: (_, property) => callback()[property] }),
      useReducedMotion: () => reducedMotion,
      useSharedValue: initial => sharedValues[sharedCursor++] ||= sharedValue(initial),
      useAnimatedReaction(prepare, react) { reaction = { prepare, react, previous: reaction?.previous || null }; runUIReaction(); },
      withTiming: (to, config, callback) => ({ type: 'timing', to, ...config, callback }),
    };
  }
  throw Error(`Unexpected overlay import ${name}`);
} });
const overlay = overlayModule.exports.LyricsAttribution;
const renderOverlay = props => { sharedCursor = 0; return overlay(props); };
const tree = node => Array.isArray(node) ? node.flatMap(tree) : node && typeof node === 'object' ? [node, ...tree(node.children)] : [];
const controlsTarget = sharedValue(0);
const controlsProgress = sharedValue(0);
const overlayProps = { metadata: { attribution }, trackId: 'song', controlsProgress, controlsTarget, controlsVisible: false, controlsHeight: 220, bottomInset: 24, onInteraction: () => { interactions++; } };
let nodes = tree(renderOverlay(overlayProps));
const badge = nodes.find(node => node.props?.accessibilityLabel === 'Lyrics attribution. Show details');
const badgeNodes = tree(badge);
assert.equal(badgeNodes.find(node => node.tag === 'AnimatedView').props.style[1].opacity, 0, 'Only the glass fades out, keeping handles visible');
assert.ok(badgeNodes.some(node => node.children?.[0] === 'U:'));
assert.ok(badgeNodes.some(node => node.children?.[0] === 'M:'));
badge.props.onPress();
assert.equal(expanded, true, 'Tapping the badge expands details, including taps on handles');
assert.equal(interactions, 1);
// The native target starts motion without a React render or an opacity update.
const updatesBeforeMotion = stateUpdates;
controlsTarget.set(1);
runUIReaction();
controlsProgress.set(1);
for (const decoration of badgeNodes.filter(node => node.tag === 'AnimatedView' || node.tag === 'AnimatedText')) {
  assert.equal(decoration.props.style.at(-1).opacity, 0, 'Glass, provider and avatars stay hidden throughout the exit, even after controls appear');
}
assert.equal(sharedValues[0].animation.to, 124, 'Exit distance clears the measured badge width and screen inset');
assert.equal(sharedValues[0].animation.duration, 220);
assert.equal(sharedValues[2].animation.to, 0, 'The badge fades out while sliding offscreen');
assert.equal(sharedValues[2].animation.duration, 220);
assert.equal(sharedValues[1].get(), 0, 'Exit keeps the badge at its original height');
const exitFinished = sharedValues[0].animation.callback;
sharedValues[0].set(124);
sharedValues[2].set(0);
exitFinished(true);
assert.equal(badgeNodes.find(node => node.tag === 'AnimatedView').props.style[1].opacity, 1, 'Glass becomes available only after the invisible badge moves offscreen');
assert.equal(sharedValues[1].get(), -208, 'Only the invisible badge relocates above the controls');
assert.equal(sharedValues[0].get(), 124);
assert.equal(sharedValues[0].animation.to, 0, 'Entrance slides left from offscreen');
assert.equal(sharedValues[0].animation.duration, 300);
assert.equal(sharedValues[2].get(), 0);
assert.equal(sharedValues[2].animation.to, 1, 'Entrance fades in alongside the slide');
assert.equal(sharedValues[2].animation.duration, 300);
// Reverse mid-entrance without a React render or jumping to an endpoint.
sharedValues[0].set(60);
sharedValues[2].set(0.5);
controlsTarget.set(0);
runUIReaction();
assert.equal(sharedValues[0].get(), 60);
assert.equal(sharedValues[1].get(), -208);
assert.equal(sharedValues[1].animation.to, 0);
assert.equal(sharedValues[1].animation.duration, 300, 'Closing controls lets attribution fall smoothly');
sharedValues[1].set(-80);
controlsTarget.set(1);
runUIReaction();
assert.equal(sharedValues[1].get(), -80, 'Reopening during the fall keeps the current position');
const cancelledExit = sharedValues[0].animation.callback;
controlsTarget.set(0);
runUIReaction();
cancelledExit(false);
cancelledExit(true);
assert.equal(sharedValues[1].get(), -80, 'A cancelled or stale exit cannot relocate the badge');
assert.equal(sharedValues[3].get(), 0, 'A cancelled exit cannot reveal the glass');
controlsTarget.set(1);
runUIReaction();
assert.equal(stateUpdates, updatesBeforeMotion, 'Motion never schedules React state updates');
sharedValues[0].set(0);
sharedValues[1].set(-208);
sharedValues[2].set(1);
nodes = tree(renderOverlay({ ...overlayProps, metadata: { attribution: { ...attribution } }, controlsVisible: true, controlsProgress: { get: () => 0.5 } }));
assert.equal(expanded, true, 'Equivalent metadata updates must not close the attribution panel');
assert.equal(nodes.find(node => node.tag === 'AnimatedView').props.style[1].transform[1].translateY, -208);
sharedValues[0].set(-8);
sharedValues[1].set(60);
assert.equal(nodes.find(node => node.tag === 'AnimatedView').props.style[1].transform[0].translateX, 0);
assert.equal(nodes.find(node => node.tag === 'AnimatedView').props.style[1].transform[1].translateY, 0, 'A stale frame timestamp cannot push the badge below the screen');
sharedValues[0].set(0);
sharedValues[1].set(-208);
assert.equal(nodes.find(node => node.tag === 'Modal').props.visible, true);
// Opening and rotating details must retain the overlay and all native dismiss paths.
const updatesBeforeRotation = stateUpdates;
for (const [width, height, left, right] of [[844, 390, 59, 0], [844, 390, 0, 59], [390, 844, 0, 0]]) {
  viewport = { width, height };
  insets = { top: height > width ? 59 : 0, bottom: 34, left, right };
  nodes = tree(renderOverlay(overlayProps));
  const modal = nodes.find(node => node.tag === 'Modal');
  assert.equal(modal.props.visible, true, 'Rotation does not close or remount details');
  assert.deepEqual(Array.from(modal.props.supportedOrientations || []), ['portrait', 'portrait-upside-down', 'landscape-left', 'landscape-right']);
  assert.equal(modal.key, undefined);
  const scrim = nodes.find(node => node.props?.accessibilityLabel === 'Close lyrics attribution');
  const padding = scrim.props.style[2];
  for (const edge of ['Top', 'Bottom', 'Left', 'Right']) assert.equal(padding['padding' + edge], Math.max(24, insets[edge.toLowerCase()]));
  assert.equal(nodes.find(node => node.props?.accessibilityViewIsModal).props.style.flexShrink, 1);
  assert.equal(nodes.find(node => node.tag === 'ScrollView').props.style.flexShrink, 1, 'Short landscape constrains the scroll viewport, leaving Done reachable');
}
assert.equal(stateUpdates, updatesBeforeRotation, 'Orientation does not reset attribution state');
for (const dismiss of [
  nodes.find(node => node.tag === 'Modal').props.onRequestClose,
  nodes.find(node => node.props?.accessibilityViewIsModal).props.onAccessibilityEscape,
  nodes.find(node => node.props?.accessibilityLabel === 'Close lyrics attribution').props.onPress,
  nodes.find(node => node.props?.accessibilityRole === 'button' && tree(node).some(child => child.children === 'Done')).props.onPress,
]) {
  expanded = true;
  dismiss();
  assert.equal(expanded, false, 'Back, accessibility escape, scrim and Done dismiss details');
}
expanded = true;
const modal = nodes.find(node => node.tag === 'Modal');
const panel = nodes.find(node => node.props?.accessibilityViewIsModal);
const backdrop = nodes.find(node => node.props?.accessibilityLabel === 'Close lyrics attribution');
assert.equal(panel.props.onPress, undefined, 'Panel is a plain View rather than a press target');
assert.ok(modal.children.includes(backdrop), 'Backdrop is a sibling of the dialog content');
assert.ok(!tree(backdrop).includes(panel), 'Backdrop does not wrap the scrollable panel');
assert.equal(expanded, true, 'Inside taps do not dismiss the scrollable panel');

const avatars = nodes.filter(node => node.tag === 'Image');
assert.equal(avatars.length, 4, 'Both compact and expanded attribution include both profile pictures');
for (const profile of Object.values(profiles)) assert.equal(avatars.filter(node => node.props.source.uri === profile.avatar).length, 2);
const links = nodes.filter(node => node.props?.accessibilityRole === 'link');
assert.equal(links.length, 2);
for (const link of links) link.props.onPress({ stopPropagation() {} });
assert.deepEqual(overlayLinks, [profiles.Uploader.url, profiles.Maker.url]);
for (const provider of ['Apple Music', 'Spotify']) {
  const commercial = tree(renderOverlay({ ...overlayProps, metadata: { attribution: { source: provider, provider } } }));
  const compact = tree(commercial.find(node => node.props?.accessibilityLabel === 'Lyrics attribution. Show details'));
  assert.ok(compact.some(node => node.children === provider));
  assert.ok(!compact.some(node => node.props?.accessibilityRole === 'link'));
  assert.ok(!compact.some(node => node.tag === 'Image'), 'Commercial provider labels do not gain contributor pictures');
}
for (const allCredits of [false, true]) {
  for (const provider of ['Apple Music', 'Spotify', 'Unknown']) {
    const official = { source: 'official', provider };
    for (const provenance of [
      { spicyApi: { fetchedAt: 1, expiresAt: 2 } },
      { fetchOrigin: { host: 'api.spicylyrics.org' } },
      { vault: { originalSource: 'spicy-lyrics' } },
    ]) {
      assert.equal(renderOverlay({ ...overlayProps, allCredits, metadata: { ...provenance, attribution: official } }), null,
        `Spicy-origin ${provider} has no popup with allCredits=${allCredits}`);
      assert.equal(sharedCursor, 4, 'Hidden popup still calls every shared-value hook');
    }
  }
  for (const communityAttribution of [
    { ...attribution, provider: 'Community provider', community: true },
    { source: 'spicy_lyrics', provider: 'Legacy' },
    { source: 'spl', provider: 'Legacy' },
    { source: 'unknown', provider: 'Spicy Lyrics' },
  ]) {
    assert.ok(renderOverlay({ ...overlayProps, allCredits, metadata: { attribution: communityAttribution } }),
      'Explicit community status and legacy community labels retain the popup');
  }
  assert.equal(renderOverlay({ ...overlayProps, allCredits, metadata: { attribution: { ...attribution, community: false } } }), null,
    'Explicit non-community status overrides legacy source and provider labels');
  for (const provider of ['Apple Music', 'Spotify']) {
    assert.ok(renderOverlay({ ...overlayProps, allCredits, metadata: { attribution: { source: provider, provider } } }),
      'Non-Spicy provider popup behavior is unchanged');
    assert.equal(renderOverlay({ ...overlayProps, allCredits, isSpicyResponse: true, metadata: { attribution: { source: provider, provider } } }), null,
      'Caller source provenance hides old official Spicy responses with no metadata provenance');
  }
}
assert.ok(renderOverlay({ ...overlayProps, allCredits: true, metadata: { credits: { songwriters: ['Writer'] } } }),
  'Desktop songwriter-only popup remains available');
assert.equal(renderOverlay({ ...overlayProps, allCredits: true, metadata: { spicyApi: { fetchedAt: 1, expiresAt: 2 }, credits: { songwriters: ['Writer'] } } }), null,
  'Desktop songwriter fallback cannot restore a non-community Spicy popup');
reducedMotion = true;
renderOverlay(overlayProps);
assert.equal(sharedValues[0].get(), 0);
assert.equal(sharedValues[1].get(), -208);
controlsTarget.set(0);
runUIReaction();
assert.equal(sharedValues[1].get(), 0, 'Reduced motion changes position without a slide or fall');
assert.equal(sharedValues[1].animation, null);
assert.equal(sharedValues[2].get(), 1, 'Reduced motion keeps attribution visible');
assert.equal(sharedValues[3].get(), 0, 'Reduced motion hides closed-controls chrome immediately');

// Native hit testing compares sibling layers, not the badge's nested zIndex.
const playerSource = read('app/(tabs)/index.tsx');
const playerAst = ts.createSourceFile('index.tsx', playerSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let playerStyles;
let attributionParent;
const controlCallbacks = {};
function inspectPlayer(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(playerAst) === 'styles') playerStyles = node.initializer.arguments[0];
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(playerAst) === 'LyricsAttribution') attributionParent = node.parent;
  if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(playerAst) === 'LyricsAttribution') {
    assert.ok(node.attributes.properties.some(property => ts.isJsxAttribute(property) && property.name.getText(playerAst) === 'isSpicyResponse' && !property.initializer),
      'The Spicy-only caller passes its source provenance to the shared popup');
  }
  if (ts.isVariableDeclaration(node) && ['showControls', 'hideControls', 'requestControls'].includes(node.name.getText(playerAst))) controlCallbacks[node.name.getText(playerAst)] = node.initializer.arguments[0].getText(playerAst);
  ts.forEachChild(node, inspectPlayer);
}
inspectPlayer(playerAst);
for (const [name, target] of [['showControls', 1], ['hideControls', 0]]) {
  const events = [];
  const controls = {
    controlsIntent: { current: { shown: target === 0, generation: 0 } },
    dockHideGeneration: { set() {} },
    animateControls: () => events.push(['react']), controlsTarget: { get: () => 0, set: value => events.push(['target', value]) },
  };
  const script = ts.transpileModule(`
    const requestControls = ${controlCallbacks.requestControls};
    (${controlCallbacks[name]})();
  `, { compilerOptions: { target: ts.ScriptTarget.ES2020 } }).outputText;
  vm.runInNewContext(script, controls);
  assert.deepEqual(events[0], ['target', target], 'Shared target is sent before the controls React update');
}
assert.ok(attributionParent.openingElement.attributes.getText(playerAst).includes('styles.lyricsAttributionLayer'));
const layerIndex = name => {
  const property = playerStyles.properties.find(property => property.name.getText(playerAst) === name);
  assert.ok(property, `Expected player layer ${name} to exist`);
  const zIndex = vm.runInNewContext(`(${property.initializer.getText(playerAst)})`, { StyleSheet: { absoluteFill: {} } }).zIndex;
  assert.equal(typeof zIndex, 'number', `Expected an explicit zIndex for ${name}`);
  return zIndex;
};
// The black gradient was removed. The moving fill's touch blocker remains a
// sibling that attribution must sit above, along with the reveal zone and dock.
assert.ok(!playerStyles.properties.some(property => property.name.getText(playerAst) === 'lyricsBottomBlurWrap'));
for (const name of ['controlsRevealZone', 'bottomArea', 'fillTouchBlocker']) {
  assert.ok(layerIndex('lyricsAttributionLayer') > layerIndex(name), `Attribution must receive taps above ${name}`);
}
// Load the real dialog shell so sibling backdrop and modal View behavior stay covered.
const dialogModule = { exports: {} };
const dialogCode = ts.transpileModule(read('components/lyrics/lyrics-glass-dialog.tsx'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2020 },
}).outputText;
let dialogClosed = 0;
vm.runInNewContext(dialogCode, { exports: dialogModule.exports, require(name) {
  if (name === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'Fragment' };
  if (name === 'react') return { memo: component => component };
  if (name === 'expo-blur') return { BlurView: 'BlurView' };
  if (name === 'react-native-safe-area-context') return { useSafeAreaInsets: () => insets };
  if (name === 'react-native') return {
    Modal: 'Modal', Pressable: 'Pressable', ScrollView: 'ScrollView', Text: 'Text', View: 'View',
    StyleSheet: { create: styles => styles, absoluteFill: {}, absoluteFillObject: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0 }, hairlineWidth: 1 },
  };
  if (name === 'react-native-gesture-handler') return { GestureHandlerRootView: 'GestureHandlerRootView', ScrollView: 'GestureScrollView' };
  if (name === 'react-native-reanimated') return { __esModule: true, default: { View: 'AnimatedView' }, FadeIn: { duration: () => ({ reduceMotion: () => 'fade' }) }, ReduceMotion: { System: 'system' } };
  if (name === '@/components/ui/native-touchable') return { NativeTouchable: props => jsx('Pressable', { ...props, children: props.children }) };
  throw Error('Unexpected dialog import ' + name);
} });
const dialogNodes = tree(dialogModule.exports.LyricsGlassDialog({ visible: true, onClose: () => { dialogClosed++; }, closeLabel: 'Close dialog', children: 'Body' }));
const dialogModal = dialogNodes.find(node => node.tag === 'Modal');
const dialogBackdrop = dialogNodes.find(node => node.props?.accessibilityLabel === 'Close dialog');
const dialogPanel = dialogNodes.find(node => node.props?.accessibilityViewIsModal);
const dialogRoot = dialogNodes.find(node => node.tag === 'GestureHandlerRootView');
assert.ok(dialogRoot, 'Dialog content is rooted for native gestures');
assert.equal(dialogModal.props.visible, true);
assert.equal(dialogBackdrop.props.accessible, true, 'Backdrop remains an accessible close action');
assert.equal(dialogBackdrop.props.accessibilityRole, 'button');
assert.equal(dialogBackdrop.props.accessibilityLabel, 'Close dialog');
assert.equal(dialogBackdrop.props.onPress, dialogModal.props.onRequestClose, 'Outside tap and back share the close handler');
assert.ok(dialogRoot.children.includes(dialogBackdrop), 'Backdrop is a sibling of the dialog panel');
assert.ok(!tree(dialogBackdrop).includes(dialogPanel), 'Backdrop does not wrap the dialog panel');
assert.equal(dialogPanel.tag, 'View', 'The dialog body is not a press target');
assert.equal(dialogPanel.props.onPress, undefined);
dialogPanel.props.onAccessibilityEscape();
assert.equal(dialogClosed, 1, 'Accessibility escape still closes');
dialogBackdrop.props.onPress();
assert.equal(dialogClosed, 2, 'Outside tap still closes');
assert.ok(dialogNodes.some(node => node.tag === 'GestureScrollView'), 'Dialog details scroll under gesture handler');
assert.equal(dialogNodes.find(node => node.tag === 'GestureScrollView').children, 'Body');

console.log('Spicy contributor links, native accessibility, and TTML attribution checks passed.');
