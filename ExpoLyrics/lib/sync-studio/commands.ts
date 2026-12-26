/**
 * Sync Studio's command language: one line of text says which lines (or which
 * words in them) to change and how, and runs the Advanced tools on them.
 *
 *   lines 12-20: shift +0.25s
 *   last word of lines with last word under 350ms: lengthen last word 200ms
 *   words "yeah" in all lines: make ad-lib
 *   ad-libs containing "oh": shift -100ms
 *
 * A command is a target, a colon and an action. The target is a set of lines
 * (all lines, lines 3-7, selected lines, ad-libs, ...), narrowed by filters
 * (containing "x", matching /re/, with last word under 300ms), and can start
 * with a word selector (last word of, words "x" in, ...) so the action works
 * on those words. Line numbers are the rows in the list, from 1.
 *
 * Pure functions, no React Native: parseCommand, completeCommand (the
 * suggestions while typing, like an editor's), previewCommand and
 * runCommand. The phone's Advanced panel and the Desktop Bridge both use them.
 */
import {
  addBreaks, capitalizeLineStarts, clearWordTiming, closeGaps, combineLines, deleteLines, extendLastWords, extendLineEnds,
  findReplace, fixLastWords, instantLastWordLines, joinSplitWords, nudgeLineEdge, parseSignedTime, removeTrailingPunctuation,
  setAdLibs, shiftLines, splitSyllablesIn, spreadWordsEvenly, type SplitWordPlace,
} from '@/lib/sync-studio/advanced';
import {
  extractAdLibWordsInLines, isLineWordSynced, joinWordGroup, lineText, setDuet, setFlagged, shiftWordEdges, shiftWords, snapWordEdge,
  wordGroups, type StudioProject,
} from '@/lib/sync-studio/engine';
import type { SyllableLanguage } from '@/lib/sync-studio/syllables';

// ---- Tokens ----

type TokenType = 'word' | 'num' | 'str' | 're' | 'punct' | 'bad';
export type Token = { type: TokenType; text: string; value: string; start: number; end: number; open?: boolean };

/** Splits a command into words, numbers (and durations), "strings", /patterns/, ":" and ",". */
export function tokenize(text: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  while (i < text.length) {
    const rest = text.slice(i);
    const space = /^\s+/.exec(rest);
    if (space) { i += space[0].length; continue; }
    const quote = /^["“”']/.exec(rest);
    if (quote) {
      const close = quote[0] === '“' ? '”' : quote[0] === "'" ? "'" : '"';
      const endAt = text.indexOf(close === '"' ? '"' : close, i + 1);
      const endQuote = endAt < 0 && close === '"' ? text.indexOf('”', i + 1) : endAt;
      const end = endQuote < 0 ? text.length : endQuote + 1;
      tokens.push({ type: 'str', text: text.slice(i, end), value: text.slice(i + 1, endQuote < 0 ? text.length : endQuote), start: i, end, open: endQuote < 0 });
      i = end;
      continue;
    }
    if (rest[0] === '/') {
      const match = /^\/((?:\\.|[^/\\])*)(\/([a-z]*))?/.exec(rest)!;
      tokens.push({ type: 're', text: match[0], value: match[1], start: i, end: i + match[0].length, open: !match[2] });
      i += match[0].length;
      continue;
    }
    if (rest[0] === ':' || rest[0] === ',') {
      tokens.push({ type: 'punct', text: rest[0], value: rest[0], start: i, end: i + 1 });
      i++;
      continue;
    }
    // A line by its text: *5 (same text before line 5), 5* (after it), *5* (anywhere).
    const starred = /^(?:\*\d+\*?|\d+\*)/.exec(rest);
    if (starred) {
      tokens.push({ type: 'num', text: starred[0], value: starred[0], start: i, end: i + starred[0].length });
      i += starred[0].length;
      continue;
    }
    const num = /^[+\-−]?\d+(?:\.\d+)?(?:ms|s)?(?:-\d+)?/i.exec(rest);
    if (num) {
      tokens.push({ type: 'num', text: num[0], value: num[0], start: i, end: i + num[0].length });
      i += num[0].length;
      continue;
    }
    const word = /^[\p{L}][\p{L}\-']*/u.exec(rest);
    if (word) {
      tokens.push({ type: 'word', text: word[0], value: word[0].toLowerCase(), start: i, end: i + word[0].length });
      i += word[0].length;
      continue;
    }
    tokens.push({ type: 'bad', text: rest[0], value: rest[0], start: i, end: i + 1 });
    i++;
  }
  return tokens;
}

// ---- Grammar ----

/** A part of a phrase: a keyword, or a slot for a value. */
type Slot = 'SPEC' | 'NUM' | 'STR' | 'RE' | 'DUR';
type Part = string;
const SLOTS: Record<Slot, { hint: string; example: string }> = {
  SPEC: { hint: 'line numbers, like 3-7 or 1, 4, 9, or *5* (lines with the same text as 5; *5 up to it, 5* from it on)', example: '1-4' },
  NUM: { hint: 'a number, like 2', example: '2' },
  STR: { hint: 'text in quotes, like "yeah"', example: '"yeah"' },
  RE: { hint: 'a pattern, like /^\\(.*\\)$/', example: '/^\\(/' },
  DUR: { hint: 'a time, like +0.25s, -100ms or 200ms', example: '+100ms' },
};
const isSlot = (part: Part): part is Slot => part in SLOTS;
const GROUP_OF_ACTION_GROUPS = new Set<string>(['Timing', 'Lines and singers', 'Text', 'Syllables', 'Marks']);

/** Where a suggestion belongs in the list under the box. */
export type CommandGroup = 'Word parts' | 'Lines' | 'Filters' | 'Timing' | 'Lines and singers' | 'Text' | 'Syllables' | 'Marks';
export const COMMAND_GROUPS: CommandGroup[] = ['Word parts', 'Lines', 'Filters', 'Timing', 'Lines and singers', 'Text', 'Syllables', 'Marks'];
type Phrase<Id extends string> = { id: Id; parts: Part[]; detail: string; group?: CommandGroup };
const phrase = <Id extends string>(id: Id, text: string, detail: string, group?: CommandGroup): Phrase<Id> => ({ id, parts: text.split(' '), detail, group });

type WordSelectorId = 'first' | 'last' | 'nth' | 'named' | 'every';
const WORD_SELECTORS: Phrase<WordSelectorId>[] = [
  phrase('first', 'first word of', 'the first word of each line'),
  phrase('last', 'last word of', 'the last word of each line'),
  phrase('nth', 'word NUM of', 'the nth word of each line'),
  phrase('named', 'words STR in', 'every word spelled like this'),
  phrase('every', 'every word of', 'all the words'),
  phrase('first', 'first word in', 'the first word of each line'),
  phrase('last', 'last word in', 'the last word of each line'),
  phrase('nth', 'word NUM in', 'the nth word of each line'),
  phrase('every', 'every word in', 'all the words'),
];

type LineBaseId = 'all' | 'spec' | 'one' | 'selected' | 'main' | 'adlibs' | 'duet' | 'unsynced' | 'flagged';
const LINE_BASES: Phrase<LineBaseId>[] = [
  phrase('all', 'all lines', 'every lyric line'),
  phrase('spec', 'lines SPEC', 'lines by number'),
  phrase('one', 'line NUM', 'one line by number'),
  phrase('selected', 'selected lines', 'the lines selected in the list'),
  phrase('main', 'main lines', 'lines that are not ad-libs'),
  phrase('adlibs', 'ad-libs', 'ad-lib lines'),
  phrase('duet', 'duet lines', 'lines sung by the other singer'),
  phrase('unsynced', 'unsynced lines', 'lines without word timing yet'),
  phrase('flagged', 'flagged lines', 'lines marked to fix'),
  phrase('flagged', 'marked lines', 'the lines you marked to fix'),
  phrase('flagged', 'lines marked', 'the lines you marked to fix'),
  phrase('all', 'lines', 'every lyric line'),
];

type FilterId = 'containing' | 'matching' | 'short';
const FILTERS: Phrase<FilterId>[] = [
  phrase('containing', 'containing STR', 'whose text has this'),
  phrase('matching', 'matching RE', 'whose text matches this pattern'),
  phrase('short', 'with last word under DUR', 'whose last word is shorter than this'),
];

type ActionId =
  | 'shift' | 'start' | 'end' | 'adlib' | 'main' | 'duet' | 'singer' | 'delete' | 'combine' | 'combineWith' | 'capitalize'
  | 'punctuation' | 'replace' | 'split' | 'join' | 'fix' | 'lengthenWord' | 'lengthenLine' | 'gaps' | 'spread' | 'clear'
  | 'flag' | 'unflag' | 'previous' | 'next' | 'breaks';
type Action = Phrase<ActionId> & { lines: boolean; words: boolean };
const GROUP_OF: Record<ActionId, CommandGroup> = {
  shift: 'Timing', start: 'Timing', end: 'Timing', fix: 'Timing', lengthenWord: 'Timing', lengthenLine: 'Timing', gaps: 'Timing',
  spread: 'Timing', clear: 'Timing', breaks: 'Timing', previous: 'Timing', next: 'Timing',
  adlib: 'Lines and singers', main: 'Lines and singers', duet: 'Lines and singers', singer: 'Lines and singers', delete: 'Lines and singers',
  combine: 'Lines and singers', combineWith: 'Lines and singers',
  capitalize: 'Text', punctuation: 'Text', replace: 'Text',
  split: 'Syllables', join: 'Syllables',
  flag: 'Marks', unflag: 'Marks',
};
const action = (id: ActionId, text: string, detail: string, lines: boolean, words: boolean): Action => ({ ...phrase(id, text, detail, GROUP_OF[id]), lines, words });
const ACTIONS: Action[] = [
  action('shift', 'shift DUR', 'move earlier (-) or later (+)', true, true),
  action('start', 'move start DUR', 'move the start only', true, true),
  action('end', 'move end DUR', 'move the end only', true, true),
  action('adlib', 'make ad-libs', 'make them ad-lib lines', true, false),
  action('adlib', 'make ad-lib', 'make them ad-libs', true, true),
  action('main', 'make main lines', 'back to main lines', true, false),
  action('duet', 'make duet', 'sung by the other singer', true, false),
  action('singer', 'make main singer', 'back to the main singer', true, false),
  action('delete', 'delete', 'delete the lines', true, false),
  action('combineWith', 'combine with STR', 'into one line, joined with this', true, false),
  action('combine', 'combine', 'into one line', true, false),
  action('capitalize', 'capitalize first word', 'capital at the start', true, false),
  action('punctuation', 'remove end punctuation', 'drop a final , or .', true, false),
  action('replace', 'replace STR with STR', 'change text, timing kept', true, false),
  action('split', 'split syllables', 'guess syllables', true, false),
  action('join', 'join syllables', 'make split words whole', true, true),
  action('fix', 'fix last word', 'a natural length for the last word', true, false),
  action('lengthenWord', 'lengthen last word DUR', 'more on the last word\'s end', true, false),
  action('lengthenLine', 'lengthen line DUR', 'more on the line\'s end', true, false),
  action('gaps', 'close gaps', 'end where the next line starts', true, false),
  action('spread', 'spread words', 'a first word sync over the line', true, false),
  action('clear', 'clear word timing', 'sync the words again', true, false),
  action('breaks', 'add breaks DUR', 'instrumental breaks at gaps this long', true, false),
  action('flag', 'flag', 'mark to fix', true, false),
  action('unflag', 'unflag', 'clear the fix mark', true, false),
  action('previous', 'commit to previous', 'start where the word before ends', false, true),
  action('next', 'commit to next', 'end where the next word starts', false, true),
];

for (const entry of WORD_SELECTORS) entry.group = 'Word parts';
for (const entry of LINE_BASES) entry.group = 'Lines';
for (const entry of FILTERS) entry.group = 'Filters';

/** Every keyword, for "did you mean". */
const KEYWORDS = Array.from(new Set([...WORD_SELECTORS, ...LINE_BASES, ...FILTERS, ...ACTIONS].flatMap((entry) => entry.parts.filter((part) => !isSlot(part)))));

// ---- Parsing ----

/** A line in `lines …`: its number, or with * the other lines with its text (before it, after it, or both). */
type LineRef = { n: number; before: boolean; after: boolean };
type Value = string | number | LineRef[] | RegExp;
type Matched<Id extends string> = { id: Id; values: Value[] };
export type Command = {
  words: Matched<WordSelectorId> | null;
  base: Matched<LineBaseId>;
  filters: Matched<FilterId>[];
  action: Matched<ActionId>;
};
export type Suggestion = { label: string; insert: string; detail: string; hint?: boolean; group?: CommandGroup };
type Expectation = { parts: Part[]; detail: string; group?: CommandGroup };
/** The lines (and words) part of a command, before its action. */
type TargetPart = Pick<Command, 'words' | 'base' | 'filters'>;

class Parser {
  /** What could come next where the input ends (or at the word being typed). */
  expected: Expectation[] = [];
  /** The furthest place a phrase failed, and what it wanted there, for errors. */
  failPos = -1;
  failWants: Part[] = [];
  /** The target, once the lines part has been read (even with no action yet). */
  target: TargetPart | null = null;
  constructor(readonly tokens: Token[], readonly partialAt = -1) {}

  atEnd(pos: number) { return pos >= this.tokens.length || pos === this.partialAt; }

  private fail(pos: number, want: Part) {
    if (pos > this.failPos) { this.failPos = pos; this.failWants = []; }
    if (pos === this.failPos && !this.failWants.includes(want)) this.failWants.push(want);
  }

  /** One phrase from `pos`: where it ends and its slots' values, or null. */
  phrase<Id extends string>(entry: Phrase<Id>, pos: number): { pos: number; values: Value[] } | null {
    const values: Value[] = [];
    for (let i = 0; i < entry.parts.length; i++) {
      const part = entry.parts[i];
      if (this.atEnd(pos)) { this.expected.push({ parts: entry.parts.slice(i), detail: entry.detail, group: entry.group }); return null; }
      const token = this.tokens[pos];
      if (!isSlot(part)) {
        if (token.type === 'word' && token.value === part) { pos++; continue; }
        this.fail(pos, part);
        return null;
      }
      const slot = this.slot(part, pos);
      if (!slot) { this.fail(pos, part); return null; }
      if (slot.incomplete) { this.expected.push({ parts: entry.parts.slice(i), detail: entry.detail, group: entry.group }); return null; }
      values.push(slot.value);
      pos = slot.pos;
    }
    return { pos, values };
  }

  private slot(part: Slot, pos: number): { pos: number; value: Value; incomplete?: boolean } | null {
    const token = this.tokens[pos];
    switch (part) {
      case 'NUM': return token.type === 'num' && /^\d+$/.test(token.text) ? { pos: pos + 1, value: Number(token.text) } : null;
      case 'DUR': {
        const ms = token.type === 'num' ? parseSignedTime(token.text) : null;
        return ms == null ? null : { pos: pos + 1, value: ms };
      }
      case 'STR': return token.type === 'str' ? { pos: pos + 1, value: token.value, incomplete: token.open && pos === this.tokens.length - 1 } : null;
      case 'RE': {
        if (token.type !== 're') return null;
        if (token.open) return { pos: pos + 1, value: token.value, incomplete: true };
        const flags = /\/([a-z]*)$/.exec(token.text)?.[1] ?? '';
        try { return { pos: pos + 1, value: new RegExp(token.value, flags.includes('i') ? flags : `${flags}i`) }; } catch { return null; }
      }
      case 'SPEC': {
        const numbers: LineRef[] = [];
        let at = pos;
        for (;;) {
          const current = this.tokens[at];
          const range = current?.type === 'num' ? /^(\d+)(?:-(\d+))?$/.exec(current.text) : null;
          const star = current?.type === 'num' ? /^(\*)?(\d+)(\*)?$/.exec(current.text) : null;
          if (star && (star[1] || star[3])) {
            numbers.push({ n: Number(star[2]), before: Boolean(star[1]), after: Boolean(star[3]) });
          } else if (range) {
            const from = Number(range[1]);
            const to = range[2] ? Number(range[2]) : from;
            for (let n = Math.min(from, to); n <= Math.max(from, to) && numbers.length < 10000; n++) numbers.push({ n, before: false, after: false });
          } else return numbers.length ? { pos: at - 1, value: numbers } : null;
          at++;
          if (this.tokens[at]?.type === 'punct' && this.tokens[at].text === ',') {
            at++;
            if (this.atEnd(at)) return { pos: at, value: numbers, incomplete: true };
            continue;
          }
          return { pos: at, value: numbers };
        }
      }
    }
  }

  /** The longest of these phrases that matches at `pos`. */
  choose<Id extends string>(list: Phrase<Id>[], pos: number): (Matched<Id> & { pos: number }) | null {
    let best: (Matched<Id> & { pos: number }) | null = null;
    for (const entry of list) {
      const match = this.phrase(entry, pos);
      if (match && (!best || match.pos > best.pos)) best = { id: entry.id, values: match.values, pos: match.pos };
    }
    return best;
  }

  parse(): { command?: Command; pos: number } {
    let pos = 0;
    const words = this.choose(WORD_SELECTORS, pos);
    if (words) pos = words.pos;
    const base = this.choose(LINE_BASES, pos);
    if (!base) return { pos };
    pos = base.pos;
    const filters: Matched<FilterId>[] = [];
    for (;;) {
      const filter = this.choose(FILTERS, pos);
      if (!filter) break;
      filters.push({ id: filter.id, values: filter.values });
      pos = filter.pos;
    }
    this.target = { words: words ? { id: words.id, values: words.values } : null, base: { id: base.id, values: base.values }, filters };
    if (this.atEnd(pos)) { this.expected.push({ parts: [':'], detail: 'then the action' }); return { pos }; }
    if (!(this.tokens[pos].type === 'punct' && this.tokens[pos].text === ':')) { this.fail(pos, ':'); return { pos }; }
    pos++;
    const fitting = ACTIONS.filter((entry) => (words ? entry.words : entry.lines));
    const found = this.choose(fitting, pos);
    if (!found) return { pos };
    pos = found.pos;
    const command: Command = {
      words: words ? { id: words.id, values: words.values } : null,
      base: { id: base.id, values: base.values }, filters, action: { id: found.id, values: found.values },
    };
    return { command, pos };
  }
}

/** Edit distance, for "did you mean". */
function distance(a: string, b: string) {
  const row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let previous = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const current = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, previous + (a[i - 1] === b[j - 1] ? 0 : 1));
      previous = current;
    }
  }
  return row[b.length];
}

const describe = (part: Part) => (isSlot(part) ? SLOTS[part].hint : part === ':' ? '":" before the action' : `"${part}"`);

/** A command, or what is wrong with it (in words). */
export function parseCommand(text: string): { command: Command } | { error: string } {
  const tokens = tokenize(text);
  if (!tokens.length) return { error: 'Type a command, like: lines 3-7: shift +0.25s' };
  const parser = new Parser(tokens);
  const { command, pos } = parser.parse();
  if (command && pos === tokens.length) return { command };
  if (command) return { error: `Nothing can come after the action: “${tokens[pos].text}”.` };
  if (pos >= tokens.length && parser.failPos < tokens.length) {
    const next = parser.expected[0];
    return { error: next ? `Unfinished: add ${describe(next.parts[0])}.` : 'Unfinished command.' };
  }
  const at = parser.failPos >= 0 ? parser.failPos : pos;
  const token = tokens[Math.min(at, tokens.length - 1)];
  const wants = parser.failWants.length ? parser.failWants : [':'];
  const keywords = wants.filter((part) => !isSlot(part) && part !== ':');
  const close = token.type === 'word'
    ? [...keywords, ...KEYWORDS].map((word) => ({ word, cost: distance(token.value, word) })).sort((a, b) => a.cost - b.cost)[0] : null;
  const hint = close && close.cost <= Math.max(1, Math.ceil(close.word.length / 3)) ? ` Did you mean “${close.word}”?` : '';
  const list = Array.from(new Set(wants.map(describe))).slice(0, 4).join(', ');
  return { error: `Unexpected “${token.text}”: expected ${list}.${hint}` };
}

// ---- Completion ----

/**
 * What can come next at the end of `text`, for the suggestions under the
 * command box: keywords (the rest of a phrase up to its next value, like
 * "last word of"), ":" and the action, or a hint for a value to type. With a
 * word half typed, only what starts with it. `from` is where an inserted
 * suggestion replaces the text.
 */
export function completeCommand(text: string): { from: number; suggestions: Suggestion[] } {
  const tokens = tokenize(text);
  const last = tokens.at(-1);
  const typing = last && last.end === text.length && (last.type === 'word' || last.type === 'bad');
  if (last?.end === text.length && (last.type === 'str' || last.type === 're') && last.open) return { from: text.length, suggestions: [] };
  const partialAt = typing ? tokens.length - 1 : -1;
  const prefix = typing ? last!.value.toLowerCase() : '';
  const from = typing ? last!.start : text.length;
  const parser = new Parser(tokens, partialAt);
  const { command, pos } = parser.parse();
  if (command && pos === tokens.length) return { from, suggestions: [] };
  const suggestions: Suggestion[] = [];
  const seen = new Set<string>();
  for (const { parts, detail, group } of parser.expected) {
    const slot = parts.findIndex((part, i) => i > 0 && isSlot(part));
    const head = slot < 0 ? parts : parts.slice(0, slot);
    if (isSlot(head[0])) {
      if (typing) continue;
      const key = `hint:${head[0]}`;
      if (!seen.has(key)) { seen.add(key); suggestions.push({ label: SLOTS[head[0] as Slot].hint, insert: '', detail, hint: true, group }); }
      continue;
    }
    const label = head.join(' ');
    if (prefix && !label.startsWith(prefix)) continue;
    if (seen.has(label)) continue;
    seen.add(label);
    const needsValue = slot >= 0 || (head.length < parts.length);
    suggestions.push({ label, insert: label === ':' ? ': ' : `${label} `, detail: needsValue ? `${detail} (then ${SLOTS[parts[head.length] as Slot]?.hint ?? 'more'})` : detail, group });
  }
  // The grammar's order (common first). Actions are all shown, by group; anything else at most 14.
  if (!suggestions.some((entry) => entry.group && GROUP_OF_ACTION_GROUPS.has(entry.group))) return { from, suggestions: suggestions.slice(0, 14) };
  // Actions: every one, each group together (in the groups' order), the grammar's order inside a group.
  const rank = (entry: Suggestion) => (entry.hint ? -1 : entry.group ? COMMAND_GROUPS.indexOf(entry.group) : COMMAND_GROUPS.length);
  return { from, suggestions: suggestions.map((entry, i) => ({ entry, i })).sort((a, b) => rank(a.entry) - rank(b.entry) || a.i - b.i).map(({ entry }) => entry) };
}

/** Text with a suggestion put in (replacing the word being typed). */
export function applySuggestion(text: string, suggestion: Suggestion) {
  if (suggestion.hint) return text;
  const { from } = completeCommand(text);
  const before = text.slice(0, from);
  return `${before}${before && !/\s$/.test(before) && suggestion.label !== ':' ? ' ' : ''}${suggestion.insert}`;
}

// ---- What a command reaches ----

export type CommandContext = { selection?: number[]; language?: SyllableLanguage };
type Target = { lines: number[]; words: Map<number, number[]> | null };

const wordKey = (text: string) => text.toLocaleLowerCase().replace(/[^\p{L}\p{N}']/gu, '');

function resolve(project: StudioProject, command: TargetPart, context: CommandContext): Target | { error: string } {
  const rows = project.lines;
  const lyric = (i: number) => !rows[i].instrumental && rows[i].words.length > 0;
  const every = rows.map((_, i) => i);
  const [value] = command.base.values;
  let lines: number[];
  switch (command.base.id) {
    case 'all': lines = every.filter(lyric); break;
    case 'spec': {
      const refs = value as LineRef[];
      const outside = refs.find((ref) => ref.n < 1 || ref.n > rows.length);
      if (outside) return { error: `There are ${rows.length} lines: pick numbers from 1 to ${rows.length}.` };
      const sameText = (a: number, b: number) => lineText(rows[a]).toLocaleLowerCase() === lineText(rows[b]).toLocaleLowerCase();
      lines = Array.from(new Set(refs.flatMap((ref) => {
        const own = ref.n - 1;
        if (!ref.before && !ref.after) return [own];
        // *5*: every line with line 5's text. *5: those up to it. 5*: those from it on. Line 5 itself always.
        return every.filter((i) => lyric(i) && sameText(i, own)
          && (ref.before && ref.after ? true : ref.before ? i <= own : i >= own));
      }))).sort((a, b) => a - b);
      break;
    }
    case 'one': {
      const n = value as number;
      if (n < 1 || n > rows.length) return { error: `There are ${rows.length} lines: pick a number from 1 to ${rows.length}.` };
      lines = [n - 1];
      break;
    }
    case 'selected': lines = (context.selection ?? []).filter((i) => rows[i]).sort((a, b) => a - b); break;
    case 'main': lines = every.filter((i) => lyric(i) && !rows[i].background); break;
    case 'adlibs': lines = every.filter((i) => lyric(i) && rows[i].background); break;
    case 'duet': lines = every.filter((i) => lyric(i) && rows[i].oppositeAligned); break;
    case 'unsynced': lines = every.filter((i) => lyric(i) && !isLineWordSynced(rows[i])); break;
    case 'flagged': lines = every.filter((i) => rows[i].flagged); break;
  }
  for (const filter of command.filters) {
    const [filterValue] = filter.values;
    if (filter.id === 'containing') {
      const needle = String(filterValue).toLocaleLowerCase();
      lines = lines.filter((i) => lineText(rows[i]).toLocaleLowerCase().includes(needle));
    } else if (filter.id === 'matching') {
      const pattern = filterValue as RegExp;
      lines = lines.filter((i) => pattern.test(lineText(rows[i])));
    } else {
      lines = instantLastWordLines(project, lines, filterValue as number);
    }
  }
  if (!command.words) return { lines, words: null };
  const words = new Map<number, number[]>();
  const [wordValue] = command.words.values;
  for (const i of lines) {
    const groups = wordGroups(rows[i]);
    let picked: { from: number; to: number }[] = [];
    switch (command.words.id) {
      case 'first': picked = groups.slice(0, 1); break;
      case 'last': picked = groups.slice(-1); break;
      case 'nth': picked = groups[(wordValue as number) - 1] ? [groups[(wordValue as number) - 1]] : []; break;
      case 'every': picked = groups; break;
      case 'named': {
        const key = wordKey(String(wordValue));
        picked = groups.filter((group) => wordKey(rows[i].words.slice(group.from, group.to + 1).map((word) => word.text).join('')) === key);
        break;
      }
    }
    const units = picked.flatMap((group) => Array.from({ length: group.to - group.from + 1 }, (_, k) => group.from + k));
    if (units.length) words.set(i, units);
  }
  return { lines: Array.from(words.keys()), words };
}

export type CommandPreview =
  | { ok: true; lines: number[]; words: number; summary: string }
  | { ok: false; error: string };

const plural = (count: number, word: string) => `${count} ${word}${count === 1 ? '' : 's'}`;

/** What a command would reach, without changing anything: for the preview under the box. */
export function previewCommand(project: StudioProject, text: string, context: CommandContext = {}): CommandPreview {
  const parsed = parseCommand(text);
  if ('error' in parsed) return { ok: false, error: parsed.error };
  const target = resolve(project, parsed.command, context);
  if ('error' in target) return { ok: false, error: target.error };
  if (!target.lines.length) return { ok: false, error: parsed.command.words ? 'No words match.' : 'No lines match.' };
  const words = target.words ? Array.from(target.words.values()).reduce((sum, units) => sum + units.length, 0) : 0;
  return { ok: true, lines: target.lines, words, summary: target.words ? `${plural(target.lines.length, 'line')}, ${plural(words, 'word part')}` : plural(target.lines.length, 'line') };
}

/** Run a command: the new project and what happened, or what is wrong. One call is one undo step for the caller. */
export function runCommand(project: StudioProject, text: string, context: CommandContext = {}):
  { ok: true; project: StudioProject; message: string } | { ok: false; error: string } {
  const parsed = parseCommand(text);
  if ('error' in parsed) return { ok: false, error: parsed.error };
  const { command } = parsed;
  const target = resolve(project, command, context);
  if ('error' in target) return { ok: false, error: target.error };
  const { lines, words } = target;
  if (!lines.length) return { ok: false, error: words ? 'No words match.' : 'No lines match.' };
  const [a, b] = command.action.values;
  const ms = typeof a === 'number' ? a : 0;
  const done = (next: StudioProject, message: string) => ({ ok: true as const, project: next, message });
  const count = plural(lines.length, 'line');

  if (words) {
    const entries = Array.from(words.entries());
    const parts = plural(entries.reduce((sum, [, units]) => sum + units.length, 0), 'word part');
    switch (command.action.id) {
      case 'shift': return done(entries.reduce((p, [line, units]) => shiftWords(p, line, units, ms), project), `Moved ${parts} in ${count} by ${ms} ms.`);
      case 'start': return done(entries.reduce((p, [line, units]) => shiftWordEdges(p, line, units, ms, 'start'), project), `Moved the start of ${parts} by ${ms} ms.`);
      case 'end': return done(entries.reduce((p, [line, units]) => shiftWordEdges(p, line, units, ms, 'end'), project), `Moved the end of ${parts} by ${ms} ms.`);
      case 'previous': return done(entries.reduce((p, [line, units]) => units.reduce((q, unit) => snapWordEdge(q, line, unit, 'start'), p), project), `${parts} start where the word before ends.`);
      case 'next': return done(entries.reduce((p, [line, units]) => units.reduce((q, unit) => snapWordEdge(q, line, unit, 'end'), p), project), `${parts} end where the next word starts.`);
      case 'adlib': {
        const full = entries.filter(([line, units]) => units.length < project.lines[line].words.length && !project.lines[line].background);
        if (!full.length) return { ok: false, error: 'Those words are whole lines or ad-libs already: use “lines …: make ad-libs”.' };
        return done(extractAdLibWordsInLines(project, full.map(([line, units]) => ({ line, units }))), `Moved words to ad-libs in ${plural(full.length, 'line')}.`);
      }
      case 'join': {
        // Whole words again where a picked part is split; right to left, bottom up.
        const places = entries.flatMap(([line, units]) => wordGroups(project.lines[line])
          .filter((group) => group.to > group.from && units.some((unit) => unit >= group.from && unit <= group.to))
          .map((group) => ({ line, ...group })));
        return done(places.sort((x, y) => y.line - x.line || y.from - x.from).reduce((p, place) => joinWordGroup(p, place.line, place), project),
          `Joined ${plural(places.length, 'word')}.`);
      }
      default: return { ok: false, error: 'That action works on lines: leave out the word part.' };
    }
  }

  switch (command.action.id) {
    case 'shift': return done(shiftLines(project, lines, ms), `Moved ${count} by ${ms} ms.`);
    case 'start': return done(lines.reduce((p, line) => nudgeLineEdge(p, line, 'start', ms), project), `Moved the start of ${count} by ${ms} ms (words stay).`);
    case 'end': return done(lines.reduce((p, line) => nudgeLineEdge(p, line, 'end', ms), project), `Moved the end of ${count} by ${ms} ms (words stay).`);
    case 'adlib': return done(setAdLibs(project, lines, true), `${count} made ad-libs.`);
    case 'main': return done(setAdLibs(project, lines, false), `${count} made main lines.`);
    case 'duet': return done(setDuet(project, lines, true), `${count} marked as duet.`);
    case 'singer': return done(setDuet(project, lines, false), `${count} back to the main singer.`);
    case 'delete': return done(deleteLines(project, lines), `Deleted ${count}.`);
    case 'combine': case 'combineWith': {
      const out = combineLines(project, lines, { comma: command.action.id === 'combineWith' && String(a).trim() === ',' });
      return out.combined ? done(out.project, `Combined ${plural(out.combined, 'line')} into one.`) : { ok: false, error: out.reason };
    }
    case 'capitalize': { const out = capitalizeLineStarts(project, lines); return done(out.project, `Capitalised ${plural(out.changed, 'line')}.`); }
    case 'punctuation': { const out = removeTrailingPunctuation(project, lines); return done(out.project, `Removed end punctuation from ${plural(out.changed, 'line')}.`); }
    case 'replace': {
      const out = findReplace(project, String(a), String(b), { indices: lines });
      return out.replaced ? done(out.project, `Replaced ${plural(out.replaced, 'time')} in ${plural(out.lines, 'line')}.`) : { ok: false, error: `“${a}” was not found in those lines.` };
    }
    case 'split': { const out = splitSyllablesIn(project, lines, context.language ?? 'en'); return done(out.project, `Split ${plural(out.words, 'word')} into syllables.`); }
    case 'join': {
      const places: SplitWordPlace[] = lines.flatMap((line) => wordGroups(project.lines[line]).filter((group) => group.to > group.from).map((group) => ({ line, ...group })));
      return done(joinSplitWords(project, places).project, `Joined ${plural(places.length, 'word')}.`);
    }
    case 'fix': { const out = fixLastWords(project, lines, Number.MAX_SAFE_INTEGER); return done(out.project, `Gave the last word of ${plural(out.fixed, 'line')} a natural length.`); }
    case 'lengthenWord': { const out = extendLastWords(project, lines, ms); return done(out.project, `Lengthened the last word of ${plural(out.changed, 'line')}.`); }
    case 'lengthenLine': { const out = extendLineEnds(project, lines, ms); return done(out.project, `Lengthened ${plural(out.changed, 'line')}.`); }
    case 'gaps': { const out = closeGaps(project, lines); return done(out.project, `Closed the gap after ${plural(out.closed, 'line')}.`); }
    case 'spread': { const out = spreadWordsEvenly(project, lines); return done(out.project, `Spread the words of ${plural(out.spread, 'line')}.`); }
    case 'clear': return done(clearWordTiming(project, lines), `Cleared the word timing of ${count}.`);
    case 'breaks': { const out = addBreaks(project, Math.max(3000, ms)); return done(out.project, `Added ${plural(out.added, 'break')} (the whole song).`); }
    case 'flag': return done(lines.reduce((p, line) => setFlagged(p, line, true), project), `Marked ${count} to fix.`);
    case 'unflag': return done(lines.reduce((p, line) => setFlagged(p, line, false), project), `Cleared the fix mark on ${count}.`);
    default: return { ok: false, error: 'That action works on words: start with a word part, like “last word of”.' };
  }
}

/**
 * The lines a command reaches as soon as its lines part is typed, before the
 * action ("lines 3-7:" already shows lines 3 to 7). Null until then.
 */
export function previewTarget(project: StudioProject, text: string, context: CommandContext = {}): CommandPreview | null {
  const parsed = parseCommand(text);
  if (!('error' in parsed)) return previewCommand(project, text, context);
  const parser = new Parser(tokenize(text));
  parser.parse();
  if (!parser.target) return null;
  const target = resolve(project, parser.target, context);
  if ('error' in target) return { ok: false, error: target.error };
  if (!target.lines.length) return { ok: false, error: parser.target.words ? 'No words match.' : 'No lines match.' };
  const words = target.words ? Array.from(target.words.values()).reduce((sum, units) => sum + units.length, 0) : 0;
  return { ok: true, lines: target.lines, words, summary: target.words ? `${plural(target.lines.length, 'line')}, ${plural(words, 'word part')}` : plural(target.lines.length, 'line') };
}

// ---- Several commands, one per line ----

/** One line of the box with a command on it (blank lines and lines starting with # are skipped). */
export type ScriptLine = { text: string; start: number; end: number };

export function scriptLines(text: string): ScriptLine[] {
  const out: ScriptLine[] = [];
  let at = 0;
  for (const raw of text.split('\n')) {
    const trimmed = raw.trim();
    if (trimmed && !trimmed.startsWith('#')) out.push({ text: trimmed, start: at, end: at + raw.length });
    at += raw.length + 1;
  }
  return out;
}

/** How one line of the song changes in a step: its number before, its text before and after, and what else changed. */
export type LineChange = { n: number; before: string; after: string | null; changes: string[] };

const clockOf = (ms: number | null) => {
  if (ms == null) return 'none';
  const total = Math.max(0, ms) / 1000;
  const minutes = Math.floor(total / 60);
  return `${minutes}:${(total - minutes * 60).toFixed(2).padStart(5, '0')}`;
};
const signed = (ms: number) => `${ms > 0 ? '+' : ms < 0 ? '−' : '±'}${Math.abs(ms)} ms`;

/** What happened to these lines (indices in `before`) between two versions of the song, matched by row id. */
export function describeChanges(before: StudioProject, after: StudioProject, indices: number[]): LineChange[] {
  const byId = new Map(after.lines.map((row, i) => [row.id, { row, i }]));
  return indices.filter((i) => before.lines[i]).map((i) => {
    const old = before.lines[i];
    const found = byId.get(old.id);
    const text = old.instrumental ? '♪ Instrumental' : lineText(old);
    if (!found) return { n: i + 1, before: text, after: null, changes: ['removed (deleted, or joined into another line)'] };
    const row = found.row;
    const changes: string[] = [];
    const newText = row.instrumental ? '♪ Instrumental' : lineText(row);
    if (found.i !== i) changes.push(`now line ${found.i + 1}`);
    const oldStart = old.start ?? old.words.find((word) => word.start != null)?.start ?? null;
    const newStart = row.start ?? row.words.find((word) => word.start != null)?.start ?? null;
    if (oldStart !== newStart) changes.push(oldStart != null && newStart != null ? `start ${signed(newStart - oldStart)} (${clockOf(newStart)})` : `start ${clockOf(oldStart)} → ${clockOf(newStart)}`);
    if (old.end !== row.end) changes.push(old.end != null && row.end != null ? `end ${signed(row.end - old.end)}` : `end ${clockOf(old.end)} → ${clockOf(row.end)}`);
    if (old.background !== row.background) changes.push(row.background ? 'now an ad-lib' : 'now a main line');
    if (Boolean(old.oppositeAligned) !== Boolean(row.oppositeAligned)) changes.push(row.oppositeAligned ? 'now duet' : 'back to the main singer');
    if (Boolean(old.flagged) !== Boolean(row.flagged)) changes.push(row.flagged ? 'marked to fix' : 'fix mark cleared');
    if (old.words.length !== row.words.length && newText.replace(/\s/g, '') === text.replace(/\s/g, '')) changes.push(`${old.words.length} → ${row.words.length} word parts`);
    else if (newText === text && old.words !== row.words) {
      // Words that moved differently from the line as a whole (a shifted line's words are not news).
      const along = oldStart != null && newStart != null ? newStart - oldStart : 0;
      const retimed = row.words.filter((word, k) => {
        const was = old.words[k];
        if (!was) return false;
        const by = (a: number | null, b: number | null) => (a == null || b == null ? a !== b : b - a !== along);
        return by(was.start, word.start) || by(was.end, word.end);
      }).length;
      if (retimed) changes.push(`${plural(retimed, 'word part')} retimed`);
    }
    if (!changes.length && newText === text && old === row) changes.push('no change');
    return { n: i + 1, before: text, after: newText === text ? null : newText, changes };
  });
}

/** One step of a script: its preview against the song as the steps before it leave it, and how its lines change. */
export type ScriptStep = ScriptLine & {
  preview: CommandPreview;
  /** Set when the step runs: what it says it did, and each reached line's change. */
  message?: string;
  changes?: LineChange[];
  /** A step after one that cannot run: not previewed. */
  blocked?: boolean;
  /** A step not whole yet: the lines its lines part already reaches. */
  target?: CommandPreview;
};

/**
 * Every command in the box, each previewed on the song as the commands before
 * it leave it, so line numbers and lines match what will really happen. A
 * command that cannot run stops the preview there (the later ones are
 * `blocked`). `project` is the song after the last step that ran.
 */
export function previewScript(project: StudioProject, text: string, context: CommandContext = {}): { steps: ScriptStep[]; ok: boolean; project: StudioProject } {
  const steps: ScriptStep[] = [];
  let current = project;
  let ok = true;
  for (const line of scriptLines(text)) {
    if (!ok) { steps.push({ ...line, preview: { ok: false, error: 'Waits for the step before it.' }, blocked: true }); continue; }
    const preview = previewCommand(current, line.text, context);
    if (!preview.ok) {
      const target = previewTarget(current, line.text, context);
      // A wrong lines part ("lines 9" in a 4-line song) says so, rather than that the command is unfinished.
      steps.push({ ...line, preview: target && !target.ok ? target : preview, ...(target?.ok ? { target } : {}) });
      ok = false;
      continue;
    }
    const out = runCommand(current, line.text, context);
    if (!out.ok) { steps.push({ ...line, preview: { ok: false, error: out.error } }); ok = false; continue; }
    steps.push({ ...line, preview, message: out.message, changes: describeChanges(current, out.project, preview.lines) });
    current = out.project;
  }
  return { steps, ok: ok && steps.length > 0, project: current };
}

/** The edits for each command of a script, in order, for an undo history that keeps them as separate steps. */
export function scriptEdits(text: string, context: CommandContext = {}) {
  return scriptLines(text).map((line) => (p: StudioProject) => {
    const out = runCommand(p, line.text, context);
    return out.ok ? out.project : p;
  });
}

/** The line of the box the cursor is on, and the text on it up to the cursor. */
export function lineAtCursor(text: string, cursor = text.length) {
  const at = Math.max(0, Math.min(text.length, cursor));
  const start = text.lastIndexOf('\n', at - 1) + 1;
  const endAt = text.indexOf('\n', at);
  const end = endAt < 0 ? text.length : endAt;
  return { start, end, before: text.slice(start, at), line: text.slice(start, end) };
}

/** Suggestions for the line the cursor is on. */
export function completeAt(text: string, cursor = text.length) {
  return completeCommand(lineAtCursor(text, cursor).before);
}

/** Put a suggestion in at the cursor's line: the new text and where the cursor goes. */
export function applySuggestionAt(text: string, cursor: number, suggestion: Suggestion) {
  const { start, before } = lineAtCursor(text, cursor);
  const at = Math.max(0, Math.min(text.length, cursor));
  const filled = applySuggestion(before, suggestion);
  return { text: text.slice(0, start) + filled + text.slice(at), cursor: start + filled.length };
}

/** Example commands by group: in the help, tap one to put it in the box. */
export const COMMAND_EXAMPLE_GROUPS: { group: string; examples: string[] }[] = [
  { group: 'Timing', examples: [
    'lines 3-7: shift +0.25s',
    'lines *5*: shift +100ms',
    'ad-libs containing "oh": shift -100ms',
    'lines 20-30: move start +100ms',
    'first word of lines 10-12: commit to previous',
    'lines with last word under 350ms: fix last word',
    'last word of lines with last word under 350ms: move end +200ms',
    'main lines: close gaps',
  ] },
  { group: 'Lines and singers', examples: [
    'words "yeah" in all lines: make ad-lib',
    'lines matching /^\\(.*\\)$/: make ad-libs',
    'main lines containing "yeah": make duet',
    'lines 4-6: combine with ","',
    'lines 40-44: delete',
  ] },
  { group: 'Text', examples: [
    'all lines: capitalize first word',
    'all lines: remove end punctuation',
    'selected lines: replace "gonna" with "going to"',
  ] },
  { group: 'Syllables', examples: [
    'all lines: split syllables',
    'words "baby" in all lines: join syllables',
  ] },
  { group: 'Marks', examples: [
    'lines matching /\\?$/: flag',
    'marked lines: shift +100ms',
    'marked lines: unflag',
  ] },
  { group: 'Several steps', examples: [
    'lines 3-7: shift +0.25s\nlines 3-7: close gaps\nlines 3-7: unflag',
  ] },
];

/** Example commands (the first of each group), kept for older callers. */
export const COMMAND_EXAMPLES = COMMAND_EXAMPLE_GROUPS.flatMap((entry) => entry.examples).filter((entry) => !entry.includes('\n'));
