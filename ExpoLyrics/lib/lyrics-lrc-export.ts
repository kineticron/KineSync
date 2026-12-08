/**
 * Lyrics as an LRC file: plain line timing, or Enhanced LRC with a time tag
 * before each word or each syllable. Pure (no files, no UI); see
 * lib/lyrics-file-export.ts for saving it.
 *
 * What LRC cannot hold is handled like this:
 * - Words are read from the syllables the way the player reads them
 *   (lyricTextWithRanges), so syllables of one word stay joined ("beau<…>ti").
 * - A line's end time is a closing tag after its last word in Enhanced LRC,
 *   and an empty timestamped line in plain LRC when a gap of a second or more
 *   follows it, so players clear the line in time.
 * - Ad-libs (background vocals) become their own lines in brackets at their
 *   own time, or are left out. Translations are left out.
 * - Times are rounded to hundredths of a second (LRC's precision).
 */
import { lyricTextWithRanges } from '@/lib/active-lyric-line';
import type { LyricLine, LyricSyllable } from '@/types/bridge';

export type LrcTiming = 'line' | 'word' | 'syllable';
export type LrcAdLibs = 'lines' | 'drop';
export type LrcOptions = {
  timing: LrcTiming;
  adLibs: LrcAdLibs;
  title?: string;
  artist?: string;
  album?: string;
  durationMs?: number;
};

/** A gap this long after a line gets an empty line in plain LRC, so the line clears. */
const CLEAR_GAP_MS = 1000;

/** mm:ss.xx, minutes past 99 kept as they are. */
export function lrcTime(ms: number) {
  const centis = Math.max(0, Math.round(Number(ms || 0) / 10));
  const minutes = Math.floor(centis / 6000);
  const seconds = Math.floor((centis % 6000) / 100);
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}.${String(centis % 100).padStart(2, '0')}`;
}

/** One voice's text with a time tag before each word or syllable (text only for 'line'). */
function voiceText(syllables: LyricSyllable[], timing: LrcTiming) {
  const { text, ranges } = lyricTextWithRanges(syllables);
  if (!text) return '';
  if (timing === 'line') return text;
  let out = '';
  let cursor = 0;
  ranges.forEach(([from, to], index) => {
    if (to <= from) return;
    // A word starts where a space (or the line) precedes this syllable.
    const startsWord = from === 0 || /\s/.test(text[from - 1] ?? '');
    if (timing === 'word' && !startsWord) return;
    out += text.slice(cursor, from) + `<${lrcTime(syllables[index].startTime)}>`;
    cursor = from;
  });
  return out + text.slice(cursor);
}

const lastEnd = (syllables: LyricSyllable[], fallback: number) =>
  syllables.reduce((end, syllable) => Math.max(end, Number(syllable.endTime) || 0), 0) || fallback;

/** The background voices of a line: its ad-lib syllables, or Spicy's exact ad-lib blocks. */
function adLibVoices(line: LyricLine): LyricSyllable[][] {
  if (line.backgroundSyllables?.length) return [line.backgroundSyllables];
  return (line.spicyBackgrounds || []).map((block) => block.syllables || []).filter((voice) => voice.length);
}

/** The syllables without an opening bracket on the first one and a closing bracket on the last. */
function unbracketed(voice: LyricSyllable[]) {
  const copy = voice.map((syllable) => ({ ...syllable }));
  const first = copy.find((syllable) => String(syllable.text || '').trim());
  const last = [...copy].reverse().find((syllable) => String(syllable.text || '').trim());
  if (first) first.text = String(first.text).replace(/^(\s*)\(+/, '$1');
  if (last) last.text = String(last.text).replace(/\)+(\s*)$/, '$1');
  return copy;
}

type Entry = { time: number; order: number; text: string };

export function lyricsToLrc(lyrics: LyricLine[], options: LrcOptions) {
  const { timing, adLibs } = options;
  const enhanced = timing !== 'line';
  const entries: Entry[] = [];
  let order = 0;
  const sorted = [...(lyrics || [])].sort((a, b) => a.lineStartTime - b.lineStartTime);

  sorted.forEach((line, index) => {
    const syllables = line.syllables || [];
    const text = voiceText(syllables, timing);
    if (text) {
      const end = Math.max(line.lineEndTime || 0, lastEnd(syllables, line.lineEndTime));
      entries.push({ time: line.lineStartTime, order: order++, text: enhanced ? `${text} <${lrcTime(end)}>` : text });
      const next = sorted[index + 1];
      // Plain LRC has no end times: an empty line clears this one before a long gap.
      if (!enhanced && (!next || next.lineStartTime - end >= CLEAR_GAP_MS)) entries.push({ time: end, order: order++, text: '' });
    }
    if (adLibs === 'lines') {
      for (const voice of adLibVoices(line)) {
        // Brackets the ad-lib already has come off first, so it is bracketed once.
        const inner = voiceText(unbracketed(voice), timing);
        if (!inner) continue;
        const start = Number(voice[0]?.startTime) || line.lineStartTime;
        entries.push({ time: start, order: order++, text: enhanced ? `(${inner}) <${lrcTime(lastEnd(voice, start))}>` : `(${inner})` });
      }
    }
  });

  // In time order; a line and its ad-lib keep their order when they start together.
  entries.sort((a, b) => a.time - b.time || a.order - b.order);
  const header = [
    options.title ? `[ti:${options.title}]` : '',
    options.artist ? `[ar:${options.artist}]` : '',
    options.album ? `[al:${options.album}]` : '',
    options.durationMs ? `[length:${lrcTime(options.durationMs).slice(0, 5)}]` : '',
    '[by:KineSync]',
  ].filter(Boolean);
  return [...header, ...entries.map((entry) => `[${lrcTime(entry.time)}]${entry.text}`)].join('\n') + '\n';
}

/** "Artist - Title.lrc", safe on every file system. */
export function buildDefaultLrcFilename({ title, artist }: { title?: string; artist?: string }) {
  const name = [artist, title].map((part) => String(part || '').trim()).filter(Boolean).join(' - ') || 'lyrics';
  return `${name.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').slice(0, 120)}.lrc`;
}
