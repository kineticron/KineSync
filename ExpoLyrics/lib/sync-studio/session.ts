import {
  clearLineWords, deleteLine, isLineWordSynced, endLastWord, endUnit, leadInPosition, lineAtTime, lineText, markLineEnd, markLineStart,
  nextIndexToSync, nextUntimedWord, nextWordRow, openUnit, pasteLineAfter, previousLeadIndex, restartUnit, rowStart,
  slideLine, tapEnd, tapWord, type StudioLine, type StudioProject, type StudioStage,
} from '@/lib/sync-studio/engine';
import type { StudioHistory } from '@/lib/sync-studio/history';
import type { SyncStudioSettings } from '@/lib/sync-studio/settings';

/**
 * A Sync Studio session without any UI: where you are (stage, cursor, the unit
 * picked to resync, edit or preview, the clipboard, the last message) and every
 * action the buttons and keys call: tapping line starts and pauses, tap mode's
 * Start / Commit / End keys (with "Last G: End" and "Hold: End"), slide passes,
 * moving between lines, copy / cut / paste. All edits themselves are the pure
 * functions in engine.ts, applied through the project history (history.ts).
 *
 * The phone (components/sync-studio/use-studio-session.ts) and the Desktop
 * Bridge's Sync Studio window both drive this same controller; each gives it
 * the song (position, seek, play), its settings and, if it has one, a feel for
 * taps. Saving, exporting and the layout are each front end's own.
 */

/** "Hold: End": a Start or Commit held at least this long ends its word when let go; shorter is a tap. */
export const HOLD_END_MS = 300;
/** With "Rewind" on, moving to the next line plays it from this far before it. */
export const NEXT_LINE_LEAD_IN_MS = 500;

/** The song Sync Studio taps against: Spotify, the phone's own file, or the desktop's. */
export type StudioPlayer = {
  /** The song position right now, in ms. */
  position: () => number;
  seek: (positionMs: number) => void;
  /** Play, if paused. */
  play: () => void;
};

export type StudioControllerOptions = {
  history: StudioHistory;
  player: StudioPlayer;
  /** The settings right now (they can change while a project is open). */
  settings: () => SyncStudioSettings;
  /** A light tap feel (haptics on the phone); `select` while sliding over words. */
  feedback?: { tap?: () => void; select?: () => void };
  /** The row the editor should bring into view (back from the preview). */
  onShowRow?: (index: number) => void;
  /** The clock "Hold: End" measures a press with. */
  now?: () => number;
};

export type StudioSessionState = {
  stage: StudioStage;
  cursor: number;
  /** Tap mode: a unit picked in the pad to resync on its own (Start, then Commit or End). */
  focus: number | null;
  mode: 'edit' | 'preview';
  /** A short message about what just happened; the front end clears it after a moment. */
  notice: string;
  /** Lines stage clipboard: a copied or cut row, pasted below the highlighted one. */
  clip: StudioLine | null;
};

function nextLeadAfter(project: StudioProject, index: number) {
  for (let i = index + 1; i < project.lines.length; i++) if (!project.lines[i].background) return i;
  return -1;
}

/** Is the song playing the one this project is for? By Spotify ID, then KineSync's track ID, then title. */
export function songMatches(project: StudioProject | null, track: { id?: string; title?: string; spotifyTrackId?: string } | null | undefined) {
  if (!project) return { ok: true, playing: track?.title ?? '' };
  if (!track) return { ok: false, playing: '' };
  const ok = project.spotifyTrackId && track.spotifyTrackId ? project.spotifyTrackId === track.spotifyTrackId
    : project.trackId && project.trackId === track.id ? true
      : project.title.trim().toLowerCase() === String(track.title ?? '').trim().toLowerCase();
  return { ok, playing: track.title ?? '' };
}

export function createStudioController({ history, player, settings, feedback = {}, onShowRow, now = Date.now }: StudioControllerOptions) {
  let state: StudioSessionState = { stage: 'lines', cursor: 0, focus: null, mode: 'edit', notice: '', clip: null };
  const listeners = new Set<() => void>();
  const set = (patch: Partial<StudioSessionState>) => {
    state = { ...state, ...patch };
    listeners.forEach((listener) => listener());
  };
  const tick = () => feedback.tap?.();
  const projectRef = { get current() { return history.project(); } };
  const apply = history.apply;
  const replace = history.replace;
  /** The cursor right now: quick taps after a line finishes go to the next line. */
  const cursorRef = { get current() { return state.cursor; } };
  /**
   * Tap mode: the row the taps since arriving belong to. The first tap on a row
   * with timing starts it over; later taps continue it. Reset the moment the
   * cursor moves, so a quick second tap never restarts the row.
   */
  const tappingRow = { current: -1 };
  /** Tap mode: the line finished last, and in which stage and method (End with nothing started on the next line re-ends it). */
  const previousRow = { current: -1, stage: 'words' as StudioStage, method: 'tap' as SyncStudioSettings['wordMethod'] };
  const finished = (row: number) => Object.assign(previousRow, { current: row, stage: state.stage, method: settings().wordMethod });
  const lastFinished = () => (previousRow.stage === state.stage && previousRow.method === settings().wordMethod ? previousRow.current : -1);
  const focusRef = { get current() { return state.focus; } };
  const capture = () => player.position() - settings().tapOffsetMs;

  const moveCursor = (index: number) => {
    if (index !== cursorRef.current) { tappingRow.current = -1; set({ cursor: index, focus: null }); }
  };

  // Keep the cursor on a real row after lines are deleted.
  history.subscribe(() => {
    const project = history.project();
    if (project && state.cursor >= project.lines.length) moveCursor(Math.max(0, project.lines.length - 1));
  });

  const setNotice = (notice: string) => set({ notice });
  const setStage = (stage: StudioStage) => { if (stage !== state.stage) set({ stage }); };
  const setMode = (mode: 'edit' | 'preview') => { if (mode !== state.mode) set({ mode }); };

  /** Open a project: the lines stage if any line still needs a start, else the first line to word-sync. */
  const openProject = (next: StudioProject, options: { wasDraft?: boolean } = {}) => {
    history.open(next, options);
    const needsLines = next.lines.some((row) => !row.background && row.start == null);
    tappingRow.current = -1;
    previousRow.current = -1;
    set({
      stage: needsLines ? 'lines' : 'words',
      cursor: Math.max(0, needsLines ? next.lines.findIndex((row) => !row.background && row.start == null) : nextIndexToSync(next, -1, 'words')),
      focus: null, mode: 'edit',
    });
  };

  /** Back from the preview: the editor opens on the line playing now. */
  const backToEdit = () => {
    const current = projectRef.current;
    const playing = current ? lineAtTime(current, player.position()) : -1;
    if (playing >= 0) { moveCursor(playing); onShowRow?.(playing); }
    setMode('edit');
  };

  /** Go to a row; play from a little before it when it has already passed. */
  const goTo = (index: number, forceSeek = false) => {
    const current = projectRef.current;
    if (!current || index < 0) return;
    const { leadInMs, autoRewind } = settings();
    moveCursor(index);
    const target = leadInPosition(current, index, leadInMs);
    const start = rowStart(current.lines[index]);
    const passed = (start ?? target + leadInMs) < player.position() - 250;
    // An untimed main line is still ahead: keep playing. An untimed ad-lib sits
    // inside the line before it, so that line is replayed.
    const rewind = start != null || current.lines[index].background;
    if (forceSeek || (autoRewind && passed && rewind)) {
      player.seek(target);
      player.play();
    }
  };

  /**
   * After a line: move to the next one. With "Rewind" on, the song jumps to
   * 0.5 s before that line (an untimed ad-lib replays the line it belongs to);
   * with it off, the song keeps playing.
   */
  const advanceWords = ({ seek = true }: { seek?: boolean } = {}) => {
    const current = projectRef.current;
    if (!current) return;
    // Always the very next line, synced or not: syncing it again overwrites it.
    const next = nextWordRow(current, cursorRef.current);
    if (next < 0) {
      const left = nextIndexToSync(current, -1, 'words');
      setNotice(left < 0 ? 'Every line is word-synced. Open the preview to check it.' : 'That was the last line. Some lines above still need words.');
      return;
    }
    moveCursor(next);
    const row = current.lines[next];
    if (seek && settings().autoRewind && (rowStart(row) != null || row.background)) {
      player.seek(leadInPosition(current, next, NEXT_LINE_LEAD_IN_MS));
      player.play();
    }
  };

  // ---- Lines stage ----
  const tapLineStart = () => {
    const current = projectRef.current;
    const cursor = cursorRef.current;
    if (!current || !current.lines[cursor] || current.lines[cursor].background) return;
    tick();
    const next = apply((p) => markLineStart(p, cursor, capture()));
    const after = next ? nextLeadAfter(next, cursor) : -1;
    if (after >= 0) moveCursor(after);
    else setNotice('All lines have a start. Next: sync the words.');
  };

  const tapPause = () => {
    const current = projectRef.current;
    const cursor = cursorRef.current;
    if (!current) return;
    // The line being sung is the last one tapped before the cursor.
    const index = current.lines[cursor]?.start != null && !current.lines[cursor].background ? cursor : previousLeadIndex(current, cursor);
    if (index < 0) return;
    tick();
    apply((p) => markLineEnd(p, index, capture()));
  };

  /** Lines stage clipboard: copy or cut the highlighted row, paste below it (untimed). */
  const clipName = (row: StudioLine) => row.instrumental ? 'the instrumental' : `“${lineText(row)}”`;
  const copyLine = () => {
    const current = projectRef.current?.lines[cursorRef.current];
    if (!current) return;
    set({ clip: current, notice: `Copied ${clipName(current)}. Paste puts a copy below the highlighted line.` });
  };
  const cutLine = () => {
    const at = cursorRef.current;
    const lines = projectRef.current?.lines;
    const current = lines?.[at];
    if (!lines || !current) return;
    set({ clip: current });
    apply((p) => deleteLine(p, at));
    moveCursor(Math.max(0, Math.min(at, lines.length - 2)));
    setNotice(`Cut ${clipName(current)}. Undo brings it back, Paste puts it below the highlighted line.`);
  };
  const pasteLine = () => {
    const { clip } = state;
    if (!clip) return;
    apply((p) => pasteLineAfter(p, Math.min(cursorRef.current, p.lines.length - 1), clip));
    setNotice(`Pasted ${clipName(clip)} below. It is untimed, ready to sync.`);
  };

  // ---- Words stage ----
  /** Tap a unit in the pad to resync just it; tap it again to let go. */
  const pickUnit = (unit: number) => set({ focus: state.focus === unit ? null : unit });
  const dropFocus = () => { if (state.focus != null) set({ focus: null }); };

  /**
   * Tap mode Start (F) and Commit (G). Each starts the next unit and ends the
   * one before. On the last unit they end the line and go straight on into the
   * next line's first unit at the same moment, so one tap per word carries
   * through a whole verse. With "Last G: End" on, Commit on the last unit
   * acts as End instead and the next line waits for its own first tap.
   * With a unit picked in the pad, they resync just it.
   */
  const tapNextWord = (key: 'start' | 'commit') => {
    const current = projectRef.current;
    const cursor = cursorRef.current;
    const row = current?.lines[cursor];
    if (!current || !row || !row.words.length) return;
    tick();
    const time = capture();
    const picked = focusRef.current;
    if (picked != null && row.words[picked]) {
      tappingRow.current = cursor;
      const word = row.words[picked];
      if (key === 'commit' && word.start != null && word.end == null) {
        // Commit carries the fix on along the line: the next word starts here
        // and is being sung, ready for the next Commit (or End). After the
        // line's last word, the fix is done.
        const following = picked + 1 < row.words.length;
        apply((p) => endUnit(p, cursor, picked, time, true, { reopen: following }));
        if (following) set({ focus: picked + 1 }); else dropFocus();
      } else apply((p) => restartUnit(p, cursor, picked, time));
      return;
    }
    const timed = row.words.some((word) => word.start != null);
    const complete = nextUntimedWord(row) < 0 && openUnit(row) < 0;
    // The first tap on a line with timing (or on a finished line) starts it over.
    const restart = timed && (tappingRow.current !== cursor || complete);
    tappingRow.current = cursor;
    if (!restart && openUnit(row) === row.words.length - 1) {
      if (key === 'commit' && settings().lastCommitEnds) {
        apply((p) => tapEnd(p, cursor, time).project);
        finished(cursor);
        advanceWords();
        return;
      }
      const next = nextWordRow(current, cursor);
      const target = next >= 0 ? current.lines[next] : null;
      const carry = target != null && target.words.length > 0 && !target.instrumental;
      // Two undo steps: ending this line, then starting the next one. An
      // accidental Commit onto a synced line is undone by one Undo, which
      // brings that line's sync back and keeps this line finished.
      apply((p) => tapWord(p, cursor, time).project);
      const resyncing = carry && target.words.some((word) => word.start != null);
      if (carry) apply((p) => tapWord(resyncing ? clearLineWords(p, next) : p, next, time).project);
      if (resyncing) setNotice('Syncing this line again. Undo brings back its old timing.');
      finished(cursor);
      // Carrying on: the song keeps playing (no rewind) and the next line's taps continue it.
      advanceWords({ seek: !carry });
      if (carry) tappingRow.current = next;
      return;
    }
    apply((p) => tapWord(restart ? clearLineWords(p, cursor) : p, cursor, time).project);
    if (restart) setNotice('Syncing this line again. Undo brings back its old timing.');
  };

  /**
   * "Hold: End": the word a Start or Commit press started (row and unit), and
   * when, so letting go after a hold can end that very word.
   */
  let pressed: { row: number; unit: number; at: number } | null = null;
  /** The row and its units' starts just before a press, to see which unit the press started. */
  const beforePress = () => {
    const cursor = cursorRef.current;
    return { row: cursor, starts: (projectRef.current?.lines[cursor]?.words ?? []).map((word) => word.start) };
  };
  const rememberPress = (before: { row: number; starts: (number | null)[] }) => {
    const cursor = cursorRef.current;
    const words = projectRef.current?.lines[cursor]?.words ?? [];
    // Only a unit this press started (its start is new) and still being sung:
    // a press that only ended a unit (Commit on a picked one, or on the last
    // word with "Last G: End") remembers nothing.
    const unit = words.findIndex((word, i) => word.start != null && word.end == null && (cursor !== before.row || word.start !== before.starts[i]));
    pressed = unit >= 0 ? { row: cursor, unit, at: now() } : null;
  };
  const tapStartKey = () => { const before = beforePress(); tapNextWord('start'); rememberPress(before); };
  const tapCommitKey = () => { const before = beforePress(); tapNextWord('commit'); rememberPress(before); };

  /**
   * Tap mode End (H): the unit being sung ends now, leaving a gap. Ending the
   * last unit finishes the line. With nothing started on this line yet, it ends
   * the line just finished. With a unit picked in the pad, it ends just that one.
   */
  const tapEndKey = () => {
    const current = projectRef.current;
    const cursor = cursorRef.current;
    const row = current?.lines[cursor];
    if (!current || !row) return;
    const time = capture();
    const picked = focusRef.current;
    if (picked != null && row.words[picked]?.start != null) {
      tick();
      tappingRow.current = cursor;
      apply((p) => endUnit(p, cursor, picked, time, false));
      dropFocus();
      return;
    }
    if (openUnit(row) >= 0) {
      tick();
      tappingRow.current = cursor;
      let ended = false;
      apply((p) => { const result = tapEnd(p, cursor, time); ended = result.finished; return result.project; });
      if (ended) { finished(cursor); advanceWords(); }
      return;
    }
    const previous = lastFinished();
    if (previous < 0 || previous === cursor || !current.lines[previous] || row.words.some((word) => word.start != null)) return;
    tick();
    apply((p) => endLastWord(p, previous, time));
  };

  /**
   * Letting go of Start or Commit. With "Hold: End" on and the key held for
   * HOLD_END_MS or more, the word that press started ends now, as End would,
   * but only while it is still the word being sung: a press that ended the
   * line (Commit with "Last G: End") or anything tapped since leaves it alone.
   */
  const releaseKey = () => {
    const press = pressed;
    pressed = null;
    if (!settings().holdEnds || !press || now() - press.at < HOLD_END_MS) return;
    const row = projectRef.current?.lines[press.row];
    const word = row?.words[press.unit];
    if (press.row !== cursorRef.current || !row || !word || word.start == null || word.end != null) return;
    const picked = focusRef.current;
    if (picked != null ? picked !== press.unit : openUnit(row) !== press.unit) return;
    tapEndKey();
  };

  /** Words stage on an instrumental break: tap when it starts, then move on. */
  const tapInstrumental = () => {
    const current = projectRef.current;
    const cursor = cursorRef.current;
    if (!current?.lines[cursor]?.instrumental) return;
    tick();
    apply((p) => markLineStart(p, cursor, capture()));
    advanceWords();
  };

  /** Tap mode: start this line over from its first word, playing from the lead-in before it (as going to a line does). */
  const restartTapLine = () => {
    const current = projectRef.current;
    const cursor = cursorRef.current;
    if (!current?.lines[cursor]) return;
    tappingRow.current = cursor;
    dropFocus();
    apply((p) => clearLineWords(p, cursor));
    player.seek(leadInPosition(current, cursor, settings().leadInMs));
    player.play();
  };

  /**
   * Slide mode, like Musixmatch: one pass per line. As the highlighter lights
   * a unit's first letter it starts, and its last letter ends it (slideLine);
   * sliding back undoes that, sliding forward again redoes it. A pass starts
   * the line over the moment it lights its first letter, and the whole pass
   * is one undo step.
   *
   * Letting go once the last letter is lit finishes the line and moves on.
   * Letting go before keeps what was synced (Start, Commit and End can fix
   * the rest, as both modes keep the same timing), and plays the line again
   * from the lead-in before it, ready for another pass.
   */
  let pass: { lit: number; time: number; changed: boolean } | null = null;
  const swipeBegin = () => {
    pass = { lit: 0, time: capture(), changed: false };
    history.checkpoint();
  };
  /** The highlighter now lights `lit` characters of the line (scrubPlan in swipe.ts). */
  const swipeTo = (lit: number) => {
    const cursor = cursorRef.current;
    const current = projectRef.current;
    if (!pass || !current?.lines[cursor] || lit === pass.lit) return;
    const time = capture();
    const from = pass.lit;
    const started = (p: StudioProject) => p.lines[cursor]?.words.filter((word) => word.start != null).length ?? 0;
    const fresh = !pass.changed && lit > from;
    const before = fresh ? 0 : started(current);
    const wasDone = !fresh && isLineWordSynced(current.lines[cursor]);
    replace((p) => slideLine(fresh ? clearLineWords(p, cursor) : p, cursor, from, lit, pass!.time, time), { pass: true });
    // A light feel for each unit started, a firmer one when the line is done.
    const after = projectRef.current;
    if (after && lit > from) {
      if (!wasDone && isLineWordSynced(after.lines[cursor])) tick();
      else if (started(after) > before) feedback.select?.();
    }
    pass = { lit, time, changed: pass.changed || lit > from };
  };
  /** The finger lifted. */
  const swipeEnd = () => {
    const cursor = cursorRef.current;
    const done = pass;
    pass = null;
    if (!done?.changed) { history.revertToCheckpoint(); return; }
    history.commit();
    const current = projectRef.current;
    if (current && isLineWordSynced(current.lines[cursor])) { advanceWords(); return; }
    // Tap mode's next tap carries on from what the slide synced (as a tap after
    // other taps would), instead of starting the line over.
    tappingRow.current = cursor;
    if (current) {
      player.seek(leadInPosition(current, cursor, settings().leadInMs));
      player.play();
    }
  };

  return {
    /** For useSyncExternalStore: the same object until something changes. */
    getState: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    history, projectRef, cursorRef,
    setStage, setMode, setNotice, moveCursor, openProject, backToEdit, goTo, advanceWords,
    tapLineStart, tapPause, copyLine, cutLine, pasteLine,
    pickUnit, dropFocus, tapStartKey, tapCommitKey, tapEndKey, releaseKey, tapInstrumental, restartTapLine,
    swipeBegin, swipeTo, swipeEnd,
  };
}

export type StudioController = ReturnType<typeof createStudioController>;
