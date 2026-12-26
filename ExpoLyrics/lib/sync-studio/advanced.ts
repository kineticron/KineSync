/**
 * Sync Studio's Advanced tools: quick edits across many lines while syncing.
 * Every tool is a pure function of a project (no React Native), returning a
 * new project and a summary, so it can be tested directly and the screens on
 * top stay thin. Word timings are kept wherever the words themselves are.
 */
import {
  clearLineWords, INSTRUMENTAL_GAP_MS, joinWordGroup, nudgeFirstWord, resplitWordGroup, wordGroups, isInstrumentalText, lineText, MIN_WORD_MS, newInstrumentalRow, newStudioLine,
  parseAdLibText, rowStart, setBackground, shiftLine, splitWords, withLines,
  type StudioLine, type StudioProject, type StudioWord,
} from '@/lib/sync-studio/engine';
import { guessLineSyllables, type SyllableLanguage } from '@/lib/sync-studio/syllables';
import { isCompoundSplit } from '@/lib/sync-studio/compound-words';

const round = (value: number) => Math.max(0, Math.round(value));
const sorted = (indices: number[]) => Array.from(new Set(indices)).sort((a, b) => a - b);
const isLyric = (row: StudioLine | undefined): row is StudioLine => Boolean(row && !row.instrumental && row.words.length);
const lastWordEnd = (row: StudioLine) => row.words.at(-1)?.end ?? null;
/** When a row stops: its end, else its last word's end. */
export const rowEnd = (row: StudioLine) => row.end ?? lastWordEnd(row);

/** A word's text without its trailing space, and the space. */
function core(word: StudioWord) {
  const match = /^(.*?)(\s*)$/s.exec(word.text)!;
  return { text: match[1], space: match[2] };
}
const withCore = (word: StudioWord, text: string) => ({ ...word, text: text + core(word).space });

/** The next lead (main lyric or instrumental) row after `index`, skipping ad-libs, or -1. */
function nextLead(project: StudioProject, index: number) {
  for (let i = index + 1; i < project.lines.length; i++) if (!project.lines[i].background) return i;
  return -1;
}

// ---------- Edit the lyrics as text ----------

/** One row as text in the editor: "♪" for a break, "(…)" for an ad-lib. */
export const rowAsText = (row: StudioLine) => (row.instrumental ? '♪' : row.background ? `(${lineText(row)})` : lineText(row));

/** The whole song as text, a row per line. */
export const projectAsText = (project: StudioProject) => project.lines.map(rowAsText).join('\n');

function rowFromText(text: string): StudioLine | null {
  if (isInstrumentalText(text)) return newInstrumentalRow();
  const parsed = parseAdLibText(text);
  const words = splitWords(parsed.text);
  return words.length ? newStudioLine(words, { background: parsed.background }) : null;
}

export type TextEditSummary = { project: StudioProject; kept: number; changed: number; added: number; removed: number };

/**
 * Replace the lyrics with edited text (a line per row). Rows whose text is
 * unchanged keep everything, timing included. A changed row in the same place
 * keeps its line timing, and its word timing too when it has as many words.
 * New rows have no timing yet.
 */
export function editLyricsText(project: StudioProject, text: string): TextEditSummary {
  const before = project.lines;
  const after = String(text || '').split(/\r?\n/).map((value) => value.trim()).filter(Boolean);
  const old = before.map(rowAsText);
  // Longest common subsequence of row texts: those rows are untouched.
  const n = old.length;
  const m = after.length;
  const table = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) {
    table[i][j] = old[i] === after[j] ? table[i + 1][j + 1] + 1 : Math.max(table[i + 1][j], table[i][j + 1]);
  }
  const lines: StudioLine[] = [];
  let kept = 0, changed = 0, added = 0, removed = 0;
  let pendingOld: StudioLine[] = [];
  let pendingNew: string[] = [];
  const flush = () => {
    pendingNew.forEach((value, k) => {
      const row = rowFromText(value);
      if (!row) return;
      const was = pendingOld[k];
      if (was && !was.instrumental && !row.instrumental) {
        // The same place, new words: keep the line's timing, and each word's when they line up.
        const sameCount = was.words.length === row.words.length;
        const words = sameCount ? row.words.map((word, w) => ({ ...word, start: was.words[w].start, end: was.words[w].end })) : row.words;
        lines.push({ ...row, id: was.id, start: was.start, end: was.end, words, oppositeAligned: was.oppositeAligned,
          ...(sameCount ? {} : { flagged: true }) });
        changed++;
      } else if (was && was.instrumental && row.instrumental) {
        lines.push(was);
        kept++;
      } else {
        lines.push(row);
        added++;
      }
    });
    removed += Math.max(0, pendingOld.length - pendingNew.length);
    pendingOld = [];
    pendingNew = [];
  };
  let i = 0, j = 0;
  while (i < n || j < m) {
    if (i < n && j < m && old[i] === after[j]) {
      flush();
      lines.push(before[i]);
      kept++;
      i++; j++;
    } else if (j < m && (i >= n || table[i][j + 1] >= table[i + 1][j])) {
      pendingNew.push(after[j++]);
    } else {
      pendingOld.push(before[i++]);
    }
  }
  flush();
  return { project: withLines(project, lines), kept, changed, added, removed };
}

// ---------- Timing ----------

/** "+1.5", "-0.25", "250ms", "-1:02.5": a signed time in ms, or null. */
export function parseSignedTime(text: string): number | null {
  const value = String(text || '').trim().replace(/\s+/g, '');
  const sign = value.startsWith('-') || value.startsWith('−') ? -1 : 1;
  const body = value.replace(/^[+\-−]/, '');
  if (!body) return null;
  if (/^\d+(?:\.\d+)?ms$/i.test(body)) return sign * Math.round(Number(body.slice(0, -2)));
  const clock = /^(?:(\d+):)?(\d+(?:\.\d+)?)s?$/i.exec(body);
  if (!clock) return null;
  const ms = (Number(clock[1] || 0) * 60 + Number(clock[2])) * 1000;
  return Number.isFinite(ms) ? sign * Math.round(ms) : null;
}

/** Move these rows (or every row) earlier (negative) or later (positive) together. */
export function shiftLines(project: StudioProject, indices: number[] | null, deltaMs: number) {
  const targets = indices ? sorted(indices) : project.lines.map((_, i) => i);
  return targets.reduce((next, index) => shiftLine(next, index, deltaMs), project);
}

/**
 * Stretch timing between two points: what is at `fromA` moves to `toA`, what
 * is at `fromB` to `toB`, and everything between in proportion (a recording a
 * little faster or slower than the lyrics). Before the first point everything
 * moves as the first point does, after the second as the second does.
 */
export function stretchTiming(project: StudioProject, fromA: number, toA: number, fromB: number, toB: number): StudioProject | null {
  if (![fromA, toA, fromB, toB].every(Number.isFinite) || fromB <= fromA || toB <= toA) return null;
  const ratio = (toB - toA) / (fromB - fromA);
  const map = (t: number | null) => (t == null ? null
    : round(t <= fromA ? t + (toA - fromA) : t >= fromB ? t + (toB - fromB) : toA + (t - fromA) * ratio));
  return withLines(project, project.lines.map((row) => ({ ...row, start: map(row.start), end: map(row.end),
    words: row.words.map((word) => ({ ...word, start: map(word.start), end: map(word.end) })) })));
}

/** Selected lyric rows end exactly when the next line starts (not before a break). */
export function closeGaps(project: StudioProject, indices: number[]) {
  let closed = 0;
  const lines = project.lines.slice();
  for (const index of sorted(indices)) {
    const row = lines[index];
    if (!isLyric(row) || row.background) continue;
    const next = nextLead(project, index);
    const following = next >= 0 ? lines[next] : null;
    if (!following || following.instrumental) continue;
    const end = rowEnd(row);
    const start = rowStart(following);
    if (end == null || start == null || start <= end) continue;
    lines[index] = { ...row, end: start };
    closed++;
  }
  return { project: closed ? withLines(project, lines) : project, closed };
}

/** An instrumental break wherever two lines are at least `minGapMs` apart and there is none yet. */
export function addBreaks(project: StudioProject, minGapMs: number) {
  const gap = Math.max(INSTRUMENTAL_GAP_MS, Math.round(minGapMs));
  const lines: StudioLine[] = [];
  let added = 0;
  let lastLyricEnd: number | null = null;
  for (const row of project.lines) {
    if (!row.background) {
      if (row.instrumental) lastLyricEnd = null;
      else {
        const start = rowStart(row);
        if (lastLyricEnd != null && start != null && start - lastLyricEnd >= gap) {
          lines.push(newInstrumentalRow({ start: lastLyricEnd }));
          added++;
        }
        lastLyricEnd = rowEnd(row) ?? lastLyricEnd;
      }
    }
    lines.push(row);
  }
  return { project: added ? withLines(project, lines) : project, added };
}

/**
 * Give selected line-synced rows a starting word sync: the line's time spread
 * over its words by their length. Rows that already have word timing are left
 * alone; a row needs a start (and an end, else the next line's start).
 */
export function spreadWordsEvenly(project: StudioProject, indices: number[]) {
  let spread = 0, skipped = 0;
  const lines = project.lines.slice();
  for (const index of sorted(indices)) {
    const row = lines[index];
    if (!isLyric(row)) continue;
    if (row.words.some((word) => word.start != null) || row.start == null) { skipped++; continue; }
    const next = nextLead(project, index);
    const end = row.end ?? (next >= 0 ? rowStart(lines[next]) : null) ?? row.start + row.words.length * 450;
    const total = Math.max(end - row.start, row.words.length * MIN_WORD_MS);
    const weights = row.words.map((word) => Math.max(1, core(word).text.replace(/[^\p{L}\p{N}]/gu, '').length));
    const sum = weights.reduce((a, b) => a + b, 0);
    let at = row.start;
    const words = row.words.map((word, w) => {
      const length = w === row.words.length - 1 ? row.start! + total - at : Math.max(MIN_WORD_MS, Math.round(total * weights[w] / sum));
      const timed = { ...word, start: at, end: at + length };
      at += length;
      return timed;
    });
    lines[index] = { ...row, words, end: row.start + total };
    spread++;
  }
  return { project: spread ? withLines(project, lines) : project, spread, skipped };
}

// ---------- Lines ----------

/** Words that stay capitalised inside a line: "I", "I'm", "I'll"..., and all-caps words ("OK", "USA"). */
const keepsCapital = (word: string) => /^I(?:['’](?:m|ll|d|ve|s))?\b/.test(word) || (/\p{Lu}{2,}/u.test(word) && word === word.toUpperCase());

/**
 * Combine selected lines into the first one, keeping every word's timing.
 * Each later line's first word is lowercased (unless it stays capitalised,
 * like "I"), and with `comma`, a "," ends each joined line's last word.
 * Lines must be all main lines or all ad-libs, and not breaks.
 */
export function combineLines(project: StudioProject, indices: number[], { comma = false }: { comma?: boolean } = {}) {
  const picked = sorted(indices);
  const rows = picked.map((index) => project.lines[index]);
  if (picked.length < 2) return { project, combined: 0, reason: 'Pick at least two lines.' };
  if (!rows.every(isLyric)) return { project, combined: 0, reason: 'Breaks cannot be combined.' };
  if (new Set(rows.map((row) => row.background)).size > 1) return { project, combined: 0, reason: 'Pick only main lines, or only ad-libs.' };
  const words: StudioWord[] = [];
  rows.forEach((row, r) => {
    const own = row.words.map((word) => ({ ...word }));
    if (r > 0) {
      const last = words[words.length - 1];
      const { text } = core(last);
      const withComma = comma && !/[,.!?;:…\-—]$/.test(text) ? `${text},` : text;
      const { joinNext: _joined, ...rest } = last;
      words[words.length - 1] = { ...rest, text: `${withComma} ` };
      const first = core(own[0]).text;
      if (!keepsCapital(first)) own[0] = withCore(own[0], first.replace(/\p{Lu}/u, (letter) => letter.toLowerCase()));
    }
    words.push(...own);
  });
  const first = rows[0];
  const lastRow = rows[rows.length - 1];
  const starts = rows.map((row) => row.start).filter((value): value is number => value != null);
  const merged: StudioLine = {
    ...first, words,
    start: starts.length ? Math.min(...starts) : first.start,
    end: rowEnd(lastRow) ?? first.end,
    flagged: rows.some((row) => row.flagged) || undefined,
    translatedText: rows.map((row) => row.translatedText).filter(Boolean).join(' ') || undefined,
  };
  const drop = new Set(picked.slice(1));
  const lines = project.lines.flatMap((row, i) => (i === picked[0] ? [merged] : drop.has(i) ? [] : [row]));
  return { project: withLines(project, lines), combined: picked.length, reason: '' };
}

/**
 * Split a line before `wordIndex` into two lines, each word keeping its
 * timing. With `capitalize`, the new line's first word starts with a capital.
 */
export function splitLineAt(project: StudioProject, index: number, wordIndex: number, { capitalize = true }: { capitalize?: boolean } = {}) {
  const row = project.lines[index];
  if (!isLyric(row) || wordIndex <= 0 || wordIndex >= row.words.length) return project;
  const head = row.words.slice(0, wordIndex).map((word) => ({ ...word }));
  const tail = row.words.slice(wordIndex).map((word) => ({ ...word }));
  const { joinNext: _joined, ...last } = head[head.length - 1];
  head[head.length - 1] = { ...last, text: last.text.trimEnd() };
  if (capitalize) tail[0] = withCore(tail[0], core(tail[0]).text.replace(/\p{L}/u, (letter) => letter.toUpperCase()));
  const tailStart = tail[0].start ?? null;
  const firstPart: StudioLine = { ...row, words: head, end: lastWordEnd({ ...row, words: head }) ?? tailStart ?? null };
  const secondPart = newStudioLine(tail, { start: tailStart, end: row.end, background: row.background,
    ...(row.oppositeAligned ? { oppositeAligned: true } : {}), ...(row.flagged ? { flagged: true } : {}) });
  const lines = project.lines.slice();
  lines.splice(index, 1, firstPart, secondPart);
  return withLines(project, lines);
}

/** Delete these rows. */
export function deleteLines(project: StudioProject, indices: number[]) {
  const drop = new Set(indices);
  return drop.size ? withLines(project, project.lines.filter((_, i) => !drop.has(i))) : project;
}

/** Forget the word timing of these rows, to sync them again (their line timing stays). */
export function clearWordTiming(project: StudioProject, indices: number[]) {
  return sorted(indices).reduce((next, index) => (isLyric(next.lines[index]) ? clearLineWords(next, index) : next), project);
}

/** Make these lyric rows ad-libs (or main lines again). */
export function setAdLibs(project: StudioProject, indices: number[], adLib: boolean) {
  return sorted(indices).reduce((next, index) => (isLyric(next.lines[index]) ? setBackground(next, index, adLib) : next), project);
}

/** Split the words of these rows (or the whole song) into syllables, by guess. */
export function splitSyllablesIn(project: StudioProject, indices: number[] | null, language: SyllableLanguage) {
  const targets = indices ? sorted(indices) : project.lines.map((_, i) => i);
  let words = 0;
  const out = targets.reduce((next, index) => {
    const result = guessLineSyllables(next, index, language);
    words += result.words;
    return result.project;
  }, project);
  return { project: out, words };
}

/**
 * "Join short syllables": each word of these rows (or the whole song) sung in
 * less than `thresholdMs`, first start to last end, becomes one syllable,
 * running from the first part's start to the last part's end. Longer words
 * keep their syllables. Words with an unsynced syllable are left alone.
 * With `keepCompounds`, a split between two English words (some·thing,
 * flat·line, lib/sync-studio/compound-words.ts) stays: each side is joined on
 * its own (whole when that side is shorter than the threshold), never across it.
 */
export function joinShortSyllablesIn(project: StudioProject, indices: number[] | null, thresholdMs: number,
  { keepCompounds = false }: { keepCompounds?: boolean } = {}) {
  const targets = indices ? sorted(indices) : project.lines.map((_, i) => i);
  let words = 0;
  let joins = 0;
  if (!(thresholdMs > 0)) return { project, words, joins };
  const length = (unit: StudioWord) => (unit.end ?? 0) - (unit.start ?? 0);
  const merge = (a: StudioWord, b: StudioWord): StudioWord => ({ text: a.text + b.text, start: Math.min(a.start!, b.start!), end: Math.max(a.end!, b.end!),
    ...(b.joinNext ? { joinNext: true } : {}) });
  const lines = project.lines.map((row, index) => {
    if (!targets.includes(index) || !isLyric(row)) return row;
    const units: StudioWord[] = [];
    let changed = false;
    for (const group of wordGroups(row)) {
      const pieces = row.words.slice(group.from, group.to + 1);
      const timed = pieces.every((unit) => unit.start != null && unit.end != null);
      const joined = pieces.length > 1 && timed
        ? compoundParts(pieces, keepCompounds).flatMap((part) => joinShortPieces(part, thresholdMs, length, merge))
        : pieces;
      if (joined.length !== pieces.length) { changed = true; words++; joins += pieces.length - joined.length; }
      units.push(...joined);
    }
    return changed ? { ...row, words: units } : row;
  });
  return { project: joins ? withLines(project, lines) : project, words, joins };
}

/**
 * One word's pieces, judged as a whole: a word sung in less than
 * `thresholdMs`, first start to last end, becomes one piece, and a longer
 * word keeps the syllables it was split into, short ones included. Judging
 * the word rather than each piece never leaves a cut in an odd place.
 */
function joinShortPieces<T>(pieces: T[], thresholdMs: number, length: (piece: T) => number, merge: (first: T, second: T) => T): T[] {
  if (pieces.length < 2) return pieces;
  const whole = pieces.reduce((joined, piece) => merge(joined, piece));
  return length(whole) < thresholdMs ? [whole] : pieces;
}

/** A word's syllables cut at its compound splits (all one part without `keepCompounds`). */
function compoundParts(pieces: StudioWord[], keepCompounds: boolean): StudioWord[][] {
  if (!keepCompounds) return [pieces];
  const parts: StudioWord[][] = [[]];
  pieces.forEach((piece, i) => {
    parts[parts.length - 1].push(piece);
    if (i < pieces.length - 1) {
      const before = pieces.slice(0, i + 1).map((unit) => unit.text).join('');
      const after = pieces.slice(i + 1).map((unit) => unit.text).join('');
      if (isCompoundSplit(before, after)) parts.push([]);
    }
  });
  return parts;
}

// ---------- Text ----------

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const isWordChar = (char: string | undefined) => Boolean(char && /[\p{L}\p{N}'’]/u.test(char));

/** Replace `find` with `replace` in a piece of text; returns the text and how many were replaced. */
function replaceIn(text: string, find: string, replace: string, matchCase: boolean, wholeWord: boolean) {
  let count = 0;
  const pattern = new RegExp(escapeRegExp(find), matchCase ? 'g' : 'gi');
  const out = text.replace(pattern, (match, offset: number) => {
    if (wholeWord && (isWordChar(text[offset - 1]) || isWordChar(text[offset + match.length]))) return match;
    count++;
    return replace;
  });
  return { text: out, count };
}

export type FindReplaceOptions = { indices?: number[] | null; matchCase?: boolean; wholeWord?: boolean };

/**
 * Find and replace in the lyrics (or only these rows), keeping timing. A find
 * without spaces changes words in place. One with spaces changes the line's
 * text: its words keep their timing when the count stays the same; otherwise
 * the line keeps its own timing and is marked to fix.
 */
export function findReplace(project: StudioProject, find: string, replace: string, { indices = null, matchCase = false, wholeWord = true }: FindReplaceOptions = {}) {
  const needle = String(find || '');
  if (!needle.trim()) return { project, replaced: 0, lines: 0, retimed: 0 };
  const targets = new Set(indices ?? project.lines.map((_, i) => i));
  let replaced = 0, changedLines = 0, retimed = 0;
  const lines = project.lines.map((row, index) => {
    if (!targets.has(index) || !isLyric(row)) return row;
    if (!/\s/.test(needle)) {
      let count = 0;
      const words = row.words.map((word) => {
        const result = replaceIn(core(word).text, needle, replace, matchCase, wholeWord);
        count += result.count;
        return result.count ? withCore(word, result.text) : word;
      }).filter((word) => word.text.trim());
      if (!count || !words.length) return row;
      replaced += count;
      changedLines++;
      return { ...row, words };
    }
    const result = replaceIn(lineText(row), needle, replace, matchCase, wholeWord);
    if (!result.count) return row;
    const fresh = splitWords(result.text);
    if (!fresh.length) return row;
    replaced += result.count;
    changedLines++;
    if (fresh.length === row.words.length) {
      return { ...row, words: fresh.map((word, w) => ({ ...word, start: row.words[w].start, end: row.words[w].end })) };
    }
    if (row.words.some((word) => word.start != null)) retimed++;
    return { ...row, words: fresh, flagged: row.words.some((word) => word.start != null) || row.flagged };
  });
  return { project: changedLines ? withLines(project, lines) : project, replaced, lines: changedLines, retimed };
}

/** Capitalise the first letter of every lyric row (or these rows). */
export function capitalizeLineStarts(project: StudioProject, indices: number[] | null = null) {
  const targets = new Set(indices ?? project.lines.map((_, i) => i));
  let changed = 0;
  const lines = project.lines.map((row, index) => {
    if (!targets.has(index) || !isLyric(row)) return row;
    const first = core(row.words[0]).text;
    const next = first.replace(/\p{L}/u, (letter) => letter.toUpperCase());
    if (next === first) return row;
    changed++;
    return { ...row, words: [withCore(row.words[0], next), ...row.words.slice(1)] };
  });
  return { project: changed ? withLines(project, lines) : project, changed };
}

/**
 * Lowercase every word but the first of each lyric row (or these rows): for
 * lyrics written Like This. "I", "I'm" and the like, and words in capitals
 * (like "OK" or "NYC"), stay. Syllables after the first of a word are left
 * as they are (they are lower case already when the word is).
 */
export function lowercaseInnerWords(project: StudioProject, indices: number[] | null = null) {
  const targets = new Set(indices ?? project.lines.map((_, i) => i));
  let changed = 0;
  const lines = project.lines.map((row, index) => {
    if (!targets.has(index) || !isLyric(row)) return row;
    const starts = new Set(wordGroups(row).map((group) => group.from));
    let touched = false;
    const words = row.words.map((word, i) => {
      if (i === 0 || !starts.has(i)) return word;
      const { text } = core(word);
      if (keepsCapital(text)) return word;
      // Only a capital starting the word ("Like" to "like", not "iPhone").
      const lower = text.replace(/^(\P{L}*)(\p{Lu})(?=\p{Ll}|$|\P{L})/u, (_all, lead: string, letter: string) => lead + letter.toLowerCase());
      if (lower === text) return word;
      touched = true;
      return withCore(word, lower);
    });
    if (!touched) return row;
    changed++;
    return { ...row, words };
  });
  return { project: changed ? withLines(project, lines) : project, changed };
}

/** Remove a trailing comma or full stop from every lyric row (or these rows). An ellipsis ("...") stays. */
export function removeTrailingPunctuation(project: StudioProject, indices: number[] | null = null) {
  const targets = new Set(indices ?? project.lines.map((_, i) => i));
  let changed = 0;
  const lines = project.lines.map((row, index) => {
    if (!targets.has(index) || !isLyric(row)) return row;
    const lastIndex = row.words.length - 1;
    const last = core(row.words[lastIndex]).text;
    if (/\.\.\.$|…$/.test(last)) return row;
    const next = last.replace(/[,.]+$/, '');
    if (next === last || !next) return row;
    changed++;
    const words = row.words.slice();
    words[lastIndex] = withCore(words[lastIndex], next);
    return { ...row, words };
  });
  return { project: changed ? withLines(project, lines) : project, changed };
}

// ---------- Check the song ----------

export type SongIssue = { index: number; kind: 'unsynced' | 'overlap' | 'order' | 'short' | 'long'; message: string };

/** Problems worth a look, in song order: unsynced lines, lines overlapping the one before, words out of order, too short or very long. */
export function checkSong(project: StudioProject): SongIssue[] {
  const issues: SongIssue[] = [];
  let previous: { index: number; end: number | null } | null = null;
  project.lines.forEach((row, index) => {
    if (row.instrumental) { previous = null; return; }
    if (!row.words.length) return;
    const start = rowStart(row);
    if (start == null) {
      issues.push({ index, kind: 'unsynced', message: 'Not synced yet.' });
      return;
    }
    if (!row.background && previous?.end != null && start < previous.end - 20) {
      issues.push({ index, kind: 'overlap', message: `Starts ${((previous.end - start) / 1000).toFixed(2)} s before the line above ends.` });
    }
    row.words.forEach((word, w) => {
      const label = `“${core(word).text}”`;
      const before = row.words[w - 1];
      if (word.start != null && before?.start != null && word.start < before.start) {
        issues.push({ index, kind: 'order', message: `${label} starts before the word before it.` });
      }
      if (word.start != null && word.end != null) {
        if (word.end - word.start < MIN_WORD_MS) issues.push({ index, kind: 'short', message: `${label} is very short (${word.end - word.start} ms).` });
        else if (word.end - word.start > 6000) issues.push({ index, kind: 'long', message: `${label} lasts ${((word.end - word.start) / 1000).toFixed(1)} s.` });
      }
    });
    if (!row.background) previous = { index, end: rowEnd(row) };
  });
  return issues;
}


/**
 * lrc.red syncs light a line's last word (or last syllables) at once and
 * move on: its end is the line's end tag, just after its start. A last word
 * (or syllable of it) shorter than this counts as instant, unless another
 * threshold is given (the Advanced tool lets you set it).
 */
export const INSTANT_MS = 350;
/** Units shorter than this are left out of a line's pace. */
const PACE_MIN_MS = 120;
/** A fixed last word lasts at least this long, and at most this long. */
const NATURAL_MIN_MS = 180;
const NATURAL_MAX_MS = 1500;
/** Room left before the next line starts. */
const NEXT_LINE_GAP_MS = 50;
/** Time per letter when nothing in the song gives a pace. */
const FALLBACK_MS_PER_LETTER = 90;

const letters = (word: StudioWord) => Math.max(1, Array.from(word.text.replace(/[^\p{L}\p{N}]/gu, '')).length);
const median = (values: number[]) => {
  if (!values.length) return null;
  const list = values.slice().sort((a, b) => a - b);
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
};
/** Time per letter of the units that were really sung (not instant). */
const paceOf = (words: StudioWord[]) => median(words.flatMap((word) =>
  word.start != null && word.end != null && word.end - word.start >= PACE_MIN_MS ? [(word.end - word.start) / letters(word)] : []));

/**
 * Where a line's instant units start, or -1 when its last word is fine: the
 * last unit when it is shorter than `threshold` (or has no end), and the
 * syllables of the same word before it that are as short. Other short words
 * before it ("in the") are ordinary words and stay.
 */
function instantRun(row: StudioLine, threshold = INSTANT_MS) {
  if (!isLyric(row)) return -1;
  const short = (word: StudioWord) => word.start != null && (word.end == null || word.end - word.start < threshold);
  const last = row.words.length - 1;
  if (!short(row.words[last])) return -1;
  let from = last;
  while (from > 0 && row.words[from - 1].joinNext && short(row.words[from - 1])) from--;
  return from;
}

/** Lines (of `indices`, or the whole song) whose last word or syllables light up instantly (shorter than `threshold`). */
export function instantLastWordLines(project: StudioProject, indices: number[] | null = null, threshold = INSTANT_MS) {
  return (indices ? sorted(indices) : project.lines.map((_, i) => i)).filter((i) => instantRun(project.lines[i], threshold) >= 0);
}

/** The instant last units of a line (from, to), for the tool's list, or null. */
export function instantLastUnits(project: StudioProject, index: number, threshold = INSTANT_MS) {
  const row = project.lines[index];
  const from = row ? instantRun(row, threshold) : -1;
  return from < 0 ? null : { from, to: row.words.length - 1 };
}

/**
 * Where a line can end: just before the next lyric line of its kind (main
 * lines, or ad-libs) starts. An instrumental break in between does not stop
 * it: the break starts where the line ends and moves along (carryBreak).
 */
function nextLineLimit(lines: StudioLine[], index: number, gap = NEXT_LINE_GAP_MS) {
  const row = lines[index];
  for (let i = index + 1; i < lines.length; i++) {
    if (!!lines[i].background !== !!row.background || lines[i].instrumental) continue;
    const start = rowStart(lines[i]);
    if (start != null) return start - gap;
  }
  return Infinity;
}

/** A main line now ending at `end`: an instrumental break right after it that started earlier starts there instead. */
function carryBreak(lines: StudioLine[], index: number, end: number) {
  if (lines[index].background) return;
  for (let i = index + 1; i < lines.length; i++) {
    if (lines[i].background) continue;
    if (lines[i].instrumental && lines[i].start != null && lines[i].start! < end) lines[i] = { ...lines[i], start: end };
    return;
  }
}

/**
 * Add `ms` to the end of each of these lines' last word (the instant ones the
 * tool found), keeping it before the next line starts. The line's end moves
 * along when the word now ends after it.
 */
export function extendLastWords(project: StudioProject, indices: number[], ms: number, { overlap = false }: { overlap?: boolean } = {}) {
  const lines = project.lines.slice();
  let changed = 0;
  for (const index of sorted(indices)) {
    const row = lines[index];
    if (!isLyric(row)) continue;
    const last = row.words.length - 1;
    const word = row.words[last];
    if (word.start == null) continue;
    const from = word.end ?? word.start;
    // With `overlap`, the word may run on over the next line (a held note).
    const end = round(Math.max(word.start + MIN_WORD_MS, Math.min(from + ms, overlap ? Infinity : nextLineLimit(lines, index))));
    if (end === word.end) continue;
    const words = row.words.slice();
    words[last] = { ...word, end };
    lines[index] = { ...row, words, end: Math.max(end, row.end ?? end) };
    carryBreak(lines, index, lines[index].end!);
    changed++;
  }
  return { project: changed ? withLines(project, lines) : project, changed };
}

/** How much later this line's last word can end before it reaches the next line of its kind (Infinity with none after it). */
export function lastWordRoom(project: StudioProject, index: number) {
  const row = project.lines[index];
  const word = row && isLyric(row) ? row.words.at(-1) : undefined;
  if (!word || word.start == null) return 0;
  return Math.max(0, nextLineLimit(project.lines, index) - (word.end ?? word.start));
}

/** A line's own start as the player uses it: its start, else its first word's. */
export const lineStartOf = (row: StudioLine) => row.start ?? rowStart(row);

/**
 * Move a line's own start or end (not its words') by `ms`. The start stays
 * at or before its first word and the end at or after its last word, so the
 * words keep their timing, and the end stays at or before where the next
 * line of its kind starts.
 */
export function nudgeLineEdge(project: StudioProject, index: number, edge: 'start' | 'end', ms: number) {
  const row = project.lines[index];
  if (!isLyric(row)) return project;
  const firstWord = row.words.find((word) => word.start != null)?.start ?? null;
  const lastWord = [...row.words].reverse().find((word) => word.end != null)?.end ?? null;
  const lines = project.lines.slice();
  if (edge === 'start') {
    // The line's own start (it can be before its first word), else its first word's.
    const current = row.start ?? rowStart(row);
    if (current == null) return project;
    const start = round(Math.min(current + ms, firstWord ?? Infinity, (rowEnd(row) ?? Infinity) - MIN_WORD_MS));
    if (start === row.start) return project;
    lines[index] = { ...row, start };
  } else {
    const current = rowEnd(row);
    if (current == null) return project;
    const floor = Math.max(lastWord ?? -Infinity, (row.start ?? rowStart(row) ?? 0) + MIN_WORD_MS);
    const end = round(Math.max(floor, Math.min(current + ms, Math.max(floor, nextLineLimit(lines, index, 0)))));
    if (end === row.end) return project;
    lines[index] = { ...row, end };
    carryBreak(lines, index, end);
  }
  return withLines(project, lines);
}

/**
 * Start the next line of this line's kind `ms` later, to make room for this
 * line's last word: its first word's start moves (its end stays, so it is
 * never shorter than MIN_WORD_MS), or its start when it has no word timing.
 */
export function pushNextLine(project: StudioProject, index: number, ms: number) {
  const row = project.lines[index];
  if (!row) return project;
  for (let i = index + 1; i < project.lines.length; i++) {
    const next = project.lines[i];
    if (!!next.background !== !!row.background || next.instrumental || rowStart(next) == null) continue;
    if (next.words[0]?.start != null) return nudgeFirstWord(project, i, ms);
    const lines = project.lines.slice();
    lines[i] = { ...next, start: round((next.start ?? 0) + ms) };
    return withLines(project, lines);
  }
  return project;
}

/**
 * Add `ms` to the end of each of these lines (the words stay), up to where the
 * next line of its kind starts, so the line stays lit a little longer.
 */
export function extendLineEnds(project: StudioProject, indices: number[], ms: number) {
  const lines = project.lines.slice();
  let changed = 0;
  for (const index of sorted(indices)) {
    const row = lines[index];
    const current = isLyric(row) ? rowEnd(row) : null;
    if (current == null) continue;
    const end = round(Math.max(current, Math.min(current + ms, nextLineLimit(lines, index, 0))));
    if (end === row.end) continue;
    lines[index] = { ...row, end };
    carryBreak(lines, index, end);
    changed++;
  }
  return { project: changed ? withLines(project, lines) : project, changed };
}

/**
 * Give lines' instant last words a natural length: as long as the line's own
 * words take per letter (the song's pace when the line has too few), between
 * NATURAL_MIN_MS and NATURAL_MAX_MS, and ending before the next line of the
 * same kind starts. Starts stay where they are; syllables that all started at
 * once are laid out one after another. Only those last units change.
 */
export function fixLastWords(project: StudioProject, indices: number[] | null = null, threshold = INSTANT_MS) {
  const songPace = paceOf(project.lines.flatMap((row) => row.words)) ?? FALLBACK_MS_PER_LETTER;
  const lines = project.lines.slice();
  let fixed = 0;
  for (const index of instantLastWordLines(project, indices, threshold)) {
    const row = lines[index];
    const from = instantRun(row, threshold);
    const pace = paceOf(row.words.slice(0, from)) ?? songPace;
    // The next line of the same kind (main lines with main lines and breaks, ad-libs with ad-libs).
    const limit = nextLineLimit(lines, index);
    const run = row.words.slice(from);
    const wanted = run.map((word) => Math.min(NATURAL_MAX_MS, Math.max(NATURAL_MIN_MS, letters(word) * pace)));
    // Syllables lit at the same moment have no starts of their own: lay them out in a row.
    const together = run.some((word, k) => k > 0 && word.start! - run[k - 1].start! < MIN_WORD_MS);
    // Never shorter than it was (with a longer threshold, a last word may already be fairly long).
    run.forEach((word, k) => { if (word.end != null) wanted[k] = Math.max(wanted[k], word.end - word.start!); });
    const first = run[0].start!;
    const room = Math.max(MIN_WORD_MS * run.length, limit - first);
    const total = wanted.reduce((sum, value) => sum + value, 0);
    const scale = together && total > room ? room / total : 1;
    let cursor = first;
    const words = row.words.slice();
    run.forEach((word, k) => {
      const start = together ? round(cursor) : word.start!;
      const nextStart = !together && k < run.length - 1 ? run[k + 1].start! : limit;
      const end = round(Math.max(start + MIN_WORD_MS, Math.min(start + wanted[k] * scale, nextStart)));
      words[from + k] = { ...word, start, end };
      cursor = end;
    });
    const end = words.at(-1)!.end!;
    lines[index] = { ...row, words, end: Math.max(end, row.end ?? end) };
    carryBreak(lines, index, lines[index].end!);
    fixed++;
  }
  return { project: fixed ? withLines(project, lines) : project, fixed };
}

/** One place a word is split into syllables: its line and its units there. */
export type SplitWordPlace = { line: number; from: number; to: number };
/** A word split into syllables somewhere in the song, as it shows ("fol·low"), with every line it is split in. */
export type SplitWord = { key: string; shown: string; places: SplitWordPlace[] };

/** A word's letters, lower case, to match it however it is capitalised or punctuated. */
const wordKey = (text: string) => text.toLocaleLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

/**
 * Every word split into syllables in the song, most places first (then A to
 * Z), with the lines it is split in. "fol·low" and "Fol·low," are one word.
 */
export function splitWordsInSong(project: StudioProject): SplitWord[] {
  const found = new Map<string, SplitWord>();
  project.lines.forEach((row, line) => {
    if (!isLyric(row)) return;
    for (const group of wordGroups(row)) {
      if (group.to === group.from) continue;
      const units = row.words.slice(group.from, group.to + 1).map((word) => word.text.trim());
      const key = wordKey(units.join(''));
      if (!key) continue;
      const entry = found.get(key) ?? { key, shown: units.map((unit) => unit.replace(/[^\p{L}\p{N}']/gu, '')).join('·').toLocaleLowerCase(), places: [] };
      entry.places.push({ line, from: group.from, to: group.to });
      found.set(key, entry);
    }
  });
  return [...found.values()].sort((a, b) => b.places.length - a.places.length || a.shown.localeCompare(b.shown));
}

/**
 * A split word's syllables as letter positions: after which letters (counting
 * only letters and digits, so "Fol·low," and "fol·low" agree) it is split.
 */
export function splitPositions(row: StudioLine, place: { from: number; to: number }) {
  const positions: number[] = [];
  let count = 0;
  row.words.slice(place.from, place.to + 1).forEach((word, k, all) => {
    count += Array.from(word.text).filter((char) => /[\p{L}\p{N}']/u.test(char)).length;
    if (k < all.length - 1) positions.push(count);
  });
  return positions;
}

/**
 * Split a word in these places after the letters at `positions` (as from
 * splitPositions), instead of how each is split now. Punctuation stays with
 * the letter before it. Timing is kept letter by letter. A place whose word
 * is too short for a position keeps its split.
 */
export function resplitSplitWords(project: StudioProject, places: SplitWordPlace[], positions: number[]) {
  const cuts = Array.from(new Set(positions.filter((n) => n > 0))).sort((a, b) => a - b);
  const order = places.slice().sort((a, b) => b.line - a.line || b.from - a.from);
  let changed = 0;
  const next = order.reduce((p, place) => {
    const row = p.lines[place.line];
    if (!row) return p;
    const text = row.words.slice(place.from, place.to + 1).map((word) => word.text).join('').trimEnd();
    const parts: string[] = [];
    let current = '';
    let letters = 0;
    let cut = 0;
    for (const char of Array.from(text)) {
      const letter = /[\p{L}\p{N}']/u.test(char);
      if (letter && cut < cuts.length && letters === cuts[cut] && current) { parts.push(current); current = ''; cut++; }
      current += char;
      if (letter) letters++;
    }
    parts.push(current);
    if (cut < cuts.length || parts.length < 1) return p;
    const out = resplitWordGroup(p, place.line, place, parts);
    if (out !== p) changed++;
    return out;
  }, project);
  return { project: next, changed };
}

/**
 * Make a split word whole again in the places given (each from its first
 * syllable's start to its last one's end). Right to left and bottom up, so
 * joining one place does not move the others.
 */
export function joinSplitWords(project: StudioProject, places: SplitWordPlace[]) {
  const order = places.slice().sort((a, b) => b.line - a.line || b.from - a.from);
  return { project: order.reduce((next, place) => joinWordGroup(next, place.line, place), project), joined: order.length };
}
