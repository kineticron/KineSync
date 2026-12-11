const assert = require('node:assert/strict');
const { createLoader } = require('./test-support/behavior/module.cjs');
const { createComponentHost, jsxRuntime, nodes } = require('./test-support/behavior/component.cjs');

// Behavioral JS test with injected native boundaries: card geometry, viewport and AppState are fakes.
// It proves mounting, pausing (native active prop) and lifecycle decisions made by the component.
// It does NOT prove native clipping, real layout numbers or GPU cost; those need a device.
function mount({ active = true, selected = 'spicy', geometry = {}, height = 600, offset = 0, defer = false } = {}) {
  const host = createComponentHost({ effects: true });
  let appStateListener;
  const state = { lyricsStyle: selected, setLyricsStyle: () => {} };
  const load = createLoader({
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      AppState: { currentState: 'active', addEventListener: (_e, fn) => { appStateListener = fn; return { remove() {} }; } },
      StyleSheet: { create: s => s, absoluteFill: {} }, Text: 'Text', View: 'View',
      useWindowDimensions: () => ({ width: 390, height: 844 }),
    },
    'react-native-safe-area-context': { useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }) },
    '@react-native-vector-icons/ionicons': 'Ionicons', 'expo-blur': { BlurView: 'BlurView' },
    '@/components/lyrics/rust/rust-lyrics-view': { RustLyricsView: 'RustLyricsView' },
    '@/components/ui/motion-pressable': { MotionPressable: 'MotionPressable' },
    '@/constants/design': { Design: { accent: 'a', border: 'b', text: 't', muted: 'm' } },
    '@/store/playback-store': { usePlaybackStore: select => select(state) },
    '@/lib/onboarding-demo-lyrics': { DEMO_LYRICS: [{ lineStartTime: 0, syllables: [{ text: 'x' }] }] },
  }, { setTimeout: () => 1, clearTimeout() {}, performance: { now: () => 0 }, process: { env: {} }, globalThis: {} });
  const { RendererPreview, createPreviewViewport, previewPanelVisible } = load('components/onboarding/renderer-preview.tsx').exports;
  const viewport = createPreviewViewport();
  const content = { id: 'content' };
  viewport.setContent(() => content);
  const geo = { spicy: { top: 0, height: 200 }, amll: { top: 210, height: 200 }, ...geometry };
  let measureCalls = 0;
  const pending = [];
  const view = style => ({ measureLayout(target, ok, fail) {
    measureCalls++; assert.equal(target, content, 'measured in scroll-content coordinates');
    const snap = geo[style] && { ...geo[style] };
    const run = () => (snap ? ok(0, snap.top, 300, snap.height) : fail());
    if (defer) pending.push({ style, run }); else run();
  } });
  // Instrument subscribe BEFORE the component mounts so leaks are really counted.
  let subs = 0;
  const originalSubscribe = viewport.subscribe;
  viewport.subscribe = listener => { subs++; const off = originalSubscribe(listener); return () => { subs--; off(); }; };
  let tree = host.render(RendererPreview, { active, viewport });
  const attach = () => nodes(tree).filter(n => n.props?.accessibilityRole === undefined && typeof n.props?.ref === 'function' && n.key !== undefined).forEach(n => n.props.ref(view(n.key)));
  attach();
  const update = () => { tree = host.render(RendererPreview, { active, viewport }); return tree; };
  return {
    viewport, geo, previewPanelVisible, update, content, view,
    measure: () => { viewport.setHeight(height); viewport.setOffset(offset); update(); update(); },
    set: next => { Object.assign(next, {}); },
    background: () => { appStateListener('background'); return update(); },
    rerender: (a) => { tree = host.render(RendererPreview, { active: a, viewport }); return tree; },
    tree: () => tree, unmount: () => host.unmount(),
    measureCalls: () => measureCalls, pending, subs: () => subs,
  };
}
const live = tree => nodes(tree).filter(n => n.type === 'RustLyricsView');
const byStyle = tree => Object.fromEntries(live(tree).map(v => [v.props.demoStyle, v.props]));

{ // unknown geometry fails closed, then activates when geometry arrives
  const m = mount();
  assert.equal(live(m.tree()).length, 0, 'no renderer before geometry/viewport are known');
  m.viewport.setHeight(600); m.viewport.invalidate(); m.update(); m.update();
  const cards = byStyle(m.update());
  assert.deepEqual(Object.keys(cards).sort(), ['amll', 'spicy'], 'both cards live once both are visible');
  assert.equal(cards.spicy.active && cards.amll.active, true, 'both active regardless of selection');
}
{ // selection independent
  const m = mount({ selected: 'amll' });
  m.viewport.setHeight(600); m.viewport.invalidate(); m.update(); m.update();
  const cards = byStyle(m.update());
  assert.equal(cards.spicy.active && cards.amll.active, true);
}
{ // partial intersection keeps both live; scroll away pauses (still mounted), scroll back resumes
  const m = mount();
  m.viewport.setHeight(300); m.viewport.invalidate(); m.update(); m.update();
  assert.deepEqual(Object.keys(byStyle(m.update())).sort(), ['amll', 'spicy'], 'partial card (210-410 vs 0-300) is live');
  m.viewport.setOffset(250); m.update();
  let cards = byStyle(m.update());
  assert.equal(cards.spicy.active, false, 'scrolled-away card paused');
  assert.ok(cards.spicy, 'paused card stays mounted (same instance)');
  assert.equal(cards.amll.active, true);
  m.viewport.setOffset(0); m.update();
  cards = byStyle(m.update());
  assert.equal(cards.spicy.active && cards.amll.active, true, 'scroll back resumes');
}
{ // never-visible card is not mounted; small/landscape viewport
  const m = mount();
  m.viewport.setHeight(150); m.viewport.invalidate(); m.update(); m.update();
  const cards = byStyle(m.update());
  assert.deepEqual(Object.keys(cards), ['spicy'], 'fully offscreen card never mounts');
  // rotate/resize to a taller viewport: previously hidden card activates
  m.viewport.setHeight(500); m.update(); m.update();
  assert.deepEqual(Object.keys(byStyle(m.update())).sort(), ['amll', 'spicy']);
  // layout shift moves the card out; invalidation re-measures
  m.geo.amll = { top: 900, height: 200 }; m.viewport.invalidate(); m.update(); m.update();
  assert.equal(byStyle(m.update()).amll.active, false, 'moved offscreen -> paused');
}
{ // background / inactive step: unmount (cleanup allowed), no work
  const m = mount();
  m.viewport.setHeight(600); m.viewport.invalidate(); m.update(); m.update();
  assert.equal(live(m.update()).length, 2);
  assert.equal(live(m.background()).length, 0, 'backgrounded unmounts');
  assert.equal(live(m.rerender(false)).length, 0, 'inactive step unmounts');
  assert.equal(live(mount({ active: false }).tree()).length, 0);
}
{ // unmount removes the viewport subscription (instrumented before mount)
  const m = mount();
  assert.equal(m.subs(), 1, 'subscribed once on mount');
  m.unmount();
  assert.equal(m.subs(), 0, 'unsubscribed on unmount');
}
{ // out-of-order deferred callbacks: newer geometry must win
  const m = mount({ defer: true });
  m.viewport.setHeight(600);
  m.pending.length = 0;
  m.geo.spicy = { top: 0, height: 200 }; m.viewport.invalidate(); m.update();
  const older = m.pending.splice(0);
  m.geo.spicy = { top: 900, height: 200 }; m.viewport.invalidate(); m.update();
  const newer = m.pending.splice(0);
  newer.forEach(p => p.run()); m.update(); m.update();
  older.forEach(p => p.run()); m.update(); m.update();
  assert.equal(live(m.tree()).filter(v => v.props.demoStyle === 'spicy' && v.props.active).length, 0, 'stale older measurement must not reactivate offscreen card');
}
{ // invalidation pauses (not unmounts), same latest layout reactivates, old callbacks after it are ignored
  const m = mount({ defer: true });
  m.viewport.setHeight(600); m.update();
  m.pending.splice(0).forEach(p => p.run()); m.update(); m.update();
  const before = byStyle(m.tree());
  assert.equal(before.spicy.active && before.amll.active, true);
  m.viewport.invalidate(); m.update();
  const paused = byStyle(m.tree());
  assert.equal(live(m.tree()).length, 2, 'invalidation keeps renderer instances');
  assert.equal(paused.spicy.active || paused.amll.active, false, 'invalidation fails closed while remeasuring');
  assert.equal(paused.spicy.demoPlayback, before.spicy.demoPlayback, 'shared anchor preserved');
  m.pending.splice(0).forEach(p => p.run()); m.update(); m.update();
  assert.equal(byStyle(m.tree()).spicy.active, true, 'latest valid layout reactivates');
}
{ // card onLayout alone (no viewport event) pauses that card immediately, keeps the other, then latest callback reactivates
  const m = mount({ defer: true });
  m.viewport.setHeight(600); m.update();
  m.pending.splice(0).forEach(p => p.run()); m.update(); m.update();
  const before = byStyle(m.tree());
  assert.equal(before.spicy.active && before.amll.active, true);
  const cards = nodes(m.tree()).filter(n => n.key === 'spicy' && typeof n.props?.onLayout === 'function');
  assert.equal(cards.length, 1, 'spicy card has onLayout');
  cards[0].props.onLayout(); m.update();
  const mid = byStyle(m.tree());
  assert.equal(mid.spicy.active, false, 'laid-out card paused immediately while pending');
  assert.equal(mid.amll.active, true, 'other valid card not paused');
  assert.equal(live(m.tree()).length, 2, 'instances kept');
  const stale = m.pending.splice(0);
  cards[0].props.onLayout(); m.update();
  m.geo.spicy = { top: 900, height: 200 };
  const latest = m.pending.splice(0);
  stale.forEach(p => p.run()); m.update();
  assert.equal(byStyle(m.tree()).spicy.active, false, 'old callback cannot restore');
  m.geo.spicy = { top: 0, height: 200 };
  cards[0].props.onLayout(); m.update();
  m.pending.splice(0).forEach(p => p.run()); m.update(); m.update();
  const after = byStyle(m.tree());
  assert.equal(after.spicy.active, true);
  assert.equal(after.spicy.demoPlayback, before.spicy.demoPlayback, 'anchor same');
}
{ // callbacks arriving after unmount are ignored
  const m = mount({ defer: true });
  m.viewport.setHeight(600); m.update();
  m.unmount();
  m.pending.splice(0).forEach(p => p.run());
  assert.equal(m.subs(), 0);
}
{ // non-finite geometry fails closed
  const m = mount({ defer: true, geometry: { spicy: { top: NaN, height: 200 } } });
  m.viewport.setHeight(600); m.update();
  m.pending.splice(0).forEach(p => p.run()); m.update(); m.update();
  assert.equal(!!byStyle(m.tree()).spicy, false, 'NaN geometry never mounts');
}
{ // pure intersection math
  const { previewPanelVisible: v } = mount();
  assert.equal(v(0, 0, 0, 100), false, 'unknown viewport height is closed');
  assert.equal(v(0, 300, 290, 100), true, 'partial');
  assert.equal(v(0, 300, 300, 100), false, 'touching edge is not visible');
  assert.equal(v(100, 300, 0, 100), false);
}
console.log('renderer-preview live/viewport/lifecycle checks passed');
