/* Limited Swift source contract for wake scheduling and callback lifetime.
 * The Rust continuous-history check covers renderer timing separately. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8');
const swift = read('../modules/kinesync-rust-lyrics/ios/KineSyncRustLyricsModule.swift');
const rust = read('../../native/lyrics-renderer/src/ffi.rs');
const header = read('../../native/lyrics-renderer/include/KineSyncLyrics.h');
const js = read('../components/lyrics/rust/rust-lyrics-view.tsx');
const cue = swift.slice(swift.indexOf('  private func scheduleCue()'), swift.indexOf('  fileprivate func tick'));
const callbackGuard = cue.match(/guard let self,([\s\S]*?)else \{ return \}/);
assert.ok(callbackGuard, 'The cue callback must validate current state');
assert.deepEqual(callbackGuard[1].split(',').map(part => part.trim()), [
  'self.session == epoch', 'self.frameRevision == revision',
  'self.nextCueNativeMs == deadline', 'self.cueDeadline == deadline', 'self.cueWork != nil',
  'self.window != nil', 'self.foreground', 'self.enabled', '!self.failed',
  'self.anchor?.playing == true', '(self.anchor?.rate ?? 0) > 0',
]);
assert.match(cue, /let delay = max\(0, \(deadline - CACurrentMediaTime\(\) \* 1000\) \/ 1000 - 1 \/ hz\)/);
assert.match(cue, /let hz = Double\(min\(120, window\?\.screen\.maximumFramesPerSecond \?\? 60\)\)/);

const lifecycle = swift.slice(swift.indexOf('  private func lifecycle()'), swift.indexOf('  private func cancelCue()'));
assert.match(lifecycle, /\(dirty \|\| animating\)/);
const continuousGuard = lifecycle.match(/if visible[^\n]+\(dirty \|\| animating\)/)[0];
assert.doesNotMatch(continuousGuard, /anchor\?\.playing/, 'playback alone must not arm continuous drawing');
assert.match(lifecycle, /!busy && retryWork == nil && !retryBlocked \{[\s\S]*resumePending = anchor\?\.playing == true[\s\S]*scheduleCue\(\)/);
assert.match(cue, /cueWork != nil && cueDeadline == nextCueNativeMs \{ return \}/, 'at most one cue timer');
assert.match(swift, /private func markDirty\(\) \{\s*cancelCue\(\)\s*nextCueNativeMs = -1/);
assert.match(swift, /if !visible \{[^\n]*cancelCue\(\)/);
assert.match(swift, /deinit \{\s*cueWork\?\.cancel\(\)/);
assert.match(swift, /self\.frameRevision == requestedRevision, renderedGeneration == self\.generation/);
assert.match(swift, /if result != 0 && resumeStepMs > 0 \{ self\.resumePending = true \}/);
assert.match(swift, /kr_render\(self.handle, frameTarget, sampled, resumeStepMs\)/);
assert.match(swift, /kr_abi_version\(\) == 12/);
assert.match(js, /api\.abiVersion\(\) !== 12/);
assert.match(rust, /fn kr_abi_version\(\) -> u32 \{\s*12/);
assert.match(header, /double next_cue_native_ms;\s*uint32_t visible_changes;/);
assert.match(header, /kr_render\([^;]+double resume_step_ms\);/);
console.log('Rust idle scheduling source contract passed: wake delay, stale callback guards, lifecycle cancellation, resume step and ABI 12.');
