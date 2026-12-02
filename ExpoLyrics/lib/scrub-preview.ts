type Listener = () => void;

export type ScrubGesture = {
  token: string;
  seekEpoch: number | null;
  phase: 'begin' | 'update' | 'end';
};

export type ScrubPreviewSource = {
  getSnapshot: () => number | null;
  subscribe: (listener: Listener) => () => void;
};

export function createScrubPreview(
  isCurrent = () => true,
  pendingSeek?: { getSnapshot: () => number | undefined; subscribe: (listener: Listener) => () => void },
) {
  let position: number | null = null;
  let owner: string | undefined;
  const listeners = new Set<Listener>();
  const activityListeners = new Set<Listener>();

  function publish(next: number | null) {
    if (Object.is(next, position)) return;
    const activityChanged = (next === null) !== (position === null);
    position = next;
    listeners.forEach(listener => listener());
    if (activityChanged) activityListeners.forEach(listener => listener());
  }

  return {
    getSnapshot: () => isCurrent() ? position ?? pendingSeek?.getSnapshot() ?? null : null,
    isActive: () => position !== null && isCurrent(),
    subscribe(listener: Listener) {
      listeners.add(listener);
      const unsubscribe = pendingSeek?.subscribe(listener);
      return () => { listeners.delete(listener); unsubscribe?.(); };
    },
    subscribeToActivity(listener: Listener) {
      activityListeners.add(listener);
      return () => { activityListeners.delete(listener); };
    },
    setPosition(next: number | null) {
      if (!isCurrent()) return;
      if (next === null) owner = undefined;
      publish(next);
    },
    owns(token: string) {
      return isCurrent() && owner === token;
    },
    fromGesture(next: number | null, gesture: ScrubGesture) {
      if (!isCurrent()) return false;
      if (gesture.phase === 'begin') owner = gesture.token;
      if (owner !== gesture.token) return false;
      if (gesture.phase === 'end') owner = undefined;
      publish(next);
      return true;
    },
  };
}
