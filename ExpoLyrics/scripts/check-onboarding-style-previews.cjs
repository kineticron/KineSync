const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { createLoader } = require('./test-support/behavior/module.cjs');
const { createComponentHost, jsxRuntime, nodes } = require('./test-support/behavior/component.cjs');

// Behavioral JS test with injected boundaries. It proves which wrappers/props the component renders
// and the lifecycle gating. It does NOT prove native clipping or GPU cost; those need a device.
function mount({ active, appState = 'active', selected = 'spicy' }) {
  const host = createComponentHost({ effects: true });
  let appStateListener;
  const state = { lyricsStyle: selected, setLyricsStyle: () => {} };
  const load = createLoader({
    react: host.react, 'react/jsx-runtime': jsxRuntime,
    'react-native': {
      AppState: { currentState: appState, addEventListener: (_e, fn) => { appStateListener = fn; return { remove() {} }; } },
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
  const { RendererPreview } = load('components/onboarding/renderer-preview.tsx').exports;
  const render = a => host.render(RendererPreview, { active: a });
  render(active); // effects run, set playback
  let tree = render(active);
  return { tree: () => tree, rerender: a => { tree = render(a); return tree; }, background: () => { appStateListener('background'); tree = render(active); return tree; } };
}
const live = tree => nodes(tree).filter(n => n.type === 'RustLyricsView');

const m = mount({ active: true });
const views = live(m.tree());
assert.deepEqual(views.map(v => v.props.demoStyle).sort(), ['amll', 'spicy'], 'both styles live while visible');
assert.equal(views.filter(v => v.props.diagnosticPreview !== undefined).length, 0, 'no trace in this env');
assert.equal(live(mount({ active: false }).tree()).length, 0, 'no renderer when step inactive');
assert.equal(live(m.background()).length, 0, 'no renderer when backgrounded');
const lyrics = nodes(m.tree()).filter(n => n.props?.style?.overflow === 'hidden' && n.props.collapsable === false);
assert.equal(lyrics.length, 2, 'each renderer sits in a collapsable={false} overflow-hidden wrapper');
// Source-only qualification: wrapper style flags are asserted on the rendered tree; actual native clipping is unverified.
console.log('renderer-preview live/lifecycle checks passed');
