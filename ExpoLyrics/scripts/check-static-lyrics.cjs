const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');

const renderer = path.resolve(__dirname, '../components/lyrics/rust');
const read = file => readFileSync(path.join(renderer, file), 'utf8');
const staticView = read('static-lyrics-view.tsx');
const rustView = read('rust-lyrics-view.tsx');

assert.match(staticView, /<ScrollView\b/);
assert.match(staticView, /<Text\b/);
assert.match(rustView, /from ['"]\.\/static-lyrics-view['"]/);
assert.match(rustView, /showStaticLyrics\s*=\s*useMemo\(\(\)\s*=>\s*untimed\s*&&\s*rawLyrics\.some\(getStaticLineText\)/);
assert.match(rustView, /if \(showStaticLyrics\) \{\s*const staticLyrics = <StaticLyricsView\b[\s\S]*?const content = overlay \? <View style=\{styles\.root\}>\{staticLyrics\}\{overlay\}<\/View> : staticLyrics;\s*return renderContainer \? renderContainer\(content, false\) : content;/,
  'static lyrics remain directly rendered when the debug overlay is off');
assert.match(rustView, /overlay: showRustDebugOverlay && \(\(!showStaticLyrics && !unavailable\) \|\| rotationTrace\) \? <RustFpsOverlay[\s\S]*?rotationOnly=\{showStaticLyrics \|\| !!unavailable\}/,
  'rotation controls can mount over static lyrics or an unavailable renderer');
const overlay = read('rust-fps-overlay.tsx');
assert.match(overlay, /hasRotationCapture && <Control label="Share rotation log" disabled=\{exporting\}/,
  'sharing the rotation log requires a capture, independent of renderer readiness');
assert.match(overlay, /if \(rotationOnly\) \{\s*return <View[\s\S]*?\{rotationControls\}/);
