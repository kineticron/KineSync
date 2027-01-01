import { getPrimaryLineText } from '@/lib/active-lyric-line';
import { isSpicyLyricsResponse } from '@/lib/lyrics-policy';
import type { LyricLine, LyricsMetadata } from '@/types/bridge';

export const MAX_LINES = 12;

export function shareRows(lyrics: LyricLine[]) {
  return lyrics.flatMap((line, index) => {
    const lead = getPrimaryLineText(line);
    const text = lead || getPrimaryLineText({ ...line, syllables: line.backgroundSyllables || [] });
    const translation = (lead ? line.translatedText : line.backgroundTranslatedText)?.trim();
    return text ? [{ index, text, translation }] : [];
  });
}

export function initialSelection(indices: string, rows: ReturnType<typeof shareRows>) {
  const ids = new Set(indices.split(',').filter(id => /^\d+$/.test(id)).map(Number));
  return rows.filter(row => ids.has(row.index)).slice(0, MAX_LINES).map(row => row.index);
}

type Playback = {
  currentTrack: { id: string } | null;
  lyrics: LyricLine[];
  lyricsSource: string;
  lyricsMetadata: LyricsMetadata;
};

export function canShare(snapshot: Playback, current: Playback, track: string) {
  return !!track && snapshot.currentTrack?.id === track && current.currentTrack?.id === track &&
    current.lyrics === snapshot.lyrics &&
    [snapshot, current].every(state => !isSpicyLyricsResponse({
      source: state.lyricsSource, metadata: state.lyricsMetadata,
    }));
}
