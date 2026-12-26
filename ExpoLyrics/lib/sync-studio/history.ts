import type { StudioProject } from '@/lib/sync-studio/engine';

/** How many undo steps are kept. */
export const MAX_HISTORY = 120;

export type StudioHistoryState = {
  project: StudioProject | null;
  past: StudioProject[];
  future: StudioProject[];
};

/** What leaving a project asks the drafts list to do (see `close`). */
export type StudioCloseResult = { remember: StudioProject } | { discard: string } | null;

/**
 * The open Sync Studio project with undo and redo, without any UI. The phone's
 * useSyncStudio hook and the Desktop Bridge's Sync Studio window both keep
 * their project here. Every change is immediate (`project()` is current the
 * moment an edit returns, so quick taps never act on a stale copy) and then
 * tells the listeners.
 *
 * `save` keeps the draft: it is called with each finished change (opening,
 * an edit, undo, redo), never inside a slide pass, whose changes are
 * `transient` and saved once by `commit` when the finger lifts.
 */
export function createStudioHistory({ save }: { save?: (project: StudioProject) => void } = {}) {
  let state: StudioHistoryState = { project: null, past: [], future: [] };
  /** Changes inside a slide pass: saved once the finger lifts (`commit`). */
  let transient = false;
  /**
   * The project as it was when opened, or when last saved to the vault, and
   * whether it was already a draft then. Leaving on purpose can go back to it.
   */
  let baseline: { project: StudioProject; wasDraft: boolean } | null = null;
  const listeners = new Set<() => void>();
  /**
   * The last run of several commands (applySteps): how many undo steps it
   * made and the project it ended on. While it is still the newest change,
   * the first Undo can offer to take back all of it (`batchOnTop`).
   */
  let batch: { size: number; project: StudioProject } | null = null;
  const set = (next: StudioHistoryState) => {
    const before = state.project;
    if (batch && next.project !== batch.project) batch = null;
    state = next;
    if (next.project && next.project !== before && !transient) save?.(next.project);
    listeners.forEach((listener) => listener());
  };

  return {
    /** For useSyncExternalStore: the same object until something changes. */
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    project: () => state.project,
    canUndo: () => state.past.length > 0,
    canRedo: () => state.future.length > 0,
    isTransient: () => transient,

    /** Apply an edit as one undo step. Returns the project after it. */
    apply(edit: (project: StudioProject) => StudioProject) {
      const current = state.project;
      if (!current) return current;
      const next = edit(current);
      if (next === current) return current;
      transient = false;
      set({ project: next, past: [...state.past, current].slice(-MAX_HISTORY), future: [] });
      return next;
    },

    /**
     * Apply several edits, each its own undo step (commands run one after
     * another). Edits that change nothing make no step. Returns the project
     * after them and how many steps were made.
     */
    applySteps(edits: ((project: StudioProject) => StudioProject)[]) {
      let current = state.project;
      if (!current) return { project: current, steps: 0 };
      const past = [...state.past];
      let steps = 0;
      for (const edit of edits) {
        const next = edit(current);
        if (next === current) continue;
        past.push(current);
        current = next;
        steps++;
      }
      if (!steps) return { project: current, steps };
      transient = false;
      batch = null;
      set({ project: current, past: past.slice(-MAX_HISTORY), future: [] });
      batch = steps > 1 ? { size: Math.min(steps, state.past.length), project: current } : null;
      return { project: current, steps };
    },

    /** Steps of the last several-command run, while it is still the newest change (0 otherwise). */
    batchOnTop: () => (batch && batch.project === state.project ? batch.size : 0),

    /** Undo every step of the last several-command run at once. */
    undoBatch() {
      const size = batch && batch.project === state.project ? batch.size : 0;
      if (!size || !state.project) return;
      const cut = state.past.length - size;
      const target = state.past[cut];
      transient = false;
      // Redo brings them back one step at a time.
      const undone = [...state.past.slice(cut + 1), state.project];
      set({ project: target, past: state.past.slice(0, cut), future: [...undone, ...state.future] });
    },

    /** Change the project without a new undo step. `pass`: inside a slide pass, saved later by `commit`. */
    replace(edit: (project: StudioProject) => StudioProject, { pass = false }: { pass?: boolean } = {}) {
      const current = state.project;
      if (!current) return current;
      const next = edit(current);
      if (next === current) return current;
      transient = pass;
      set({ ...state, project: next });
      return next;
    },

    /** The end of a slide pass: from now on the project is saved again. */
    commit() {
      transient = false;
      if (state.project) save?.(state.project);
    },

    /** Mark the start of a multi-step gesture (a slide pass) so it undoes in one step. */
    checkpoint() {
      const current = state.project;
      if (current) set({ ...state, past: [...state.past, current].slice(-MAX_HISTORY), future: [] });
    },

    /** Restore the project as it was at the last checkpoint (a cancelled slide). */
    revertToCheckpoint() {
      const previous = state.past.at(-1);
      if (!previous) return;
      transient = false;
      set({ project: previous, past: state.past.slice(0, -1), future: state.future });
    },

    undo() {
      const previous = state.past.at(-1);
      if (!previous || !state.project) return;
      transient = false;
      set({ project: previous, past: state.past.slice(0, -1), future: [state.project, ...state.future] });
    },

    redo() {
      const [next, ...future] = state.future;
      if (!next || !state.project) return;
      transient = false;
      set({ project: next, past: [...state.past, state.project], future });
    },

    /** Open a project (with its draft id already given). `wasDraft`: it is already in "Continue". */
    open(project: StudioProject, { wasDraft = false }: { wasDraft?: boolean } = {}) {
      baseline = { project, wasDraft };
      transient = false;
      set({ project, past: [], future: [] });
    },

    /** Changed since it was opened or last saved to the vault (undoing back to it counts as unchanged). */
    isDirty: () => state.project != null && state.project !== baseline?.project,

    /** Saved to the vault: that version is the one "Discard" goes back to. */
    markSaved() {
      if (state.project) baseline = { project: state.project, wasDraft: true };
    },

    /**
     * Leave the project. Returns what the drafts list should do: keep the
     * project as it is, or (`keep: false`, chosen on leaving) put back the
     * version it was opened with, or remove a new project from "Continue".
     */
    close({ keep = true }: { keep?: boolean } = {}): StudioCloseResult {
      const current = state.project;
      const original = baseline;
      baseline = null;
      transient = false;
      set({ project: null, past: [], future: [] });
      if (current && keep) return { remember: current };
      else if (current && original?.wasDraft) return { remember: original.project };
      else if (current?.id) return { discard: current.id };
      return null;
    },
  };
}

export type StudioHistory = ReturnType<typeof createStudioHistory>;
