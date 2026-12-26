/**
 * One share export (a lyrics video) made in the background: the share screen
 * starts it and can be left at once, the rest of the app stays usable, and a
 * small pill (components/share/share-job-pill.tsx) shows the progress and
 * offers Share or Save when it is ready. No UI here: any front end can read
 * `useShareJob()` and call the functions below.
 *
 * It keeps going with KineSync in the background: on Android a foreground
 * service shows the progress as a notification (with Cancel) and a "ready"
 * notification at the end (lib/share/video-encoder.ts).
 */
import { create } from 'zustand';
import { finishBackgroundWork, onBackgroundCancel, startBackgroundWork, updateBackgroundWork } from '@/lib/share/video-encoder';

export type ShareJobKind = 'picture' | 'video';
export type ShareJobAction = 'share' | 'save';
export type ShareJob = {
  id: number;
  kind: ShareJobKind;
  /** What to do with the file when it is ready. */
  action: ShareJobAction;
  status: 'working' | 'ready' | 'failed';
  /** 0..1 while working. */
  progress: number;
  /** The finished file. */
  uri?: string;
  error?: string;
};

/** Makes the file: reports progress 0..1, checks `cancelled` between steps, returns the file's URI (null when cancelled). */
export type ShareJobWork = (onProgress: (fraction: number) => void, cancelled: () => boolean) => Promise<string | null>;

const useStore = create<{ job: ShareJob | null }>(() => ({ job: null }));
let cancelRequested = false;
let nextId = 1;
let stopListening: (() => void) | null = null;

export const useShareJob = () => useStore((state) => state.job);
export const getShareJob = () => useStore.getState().job;
export const shareJobWorking = () => getShareJob()?.status === 'working';

const update = (id: number, change: Partial<ShareJob>) => useStore.setState((state) =>
  state.job?.id === id ? { job: { ...state.job, ...change } } : state);

/** Start making a file in the background. One at a time: false when one is still being made. */
export function startShareJob(kind: ShareJobKind, action: ShareJobAction, work: ShareJobWork) {
  if (shareJobWorking()) return false;
  const id = nextId++;
  cancelRequested = false;
  useStore.setState({ job: { id, kind, action, status: 'working', progress: 0 } });
  const what = kind === 'picture' ? 'picture' : 'video';
  startBackgroundWork(`Making the lyrics ${what}`);
  stopListening?.();
  stopListening = onBackgroundCancel(cancelShareJob);
  const end = (message = '') => {
    stopListening?.();
    stopListening = null;
    finishBackgroundWork(message ? `Lyrics ${what} ready` : '', message);
  };
  let shown = 0;
  const onProgress = (fraction: number) => {
    // Whole percents only, so the pill redraws about a hundred times at most.
    if (Math.floor(fraction * 100) === Math.floor(shown * 100) && fraction < 1) return;
    shown = fraction;
    update(id, { progress: fraction });
    updateBackgroundWork(fraction);
  };
  void work(onProgress, () => cancelRequested).then((uri) => {
    if (getShareJob()?.id !== id) { end(); return; }
    if (!uri) { end(); useStore.setState({ job: null }); return; }
    end(action === 'save' ? 'Open KineSync to save it.' : 'Open KineSync to share it.');
    update(id, { status: 'ready', progress: 1, uri });
  }).catch((error: unknown) => {
    end();
    update(id, { status: 'failed', error: error instanceof Error ? error.message : String(error) });
  });
  return true;
}

/** Stop the file being made (it is dropped), or dismiss a finished or failed one. */
export function cancelShareJob() {
  if (shareJobWorking()) cancelRequested = true;
  else useStore.setState({ job: null });
}

/** The finished file was shared or saved: the pill goes away. */
export const clearShareJob = () => useStore.setState({ job: null });
