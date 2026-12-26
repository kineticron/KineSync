import { impactAsync, ImpactFeedbackStyle, selectionAsync } from 'expo-haptics';
import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useSongClock, useSyncStudio } from '@/components/sync-studio/use-sync-studio';
import { selectLyricsSourceForCurrentTrack } from '@/lib/lyrics-sync';
import { exportLyricsFile, type LyricsFileFormat } from '@/lib/lyrics-file-export';
import { saveMobileVaultLyrics } from '@/lib/mobile-lyrics-vault';
import { lyricsFromProject, progress, rowWindows, type StudioProject } from '@/lib/sync-studio/engine';
import { closeLocalAudio, playSong, seekSong, setLocalRate, songIsPlaying, songPositionMs, useLocalAudio } from '@/lib/sync-studio/playback';
import { createStudioController, songMatches } from '@/lib/sync-studio/session';
import { withDraftId } from '@/lib/sync-studio/storage';
import { usePlaybackStore } from '@/store/playback-store';

export { HOLD_END_MS } from '@/lib/sync-studio/session';

/**
 * A Sync Studio session on the phone. Where you are (stage, cursor, the unit
 * picked to resync) and every action the screen's buttons and pads call are the
 * shared controller in lib/sync-studio/session.ts (the Desktop Bridge drives
 * the same one); this hook gives it the phone's song (Spotify or a local file),
 * haptics and settings, and adds what is the phone's own: the song clock, the
 * local file's speed around the preview, saving to the vault and exporting
 * TTML or LRC.
 *
 * Any front end can drive it; components/sync-studio/sync-studio-screen.tsx
 * is one. Layout-only state (which sheet is open, list scrolling, picking
 * several lines) stays in the screen.
 */

const tick = () => { void impactAsync(ImpactFeedbackStyle.Light).catch(() => {}); };

/** Is Spotify playing the song this project is for? */
export function useSongMatch(project: StudioProject | null) {
  const track = usePlaybackStore((state) => state.currentTrack);
  return songMatches(project, track);
}

export type StudioSessionOptions = {
  /** Called with the row the editor should bring into view when it opens from the preview. */
  onShowRow?: (index: number) => void;
};

export function useStudioSession({ onShowRow }: StudioSessionOptions = {}) {
  const studio = useSyncStudio();
  const { project, projectRef, apply, settings } = studio;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const showRowRef = useRef(onShowRow);
  showRowRef.current = onShowRow;
  const draftsRef = useRef(studio.drafts);
  draftsRef.current = studio.drafts;
  const controller = useMemo(() => createStudioController({
    history: studio.history,
    player: { position: songPositionMs, seek: seekSong, play: playSong },
    settings: () => settingsRef.current,
    feedback: { tap: tick, select: () => { void selectionAsync().catch(() => {}); } },
    onShowRow: (index) => showRowRef.current?.(index),
  }), [studio.history]);
  const { stage, cursor, focus, mode, notice, clip } = useSyncExternalStore(controller.subscribe, controller.getState);
  const { position, isPlaying } = useSongClock(songPositionMs, songIsPlaying);
  const local = useLocalAudio((state) => state.local);
  const spotifyMatch = useSongMatch(project);
  const match = local ? { ok: true, playing: local.name } : spotifyMatch;
  // A local file only plays while Sync Studio is open.
  useEffect(() => closeLocalAudio, []);
  const { setNotice } = controller;
  useEffect(() => { if (!notice) return; const timer = setTimeout(() => setNotice(''), 3500); return () => clearTimeout(timer); }, [notice, setNotice]);

  /** Each project keeps its draft id, so its edits update one "Continue" entry. */
  const openProject = useCallback((next: StudioProject) => {
    const opened = withDraftId(next);
    controller.openProject(opened, { wasDraft: draftsRef.current.some((draft) => draft.id === opened.id) });
  }, [controller]);

  /** The local audio file's speed while syncing: the preview plays at normal speed, and syncing gets it back. */
  const editRate = useRef<number | null>(null);
  /** Open the preview, at normal speed. */
  const openPreview = useCallback(() => {
    const current = useLocalAudio.getState().local;
    editRate.current = current ? current.rate : null;
    if (current && current.rate !== 1) setLocalRate(1);
    controller.setMode('preview');
  }, [controller]);
  /** Back from the preview: the editor opens on the line playing now. */
  const backToEdit = useCallback(() => {
    controller.backToEdit();
    // The speed set for syncing comes back (unless the file was closed or changed since).
    const rate = editRate.current;
    editRate.current = null;
    if (rate != null && rate !== 1 && useLocalAudio.getState().local) setLocalRate(rate);
  }, [controller]);

  // ---- Output ----
  const lyrics = useMemo(() => (project ? lyricsFromProject(project) : []), [project]);
  const windows = useMemo(() => (project ? rowWindows(project) : []), [project]);
  const stats = project ? progress(project) : null;

  /** Save to the vault; the player switches to it when Spotify plays this very song. Throws when nothing is synced yet. */
  const saveToVault = useCallback(async () => {
    const current = projectRef.current;
    if (!current) return;
    const output = lyricsFromProject(current);
    if (!output.length) throw new Error('Nothing to save yet: sync at least one line first.');
    const playing = usePlaybackStore.getState().currentTrack;
    const track = { id: current.trackId || `sync-studio:${current.title}:${current.artist}`.toLowerCase(), title: current.title || 'Untitled',
      artist: current.artist, album: current.album, durationMs: current.durationMs ?? 0, spotifyTrackId: current.spotifyTrackId };
    await saveMobileVaultLyrics({ track, lyrics: output, originalSource: 'sync-studio' });
    // What is in the vault is now the version leaving can go back to.
    studio.markSaved();
    // Switch the player to this sync only if Spotify is playing this very song.
    if (playing && spotifyMatch.ok) void selectLyricsSourceForCurrentTrack('local-vault');
    setNotice(playing && spotifyMatch.ok ? 'Saved to your vault. KineSync now plays your sync for this song.' : 'Saved to your vault.');
  }, [projectRef, setNotice, spotifyMatch.ok, studio]);

  /** Export the sync as TTML or LRC (save or share). Throws when nothing is synced yet. */
  const exportLyrics = useCallback(async (format: LyricsFileFormat) => {
    const current = projectRef.current;
    if (!current) return;
    await exportLyricsFile({ lyrics: lyricsFromProject(current), title: current.title, artist: current.artist, album: current.album,
      durationMs: current.durationMs, spotifyTrackId: current.spotifyTrackId, preserveOriginal: false }, format);
  }, [projectRef]);
  const exportTtml = useCallback(() => exportLyrics({ kind: 'ttml' }), [exportLyrics]);

  const { setStage, cursorRef, moveCursor, pickUnit, dropFocus, setMode, goTo, advanceWords, tapLineStart, tapPause, copyLine, cutLine, pasteLine,
    tapStartKey, tapCommitKey, tapEndKey, releaseKey, tapInstrumental, restartTapLine, swipeBegin, swipeTo, swipeEnd } = controller;
  return {
    studio, controller, project, projectRef, apply, settings,
    stage, setStage, cursor, cursorRef, moveCursor, focus, pickUnit, dropFocus, mode, setMode,
    notice, setNotice, clip, position, isPlaying, local, spotifyMatch, match,
    openProject, openPreview, backToEdit, goTo, advanceWords,
    tapLineStart, tapPause, copyLine, cutLine, pasteLine,
    tapStartKey, tapCommitKey, tapEndKey, releaseKey, tapInstrumental, restartTapLine,
    swipeBegin, swipeTo, swipeEnd,
    lyrics, windows, stats, saveToVault, exportLyrics, exportTtml,
  };
}

export type StudioSession = ReturnType<typeof useStudioSession>;
