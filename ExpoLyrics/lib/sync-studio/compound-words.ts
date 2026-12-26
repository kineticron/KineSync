/**
 * "Keep compound words" for Sync Studio's "Join short syllables": a split
 * between two English words (some·thing, flat·line, heart·break) stays, even
 * when a side is short. A split counts when the letters before it and after it
 * (within the word) are both common English words (lib/sync-studio/compound-words-data.ts,
 * three letters or more, plus a few short ones such as no·thing, in·side,
 * to·night, my·self, in·to, up·on). A split after a hyphen always stays.
 *
 * It errs one way only: some ordinary words are two English words too
 * (car·pet, sea·son, but·ton), so their split stays as well. A compound is
 * never joined by mistake when both halves are common words.
 */
import { COMMON_ENGLISH_WORDS } from '@/lib/sync-studio/compound-words-data';

let common: Set<string> | null = null;
const SHORT_FIRST = new Set(['no', 'to', 'in', 'up', 'my', 'by']);
const SHORT_LAST = new Set(['to', 'on', 'up']);

const letters = (text: string) => text.toLowerCase().replace(/[’']s$/, '').replace(/[^a-z]/g, '');

function isPart(part: string, first: boolean) {
  common ??= new Set(COMMON_ENGLISH_WORDS.split(' '));
  if (part.length >= 3) return common.has(part);
  return (first ? SHORT_FIRST : SHORT_LAST).has(part);
}

/** Whether splitting a word's text between `before` and `after` falls between two English words (or after a hyphen). */
export function isCompoundSplit(before: string, after: string): boolean {
  if (/-\s*$/.test(before)) return true;
  const a = letters(before);
  const b = letters(after);
  if (!a || !b || /[^a-z’'\s-]/i.test(`${before}${after}`.replace(/[.,!?;:"()…]/g, ''))) return false;
  return isPart(a, true) && isPart(b, false);
}
