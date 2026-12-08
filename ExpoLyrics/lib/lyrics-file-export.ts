/**
 * Write lyrics to a file (TTML or LRC) and save or share it. No UI: Sync
 * Studio and the vault call this with whatever their own export sheet chose
 * (components/lyrics/export-format-sheet.tsx is the shared one).
 */
import { File, Paths } from 'expo-file-system';
import { buildDefaultLrcFilename, lyricsToLrc, type LrcAdLibs, type LrcTiming } from '@/lib/lyrics-lrc-export';
import { buildDefaultTtmlFilename, lyricsToTtml } from '@/lib/lyrics-ttml-export';
import { saveOrShareFile } from '@/lib/save-to-device';
import type { LyricLine, LyricsMetadata } from '@/types/bridge';

/** A generic type, so Android keeps the file's own extension when it is saved to a folder. */
const TTML_FILE_MIME = 'application/octet-stream';

export type LyricsFileFormat =
  | { kind: 'ttml' }
  | { kind: 'lrc'; timing: LrcTiming; adLibs: LrcAdLibs };

export type LyricsFileSong = {
  lyrics: LyricLine[];
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  spotifyTrackId?: string;
  /** TTML only: where the lyrics came from, their metadata, and whether an imported original is written back as it was. */
  source?: string;
  metadata?: LyricsMetadata;
  preserveOriginal?: boolean;
};

/** Build the file in the cache; returns it with how to deliver it. */
export function writeLyricsFile(song: LyricsFileSong, format: LyricsFileFormat) {
  const title = song.title || 'lyrics';
  if (format.kind === 'lrc') {
    const file = new File(Paths.cache, buildDefaultLrcFilename({ title, artist: song.artist }));
    file.create({ overwrite: true });
    file.write(lyricsToLrc(song.lyrics, { timing: format.timing, adLibs: format.adLibs, title: song.title, artist: song.artist,
      album: song.album, durationMs: song.durationMs }));
    // A generic type on Android keeps the .lrc name when saved to a folder.
    return { file, delivery: { title: 'Export LRC', shareMimeType: 'text/plain', saveMimeType: TTML_FILE_MIME, UTI: 'public.plain-text', dialogTitle: 'Export LRC' } };
  }
  const file = new File(Paths.cache, buildDefaultTtmlFilename({ title, artist: song.artist }));
  file.create({ overwrite: true });
  file.write(lyricsToTtml({ lyrics: song.lyrics, title: song.title, artist: song.artist, album: song.album, durationMs: song.durationMs,
    spotifyTrackId: song.spotifyTrackId, source: song.source, metadata: song.metadata, preserveOriginal: song.preserveOriginal }));
  return { file, delivery: { title: 'Export TTML', shareMimeType: 'application/ttml+xml', saveMimeType: TTML_FILE_MIME, UTI: 'public.xml', dialogTitle: 'Export TTML' } };
}

/** Write the lyrics in the chosen format, then save them (Android) or share them. */
export async function exportLyricsFile(song: LyricsFileSong, format: LyricsFileFormat) {
  if (!song.lyrics.length) throw new Error('Nothing to export yet: sync at least one line first.');
  const { file, delivery } = writeLyricsFile(song, format);
  await saveOrShareFile(file, delivery);
}
