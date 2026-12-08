/**
 * Sync Studio's "Hindi / English script": English words written in Devanagari
 * back to English letters, or Hindi words in Latin letters to Devanagari, in
 * a project's lines (lib/hindi-script.ts does the conversion and the safety
 * checks). Each word keeps its timing; a word split into syllables is left
 * alone, and so is any line whose answer is not safe.
 */
import { acceptLine, convertible, convertWords, type ScriptTarget as AnyTarget } from '@/lib/hindi-script';
import { setWordText, wordGroups, type StudioProject } from '@/lib/sync-studio/engine';

export type ScriptTarget = Exclude<AnyTarget, 'roman'>;

/** One line as whole words, and the unit each word is (-1 for a word split into syllables). */
export type ScriptLine = { index: number; words: string[]; units: number[] };

/** The lines to send: lyric lines in `indices` with at least one word in the script to convert from. */
export function scriptLines(project: StudioProject, indices: number[], target: ScriptTarget): ScriptLine[] {
  const out: ScriptLine[] = [];
  for (const index of indices) {
    const line = project.lines[index];
    if (!line || line.instrumental || !line.words.length) continue;
    const groups = wordGroups(line);
    const words = groups.map((group) => line.words.slice(group.from, group.to + 1).map((word) => word.text).join('').trim());
    if (!words.some((word) => convertible(word, target))) continue;
    out.push({ index, words, units: groups.map((group) => (group.from === group.to ? group.from : -1)) });
  }
  return out;
}

export type ScriptSummary = { project: StudioProject; changedWords: number; changedLines: number; keptLines: number };

/** Apply converted words (one array per sent line, in order) where they are safe. */
export function applyScript(project: StudioProject, lines: ScriptLine[], converted: (string[] | undefined)[], target: ScriptTarget): ScriptSummary {
  let next = project;
  let changedWords = 0;
  let changedLines = 0;
  let keptLines = 0;
  lines.forEach((line, n) => {
    const words = acceptLine(line.words, converted[n], target);
    // A syllable-split word may not change.
    if (!words || words.some((word, i) => word !== line.words[i] && line.units[i] < 0)) { keptLines++; return; }
    const edits = words.flatMap((word, i) => (word !== line.words[i] ? [{ unit: line.units[i], text: word }] : []));
    if (!edits.length) return;
    for (const edit of edits) next = setWordText(next, line.index, edit.unit, edit.text);
    changedWords += edits.length;
    changedLines++;
  });
  return { project: next, changedWords, changedLines, keptLines };
}

/** Ask Gemini (the translation key) for the converted words of these lines. */
export const convertScript = (lines: ScriptLine[], target: ScriptTarget, apiKey: string, context: { title?: string; artist?: string } = {}) =>
  convertWords(lines.map((line) => line.words), target, apiKey, context);
