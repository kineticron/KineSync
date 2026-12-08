import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import type { StudioProject } from '@/lib/sync-studio/engine';
import { createStudioHistory } from '@/lib/sync-studio/history';
import { DEFAULT_SYNC_STUDIO_SETTINGS, discardSyncStudioDraft, loadSyncStudioDrafts, loadSyncStudioSettings, saveSyncStudioDraft,
  saveSyncStudioSettings, withDraftId, type SyncStudioSettings } from '@/lib/sync-studio/storage';
import { usePlaybackStore } from '@/store/playback-store';

/**
 * The open project with undo/redo (lib/sync-studio/history.ts, shared with the
 * Desktop Bridge), its drafts on the phone and the settings. `projectRef`
 * always holds the latest project so gesture handlers never act on a stale
 * copy, and every change re-renders, so the screen always shows the current timings.
 */
export function useSyncStudio() {
  const [settings, setSettings] = useState<SyncStudioSettings>(DEFAULT_SYNC_STUDIO_SETTINGS);
  /** Songs in progress for "Continue", newest first (up to five). */
  const [drafts, setDrafts] = useState<StudioProject[]>([]);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const remember = useCallback((project: StudioProject) => { void saveSyncStudioDraft(project).then(setDrafts); }, []);
  // Each finished edit is saved to the device; changes inside a slide pass are
  // saved once the finger lifts (`commit`), so sliding never writes to storage.
  // "Continue" opens this latest copy.
  const history = useMemo(() => createStudioHistory({ save: remember }), [remember]);
  const state = useSyncExternalStore(history.subscribe, history.getState);
  const projectRef = useMemo(() => ({ get current() { return history.project(); } }), [history]);

  useEffect(() => {
    void loadSyncStudioSettings().then(setSettings);
    void loadSyncStudioDrafts().then(setDrafts);
    // Save when the app is backgrounded or the screen closes, even mid-slide.
    const save = () => { const project = history.project(); if (project) void saveSyncStudioDraft(project); };
    const subscription = AppState.addEventListener('change', (next) => { if (next !== 'active') save(); });
    return () => { subscription.remove(); save(); };
  }, [history]);

  const open = useCallback((opened: StudioProject) => {
    // Each project keeps its draft id, so its edits update one "Continue" entry.
    const project = withDraftId(opened);
    history.open(project, { wasDraft: draftsRef.current.some((draft) => draft.id === project.id) });
  }, [history]);

  /**
   * Leave the project. `keep: false` (chosen on leaving) puts back the version
   * it was opened with, or removes a new project from "Continue".
   */
  const close = useCallback(({ keep = true }: { keep?: boolean } = {}) => {
    const result = history.close({ keep });
    if (result && 'remember' in result) remember(result.remember);
    else if (result) void discardSyncStudioDraft(result.discard).then(setDrafts);
  }, [history, remember]);

  const discardDraft = useCallback((id: string) => { void discardSyncStudioDraft(id).then(setDrafts); }, []);

  const updateSettings = useCallback((patch: Partial<SyncStudioSettings>) => {
    setSettings((current) => {
      const next = { ...current, ...patch };
      void saveSyncStudioSettings(next);
      return next;
    });
  }, []);

  return { project: state.project, projectRef, history, canUndo: state.past.length > 0, canRedo: state.future.length > 0,
    apply: history.apply, applySteps: history.applySteps, batchOnTop: history.batchOnTop, undoBatch: history.undoBatch, replace: history.replace, commit: history.commit, checkpoint: history.checkpoint, revertToCheckpoint: history.revertToCheckpoint,
    open, close, isDirty: history.isDirty, markSaved: history.markSaved, undo: history.undo, redo: history.redo, drafts, discardDraft, settings, updateSettings };
}

/** The song position and play state, refreshed ten times a second while the screen is open. */
export function useSongClock(positionOf: () => number, playingOf: () => boolean) {
  const [clock, setClock] = useState(() => ({ position: positionOf(), isPlaying: playingOf() }));
  const storePlaying = usePlaybackStore((state) => state.isPlaying);
  useEffect(() => {
    const read = () => setClock({ position: positionOf(), isPlaying: playingOf() });
    read();
    const timer = setInterval(read, 100);
    return () => clearInterval(timer);
  }, [playingOf, positionOf, storePlaying]);
  return clock;
}
