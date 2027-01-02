import { getBackgroundEndTime } from '@/lib/lyrics-layout';
import type { LyricLine } from '@/types/bridge';
import type { ShareRow } from './selection';

/** Interlude dots play three times faster than in the player. */
export const DOT_SPEED = 3;
/** The player shows dots for breaks this long, so the video does too. */
const GAP_MS = 3000;
/** Skipping a whole verse should not leave minutes of dots: 12 s of break plays in 4 s. */
const MAX_GAP_MS = 12000;
const LEAD_MS = 700;
const TAIL_MS = 1400;

/** Video time = song time + shift. Dots fill [dotsAt, start) for a break of `gap` song milliseconds. */
export type VideoRow = { shift: number; start: number; end: number; gap: number; dotsAt: number };

/** Cut unselected time out of the song while keeping the singing itself in real time. */
export function videoTimeline(lines: LyricLine[]): { rows: VideoRow[]; duration: number } {
  const rows: VideoRow[] = [];
  let songEnd = 0, videoEnd = 0, shift = 0;
  for (const line of lines) {
    const end = getBackgroundEndTime(line);
    const pause = rows.length ? line.lineStartTime - songEnd : 0;
    const gap = pause >= GAP_MS ? Math.min(pause, MAX_GAP_MS) : 0;
    const dotsAt = videoEnd;
    if (!rows.length) shift = LEAD_MS - line.lineStartTime;
    else if (gap) shift = videoEnd + gap / DOT_SPEED - line.lineStartTime;
    rows.push({ shift, start: line.lineStartTime + shift, end: end + shift, gap, dotsAt });
    songEnd = Math.max(songEnd, end);
    videoEnd = Math.max(videoEnd, end + shift);
  }
  return { rows, duration: videoEnd + TAIL_MS };
}

/** Plain lyrics carry no timing. Give each line a reading pace so it can still be a video. */
export function paceLines(rows: ShareRow[]): LyricLine[] {
  let time = 0;
  return rows.map(({ line, text }) => {
    const words = text.match(/\S+\s*/gu) ?? [text];
    const duration = Math.min(5000, Math.max(1800, 900 + text.length * 60));
    const start = time;
    let done = 0;
    const syllables = words.map(word => {
      const from = start + duration * done / Math.max(1, text.length);
      done += word.length;
      return { text: word, startTime: from, endTime: start + duration * done / Math.max(1, text.length) };
    });
    time += duration + 200;
    return { ...line, lineStartTime: start, lineEndTime: start + duration, syllables,
      backgroundSyllables: undefined, spicyBackgrounds: undefined };
  });
}
