const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'app/(tabs)/index.tsx'), 'utf8');
const ast = ts.createSourceFile('player.tsx', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const declarations = {};
const boundaryReactions = [];
let screen, dock;
function visit(node) {
  if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) declarations[node.name.text] = node.initializer;
  if (ts.isCallExpression(node) && node.expression.getText(ast) === 'useAnimatedReaction') boundaryReactions.push(node.arguments);
  if (ts.isJsxOpeningElement(node)) {
    if (node.attributes.getText(ast).includes('style={styles.screen}')) screen = node;
    if (node.attributes.getText(ast).includes('style={styles.controlsWrap}')) dock = node;
  }
  ts.forEachChild(node, visit);
}
visit(ast);
const js = code => ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2020, module: ts.ModuleKind.CommonJS } }).outputText;
const evaluate = (code, context) => vm.runInNewContext(js(`(${code})`), context);
const moduleContext = { exports: {} };
vm.runInNewContext(js(fs.readFileSync(path.join(root, 'lib/controls-motion.ts'), 'utf8')), moduleContext);
const { controlsAppIsForeground, controlsShowEdge } = moduleContext.exports;
const hookSource = source.slice(source.indexOf('  const clearControlsIdleTimer ='), source.indexOf('  const sendSeekToPlaybackSource ='));
const screenHandler = name => screen.attributes.properties.find(p => p.name?.text === name).initializer.expression.getText(ast);
const sameDeps = (a, b) => a && a.length === b.length && b.every((value, index) => Object.is(value, a[index]));
function boundaryReaction(callbackName, context) {
  const [prepare, react] = boundaryReactions.find(([, callback]) => callback.getText(ast).includes(callbackName));
  const sample = evaluate(prepare.getText(ast), context);
  const notify = evaluate(react.getText(ast), context);
  let previous = null;
  return () => {
    const current = sample();
    notify(current, previous);
    previous = current;
  };
}

// Run the production hook block through dependency-aware effect setup/cleanup
// and a deterministic JS timer queue. This does not emulate UIKit or Reanimated.
function mount(initialAppState = 'active', overrides = {}, { queueTargetWrites = false } = {}) {
  const state = {
    controlsVisible: true, controlsInteractive: true, dockClockParked: false, dockRevealGeneration: 0, liveReducedMotion: false, isLandscape: false,
    fullscreenAlbumMode: false, autoHidePlaybackControls: true,
    landscapeArtControlsVisible: false, tourAutoHideDemo: false,
    tour: { active: false }, scrubPreviewPositionMs: null, ...overrides,
  };
  let dirty = false, cursor = 0, pending = [], now = 0, timerId = 0, api;
  let subscriptions = 0, hidden = 0;
  let visibleTarget = 1;
  const targetWrites = [];
  const hooks = [], timers = new Map(), listeners = new Set();
  const ref = current => ({ current });
  const foregroundInitializer = declarations.controlsForeground?.arguments[0].getText(ast);
  const initialForeground = foregroundInitializer
    ? evaluate(foregroundInitializer, { controlsAppIsForeground, AppState: { currentState: initialAppState } })
    : true; // The prior candidate had no foreground guard.
  const progress = { current: 1, get() { return this.current; }, get value() { return this.current; }, set value(value) { this.current = value; } };
  const context = {
    Math, controlsAppIsForeground, controlsShowEdge,
    controlsForeground: ref(initialForeground),
    cancelAlbumWake() {},
    controlsTouchActive: ref(false), controlsScrubActive: ref(false),
    controlsIntent: ref({ shown: true, generation: 0 }),
    dockHideGeneration: { value: 0, set(value) { this.value = value; } },
    dockClockParkedRef: ref(false), dockRevealPending: ref(false),
    controlsOpacity: progress,
    controlsStageProgress: { current: 1, get() { return this.current; }, set value(value) { this.current = value; } },
    controlsTarget: {
      get: () => visibleTarget,
      set(value) {
        if (!value) hidden++;
        if (queueTargetWrites) targetWrites.push(value);
        else visibleTarget = value;
      },
    },
    controlsIdleTimerRef: ref(null), scheduleControlsHideRef: ref(() => {}), showControlsRef: ref(() => {}),
    isLandscapeRef: ref(state.isLandscape), fullscreenAlbumModeRef: ref(false),
    autoHidePlaybackControlsRef: ref(true), landscapeArtControlsVisibleRef: ref(false),
    CONTROLS_IDLE_TIMEOUT_MS: 2500, CONTROLS_EASE: 'configured cubic', ReanimatedEasing: { linear: 'linear' },
    isCurrentScrubScope: () => !state.currentTrack,
    nativePlaybackBlocked: action => action === 'seek' && state.seekRestricted === true,
    scrubSeekEpoch: undefined,
    scrubPreview: { fromGesture(value) { set('scrubPreviewPositionMs', value); return true; } },
    setScrubPreviewPositionMs: value => set('scrubPreviewPositionMs', value),
    setControlsVisible: value => set('controlsVisible', value),
    setControlsInteractive: value => set('controlsInteractive', value),
    setDockRevealGeneration: value => set('dockRevealGeneration', value),
    setDockClockParked: value => { context.dockClockParkedRef.current = value; set('dockClockParked', value); },
    setLandscapeArtControlsVisible: value => set('landscapeArtControlsVisible', value),
    cancelAnimation: () => {}, withTiming: target => target, withDelay: (_delay, animation) => animation,
    setTimeout: (callback, delay) => { const id = ++timerId; timers.set(id, { callback, time: now + delay }); return id; },
    clearTimeout: id => timers.delete(id),
    AppState: { addEventListener: (name, listener) => {
      assert.equal(name, 'change'); subscriptions++; listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    } },
    useCallback(callback, deps) {
      const index = cursor++;
      if (!sameDeps(hooks[index]?.deps, deps)) hooks[index] = { callback, deps };
      return hooks[index].callback;
    },
    useEffect(create, deps) {
      const index = cursor++;
      if (!sameDeps(hooks[index]?.deps, deps)) {
        pending.push({ index, create, cleanup: hooks[index]?.cleanup });
        hooks[index] = { deps };
      }
    },
    useLayoutEffect(create, deps) { context.useEffect(create, deps); },
  };
  context.currentScrubPreview = { current: context.scrubPreview };
  function set(key, value) {
    if (!Object.is(state[key], value)) { state[key] = value; dirty = true; }
  }
  const render = evaluate(`props => {
    const { controlsVisible, dockClockParked, dockRevealGeneration, liveReducedMotion, isLandscape, fullscreenAlbumMode,
      autoHidePlaybackControls, landscapeArtControlsVisible, tourAutoHideDemo,
      tour } = props;
    const scrubActive = props.scrubPreviewPositionMs !== null;
    ${hookSource}
    return { scheduleControlsHide, handleControlsInteraction, showControls, hideControls, clearControlsIdleTimer };
  }`, context);
  function flush() {
    let iterations = 0;
    do {
      assert.ok(iterations++ < 20, 'effects must settle');
      dirty = false; cursor = 0; pending = [];
      context.isLandscapeRef.current = state.isLandscape;
      context.fullscreenAlbumModeRef.current = state.fullscreenAlbumMode;
      context.autoHidePlaybackControlsRef.current = state.autoHidePlaybackControls;
      context.landscapeArtControlsVisibleRef.current = state.landscapeArtControlsVisible;
      api = render({ ...state });
      Object.assign(context, api);
      pending.forEach(effect => effect.cleanup?.());
      pending.forEach(effect => { hooks[effect.index].cleanup = effect.create(); });
    } while (dirty);
  }
  flush();
  return {
    state, context, timers,
    deliverTargetWrites() {
      for (const value of targetWrites.splice(0)) visibleTarget = value;
    },
    get hidden() { return hidden; }, get subscriptions() { return subscriptions; },
    get interactionCallback() { return api.handleControlsInteraction; },
    change(patch) { Object.assign(state, patch); flush(); },
    touch(name, touches = []) {
      evaluate(screenHandler(name), context)({ nativeEvent: { touches } }); flush();
    },
    scrub(value) {
      evaluate(declarations.handleScrubPreview.arguments[0].getText(ast), context)(value, { token: "gesture", seekEpoch: null, phase: value === null ? "end" : "begin" }); flush();
    },
    interact() { api.handleControlsInteraction(); flush(); },
    app(value) { [...listeners].forEach(listener => listener(value)); flush(); },
    tick(ms) {
      const end = now + ms;
      for (;;) {
        const next = [...timers].sort((a, b) => a[1].time - b[1].time)[0];
        if (!next || next[1].time > end) break;
        now = next[1].time; timers.delete(next[0]); next[1].callback(); flush();
      }
      now = end;
    },
    unmount() { hooks.forEach(hook => hook.cleanup?.()); assert.equal(listeners.size, 0); },
  };
}

const changedTrack = mount();
changedTrack.change({ currentTrack: { id: 'new-song' } });
changedTrack.scrub(500);
assert.equal(changedTrack.state.scrubPreviewPositionMs, null, 'A queued preview from the old track is ignored');
changedTrack.unmount();

// Visibility requests update touch and accessibility eligibility in the same
// render, without waiting for either motion clock or an animation completion.
const immediate = mount();
immediate.tick(2500);
assert.equal(immediate.state.controlsVisible, false);
assert.equal(immediate.state.controlsInteractive, false);
const parkDockClockIfClipped = evaluate(declarations.parkDockClockIfClipped.arguments[0].getText(ast), immediate.context);
const observeDock = boundaryReaction('parkDockClockIfClipped', { ...immediate.context, parkDockClockIfClipped, runOnJS: fn => fn });
immediate.context.controlsOpacity.value = 0.1;
observeDock();
assert.equal(immediate.state.dockClockParked, false, 'a partially exposed dock retains its clock');
immediate.context.controlsOpacity.value = 0;
observeDock();
assert.equal(immediate.state.dockClockParked, true, 'fully clipped dock parks its clock');
immediate.context.handleControlsInteraction();
assert.equal(immediate.context.controlsOpacity.value, 0, 'show holds the clip until the timeline can commit its wake');
immediate.change({});
assert.equal(immediate.state.controlsVisible, true);
assert.equal(immediate.state.controlsInteractive, true);
assert.equal(immediate.state.dockClockParked, false, 'show intent resumes the clock');
parkDockClockIfClipped(immediate.context.dockHideGeneration.value);
assert.equal(immediate.state.dockClockParked, false, 'a queued clip callback cannot repark a revealed dock');
immediate.context.controlsOpacity.value = 0;
immediate.context.hideControls();
assert.equal(immediate.state.dockClockParked, true, 'hide at zero parks even if clipping never crosses another edge');
immediate.unmount();

const batched = mount();
const park = evaluate(declarations.parkDockClockIfClipped.arguments[0].getText(ast), batched.context);
batched.tick(2500);
const firstHide = batched.context.dockHideGeneration.value;
park(firstHide);
batched.context.showControls();
assert.equal(batched.context.controlsOpacity.value, 0, 'batched park and wake holds the clip before commit');
batched.change({});
assert.equal(batched.context.controlsOpacity.value, 1, 'a wake commits even when the clock state returns to its previous value');
batched.context.hideControls();
const secondHide = batched.context.dockHideGeneration.value;
park(firstHide);
assert.equal(batched.state.dockClockParked, false, 'a prior hide receipt cannot park the current hide');
park(secondHide);
assert.equal(batched.state.dockClockParked, true);
batched.unmount();

const queued = mount('active', {}, { queueTargetWrites: true });
queued.tick(2500);
queued.deliverTargetWrites();
const parkQueued = evaluate(declarations.parkDockClockIfClipped.arguments[0].getText(ast), queued.context);
parkQueued(queued.context.dockHideGeneration.value);
queued.change({});
assert.equal(queued.state.dockClockParked, true);
queued.context.showControls();
assert.equal(queued.context.controlsOpacity.value, 0, 'the clip stays shut until the wake commit');
queued.change({});
assert.equal(queued.context.controlsTarget.get(), 0, 'the UI still reports the old hidden target after the wake commit');
assert.equal(queued.state.controlsInteractive, true);
queued.deliverTargetWrites(); // The shared value delivery does not trigger a React render.
assert.equal(queued.context.controlsTarget.get(), 1);
assert.equal(queued.context.controlsOpacity.value, 1, 'wake reveals even while the shared target write is queued');
queued.interact();
queued.change({ fullscreenAlbumMode: true });
queued.change({ fullscreenAlbumMode: false });
assert.equal(queued.context.controlsOpacity.value, 1, 'interaction and fullscreen preserve the reveal');
assert.equal(queued.state.controlsInteractive, true);
queued.unmount();

{
  let parked = false;
  let wakeID = null;
  let fullscreen = false;
  let tourAdvances = 0;
  const context = {
    FULLSCREEN_LYRICS_HIDE_PROGRESS: evaluate(declarations.FULLSCREEN_LYRICS_HIDE_PROGRESS.getText(ast), {}),
    fullscreenAlbumProgress: { value: 0, get() { return this.value; } },
    fullscreenAlbumModeRef: { current: false }, albumArtworkMorphingRef: { current: false },
    pendingAlbumWake: { current: null }, nextAlbumWake: { current: 0 },
    playerVisible: true, isLandscape: false, showLyricsRenderer: true, wakeDrawSupported: true,
    controlsForeground: { current: true },
    get albumLyricsParked() { return parked; },
    setAlbumWakeID(value) { wakeID = value; },
    setAlbumLyricsParked(value) { parked = value; },
    usePlayerTourStore: { getState: () => ({ advance() { tourAdvances++; } }) },
    setAlbumArtworkMorphing() {}, setFullscreenAlbumMode(value) { fullscreen = value; }, setTopBarMounted() {},
    showControls() {}, setScrubPreviewPositionMs() {},
  };
  const callback = name => evaluate(declarations[name].arguments[0].getText(ast), context);
  context.cancelAlbumWake = callback('cancelAlbumWake');
  context.revealLyrics = callback('revealLyrics');
  const call = name => callback(name)();
  const completeWake = callback('completeAlbumWake');
  const observeCover = boundaryReaction('parkAlbumLyricsIfCovered', {
    ...context, runOnJS: fn => fn, parkAlbumLyricsIfCovered: () => call('parkAlbumLyricsIfCovered'),
  });
  call('handleShowFullscreenAlbum'); observeCover();
  assert.equal(parked, false, 'entering while lyrics are visible keeps frames active');
  context.fullscreenAlbumProgress.value = context.FULLSCREEN_LYRICS_HIDE_PROGRESS;
  observeCover();
  assert.equal(parked, true, 'fully concealed lyrics park during the entry animation');
  // Execute the production callbacks with no injected native receipt. These
  // checks cover JS exit policy, not native touch delivery or frame visibility.
  for (const supported of [false, true]) for (const covered of [false, true])
    for (const renderer of [false, true]) for (const pending of [null, 41])
      for (const lyrics of [[], [{ text: 'Sample lyric' }]]) for (const isPlaying of [false, true]) {
        fullscreen = true;
        parked = covered;
        wakeID = pending;
        context.pendingAlbumWake.current = pending;
        context.fullscreenAlbumModeRef.current = true;
        Object.assign(context, { wakeDrawSupported: supported, showLyricsRenderer: renderer, lyrics, isPlaying });
        const beforeTour = tourAdvances;
        call('handleShowLyrics');
        assert.equal(fullscreen, false, 'the mic exits without waiting for any native draw');
        assert.equal(context.fullscreenAlbumModeRef.current, false);
        assert.equal(parked, false, 'exit unparks the renderer');
        assert.equal(context.pendingAlbumWake.current, null, 'exit retires any pending wake');
        assert.equal(wakeID, null, 'exit clears the pending wake state');
        assert.equal(tourAdvances, beforeTour + 1, 'exit advances the lyrics lesson');
        completeWake(pending ?? 41);
        assert.equal(tourAdvances, beforeTour + 1, 'late receipts cannot repeat the exit or tour advance');
      }
  call('parkAlbumLyricsIfCovered');
  assert.equal(parked, false, 'a queued cover notification cannot repark after exit');
  call('handleShowFullscreenAlbum');
  assert.equal(parked, true, 'reversing while still concealed parks without another threshold edge');
  const beforeStaleReceipt = tourAdvances;
  completeWake(41);
  assert.equal(fullscreen, true, 'a stale receipt cannot exit newly entered fullscreen');
  assert.equal(tourAdvances, beforeStaleReceipt, 'a stale receipt cannot advance the new tour step');
  call('handleShowLyrics');
  assert.equal(fullscreen, false, 'another mic tap exits the new fullscreen session');
  context.fullscreenAlbumProgress.value = 0;
  call('handleShowFullscreenAlbum'); call('parkAlbumLyricsIfCovered');
  assert.equal(parked, false, 're-entering after reveal stays active until zero opacity again');
}

// Hidden lyric interactions retain the renderer's action and reveal callback.
// The screen's raw touch bookkeeping must not consume or pre-empt that action.
const hiddenLyrics = mount();
hiddenLyrics.tick(2500);
assert.equal(hiddenLyrics.state.controlsVisible, false);
hiddenLyrics.touch('onTouchStart');
assert.equal(hiddenLyrics.state.controlsVisible, false, 'raw touch does not steal a hidden lyric interaction');
hiddenLyrics.interact();
assert.equal(hiddenLyrics.state.controlsVisible, true, 'the lyric renderer callback reveals controls');
assert.equal(hiddenLyrics.state.controlsInteractive, true);
hiddenLyrics.touch('onTouchEnd'); hiddenLyrics.tick(2500);
assert.equal(hiddenLyrics.state.controlsVisible, false);
hiddenLyrics.change({ liveReducedMotion: true }); hiddenLyrics.interact();
assert.equal(hiddenLyrics.state.controlsVisible, true, 'hidden lyric interaction also reveals with reduced motion');
hiddenLyrics.unmount();

for (const landscape of [false, true]) for (const terminal of ['onTouchEnd', 'onTouchCancel']) {
  const player = mount('active', { isLandscape: landscape, landscapeArtControlsVisible: landscape });
  player.touch('onTouchStart');
  player.scrub(1234);
  const originalInteraction = player.interactionCallback;
  player.change({ liveReducedMotion: true });
  player.change({ landscapeArtControlsVisible: false });
  player.change({ landscapeArtControlsVisible: true, liveReducedMotion: false });
  player.change({ autoHidePlaybackControls: false });
  player.change({ autoHidePlaybackControls: true });
  assert.equal(player.context.controlsTouchActive.current, true);
  assert.equal(player.context.controlsScrubActive.current, true);
  assert.equal(player.state.scrubPreviewPositionMs, 1234, 'dependency changes cannot cancel a scrub');
  assert.equal(player.interactionCallback, originalInteraction, 'motion policy cannot recreate the scrub gesture through onUserInteraction');
  assert.equal(player.subscriptions, 1, 'callback churn cannot resubscribe lifecycle listener');
  player.tick(12000);
  assert.equal(player.timers.size, 0, 'touch and scrub pause idle through dependency changes');
  player.touch(terminal);
  player.tick(4000);
  assert.equal(player.timers.size, 0, 'touch finalization cannot end a still-active scrub');
  player.scrub(null);
  assert.equal(player.timers.size, 1, 'scrub end re-arms after root touch finalization');
  player.tick(2499);
  assert.equal(landscape ? player.state.landscapeArtControlsVisible : player.state.controlsVisible, true);
  player.tick(1);
  assert.equal(landscape ? player.state.landscapeArtControlsVisible : player.state.controlsVisible, false);
  player.unmount();
}
for (const terminal of ['onTouchEnd', 'onTouchCancel']) {
  const player = mount();
  player.touch('onTouchStart');
  player.scrub(500);
  player.scrub(null);
  assert.equal(player.timers.size, 0, 'scrub end retains remaining raw touch ownership');
  player.touch(terminal);
  assert.equal(player.timers.size, 1);
  player.unmount();
}
for (const label of ['previous long hold', 'next long hold']) for (const terminal of ['onTouchEnd', 'onTouchCancel']) {
  const player = mount();
  const queuedTimeout = [...player.timers.values()][0].callback;
  player.touch('onTouchStart');
  player.change({ liveReducedMotion: true });
  queuedTimeout();
  for (let i = 0; i < 12; i++) { player.tick(1000); player.interact(); }
  assert.equal(player.timers.size, 0, `${label} has no arbitrary hold timeout`);
  assert.equal(player.hidden, 0, 'even a queued obsolete timeout respects current ownership');
  player.touch(terminal, [{}]);
  assert.equal(player.timers.size, 0, 'second finger retains ownership after partial release or cancellation');
  player.touch(terminal);
  assert.equal(player.timers.size, 1);
  player.tick(2500);
  assert.equal(player.state.controlsVisible, false);
  player.unmount();
}
for (const initial of [null, 'unknown', 'active']) {
  const player = mount(initial);
  assert.equal(player.timers.size, 1, `initial ${initial} cannot strand timer without a change event`);
  player.tick(2500);
  assert.equal(player.state.controlsVisible, false);
  player.unmount();
}
for (const initial of ['background', 'inactive']) {
  const player = mount(initial);
  assert.equal(player.timers.size, 0);
  player.app('active');
  assert.equal(player.timers.size, 1);
  player.touch('onTouchStart'); player.scrub(500);
  player.app('background');
  assert.equal(player.context.controlsTouchActive.current, false);
  assert.equal(player.context.controlsScrubActive.current, false);
  assert.equal(player.state.scrubPreviewPositionMs, null);
  assert.equal(player.timers.size, 0, 'preview reset in background cannot arm idle');
  player.app('active');
  assert.equal(player.timers.size, 1);
  player.unmount();
}
// A foreground notification resolving initial unknown state is not a loss of ownership.
const discovering = mount(null);
discovering.touch('onTouchStart'); discovering.scrub(123);
discovering.app('active');
assert.equal(discovering.state.scrubPreviewPositionMs, 123);
assert.equal(discovering.context.controlsTouchActive.current, true);
assert.equal(discovering.timers.size, 0);
discovering.unmount();
const restricted = mount('active', { seekRestricted: true });
restricted.scrub(123);
assert.equal(restricted.state.scrubPreviewPositionMs, null, 'the extracted handler blocks restricted seek previews');
assert.equal(restricted.context.controlsScrubActive.current, false);
restricted.unmount();
// Superseded timers cannot hide early after policy reruns or release.
for (const landscape of [false, true]) {
  const renewed = mount('active', { isLandscape: landscape, landscapeArtControlsVisible: landscape });
  const stale = [...renewed.timers.values()][0].callback;
  renewed.touch('onTouchStart'); renewed.tick(1000); renewed.touch('onTouchEnd');
  stale();
  assert.equal(landscape ? renewed.state.landscapeArtControlsVisible : renewed.state.controlsVisible, true);
  assert.equal(renewed.timers.size, 1);
  renewed.tick(2499);
  assert.equal(landscape ? renewed.state.landscapeArtControlsVisible : renewed.state.controlsVisible, true);
  renewed.tick(1);
  assert.equal(landscape ? renewed.state.landscapeArtControlsVisible : renewed.state.controlsVisible, false);
  renewed.unmount();
}
// A mode change must re-arm even when preview was already null (no state update).
const touring = mount();
touring.tick(1000);
touring.change({ tour: { active: true } });
assert.equal(touring.timers.size, 1, 'tour transition cannot clear idle without re-arming');
touring.tick(2499);
assert.equal(touring.state.controlsVisible, true);
touring.tick(1);
assert.equal(touring.state.controlsVisible, false);
touring.unmount();
const player = mount();
player.touch('onTouchStart'); player.scrub(999);
player.change({ fullscreenAlbumMode: true });
assert.equal(player.context.controlsTouchActive.current, false);
assert.equal(player.context.controlsScrubActive.current, false);
assert.equal(player.state.scrubPreviewPositionMs, null);
assert.equal(player.timers.size, 0);
player.change({ fullscreenAlbumMode: false });
assert.equal(player.timers.size, 1);
player.touch('onTouchStart'); player.scrub(999);
player.change({ isLandscape: true });
assert.equal(player.state.scrubPreviewPositionMs, null);
assert.equal(player.context.controlsTouchActive.current, false);
player.change({ isLandscape: false });
player.touch('onTouchStart'); player.scrub(999);
player.change({ tour: { active: true } });
assert.equal(player.state.scrubPreviewPositionMs, null);
player.touch('onTouchStart'); player.scrub(500);
player.unmount();
assert.equal(player.timers.size, 0);
assert.equal(player.context.controlsTouchActive.current, false);
assert.equal(player.context.controlsScrubActive.current, false);
console.log('Controls lifecycle checks passed: production hook dependencies and effect cleanup, scrub/hold ownership, both release orders, cancellation, mode transitions, lifecycle and unknown initial AppState. JS policy only, not native event delivery.');
