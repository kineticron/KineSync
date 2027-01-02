import { getPrimaryLineText } from '@/lib/active-lyric-line';
import { findLastStartedLineIndex, getPlaybackWindowState } from '@/lib/lyrics-layout';
import { isSpicyLyricsResponse } from '@/lib/lyrics-policy';
import type { LyricLine, LyricsMetadata } from '@/types/bridge';

export const MAX_LINES = 12;
export type ShareRow = { line: LyricLine; text: string };

/** The lines that have something to show, in song order. Positions in this list are the selection. */
export function shareRows(lyrics: LyricLine[]): ShareRow[] {
  return lyrics.flatMap(line => {
    const text = getPrimaryLineText(line) ||
      getPrimaryLineText({ ...line, syllables: line.backgroundSyllables || [] });
    return text ? [{ line, text }] : [];
  });
}

/** The line the player rests on. In a long break, the line sung last. */
export function sungLineIndex(position: number, lyrics: LyricLine[]) {
  const active = getPlaybackWindowState(position, lyrics).activeLineStartIndex;
  return active < 0 ? findLastStartedLineIndex(position, lyrics) : active;
}

/** Start from the held line, or the line sung now or last when Share was opened from the toolbar. */
export function startRow(rows: ShareRow[], lyrics: LyricLine[], position: number, held?: LyricLine) {
  const at = held ? lyrics.indexOf(held) : -1;
  const index = at < 0 ? sungLineIndex(position, lyrics) : at;
  const row = rows.findIndex(({ line }) => lyrics.indexOf(line) >= index);
  return row < 0 ? Math.max(0, rows.length - 1) : row;
}

/** Kept in song order, so skipped lines show up as breaks between neighbors. */
export function toggleRow(selected: number[], row: number) {
  if (selected.includes(row)) return selected.filter(item => item !== row);
  return selected.length < MAX_LINES ? [...selected, row].sort((a, b) => a - b) : selected;
}

export const skipsLines = (selected: number[], at: number) => at > 0 && selected[at] - selected[at - 1] > 1;

export function canExport(state: { lyricsSource: string; lyricsMetadata: LyricsMetadata }) {
  return !isSpicyLyricsResponse({ source: state.lyricsSource, metadata: state.lyricsMetadata });
}
