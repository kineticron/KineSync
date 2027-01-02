// Gesture contract copied from native Skia (`native-lyrics-view.tsx` row
// Pressables + list takeover). Kept renderer-agnostic so it can be unit-tested.
const LONG_PRESS_MS = 540;
// A line held this long opens Share. Past LONG_PRESS_MS the touch is already a
// hold, so letting go early does nothing instead of seeking.
const HOLD_TO_SHARE_MS = 2000;
const DRAG_SLOP = 4;
// A still finger rolls a few points over two seconds.
const HOLD_SLOP = 10;

/**
 * Follow ownership is keyed by track identity. A new song starts following
 * even when the parent still carries the previous song's manual false. Same
 * track revisions (translation, credits, layout) never reset ownership.
 * @param {{ trackId: string, resetPending: boolean }} state
 * @param {string} trackId
 * @param {boolean} followEnabled
 */
function nextFollowState(state, trackId, followEnabled) {
  if (state.trackId !== trackId) return { trackId, resetPending: true };
  if (state.resetPending && followEnabled) return { ...state, resetPending: false };
  return state;
}

/** The follow value to send for this render. A pending track reset wins over a
 * stale parent false until the parent acknowledges the new track. */
function desiredFollow(state, followEnabled) {
  return state.resetPending ? true : followEnabled;
}

/** A real touch or explicit follow false ends the new-track reset window. */
function clearFollowReset(state) {
  return state.resetPending ? { ...state, resetPending: false } : state;
}

/**
 * @param {{
 *   hitTest: (y: number, x: number) => number | { unavailable: true } | Promise<number | { unavailable: true }>,
 *   scrollBy: (dy: number) => void,
 *   fling: (velocity: number) => void,
 *   setFollowing: (following: boolean) => void,
 *   followIntent?: () => boolean,
 *   followOwnership?: () => number,
 *   restoreUnavailableFollow?: () => void,
 *   tapEnabled: () => boolean,
 *   shouldRevealTap?: (pageY: number) => boolean,
 *   reserveTouchEpoch?: () => void,
 *   onFooterPress?: (target: number) => void,
 *   onLinePress: (index: number) => void,
 *   onLineLongPress: (index: number) => void,
 *   onAutoFollowChange: (enabled: boolean) => void,
 *   onUserInteraction: () => void,
 *   setTimer?: (fn: () => void, ms: number) => unknown,
 *   clearTimer?: (handle: unknown) => void,
 *   now?: () => number,
 * }} options
 */
function createRustLyricsGesture({
  hitTest,
  scrollBy,
  fling = () => {},
  setFollowing = () => {},
  followIntent = () => false,
  followOwnership = () => 0,
  restoreUnavailableFollow = () => { setFollowing(true); onAutoFollowChange(true); },
  tapEnabled,
  holdEnabled = () => true,
  shouldRevealTap = () => false,
  reserveTouchEpoch = () => {},
  onLinePress,
  onFooterPress = () => {},
  onLineLongPress,
  onAutoFollowChange,
  onUserInteraction,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
  now = () => performance.now(),
}) {
  let active = null;
  let releasedHit = null;
  let token = 0;
  const cancel = (current) => {
    if (current?.timer != null) clearTimer(current.timer);
    if (current) current.timer = null;
  };
  // Skia `takeOwnership`: the viewport belongs to the user from touch-down, even
  // if the gesture ends as a tap. A tap re-enables follow in `release`.
  // Ownership alone never starts escape grace. Native manual scroll-away
  // samples own that deadline, independently of touches and later gestures.
  const takeOwnership = () => {
    setFollowing(false);
    onAutoFollowChange(false);
    onUserInteraction();
  };
  return {
    grant(y, x = 0, pageY = y) {
      cancel(active);
      releasedHit = null;
      token += 1;
      // Snapshot before any interaction can reveal controls. Keep this intent
      // through release, even if parent props change during the touch.
      const revealOnly = shouldRevealTap(pageY);
      const stamp = now();
      const current = { startedAt: stamp, revealOnly, token, index: -1, unavailable: false, hitSettled: false,
        priorFollow: followIntent(), ownership: 0, moved: false, longPressed: false, released: false,
        lastDy: 0, lastTime: stamp, velocity: 0, timer: null, hit: null };
      active = current;
      // UIKit owns follow only once its pan begins. A tap/hold/cancel in the
      // reveal zone must not manufacture a false follow command or row hit.
      if (revealOnly) { reserveTouchEpoch(); return; }
      takeOwnership();
      current.ownership = followOwnership();
      current.hit = Promise.resolve(hitTest(y, x))
        .then((index) => {
          if (Number.isInteger(index)) current.index = index;
          else if (index?.unavailable === true) current.unavailable = true;
          current.hitSettled = true;
          return current.index;
        })
        .catch(() => { current.hitSettled = true; return -1; });
      const press = () => {
        if (current.index >= 0) {
          onLineLongPress(current.index);
        } else {
          // A slow first hit test must still select, not silently drop the hold.
          void current.hit.then((index) => { if (current.token === token && current.longPressed && index >= 0) onLineLongPress(index); });
        }
      };
      current.timer = setTimer(() => {
        if (active !== current || current.moved || current.longPressed || !holdEnabled()) return;
        current.longPressed = true;
        current.timer = null;
        onUserInteraction();
        press();
      }, HOLD_TO_SHARE_MS);
    },
    move(dy, dx = 0) {
      if (!active) return;
      const distance = active.revealOnly ? Math.hypot(dx, dy) : Math.abs(dy);
      const slop = !active.revealOnly && now() - active.startedAt >= LONG_PRESS_MS ? HOLD_SLOP : DRAG_SLOP;
      if (!active.moved && distance <= slop) return;
      if (!active.moved && active.revealOnly) takeOwnership();
      active.moved = true;
      cancel(active);
      const delta = dy - active.lastDy;
      const stamp = now();
      const interval = Math.max(1, stamp - active.lastTime);
      // iOS keeps a trimmed velocity so a small final sample cannot erase a
      // fast flick; positive content offset means the finger moved up.
      active.velocity = active.velocity * 0.8 + (delta / interval) * 0.2;
      active.lastDy = dy;
      active.lastTime = stamp;
      // PanResponder dy grows downward; content offset grows upward.
      if (delta !== 0) scrollBy(-delta);
    },
    release() {
      if (!active) return;
      const current = active;
      active = null;
      current.released = true;
      cancel(current);
      if (current.moved) {
        fling(-current.velocity);
        return;
      }
      if (current.revealOnly) {
        if (now() - current.startedAt < LONG_PRESS_MS) onUserInteraction();
        return;
      }
      const held = current.longPressed || now() - current.startedAt >= LONG_PRESS_MS;
      // A fast tap can release before the native hit test resolves; finish the
      // press when it lands instead of dropping the seek. A tap outside every
      // row never restores follow (Skia only presses actual rows).
      const press = (index) => {
        if (current.token !== token) return;
        if (current.unavailable) {
          if (current.priorFollow && current.ownership === followOwnership()) {
            restoreUnavailableFollow();
          }
          return;
        }
        if (index === -1) return;
        if (held) {
          // Nothing seeks or moves on an abandoned hold, so auto scroll stays as it was.
          if (!current.longPressed && current.priorFollow && current.ownership === followOwnership()) {
            restoreUnavailableFollow();
          }
          return;
        }
        if (index <= -2 && index >= -5) {
          onUserInteraction();
          onFooterPress(index);
          return;
        }
        if (index < 0) return;
        setFollowing(true);
        onAutoFollowChange(true);
        onUserInteraction();
        if (tapEnabled()) onLinePress(index);
      };
      if (current.index !== -1) press(current.index);
      else {
        releasedHit = current;
        void current.hit.then(index => {
          if (releasedHit === current) releasedHit = null;
          press(index);
        });
      }
    },
    terminate(restoreInterruptedFollow) {
      const interrupted = active ?? releasedHit;
      releasedHit = null;
      // A settled row still needs release to hand follow back. Canceling for a
      // revision can restore that intent without dispatching the old row.
      const awaitingRowRelease = interrupted && !interrupted.released &&
        !interrupted.longPressed && interrupted.index >= 0;
      if (restoreInterruptedFollow && interrupted?.token === token && !interrupted.moved &&
          !interrupted.revealOnly && interrupted.priorFollow &&
          (!interrupted.hitSettled || interrupted.unavailable || awaitingRowRelease) &&
          interrupted.ownership === followOwnership()) {
        restoreInterruptedFollow();
      }
      token += 1;
      if (!active) return;
      const current = active;
      cancel(current);
      active = null;
      // Ending outside the content still rebounds instead of stranding the
      // rubber band when the surface is torn down mid-drag.
      if (current.moved) fling(0);
    },
    isActive() {
      return active !== null;
    },
    get token() {
      return token;
    },
  };
}

module.exports = { LONG_PRESS_MS, HOLD_TO_SHARE_MS, DRAG_SLOP, HOLD_SLOP, createRustLyricsGesture, nextFollowState, desiredFollow, clearFollowReset };
