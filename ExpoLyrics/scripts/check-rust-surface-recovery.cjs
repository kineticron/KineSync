// Execute the Swift retry policy and callback guards with simulated lifecycle state.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const swift = fs.readFileSync(path.join(__dirname, '../modules/kinesync-rust-lyrics/ios/KineSyncRustLyricsModule.swift'), 'utf8');
const view = swift.slice(swift.indexOf('final class KineSyncRustLyricsView:'));
const releaseView = view.replace(/^ *#if DEBUG\r?\n[\s\S]*?^ *#endif\r?\n/gm, '');
const retry = view.slice(view.indexOf('  private func scheduleRetry('), view.indexOf('  deinit {'));
const swiftExpression = expression => expression.replace(/\bnil\b/g, 'null');
const swiftGuard = expression => expression.split(',').map(part => swiftExpression(part.trim())).join(' && ');

const visibility = view.match(/private var surfaceVisible: Bool \{\s*([^\n]+)/)[1];
const isVisible = new Function('window', 'foreground', 'enabled', 'failed', 'bounds', `return ${swiftExpression(visibility)};`);
const canSchedule = new Function('surfaceVisible', 'retryWork',
  `return ${swiftGuard(retry.match(/guard (.+) else \{ return \}/)[1])};`);
const canWake = new Function('self', 'epoch', 'revision',
  `return ${swiftGuard(retry.match(/guard let self,([\s\S]*?)else \{ return \}/)[1])};`);

const delays = JSON.parse(view.match(/let retryDelays: \[TimeInterval\] = (\[[^\n]+\])/)[1]);
const slowDelay = Number(view.match(/let recoveryDelay: TimeInterval = ([\d.]+)/)[1]);
const retryExpression = name => retry.match(new RegExp(`let ${name} = ([^\\n]+)`))[1]
  .replace(/\bSelf\.retryDelays\.count\b/g, 'Self.retryDelays.length');
const retryStep = new Function('retryCount', 'surfaceWaiting', 'Self', `
  const recovering = ${retryExpression('recovering')};
  const delay = ${retryExpression('delay')};
  const announce = ${retry.match(/if (.+) \{\s*surfaceWaiting = true/)[1]};
  ${retry.match(/if !recovering \{ retryCount \+= 1 \}/)[0].replace('if !recovering', 'if (!recovering)')}
  return { retryCount, delay, announce };
`);

const visible = { window: {}, foreground: true, enabled: true, failed: false, bounds: { width: 400, height: 200 } };
const visibleFor = state => isVisible(state.window, state.foreground, state.enabled, state.failed, state.bounds);
const timer = { session: 1, frameRevision: 5, retryWork: {}, surfaceVisible: visibleFor(visible) };
assert.equal(canSchedule(timer.surfaceVisible, null), true);
assert.equal(canSchedule(timer.surfaceVisible, timer.retryWork), false, 'at most one retry is pending');
assert.equal(canWake(timer, 1, 5), true);
for (const change of [
  { window: null }, { foreground: false }, { enabled: false }, { failed: true },
  { bounds: { width: 0, height: 200 } }, { bounds: { width: 400, height: 0 } },
]) {
  const surfaceVisible = visibleFor({ ...visible, ...change });
  assert.equal(canSchedule(surfaceVisible, null), false, JSON.stringify(change));
  assert.equal(canWake({ ...timer, surfaceVisible }, 1, 5), false, JSON.stringify(change));
}
for (const change of [{ session: 2 }, { frameRevision: 6 }, { retryWork: null }]) {
  assert.equal(canWake({ ...timer, ...change }, 1, 5), false, 'stale or cancelled callback');
}

let retryCount = 0;
let surfaceWaiting = false;
for (const [index, expectedDelay] of [0.1, 0.2, 0.4, 0.8, 1, 1, 1].entries()) {
  const step = retryStep(retryCount, surfaceWaiting, { retryDelays: delays, recoveryDelay: slowDelay });
  assert.equal(step.delay, expectedDelay, 'retries continue at a paced cadence after fast attempts');
  assert.equal(step.announce, index === delays.length, 'report waiting once per outage');
  assert.equal(step.retryCount, Math.min(index + 1, delays.length), 'fast retry count saturates');
  retryCount = step.retryCount;
  surfaceWaiting ||= step.announce;
}

assert.equal((retry.match(/\breturn\b/g) ?? []).length, 2, 'only the scheduling and callback guards may return early');
assert.doesNotMatch(retry, /retryBlocked|metal\.isHidden|\.draw\(/, 'status 2 only schedules another display opportunity');
assert.match(retry, /dirty = true[\s\S]*self\.retryWork = nil\s*self\.lifecycle\(\)[\s\S]*retryWork = work\s*DispatchQueue\.main\.asyncAfter\(deadline: \.now\(\) \+ delay, execute: work\)/);
assert.match(view, /if visible && retryWork == nil && !retryBlocked && \(dirty \|\| animating\)/);
assert.match(view, /owner\.draw\(targetMs: display\.targetTimestamp \* 1000/);
assert.match(releaseView, /owner\.draw\([^\n]+in\s*guard let self, self\.session == epoch else \{ return \}\s*self\.busy = false\s*guard !self\.failed else \{ return \}\s*if result == 3/,
  'an in-flight frame clears busy for its session and cannot apply a result after a fatal error');
assert.match(view, /result == 2 \{\s*self\.scheduleRetry\(revision: requestedRevision, epoch: epoch\)/);
assert.match(view, /result == 1 \{\s*\/\/[^\n]+\s*self\.retryBlocked = true/);
assert.match(view, /result == 0 \{[\s\S]*self\.retryCount = 0\s*self\.metal\.isHidden = false[\s\S]*self\.surfaceWaiting = false/);
assert.match(view, /if !visible \{ cancelRetry\(\)/, 'inactive, hidden and failed surfaces cancel');
assert.match(releaseView, /if window == nil \{\s*panIdentity = nil\s*link\?\.invalidate\(\); link = nil\s*cancelRetry\(\)\s*cancelCue\(\)/,
  'detach invalidates pan ownership and cancels the display link, retries and cues');
assert.match(view, /frameRevision &\+= 1\s*retryCount = 0\s*retryBlocked = false\s*cancelRetry\(\)/, 'new input cancels');
assert.match(view, /private func cancelRetry\(\) \{\s*retryWork\?\.cancel\(\); retryWork = nil/, 'cancellation clears the pending work');
assert.match(view, /event\["state"\] as\? String == "error" \{\s*self\.failed = true; self\.metal\.isHidden = true\s*self\.lifecycle\(\)/, 'fatal errors shut down recovery');
const acceptTrack = view.slice(view.indexOf('  func setTrack('), view.indexOf('  func setFrameTrace('));
assert.match(acceptTrack, /if identity\.track_id != trackId \|\| identity\.render_epoch != renderEpoch \{[\s\S]*displayedGeneration = 0\s*metal\.isHidden = true/);
assert.equal((acceptTrack.match(/metal\.isHidden = true/g) ?? []).length, 1, 'same-track revisions never hide Metal');
assert.match(view, /self\.frameRevision == requestedRevision, renderedGeneration == self\.generation, self\.surfaceVisible/);
assert.match(swift, /if result == 0 \{ renderedGeneration = m\.generation \}/, 'present callbacks carry the Rust generation');
assert.match(view, /self\.generation == requestedGeneration, self\.displayedGeneration == requestedGeneration/);

// Keep the rotation log exportable while the shared render queue is blocked.
const rotation = swift.slice(swift.indexOf('private final class RotationTrace:'), swift.indexOf('// Only the serial queue touches Rust.'));
assert.match(swift, /AsyncFunction\("exportRotationTrace"\) \{ \(\) -> String in RotationTrace\.shared\.export\(\) \}/);
assert.match(rotation, /"inFlight": progress/);
assert.match(rotation, /"inFlightAtStart": initialProgress/);
assert.match(rotation, /if data\.count <= 192 \* 1024/);
assert.doesNotMatch(rotation, /queue\.async|kr_[a-z_]+\(/);
const captureStart = rotation.slice(rotation.indexOf('  func start()'), rotation.indexOf('  private func stop('));
assert.match(captureStart, /workAtStart = WorkSnapshot\(jobs: liveJobs, dropped: droppedLiveJobs\)/,
  'start and restart snapshot work already queued or running');
assert.doesNotMatch(captureStart, /liveJobs\s*=|liveJobs\.remove/,
  'start and restart leave the live jobs intact');
assert.match(rotation, /let duration = elapsed\(at: now\)\s*updateLiveProgress\(phase, job: job, at: now, terminal: terminal, result: result\)\s*guard let duration else \{ return \}/,
  'live worker phases are tracked even with capture off');
assert.match(rotation, /var isRunning: Bool \{ phase == "start" \|\| phase == "render" \|\| phase == "metrics" \}/);
assert.match(rotation, /if liveJobs\[job\] == nil, liveJobs\.count >= 32 \{[\s\S]*?liveJobs\.lazy\s*\.filter\(\{ !\$0\.value\.isRunning \}\)\s*\.min\(by: \{ \$0\.value\.monotonicMs < \$1\.value\.monotonicMs \}\)\?\.key else \{ return \}\s*liveJobs\.removeValue\(forKey: oldest\)/,
  'queued remount churn evicts only non-running jobs within the count limit');
assert.match(rotation, /if stopped == nil \{ stop\(at: min\(120_000,[^\n]+\) \}/,
  'repeat exports use the snapshot taken when the capture ended');
assert.match(view, /phase\("queued", job: job[\s\S]*?owner\.draw\(/);
assert.match(swift, /workerPhase\("start", job, sampled: true\)[\s\S]*?workerPhase\("completionQueued", job/);
assert.match(view, /reason = "staleSession"[\s\S]*?reason = "staleRevision"[\s\S]*?reason = "staleGeneration"[\s\S]*?phase\("callback", job: job/);

const rustView = fs.readFileSync(path.join(__dirname, '../components/lyrics/rust/rust-lyrics-view.tsx'), 'utf8');
const menu = rustView.slice(rustView.indexOf('if (rotationTrace) {'), rustView.indexOf('export const rustLyricsAvailable'));
assert.match(menu, /if \(rotationTrace\) \{\s*void import\('expo-dev-client'\)\.then\(\(\{ registerDevMenuItems \}\)/);
assert.match(menu, /name: 'Capture Rust rotation',\s*shouldCollapse: true,\s*callback: \(\) => \{\s*try \{\s*rotationTrace\.start\(\);\s*\} catch \{\s*Alert\.alert\('Could not start rotation capture'\);\s*\}/);
assert.match(menu, /name: 'Share Rust rotation log',[\s\S]*?shouldCollapse: false,[\s\S]*?await rotationTrace\.exportCapture\(\);[\s\S]*?await Share\.share\(\{ message \}\)/,
  'snapshot the freeze before presenting Share and keep the presenting window open');
assert.doesNotMatch(menu, /frameTraceSupported|setTraceRun|setShowRustDebugOverlay|native\.current|readySurface|recreateSurface/);
const panel = view.slice(view.indexOf('  func setTracePanelVisible('), view.indexOf('  private func recordTrace('));
assert.doesNotMatch(panel, /markDirty\(|lifecycle\(|\.draw\(|refresh\(/);
const syncTraceTimer = panel.slice(panel.indexOf('  private func syncTraceTimer('));
assert.match(syncTraceTimer, /if tracePanelVisible, frameTrace != nil, surfaceVisible, let owner/);
assert.match(syncTraceTimer, /guard traceTimer == nil else \{ return \}\s*traceSummaryRevision &\+= 1\s*owner\.setTraceSummaryRevision\(traceSummaryRevision\)[\s\S]*RunLoop\.main\.add\(timer, forMode: \.common\)\s*traceTimer = timer/,
  'arming registers one timer and publishes a fresh worker revision');
assert.match(syncTraceTimer, /else if traceTimer != nil \{\s*traceTimer\?\.invalidate\(\)\s*traceTimer = nil\s*traceSummaryRevision &\+= 1\s*owner\?\.setTraceSummaryRevision\(nil\)/,
  'parking removes the timer and invalidates both main and worker summary revisions');
const lifecycle = view.slice(view.indexOf('  private func lifecycle('), view.indexOf('  private func cancelCue('));
assert.match(lifecycle, /#if DEBUG\s*syncTraceTimer\(\)/, 'lifecycle visibility changes reconcile the DEBUG timer');
assert.match(view, /func setActive\(_ value: Bool\) \{\s*enabled = value[\s\S]*?\n    lifecycle\(\)/,
  'park and resume both reach lifecycle reconciliation');
assert.match(view, /func background\(\) \{ foreground = false; lifecycle\(\) \}/);
assert.match(view, /func foregrounded\(\) \{ foreground = true; markDirty\(\); refresh\(\); lifecycle\(\) \}/);
const canArmSummary = new Function('tracePanelVisible', 'frameTrace', 'surfaceVisible', 'owner',
  `return ${swiftGuard(syncTraceTimer.match(/if (.+) \{/)[1].replace('let owner', 'owner != nil'))};`);
const activeSummary = [true, {}, visibleFor(visible), {}];
assert.equal(canArmSummary(...activeSummary), true, 'a visible surface with capture and panel can resume polling');
for (const [index, value] of [false, null, visibleFor({ ...visible, enabled: false }), null].entries()) {
  const state = activeSummary.slice();
  state[index] = value;
  assert.equal(canArmSummary(...state), false, 'each missing arm condition prevents polling');
}

const workerSummaryGuard = swift.match(/func canCopyTrace\([^\n]+\) -> Bool \{[\s\S]*?return ([^\n]+)/)[1];
const canCopySummary = new Function('retired', 'traceSummaryRevision', 'summaryRevision',
  `return ${swiftExpression(workerSummaryGuard)};`);
const pulse = view.slice(view.indexOf('  fileprivate func tracePulse('), view.indexOf('  func exportFrameTrace('));
assert.match(pulse, /let summaryRevision = traceSummaryRevision[\s\S]*?copyFrameTrace\([^\n]*summaryRevision: summaryRevision/);
const deliverGuard = pulse.match(/guard (self\.foreground,[\s\S]*?) else \{ return \}/)[1];
const canDeliverSummary = new Function('self', 'summaryRevision', 'trace', `return ${swiftGuard(deliverGuard)};`);
const trace = { capture: { generation: 7 } };
const delivery = { foreground: true, tracePanelVisible: true, traceSummaryRevision: 1, generation: 7 };
assert.equal(canCopySummary(false, 1, 1), true);
assert.equal(canDeliverSummary(delivery, 1, trace), true);
assert.equal(canCopySummary(false, null, 1), false, 'parking rejects a queued summary at the worker');
assert.equal(canDeliverSummary({ ...delivery, traceSummaryRevision: 2 }, 1, trace), false,
  'parking rejects a summary already in flight');
assert.equal(canCopySummary(false, 3, 1), false, 'resume rejects work queued before parking');
assert.equal(canDeliverSummary({ ...delivery, traceSummaryRevision: 3 }, 1, trace), false,
  'resume rejects a callback from the old timer');
assert.equal(canCopySummary(false, 3, 3), true);
assert.equal(canDeliverSummary({ ...delivery, traceSummaryRevision: 3 }, 3, trace), true);
assert.equal(canCopySummary(false, null, null), true, 'explicit frame trace export does not need a summary revision');
const summary = swift.slice(swift.indexOf('  func copyFrameTrace('), swift.indexOf('  func draw('));
assert.match(summary, /summaryRevision\.map[\s\S]*?phase\("queued", job: summaryJob[\s\S]*?queue\.async[\s\S]*?workerPhase\("start", summaryJob[\s\S]*?kr_frame_trace_copy_json[\s\S]*?workerPhase\("end", summaryJob/);
assert.match(summary, /if self\.canCopyTrace\(summaryRevision\), self\.handle != 0/);
assert.doesNotMatch(summary, /kr_render|kr_frame_trace_render|kr_resize/);

const androidDir = '../modules/kinesync-rust-lyrics/android/src/main/java/dev/kineticron/rustlyrics';
const android = fs.readFileSync(path.join(__dirname, androidDir, 'KineSyncRustLyricsView.kt'), 'utf8');
const androidOwner = fs.readFileSync(path.join(__dirname, androidDir, 'RustOwner.kt'), 'utf8');
const androidTrack = android.slice(android.indexOf('  fun setTrack('), android.indexOf('  fun copyLayout('));
assert.match(androidTrack, /if \(nextTrackId != trackId \|\| nextEpoch != renderEpoch\) \{[\s\S]*displayedGeneration = -1L/);
assert.equal((androidTrack.match(/displayedGeneration = -1L/g) ?? []).length, 1);
assert.match(android, /owner != null && displayedGeneration >= 0/, 'an applied revision keeps the last same-track frame visible');
assert.match(android, /frameRevision != requestedRevision \|\| r\.generation != generation/);
assert.match(androidOwner, /if \(result == 0\) renderedGeneration = m\[RustBridge\.M_GENERATION\]\.toLong\(\)/);
assert.match(android, /if \(failed \|\| session != requestedSession \|\| generation != requestedGeneration \|\| displayedGeneration != requestedGeneration\) \{\s*promise.resolve\(-1\)/);
assert.match(swift, /if result == 0, snap, let appliedRenderEpoch \{\s*emit\(\["state": "snapApplied", "sequence": anchor\.sequence, "renderEpoch": appliedRenderEpoch\]\)/);
assert.match(androidOwner, /if \(result == 0 && snap && appliedRenderEpoch != 0L\) \{\s*emit\(mapOf\("state" to "snapApplied", "sequence" to a\.sequence, "renderEpoch" to appliedRenderEpoch\)\)/);

assert.match(swift, /if result == 0 \{ appliedWakeAnchor = anchor\.wakeID == nil \? nil : anchor \}/);
assert.match(swift, /if result == 0, self\.appliedWakeAnchor\?\.generation == renderedGeneration \{\s*wakeAnchor = self\.appliedWakeAnchor/);
const swiftDraw = releaseView.slice(releaseView.indexOf('    owner.draw(targetMs:'));
assert.match(swiftDraw, /self\.session == epoch[\s\S]*?guard !self\.failed[\s\S]*?self\.frameRevision == requestedRevision, renderedGeneration == self\.generation, self\.surfaceVisible[\s\S]*?else if result == 0 \{[\s\S]*?self\.anchor\?\.wakeID == wakeID, self\.sequence == wakeAnchor\.sequence,[\s\S]*?self\.reportedWakeSequence = wakeAnchor\.sequence\s*self\.onStatus\(\["state": "wakeDrawAccepted"/);
assert.match(androidOwner, /if \(result == 0\) appliedWakeAnchor = a\.takeIf \{ it\.wakeID != null \}/);
assert.match(androidOwner, /if \(result == 0\) wakeAnchor = appliedWakeAnchor\?\.takeIf \{ it\.generation == renderedGeneration \}/);
const androidFrame = android.slice(android.indexOf('  private fun onFrame('), android.indexOf('  private fun markDirty('));
assert.match(androidFrame, /if \(session != epoch\) return[\s\S]*?if \(failed\) return[\s\S]*?frameRevision != requestedRevision \|\| r\.generation != generation[\s\S]*?when \(r\.status\)[\s\S]*?0 -> \{[\s\S]*?reportedWakeSequence = wake\.sequence\s*onStatus\(mapOf\("state" to "wakeDrawAccepted"/);
const androidWakePredicate = androidFrame.match(/if \((attached && foreground && enabled && wake != null[\s\S]*?)\) \{/)[1];
const canReportWake = new Function('attached', 'foreground', 'enabled', 'wake', 'anchor', 'sequence', 'reportedWakeSequence',
  `return ${androidWakePredicate};`);
const freshWake = { wakeID: 3, sequence: 10 };
assert.equal(canReportWake(true, true, true, freshWake, freshWake, 10, 0), true);
for (const state of [
  [false, true, true, freshWake, freshWake, 10, 0], [true, false, true, freshWake, freshWake, 10, 0],
  [true, true, false, freshWake, freshWake, 10, 0], [true, true, true, null, freshWake, 10, 0],
  [true, true, true, freshWake, { wakeID: 4, sequence: 10 }, 10, 0],
  [true, true, true, freshWake, freshWake, 11, 0], [true, true, true, freshWake, freshWake, 10, 10],
]) assert.equal(canReportWake(...state), false, 'stale, duplicate or occluded work cannot acknowledge a wake');

// Run the real Kotlin detach and surface loss with a frame still on the worker. Track changes reparent the view this way.
const androidRun = (name, state, scope = {}) => {
  const from = android.indexOf('{', android.indexOf(`fun ${name}(`));
  const body = android.slice(from, android.indexOf('\n  }', from) + 4).replace(/super\.\w+\([^)]*\)/g, '').replace(/-1L/g, '-1');
  new Function('state', 'scope', `with (scope) with (state) ${body}`)(state, scope);
};
const noop = () => {};
const androidScope = {
  Choreographer: { getInstance: () => ({ removeFrameCallback: noop }) }, main: { removeCallbacks: noop, postDelayed: noop },
  cancelRetry: noop, cancelCue: noop, clearGesture: noop, updatePresentationVisibility: noop, retireSurface: null, st: null,
};
const lateFrame = androidFrame.match(/if \(session != epoch\) return\s*busy = false/)[0];
const returnFrame = (state, epoch) => new Function('state', 'epoch', `with (state) { ${lateFrame} }`)(state, epoch);
const detached = { session: 1, busy: true, animating: true, attached: true, callbackPosted: true, displayedGeneration: 1,
  texture: {}, owner: { setVisible: noop, dispose: noop } };
androidRun('onDetachedFromWindow', detached, androidScope);
androidRun('onSurfaceTextureDestroyed', detached, androidScope);
assert.equal(detached.session, 1, 'a short detach keeps the engine and its session');
assert.equal(detached.busy, true, 'the next draw waits for the frame still on the worker');
returnFrame(detached, 1);
assert.equal(detached.busy, false, 'the late frame frees the worker');
detached.busy = true;
androidRun('releaseOwner', detached, androidScope);
assert.equal(detached.busy, false, 'a retired engine never blocks the next one');
detached.busy = true;
returnFrame(detached, 1);
assert.equal(detached.busy, true, 'a frame from a retired engine cannot free the next one');
assert.match(android, /if \(busy\) \{ busyCallbacks\+\+; repost\(\); return \}[\s\S]*?busy = true; dirty = false/, 'one frame on the worker at a time');
assert.match(androidOwner.slice(androidOwner.indexOf('  fun draw(')), /\} finally \{\s*val r = [^\n]+\s*main\.post \{ done\(r\) \}/, 'every draw returns its result, or lyrics would stop');
console.log('Rust iOS surface recovery PASS');
