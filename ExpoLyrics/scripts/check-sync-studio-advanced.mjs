// Sync Studio's Advanced tools (lib/sync-studio/advanced.ts): quick edits
// across many lines, each a pure function of a project. Timing is kept
// wherever the words themselves are.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = async (file) => {
  const out = await build({ entryPoints: [path.join(root, file)], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
};
const S = await load('lib/sync-studio/engine.ts');
const A = await load('lib/sync-studio/advanced.ts');

const meta = { title: 'Night Drive', artist: 'Test Artist' };
/** A word-synced row: [text, start, end] per word, words joined by spaces. */
const timed = (spec, extra = {}) => ({
  id: `r${Math.random()}`, background: false, ...extra,
  words: spec.map(([text, start, end], i) => ({ text: i < spec.length - 1 ? `${text} ` : text, start, end })),
  start: spec[0][1], end: spec.at(-1)[2],
});
const project = (lines) => ({ version: 1, ...meta, lines, updatedAt: 0 });
const texts = (p) => p.lines.map((row) => A.rowAsText(row));
const times = (row) => row.words.map((w) => [w.text.trim(), w.start, w.end]);

const song = project([
  timed([['Hold', 1000, 1400], ['the', 1400, 1600], ['line', 1600, 2400]]),
  timed([['Never', 3000, 3400], ['let', 3400, 3600], ['go', 3600, 4400]]),
  { id: 'b', background: false, instrumental: true, words: [], start: 4400, end: null },
  timed([['I', 9000, 9200], ['still', 9200, 9600], ['wait', 9600, 10400]]),
]);

// Edit as text: unchanged rows keep everything; a changed row in place keeps its line timing (and word timing with the same word count).
{
  assert.equal(A.projectAsText(song), 'Hold the line\nNever let go\n♪\nI still wait');
  const edit = A.editLyricsText(song, 'Hold the line\nNever let me go\nNew line here\n♪\nI still wait');
  assert.deepEqual(texts(edit.project), ['Hold the line', 'Never let me go', 'New line here', '♪', 'I still wait']);
  assert.equal(edit.project.lines[0], song.lines[0], 'an unchanged row is untouched');
  assert.equal(edit.project.lines[1].start, 3000, 'a changed row keeps its line timing');
  assert.equal(edit.project.lines[1].flagged, true, 'with a new word count, it is marked to fix');
  assert.equal(edit.project.lines[2].start, null, 'a new row has no timing yet');
  assert.deepEqual({ kept: edit.kept, changed: edit.changed, added: edit.added, removed: edit.removed }, { kept: 3, changed: 1, added: 1, removed: 0 });
  const respelled = A.editLyricsText(song, 'Hold the line\nNever let goo\n♪\nI still wait');
  assert.deepEqual(times(respelled.project.lines[1]), [['Never', 3000, 3400], ['let', 3400, 3600], ['goo', 3600, 4400]], 'same word count: word timing kept');
  const removed = A.editLyricsText(song, 'Hold the line\n♪\nI still wait');
  assert.equal(removed.removed, 1);
  assert.equal(removed.project.lines[2], song.lines[3]);
  assert.equal(A.editLyricsText(song, 'Hold the line\n(oh oh)\nNever let go\n♪\nI still wait').project.lines[1].background, true, '"(…)" is an ad-lib');
}

// Shift: selected rows together, or the whole song; signed times parse.
{
  assert.equal(A.parseSignedTime('+1.5'), 1500);
  assert.equal(A.parseSignedTime('-0.25'), -250);
  assert.equal(A.parseSignedTime('−120ms'), -120);
  assert.equal(A.parseSignedTime('1:02.5'), 62500);
  assert.equal(A.parseSignedTime('soon'), null);
  const shifted = A.shiftLines(song, [0, 1], 500);
  assert.deepEqual(times(shifted.lines[1])[0], ['Never', 3500, 3900]);
  assert.equal(shifted.lines[3], song.lines[3], 'unselected rows stay');
  assert.equal(A.shiftLines(song, null, -500).lines[3].start, 8500, 'the whole song');
}

// Stretch between two points: proportional between them, shifted outside.
{
  const stretched = A.stretchTiming(song, 1000, 1000, 9000, 9800);
  assert.equal(stretched.lines[0].start, 1000, 'the first point stays');
  assert.equal(stretched.lines[3].start, 9800, 'the second point moves to its new time');
  assert.equal(stretched.lines[1].start, 3200, 'between them in proportion (3000 → 3200)');
  assert.equal(stretched.lines[3].words[2].end, 10400 + 800, 'after the second point everything moves as it does');
  assert.equal(A.stretchTiming(song, 9000, 9000, 1000, 2000), null, 'the points must be in order');
}

// Combine lines: word timing kept, later first words lowercased (not "I"), optional commas.
{
  const combined = A.combineLines(song, [0, 1], { comma: true });
  assert.equal(combined.combined, 2);
  assert.deepEqual(texts(combined.project).slice(0, 2), ['Hold the line, never let go', '♪']);
  assert.deepEqual(times(combined.project.lines[0]).map(([, s, e]) => [s, e]), [[1000, 1400], [1400, 1600], [1600, 2400], [3000, 3400], [3400, 3600], [3600, 4400]]);
  assert.equal(combined.project.lines[0].end, 4400);
  assert.equal(A.combineLines(song, [1, 3]).project.lines[1].words[3].text.trim(), 'I', '"I" keeps its capital');
  assert.equal(texts(A.combineLines(song, [0, 1]).project)[0], 'Hold the line never let go', 'no comma unless asked');
  assert.match(A.combineLines(song, [1, 2]).reason, /Breaks/);
  assert.match(A.combineLines(song, [0]).reason, /two/);
}

// Split a line at a word: two lines, timing kept, the new one capitalised.
{
  const split = A.splitLineAt(song, 1, 1);
  assert.deepEqual(texts(split).slice(1, 3), ['Never', 'Let go']);
  assert.equal(split.lines[1].end, 3400);
  assert.equal(split.lines[2].start, 3400);
  assert.equal(split.lines[2].end, 4400);
  assert.deepEqual(times(split.lines[2]), [['Let', 3400, 3600], ['go', 3600, 4400]]);
  assert.equal(texts(A.splitLineAt(song, 1, 1, { capitalize: false }))[2], 'let go');
  assert.equal(A.splitLineAt(song, 1, 0), song, 'not before the first word');
}

// Spread words evenly over a line-synced row, by length; word-synced rows are left alone.
{
  const lineOnly = project([{ id: 'x', background: false, words: S.splitWords('aa bbbb'), start: 1000, end: 2200 }, song.lines[1]]);
  const spread = A.spreadWordsEvenly(lineOnly, [0, 1]);
  assert.equal(spread.spread, 1);
  assert.equal(spread.skipped, 1);
  assert.deepEqual(times(spread.project.lines[0]), [['aa', 1000, 1400], ['bbbb', 1400, 2200]]);
}

// Close gaps (not before a break), and add breaks for long gaps.
{
  const closed = A.closeGaps(song, [0, 1]);
  assert.equal(closed.closed, 1);
  assert.equal(closed.project.lines[0].end, 3000, 'ends when the next line starts');
  assert.equal(closed.project.lines[1].end, 4400, 'not before a break');
  const noBreak = project([song.lines[0], song.lines[1], song.lines[3]]);
  const breaks = A.addBreaks(noBreak, 4000);
  assert.equal(breaks.added, 1);
  assert.equal(breaks.project.lines[2].instrumental, true);
  assert.equal(breaks.project.lines[2].start, 4400);
  assert.equal(A.addBreaks(song, 4000).added, 0, 'a break already there');
  assert.equal(A.addBreaks(noBreak, 6000).added, 0, 'shorter than the chosen gap');
}

// Bulk: delete, clear word timing, ad-libs.
{
  assert.deepEqual(texts(A.deleteLines(song, [0, 2])), ['Never let go', 'I still wait']);
  const cleared = A.clearWordTiming(song, [1]);
  assert.ok(cleared.lines[1].words.every((w) => w.start == null));
  assert.equal(A.setAdLibs(song, [1], true).lines[1].background, true);
}

// Find and replace: in words (timing kept), whole words only by default, and across words.
{
  const lyric = project([timed([['Gonna', 0, 300], ['go,', 300, 600], ['gone', 600, 900]])]);
  const one = A.findReplace(lyric, 'go', 'went');
  assert.equal(one.replaced, 1, 'whole word: "Gonna" and "gone" stay');
  assert.deepEqual(times(one.project.lines[0]), [['Gonna', 0, 300], ['went,', 300, 600], ['gone', 600, 900]]);
  assert.equal(A.findReplace(lyric, 'go', 'x', { wholeWord: false }).replaced, 3);
  assert.equal(A.findReplace(lyric, 'GONNA', 'going to', { matchCase: true }).replaced, 0);
  const spaced = A.findReplace(lyric, 'gonna go', 'went', {});
  assert.equal(spaced.retimed, 1, 'fewer words: the line keeps its timing and is marked to fix');
  assert.equal(spaced.project.lines[0].flagged, true);
  assert.equal(A.findReplace(lyric, 'go', 'went', { indices: [] }).replaced, 0, 'only the chosen rows');
}

// Tidy: capitals and trailing commas / full stops, timing kept; an ellipsis stays.
{
  const lyric = project([timed([['hold', 0, 1], ['on.', 1, 2]]), timed([['and', 2, 3], ['then...', 3, 4]])]);
  const caps = A.capitalizeLineStarts(lyric);
  assert.deepEqual(texts(caps.project), ['Hold on.', 'And then...']);
  const tidy = A.removeTrailingPunctuation(lyric);
  assert.equal(tidy.changed, 1);
  assert.deepEqual(texts(tidy.project), ['hold on', 'and then...']);
  assert.equal(tidy.project.lines[0].words[1].end, 2);
}

// Check the song: overlaps, order, short and unsynced.
{
  const messy = project([
    timed([['One', 1000, 1500], ['two', 1500, 1520]]),
    timed([['Three', 1400, 1800], ['four', 1300, 2000]]),
    { id: 'u', background: false, words: S.splitWords('not yet'), start: null, end: null },
  ]);
  const kinds = A.checkSong(messy).map((issue) => `${issue.index}:${issue.kind}`);
  assert.deepEqual(kinds, ['0:short', '1:overlap', '1:order', '2:unsynced']);
  assert.deepEqual(A.checkSong(song), []);
}

// Fix last words: lrc.red's instant last word (or syllables) gets a natural length from the line's own pace.
{
  // 100 ms per letter on this line; "line" (4 letters) lit instantly at 1600.
  const lrc = project([
    timed([['Hold', 1000, 1400], ['the', 1400, 1700], ['line', 1600, 1600]]),
    timed([['Never', 3000, 3500], ['gone', 3600, 3610]]),
    timed([['Next', 3900, 4300]]),
  ]);
  assert.deepEqual(A.instantLastWordLines(lrc), [0, 1]);
  const out = A.fixLastWords(lrc);
  assert.equal(out.fixed, 2);
  assert.deepEqual(times(out.project.lines[0]).at(-1), ['line', 1600, 2000], 'four letters at the line\'s pace');
  assert.equal(out.project.lines[0].end, 2000);
  assert.deepEqual(times(out.project.lines[1]).at(-1), ['gone', 3600, 3850], 'ends before the next line starts');
  assert.deepEqual(times(out.project.lines[0]).slice(0, 2), times(lrc.lines[0]).slice(0, 2), 'the other words stay');
  // Syllables lit at the same moment are laid out one after another.
  const split = project([{ ...timed([['Hold', 1000, 1400], ['for', 1400, 1700], ['ev', 1800, 1800], ['er', 1800, 1800]]) }]);
  split.lines[0].words[2] = { ...split.lines[0].words[2], text: 'ev', joinNext: true };
  const laid = A.fixLastWords(split).project.lines[0];
  assert.deepEqual(times(laid).slice(2), [['ev', 1800, 2000], ['er', 2000, 2200]]);
  // Only the lines asked for, and nothing when no last word is instant.
  assert.equal(A.fixLastWords(lrc, [1]).project.lines[0], lrc.lines[0]);
  assert.equal(A.fixLastWords(song).fixed, 0);
  // lrc.red's last word ends at the line's end tag, often 0.15 to 0.3 s after it starts: found with the default 0.35 s.
  const tagged = project([
    timed([['Hold', 1000, 1400], ['in', 1400, 1550], ['line', 1600, 1850]]),
    timed([['Never', 3000, 3500], ['gone', 3600, 4300]]),
    timed([['Next', 5000, 5400]]),
  ]);
  assert.deepEqual(A.instantLastWordLines(tagged), [0]);
  assert.deepEqual(A.instantLastWordLines(tagged, null, 200), [], 'a smaller threshold finds fewer');
  assert.deepEqual(A.instantLastWordLines(tagged, null, 800), [0, 1, 2], 'a bigger one more');
  assert.deepEqual(A.instantLastUnits(tagged, 0), { from: 2, to: 2 }, 'only the last word, not the short "in" before it');
  assert.equal(A.instantLastUnits(tagged, 1), null);
  assert.deepEqual(times(A.fixLastWords(tagged).project.lines[0]).at(-1), ['line', 1600, 1950], 'four letters at the line\'s pace (87.5 ms a letter)');
  // A longer threshold never shortens a word it fixes.
  assert.deepEqual(times(A.fixLastWords(tagged, [1], 800).project.lines[1]).at(-1), ['gone', 3600, 4300]);
  // Add to every found last word's end, up to just before the next line.
  const longer = A.extendLastWords(tagged, [0, 1], 300);
  assert.equal(longer.changed, 2);
  assert.deepEqual(times(longer.project.lines[0]).at(-1), ['line', 1600, 2150]);
  assert.equal(longer.project.lines[0].end, 2150, 'the line ends with it');
  assert.deepEqual(times(A.extendLastWords(tagged, [1], 2000).project.lines[1]).at(-1), ['gone', 3600, 4950], 'not into the next line');
  // Add to the lines' ends only (the words stay), up to the next line's start.
  const held = A.extendLineEnds(tagged, [0, 1], 500);
  assert.deepEqual([held.project.lines[0].end, held.project.lines[1].end], [2350, 4800]);
  assert.deepEqual(times(held.project.lines[0]), times(tagged.lines[0]));
  assert.equal(A.extendLineEnds(tagged, [1], 5000).project.lines[1].end, 5000, 'up to where the next line starts');
  // Out of room before the next line: let it overlap, or start the next line later.
  assert.equal(A.lastWordRoom(tagged, 1), 4950 - 4300);
  assert.equal(A.lastWordRoom(tagged, 2), Infinity, 'nothing after the last line');
  assert.deepEqual(times(A.extendLastWords(tagged, [1], 2000, { overlap: true }).project.lines[1]).at(-1), ['gone', 3600, 6300]);
  const pushed = A.pushNextLine(tagged, 1, 300);
  assert.deepEqual(times(pushed.lines[2])[0], ['Next', 5300, 5400], 'its first word starts later, its end stays');
  assert.equal(pushed.lines[2].start, 5300);
  assert.equal(A.lastWordRoom(pushed, 1), 5250 - 4300);
  // The line's own start and end: never past its words, never into the next line.
  const early = A.nudgeLineEdge(tagged, 0, 'start', -100);
  assert.equal(early.lines[0].start, 900);
  assert.equal(A.nudgeLineEdge(early, 0, 'start', -100).lines[0].start, 800, 'again from where it is now');
  assert.deepEqual(times(early.lines[0]), times(tagged.lines[0]), 'the words stay');
  assert.equal(A.nudgeLineEdge(tagged, 0, 'start', 300).lines[0].start, 1000, 'not after its first word');
  assert.equal(A.nudgeLineEdge(tagged, 0, 'end', 100).lines[0].end, 1950);
  assert.equal(A.nudgeLineEdge(tagged, 0, 'end', -500).lines[0].end, 1850, 'not before its last word ends');
  assert.equal(A.nudgeLineEdge(tagged, 1, 'end', 5000).lines[1].end, 5000, 'not into the next line');
  // lrc.red songs get a break where a line ends: lengthening the line or its last word moves the break along.
  const withBreak = project([
    timed([['Hold', 1000, 1400], ['line', 1600, 1850]]),
    { id: 'b', background: false, instrumental: true, words: [], start: 1850, end: null },
    timed([['Next', 9000, 9400]]),
  ]);
  const lineLonger = A.nudgeLineEdge(withBreak, 0, 'end', 100);
  assert.deepEqual([lineLonger.lines[0].end, lineLonger.lines[1].start], [1950, 1950]);
  const wordLonger = A.extendLastWords(withBreak, [0], 300);
  assert.deepEqual([times(wordLonger.project.lines[0]).at(-1)[2], wordLonger.project.lines[1].start], [2150, 2150]);
  assert.equal(A.lastWordRoom(withBreak, 0), 9000 - 50 - 1850, 'room up to the next lyric line, past the break');
}

// Remove syllables from words: every split word, the lines it is split in, and joining only the picked places.
{
  const split = (spec, extra) => {
    const row = timed(spec, extra);
    row.words = row.words.map((word, i) => spec[i][3] ? { ...word, text: word.text.trimEnd(), joinNext: true } : word);
    return row;
  };
  const p = project([
    split([['fol', 1000, 1200, true], ['low', 1200, 1500], ['me', 1500, 1800]]),
    split([['Fol', 3000, 3200, true], ['low,', 3200, 3500]]),
    split([['hon', 5000, 5200, true], ['est', 5200, 5400], ['fol', 5400, 5600, true], ['low', 5600, 5900]]),
  ]);
  const words = A.splitWordsInSong(p);
  assert.deepEqual(words.map((w) => [w.shown, w.places.length]), [['fol·low', 3], ['hon·est', 1]], 'most places first, case and punctuation ignored');
  assert.deepEqual(words[0].places, [{ line: 0, from: 0, to: 1 }, { line: 1, from: 0, to: 1 }, { line: 2, from: 2, to: 3 }]);
  // Join in lines 0 and 2 only: line 1 keeps its split, and "hon·est" in line 2 stays split.
  const out = A.joinSplitWords(p, [words[0].places[0], words[0].places[2]]);
  assert.equal(out.joined, 2);
  assert.deepEqual(times(out.project.lines[0]), [['follow', 1000, 1500], ['me', 1500, 1800]]);
  assert.deepEqual(times(out.project.lines[1]), [['Fol', 3000, 3200], ['low,', 3200, 3500]]);
  assert.deepEqual(times(out.project.lines[2]), [['hon', 5000, 5200], ['est', 5200, 5400], ['follow', 5400, 5900]]);
}

// Edit a split word's syllables in the picked places, timing kept letter by letter.
{
  const split = (spec, extra) => {
    const row = timed(spec, extra);
    row.words = row.words.map((word, i) => spec[i][3] ? { ...word, text: word.text.trimEnd(), joinNext: true } : word);
    return row;
  };
  const p = project([
    split([['to', 1000, 1200, true], ['ge', 1200, 1400, true], ['ther', 1400, 1800], ['now', 1800, 2000]]),
    split([['To', 3000, 3200, true], ['ge', 3200, 3400, true], ['ther,', 3400, 3800]]),
  ]);
  const word = A.splitWordsInSong(p)[0];
  assert.equal(word.shown, 'to·ge·ther');
  assert.deepEqual(A.splitPositions(p.lines[0], word.places[0]), [2, 4]);
  // to·geth·er, in both lines.
  const out = A.resplitSplitWords(p, word.places, [2, 6]);
  assert.equal(out.changed, 2);
  assert.deepEqual(times(out.project.lines[0]).slice(0, 3), [['to', 1000, 1200], ['geth', 1200, 1600], ['er', 1600, 1800]]);
  assert.deepEqual(times(out.project.lines[1]), [['To', 3000, 3200], ['geth', 3200, 3560], ['er,', 3560, 3800]], 'punctuation stays with its letter');
  assert.equal(S.lineText(out.project.lines[0]), 'together now', 'the text stays');
  assert.equal(out.project.lines[0].words[3].text, 'now');
  // Only the picked place.
  const one = A.resplitSplitWords(p, [word.places[1]], [3]);
  assert.deepEqual(times(one.project.lines[1]).map((w) => w[0]), ['Tog', 'ether,']);
  assert.deepEqual(times(one.project.lines[0]).map((w) => w[0]), ['to', 'ge', 'ther', 'now']);
  // A position past the word's letters leaves it.
  assert.equal(A.resplitSplitWords(p, [word.places[0]], [20]).changed, 0);
}

// Lowercase every word but the first (Lyrics Written Like This); I, I'm and words in capitals stay.
{
  const p = project([
    timed([['Never', 0, 1], ['Gonna', 1, 2], ['Give', 2, 3], ['You', 3, 4], ['Up', 4, 5]]),
    timed([['I', 0, 1], ['Said', 1, 2], ["I'm", 2, 3], ['OK', 3, 4], ['iPhone', 4, 5]]),
  ]);
  const out = A.lowercaseInnerWords(p);
  assert.equal(out.changed, 2);
  assert.deepEqual(out.project.lines.map((row) => S.lineText(row)), ['Never gonna give you up', "I said I'm OK iPhone"]);
  assert.equal(A.lowercaseInnerWords(out.project).changed, 0);
  assert.equal(A.lowercaseInnerWords(p, [1]).project.lines[0], p.lines[0], 'only the lines asked for');
}

console.log('Sync Studio advanced checks passed: edit as text, shift, stretch, combine, split, spread, close gaps, breaks, bulk edits, find and replace, tidy, song check, lrc.red last words, removing syllables by word, editing a split, lowercasing inner words.');
