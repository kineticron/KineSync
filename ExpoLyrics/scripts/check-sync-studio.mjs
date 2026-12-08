// Sync Studio engine: line marks, tap and swipe word timing, ad-libs, and the
// lyrics/TTML it produces for the vault and for Spicy Lyrics uploads.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
// The screen's layout, its session hook (use-studio-session.ts) and the shared
// session controller (lib/sync-studio/session.ts), read together.
const screenSourceFor = () => ['components/sync-studio/sync-studio-screen.tsx', 'components/sync-studio/use-studio-session.ts', 'lib/sync-studio/session.ts']
  .map((file) => require('node:fs').readFileSync(path.join(root, file), 'utf8')).join('\n');
const bundled = await build({ entryPoints: [path.join(root, 'lib/sync-studio/engine.ts')], bundle: true, format: 'esm',
  platform: 'node', write: false, logLevel: 'silent' });
const S = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
const swipeBundle = await build({ entryPoints: [path.join(root, 'lib/sync-studio/swipe.ts')], bundle: true, format: 'esm',
  platform: 'node', write: false, logLevel: 'silent' });
const SW = await import(`data:text/javascript;base64,${Buffer.from(swipeBundle.outputFiles[0].text).toString('base64')}`);
const syllableBundle = await build({ entryPoints: [path.join(root, 'lib/sync-studio/syllables.ts')], bundle: true, format: 'esm',
  platform: 'node', write: false, logLevel: 'silent' });
const SY = await import(`data:text/javascript;base64,${Buffer.from(syllableBundle.outputFiles[0].text).toString('base64')}`);
const { lyricsToTtml } = require('../lib/lyrics-ttml-export.js');
const { parseTtmlToLyrics, extractTtmlMetadata } = require('../lib/lyrics-ttml-import.js');

const meta = { title: 'Night Drive', artist: 'Test Artist', spotifyTrackId: '4uLU6hMCjMI75M1A2tKUQC', durationMs: 60_000 };
const words = (line) => line.words.map((w) => [w.text.trim(), w.start, w.end]);

// Pasted lyrics: words keep their spaces, "(...)" lines become ad-libs, CJK splits per character.
let p = S.projectFromPlainText('Hold me close\n(hold me)\n\nWe are dancing', meta);
assert.deepEqual(p.lines.map((l) => [S.lineText(l), l.background]), [['Hold me close', false], ['hold me', true], ['We are dancing', false]]);
assert.deepEqual(S.splitWords('Hold me').map((w) => w.text), ['Hold ', 'me']);
assert.deepEqual(S.splitWords('夜空').map((w) => w.text), ['夜', '空']);
assert.deepEqual(S.splitWords('तुम ही हो').map((w) => w.text), ['तुम ', 'ही ', 'हो']);

// Lines stage: a tap starts the line and ends the lead line before it.
p = S.markLineStart(p, 0, 1000);
p = S.markLineStart(p, 2, 5000);
assert.equal(p.lines[0].end, 5000, 'the next line start ends the previous lead line');
assert.equal(p.lines[1].start, null, 'ad-libs are skipped by the lines stage');
p = S.markLineEnd(p, 2, 9000);
assert.equal(S.nextIndexToSync(p, 0, 'lines'), -1, 'all lead lines have a start');

// Tap mode: each tap starts the next word and ends the one before. The last word
// stays open (being sung) until a tap ends it, which finishes the line.
let r = S.tapWord(p, 0, 1100);
r = S.tapWord(r.project, 0, 1600);
assert.deepEqual(words(r.project.lines[0]).slice(0, 2), [['Hold', 1100, 1600], ['me', 1600, null]], 'a tap ends the previous word');
assert.equal(r.project.lines[0].start, 1100, 'the first word sets the line start');
assert.equal(r.finished, false);
r = S.tapWord(r.project, 0, 2000);
assert.equal(r.finished, false, 'starting the last word does not finish the line');
assert.equal(S.openUnit(r.project.lines[0]), 2, 'the last word is being sung (blue)');
r = S.tapWord(r.project, 0, 3200);
assert.equal(r.finished, true, 'the next tap ends it and the line');
assert.deepEqual(words(r.project.lines[0]), [['Hold', 1100, 1600], ['me', 1600, 2000], ['close', 2000, 3200]]);
assert.equal(S.isLineWordSynced(r.project.lines[0]), true);
p = r.project;

// End (H) on the last word ends the line too; endLastWord re-ends it later.
let open = S.projectFromPlainText('one two\nthree', meta);
open = S.tapWord(S.tapWord(open, 0, 1000).project, 0, 1500).project;
assert.deepEqual(S.tapEnd(open, 0, 2100).finished, true);
open = S.endLastWord(S.tapEnd(open, 0, 2100).project, 0, 2300);
assert.deepEqual(words(open.lines[0]), [['one', 1000, 1500], ['two', 1500, 2300]], 'End with nothing started on the next line re-ends this one');

// Resync one picked word: Start moves its start (and the word before ends there), Commit ends it and joins the next word.
let resync = S.projectFromPlainText('a bc de', meta);
for (const t of [1000, 1500, 2000]) resync = S.tapWord(resync, 0, t).project;
resync = S.tapWord(resync, 0, 2600).project;
resync = S.restartUnit(resync, 0, 1, 1700);
assert.deepEqual(words(resync.lines[0]), [['a', 1000, 1700], ['bc', 1700, null], ['de', 2000, 2600]], 'picked word restarts; the word before ends there');
resync = S.endUnit(resync, 0, 1, 2150, true);
assert.deepEqual(words(resync.lines[0]), [['a', 1000, 1700], ['bc', 1700, 2150], ['de', 2150, 2600]], 'Commit joins the next word to it');
resync = S.restartUnit(resync, 0, 2, 2200);
resync = S.endUnit(resync, 0, 2, 2500, false);
assert.deepEqual(words(resync.lines[0]).at(-1), ['de', 2200, 2500]);
assert.equal(resync.lines[0].end, 2500, 'the last word sets the line end');
assert.equal(S.restartUnit(resync, 0, 0, 900).lines[0].start, 900, 'the first word sets the line start');

// Double taps never collapse a word to zero length.
let quick = S.tapWord(S.tapWord(S.projectFromPlainText('a b', meta), 0, 500).project, 0, 500).project;
assert.ok(quick.lines[0].words[1].start - quick.lines[0].words[0].start >= S.MIN_WORD_MS);

// Slide mode (like Musixmatch): a unit starts when its first letter lights and ends when its last
// letter lights. Between words the bar has half a letter that lights nothing: resting there 150 ms
// or more leaves a gap (End then Start), less joins the words (Commit). Sliding back undoes it.
// "We " (2 letters) gap "are " (3) gap "dancing" (7): "are" from 2.5, "dancing" from 6, 13 in all.
p = S.clearLineWords(p, 2);
p = S.slideLine(p, 2, 0, 0.5, 5100, 5100);
assert.deepEqual(words(p.lines[2])[0], ['We', 5100, null], 'the first letter lit starts the first word');
assert.equal(p.lines[2].start, 5100, 'and the line');
p = S.slideLine(p, 2, 0.5, 2, 5100, 5400);
assert.deepEqual(words(p.lines[2]).slice(0, 2), [['We', 5100, 5400], ['are', null, null]], 'its last letter ends it');
p = S.slideLine(p, 2, 2, 2.3, 5400, 5700);
assert.equal(p.lines[2].words[1].start, null, 'resting between the words starts nothing');
p = S.slideLine(p, 2, 2.3, 2.8, 5700, 5900);
assert.deepEqual(words(p.lines[2])[1], ['are', 5870, null], 'moving on after a long rest leaves a gap (as End then Start)');
p = S.slideLine(p, 2, 2.8, 13, 5900, 6100);
assert.deepEqual(words(p.lines[2]), [['We', 5100, 5400], ['are', 5870, 6063], ['dancing', 6063, 6123]],
  'sliding straight through joins the words (as Commit), and a unit lasts at least 60 ms');
assert.equal(p.lines[2].end, 6123, 'the last letter ends the line');
let joinedSlide = S.clearLineWords(S.projectFromPlainText('We are', meta), 0);
joinedSlide = S.slideLine(joinedSlide, 0, 0, 0.5, 1000, 1000);
joinedSlide = S.slideLine(joinedSlide, 0, 0.5, 2.2, 1000, 1300);
joinedSlide = S.slideLine(joinedSlide, 0, 2.2, 2.6, 1300, 1420);
assert.equal(joinedSlide.lines[0].words[1].start, joinedSlide.lines[0].words[0].end, 'a pause under 150 ms joins the words');
assert.equal(S.SLIDE_JOIN_MS, 150);
let syllableSlide = S.clearLineWords(S.projectFromPlainText('x', meta), 0);
syllableSlide.lines[0] = { ...syllableSlide.lines[0], words: [{ text: 'beau', start: null, end: null, joinNext: true }, { text: 'ti', start: null, end: null, joinNext: true }, { text: 'ful', start: null, end: null }] };
syllableSlide = S.slideLine(syllableSlide, 0, 0, 0.5, 1000, 1000);
syllableSlide = S.slideLine(syllableSlide, 0, 0.5, 4, 1000, 1300);
syllableSlide = S.slideLine(syllableSlide, 0, 4, 4.2, 1300, 1800);
assert.deepEqual(words(syllableSlide.lines[0]).slice(0, 2), [['beau', 1000, 1300], ['ti', 1300, null]], 'syllables of one word always join, even after a long rest');
let back = S.slideLine(p, 2, 13, 7, 6200, 6250);
assert.deepEqual(words(back.lines[2])[2], ['dancing', 6063, null], 'sliding back off its last letter opens the word again');
assert.equal(back.lines[2].end, null);
back = S.slideLine(back, 2, 7, 5, 6250, 6300);
assert.deepEqual(words(back.lines[2]).slice(1), [['are', 5870, null], ['dancing', null, null]], 'off its first letter, it loses its timing');
back = S.slideLine(back, 2, 5, 13, 6300, 6500);
assert.ok(words(back.lines[2]).slice(1).every((w) => w[1] != null && w[2] != null), 'sliding forward again redoes it');
assert.equal(S.slideLine(back, 2, 13, 0, 6500, 6600).lines[2].words.every((w) => w.start == null), true, 'back into the free zone clears the line');
assert.equal(S.slideLine(p, 2, 3, 3, 1, 2), p, 'no move, no change');

// Ad-lib rows are word-synced the same way and may overlap the lead line.
r = S.tapWord(p, 1, 2400); r = S.tapWord(r.project, 1, 2700); r = S.tapWord(r.project, 1, 3400);
assert.equal(r.finished, true);
p = r.project;

// Output for the vault/preview: ad-libs become the lead line's background vocals.
const lyrics = S.lyricsFromProject(p);
assert.equal(lyrics.length, 2);
assert.deepEqual(lyrics[0].syllables.map((s) => [s.text, s.startTime, s.endTime]), [['Hold ', 1100, 1600], ['me ', 1600, 2000], ['close', 2000, 3200]]);
assert.deepEqual(lyrics[0].backgroundSyllables.map((s) => [s.text, s.startTime, s.endTime]), [['hold ', 2400, 2700], ['me', 2700, 3400]]);
assert.equal(lyrics[1].lineStartTime, 5100);

// TTML for Spicy Lyrics: word spans, x-bg span, title/artist and the Spotify track ID.
const ttml = lyricsToTtml({ lyrics, title: meta.title, artist: meta.artist, spotifyTrackId: meta.spotifyTrackId, preserveOriginal: false });
assert.match(ttml, /itunes:timing="Word"/);
assert.match(ttml, /<span ttm:role="x-bg"/);
assert.match(ttml, /<amll:meta key="spotifyId" value="4uLU6hMCjMI75M1A2tKUQC"\/>/);
const reparsed = parseTtmlToLyrics(ttml);
assert.deepEqual(reparsed.lyrics.map((l) => l.syllables.map((s) => s.text).join('')), ['Hold me close', 'We are dancing']);
assert.deepEqual(reparsed.lyrics[0].backgroundSyllables.map((s) => [s.text.trim(), s.startTime, s.endTime]), [['hold', 2400, 2700], ['me', 2700, 3400]]);
assert.deepEqual(extractTtmlMetadata(ttml), { title: meta.title, artist: meta.artist, spotifyTrackId: meta.spotifyTrackId });

// Starting from KineSync's line-synced lyrics keeps their line timing.
const fromSource = S.projectFromLyrics([
  { lineStartTime: 1000, lineEndTime: 4000, syllables: [{ text: 'Hello there friend', startTime: 1000, endTime: 4000 }],
    backgroundSyllables: [{ text: '(Hey)', startTime: 2000, endTime: 2500 }] },
  { lineStartTime: 4000, lineEndTime: 7000, syllables: [{ text: 'Word ', startTime: 4000, endTime: 5000 }, { text: 'timed', startTime: 5000, endTime: 7000 }] },
], meta);
assert.deepEqual(fromSource.lines.map((l) => [S.lineText(l), l.background, l.start, l.end]),
  [['Hello there friend', false, 1000, 4000], ['Hey', true, 2000, 2500], ['Word timed', false, 4000, 7000]]);
assert.equal(fromSource.lines[0].words[0].start, null, 'line-synced lines still need word timing');
assert.deepEqual(words(fromSource.lines[2]), [['Word', 4000, 5000], ['timed', 5000, 7000]], 'word timing is kept for fixing');
assert.equal(S.nextIndexToSync(fromSource, -1, 'words'), 0);
assert.equal(S.leadInPosition(fromSource, 2, 1500), 2500);

// Untimed words in a timed line are spread evenly for the preview and export.
const partial = S.lyricsFromProject(S.tapWord(fromSource, 0, 1000).project)[0];
assert.deepEqual(partial.syllables.map((s) => s.startTime), [1000, 2000, 3000]);

// Nudging and editing.
const shifted = S.shiftAll(p, -200);
assert.equal(shifted.lines[0].words[0].start, 900);
assert.equal(S.shiftAll(p, -5000).lines[0].start, 0, 'never before 0');
const edited = S.setLineText(p, 0, 'Hold me closer');
assert.equal(edited.lines[0].words.every((w) => w.start == null), true, 'editing the text resets that line\'s word timing');
assert.equal(S.insertLineAfter(p, 0, '(ooh)').lines[1].background, true);
assert.equal(S.deleteLine(p, 1).lines.length, 2);
assert.equal(S.lineAtTime(p, 5200), 2);

// Slide bar: the whole bar spans the whole line.
const plan = SW.scrubPlan(['Dreams ', 'are ', "nothin' ", 'more']);
assert.deepEqual(plan.counts, [6, 3, 7, 4]);
assert.deepEqual(plan.starts, [0, 6.5, 10, 17.5], 'half a letter of room between words');
assert.equal(plan.total, 21.5);
assert.equal(SW.scrubPlan(['beau', 'ti', 'ful'], [true, true]).total, 9, 'none between syllables of one word');
assert.equal(SW.reachedWord(plan, 0), -1, 'nothing before the bar moves');
assert.equal(SW.reachedWord(plan, 0.5), 0, 'the first word starts as soon as the highlighter moves');
assert.equal(SW.reachedWord(plan, SW.highlightedCharacters(plan, 0.5)), 2, 'half the bar is half the line, whatever its length');
assert.equal(SW.lineComplete(plan, 21), false);
assert.equal(SW.lineComplete(plan, SW.highlightedCharacters(plan, 1)), true, 'the right end of the bar syncs the last word');
const long = SW.scrubPlan(Array.from({ length: 14 }, (_, i) => `word${i} `));
assert.equal(SW.reachedWord(long, SW.highlightedCharacters(long, 1)), 13, 'a long line also fits one full slide');
assert.equal(SW.barPosition(30, 30, 330), 0);
assert.equal(SW.barPosition(330, 30, 330), 1, 'from where the finger lands to the right edge is the whole bar');
assert.equal(SW.barPosition(10, 30, 330), 0, 'never below 0');
assert.equal(SW.lineProgress(SW.barPosition(30 + SW.FREE_ZONE_PX - 1, 30, 330), 30, 330), 0, 'the free zone at the start lights nothing');
assert.ok(SW.lineProgress(SW.barPosition(30 + SW.FREE_ZONE_PX + 20, 30, 330), 30, 330) > 0, 'past it, the line starts lighting');
assert.equal(SW.lineProgress(1, 30, 330), 1, 'the right end still lights the whole line');
assert.deepEqual(SW.characters('क्षमा'), ['क्ष', 'मा'], 'Hindi conjuncts and vowel signs stay whole');
assert.deepEqual(SW.characters('नमस्ते'), ['न', 'म', 'स्ते']);
assert.deepEqual(SW.characters("I'm"), ['I', "'", 'm']);

// Word spacing: Spicy-style syllables flag word boundaries instead of carrying spaces.
const flaggedLine = S.projectFromLyrics([{ lineStartTime: 0, lineEndTime: 3000, syllables: [
  { text: 'Dre', startTime: 0, endTime: 300, isPartOfWord: true }, { text: 'ams', startTime: 300, endTime: 800, isPartOfWord: false },
  { text: 'are', startTime: 800, endTime: 1200, isPartOfWord: false }, { text: 'gold', startTime: 1200, endTime: 3000, isPartOfWord: false }] }], meta);
assert.equal(S.lineText(flaggedLine.lines[0]), 'Dreams are gold', 'flagged word boundaries become spaces');
const flaggedOut = S.lyricsFromProject(flaggedLine)[0].syllables;
assert.deepEqual(flaggedOut.map((x) => [x.text, x.isPartOfWord]), [['Dre', true], ['ams ', false], ['are ', false], ['gold', false]]);
const flaggedTtml = parseTtmlToLyrics(lyricsToTtml({ lyrics: S.lyricsFromProject(flaggedLine), title: 't', artist: 'a', preserveOriginal: false }));
assert.equal(flaggedTtml.lyrics[0].syllables.map((x) => x.text).join(''), 'Dreams are gold', 'export keeps "Dre"+"ams" together and words apart');
assert.equal(S.lineText(S.projectFromLyrics([{ lineStartTime: 0, lineEndTime: 900, syllables: [
  { text: 'Hey ', startTime: 0, endTime: 400 }, { text: 'you', startTime: 400, endTime: 900 }] }], meta).lines[0]), 'Hey you', 'spaces already in the text are kept');
const cjkOut = S.lyricsFromProject(S.tapWord(S.projectFromPlainText('夜空', meta), 0, 100).project)[0].syllables;
assert.deepEqual(cjkOut.map((x) => x.isPartOfWord), [true, false], 'CJK characters export without spaces between them');

// Instrumental breaks: pasted markers, gaps and "♪" lines in existing lyrics, and their "…" gap on export.
const pastedBreak = S.projectFromPlainText('First line\n#INSTRUMENTAL\nSecond line\n[Instrumental]\n♪\n(instrumental)', meta);
assert.deepEqual(pastedBreak.lines.map((l) => l.instrumental ? 'I' : S.lineText(l)), ['First line', 'I', 'Second line', 'I', 'I', 'I']);
const gapped = S.projectFromLyrics([
  { lineStartTime: 1000, lineEndTime: 3000, syllables: [{ text: 'Before the solo', startTime: 1000, endTime: 3000 }] },
  { lineStartTime: 12000, lineEndTime: 14000, syllables: [{ text: 'After the solo', startTime: 12000, endTime: 14000 }] },
  { lineStartTime: 15000, lineEndTime: 16000, syllables: [{ text: '♪', startTime: 15000, endTime: 16000 }] },
  { lineStartTime: 20000, lineEndTime: 22000, syllables: [{ text: 'Last line', startTime: 20000, endTime: 22000 }] },
], meta);
assert.deepEqual(gapped.lines.map((l) => l.instrumental ? `I@${l.start}` : S.lineText(l)), ['Before the solo', 'I@3000', 'After the solo', 'I@15000', 'Last line'],
  'a 3 s+ gap and a "♪" line both show as instrumental rows');
assert.equal(S.progress(gapped).lines, 3);
assert.equal(S.progress(gapped).instrumentals, 2);
assert.equal(S.nextIndexToSync(gapped, 2, 'words'), 4, 'timed instrumental breaks need nothing more');
assert.equal(S.nextIndexToSync(S.projectFromPlainText('a\n#INSTRUMENTAL\nb', meta), 0, 'words'), 1, 'an untimed break is visited so its start can be tapped');

// A break marked in the Lines stage ends the line before it, leaving the gap that shows "…".
let withBreak = S.projectFromPlainText('Verse line\n#INSTRUMENTAL\nChorus line', meta);
withBreak = S.markLineStart(withBreak, 0, 1000);
withBreak = S.markLineStart(withBreak, 1, 4000);
withBreak = S.markLineStart(withBreak, 2, 20000);
assert.equal(withBreak.lines[0].end, 4000, 'the instrumental start ends the line before it');
const breakOut = S.lyricsFromProject(withBreak);
assert.equal(breakOut.length, 2, 'instrumental rows are not lyric lines');
assert.equal(breakOut[0].lineEndTime, 4000);
assert.ok(breakOut[1].lineStartTime - breakOut[0].lineEndTime >= S.INSTRUMENTAL_GAP_MS);
// Word timings that run past the break are cut at it.
let overrunProject = S.markLineEnd(S.markLineStart(S.projectFromPlainText('a b\nc', meta), 0, 0), 0, 8000);
overrunProject = S.insertInstrumentalAfter(overrunProject, 0);
overrunProject = S.markLineStart(S.markLineStart(overrunProject, 1, 5000), 2, 9000);
const overrun = S.lyricsFromProject(overrunProject);
assert.equal(overrun[0].lineEndTime, 5000);
assert.ok(overrun[0].syllables.every((x) => x.endTime <= 5000));
assert.equal(S.setLineText(withBreak, 0, '#instrumental').lines[0].instrumental, true);
assert.equal(S.setLineText(withBreak, 1, 'Now a lyric').lines[1].instrumental, false);

// Moving on always goes to the very next line (synced or not); syncing it again overwrites it.
const order = S.projectFromPlainText('One\n#INSTRUMENTAL\nTwo\n(ad-lib)', meta);
assert.equal(S.nextWordRow(order, 0), 1, 'instrumental breaks are visited in the words stage too');
assert.equal(S.nextWordRow(order, 2), 3, 'ad-libs come next even when already synced');
assert.equal(S.nextWordRow(order, 3), -1);
let again = S.tapWord(S.tapWord(S.tapWord(S.projectFromPlainText('re do', meta), 0, 100).project, 0, 300).project, 0, 600).project;
again = S.tapWord(S.clearLineWords(again, 0), 0, 5000).project;
assert.deepEqual(words(again.lines[0]), [['re', 5000, null], ['do', null, null]], 'a new first tap starts the line over');

// Turning words of a main line into an ad-lib keeps every timing, including around a middle ad-lib.
let mixed = S.projectFromPlainText("I said (yeah yeah) let's go", meta);
for (const [i, t] of [[0, 1000], [0, 1300], [0, 1700], [0, 2000], [0, 2300], [0, 2700], [0, 3200]]) mixed = S.tapWord(mixed, i, t).project;
assert.deepEqual(S.bracketedWords(mixed.lines[0]), { from: 2, to: 3 }, 'bracketed words are suggested');
const split = S.extractAdLib(mixed, 0, 2, 3);
assert.deepEqual(split.lines.map((l) => [S.lineText(l), l.background]), [["I said let's go", false], ['yeah yeah', true]]);
assert.deepEqual(words(split.lines[0]), [['I', 1000, 1300], ['said', 1300, 1700], ["let's", 2300, 2700], ['go', 2700, 3200]], 'the main line keeps both sides\' timing');
assert.deepEqual(words(split.lines[1]), [['yeah', 1700, 2000], ['yeah', 2000, 2300]], 'the ad-lib keeps its words\' timing');
assert.equal(split.lines[0].start, 1000);
assert.equal(split.lines[0].end, 3200);
assert.deepEqual([split.lines[1].start, split.lines[1].end], [1700, 2300]);
const splitOut = S.lyricsFromProject(split);
assert.equal(splitOut.length, 1);
assert.equal(splitOut[0].syllables.map((x) => x.text).join(''), "I said let's go");
assert.deepEqual(splitOut[0].backgroundSyllables.map((x) => [x.text, x.startTime, x.endTime]), [['yeah ', 1700, 2000], ['yeah', 2000, 2300]]);
// At the end of a line the main line now ends at its new last word; untimed words move too.
const endSplit = S.extractAdLib(S.tapWord(S.tapWord(S.projectFromPlainText('Go now (go)', meta), 0, 100).project, 0, 400).project, 0, 2, 2);
assert.deepEqual(endSplit.lines.map((l) => S.lineText(l)), ['Go now', 'go']);
assert.equal(endSplit.lines[0].words.at(-1).text, 'now', 'no trailing space on the new last word');
assert.equal(endSplit.lines[1].start, null, 'an untimed word stays untimed, ready to sync');
assert.equal(S.extractAdLib(mixed, 0, 0, 6), mixed, 'moving every word is refused (use "Make it an ad-lib")');

// Preview fixes: first-word nudge, mark to fix (cleared by syncing again), and row windows for live highlight.
let fix = S.projectFromPlainText('Hello world', meta);
for (const t of [1000, 1500, 2200]) fix = S.tapWord(fix, 0, t).project;
let nudged = S.nudgeFirstWord(fix, 0, -50);
assert.deepEqual(words(nudged.lines[0]), [['Hello', 950, 1500], ['world', 1500, 2200]], 'only the first word moves');
assert.equal(nudged.lines[0].start, 950);
assert.equal(S.nudgeFirstWord(fix, 0, 2000).lines[0].words[0].start, 1500 - S.MIN_WORD_MS, 'never past its own end');
fix = S.setFlagged(fix, 0, true);
assert.equal(fix.lines[0].flagged, true);
let redone = S.clearLineWords(fix, 0);
for (const t of [3000, 3400, 3900]) redone = S.tapWord(redone, 0, t).project;
assert.equal(redone.lines[0].flagged, false, 'syncing the line again clears the mark');
const windows = S.rowWindows(S.projectFromPlainText('a\n(b)\nc', meta));
assert.deepEqual(windows, [null, null, null]);
assert.deepEqual(S.rowWindows(fix)[0], { start: 1000, end: 2200 });

// The bar's word under the highlighter (for drawing the pad).
assert.equal(SW.reachedWord(plan, 10), 2, '"nothin\'" is reached past the room after "are"');
assert.equal(SW.reachedWord(plan, 9.9), 1);

// A line lasts until its ad-lib ends, so the player does not see a gap and skip to "…" during it.
let tail = S.projectFromPlainText("Baby you'll get\n(I know you want it)\nAnd I can promise", meta);
for (const t of [40000, 41000, 42000, 44800]) tail = S.tapWord(tail, 0, t).project;
for (const t of [44500, 45500, 46500, 47000, 47500, 48000]) tail = S.tapWord(tail, 1, t).project;
tail = S.markLineStart(tail, 2, 49000);
const tailOut = S.lyricsFromProject(tail);
assert.equal(tailOut[0].lineEndTime, 48000, 'the main line ends with its ad-lib');
assert.ok(tailOut[1].lineStartTime - tailOut[0].lineEndTime < S.INSTRUMENTAL_GAP_MS, 'no instrumental gap while the ad-lib is sung');
assert.equal(parseTtmlToLyrics(lyricsToTtml({ lyrics: tailOut, title: 't', artist: 'a', preserveOriginal: false })).lyrics[0].lineEndTime, 48000);

// Word-by-word timing by hand.
let manual = S.projectFromPlainText('one two three', meta);
for (const t of [1000, 2000, 3000, 4000]) manual = S.tapWord(manual, 0, t).project;
manual = S.setWordTiming(manual, 0, 1, { start: 2250 });
assert.deepEqual(words(manual.lines[0]), [['one', 1000, 2000], ['two', 2250, 3000], ['three', 3000, 4000]], 'only that word changes');
manual = S.setWordTiming(manual, 0, 0, { start: 750 });
assert.equal(manual.lines[0].start, 750, 'the first word moves the line start');
manual = S.setWordTiming(manual, 0, 2, { end: 4500 });
assert.equal(manual.lines[0].end, 4500, 'the last word moves the line end');
assert.deepEqual(words(S.setWordTiming(manual, 0, 1, { end: 1000 }).lines[0])[1], ['two', 1000 - S.MIN_WORD_MS, 1000], 'an end before the start pulls the start back');
const respelled = S.setWordText(manual, 0, 1, 'too');
assert.deepEqual(words(respelled.lines[0]), [['one', 750, 2000], ['too', 2250, 3000], ['three', 3000, 4500]], 'a spelling fix keeps the timing');
assert.equal(S.lineText(respelled.lines[0]), 'one too three', 'and the spacing');
assert.equal(S.setWordText(manual, 0, 1, '   '), manual, 'an empty word is refused');
assert.equal(S.parseTimeInput('1:23.45'), 83450);
assert.equal(S.parseTimeInput('83.45'), 83450);
assert.equal(S.parseTimeInput('2.5s'), 2500);
assert.equal(S.parseTimeInput('1200ms'), 1200);
assert.equal(S.parseTimeInput('abc'), null);

// Several words moved at once.
const several = S.shiftWords(manual, 0, [1, 2], -100);
assert.deepEqual(words(several.lines[0]), [['one', 750, 2000], ['two', 2150, 2900], ['three', 2900, 4400]]);
assert.equal(several.lines[0].end, 4400, 'moving the last word moves the line end');

// Apply timing to all similar lines: exact wording, same kind, each keeps its own place.
let chorus = S.projectFromPlainText('Hold on tight\n(hold on tight)\nSomething else\nHold on tight\nhold on tight\nHold on tight', meta);
for (const t of [10000, 10400, 11000, 12000]) chorus = S.tapWord(chorus, 0, t).project;
chorus = S.markLineStart(chorus, 3, 30000);
chorus = S.tapWord(chorus, 1, 50000).project;
assert.deepEqual(S.matchingLines(chorus, 0), [3, 5], 'same words, main lines only (not the ad-lib, not different case)');
const copied = S.applyTimingToMatchingLines(chorus, 0);
assert.equal(copied.applied, 1);
assert.equal(copied.skipped, 1, 'a match with no timing yet is skipped');
assert.deepEqual(words(copied.project.lines[3]), [['Hold', 30000, 30400], ['on', 30400, 31000], ['tight', 31000, 32000]], 'same rhythm, at its own start');
assert.equal(copied.project.lines[3].end, 32000);
assert.equal(copied.project.lines[1].words[1].start, null, 'the ad-lib with the same words is untouched');
assert.deepEqual(S.matchingLines(chorus, 1), [], 'ad-libs only match ad-libs');
assert.equal(S.applyTimingToMatchingLines(chorus, 3).applied, 0, 'a line without full word timing cannot be copied');
// Lines that are already word-synced keep their timing unless included.
let resynced = copied.project;
for (const t of [60000, 60200, 60300, 61000]) resynced = S.tapWord(resynced, 5, t).project;
const kept = S.applyTimingToMatchingLines(resynced, 0);
assert.equal(kept.applied, 0);
assert.equal(kept.keptSynced, 2, 'synced matches are left alone by default');
assert.equal(kept.project, resynced);
const included = S.applyTimingToMatchingLines(resynced, 0, { includeSynced: true });
assert.equal(included.applied, 2);
assert.deepEqual(words(included.project.lines[5]), [['Hold', 60000, 60400], ['on', 60400, 61000], ['tight', 61000, 62000]], 'included lines get the copied rhythm');

// Songs that open on an ad-lib: a line with only background vocals stays an ad-lib row.
const opener = S.projectFromLyrics([
  { lineStartTime: 2000, lineEndTime: 3500, syllables: [], backgroundSyllables: [
    { text: '(Ooh ', startTime: 2000, endTime: 2600 }, { text: 'yeah)', startTime: 2600, endTime: 3500 }] },
  { lineStartTime: 6000, lineEndTime: 8000, syllables: [{ text: 'First line', startTime: 6000, endTime: 8000 }] },
], meta);
assert.deepEqual(opener.lines.map((row) => [S.lineText(row), row.background, Boolean(row.instrumental)]),
  [['Ooh yeah', true, false], ['First line', false, false]], 'the opening ad-lib is kept, not turned into a break');
const openerOut = S.lyricsFromProject(opener);
assert.equal(openerOut.length, 1);
assert.equal(openerOut[0].lineStartTime, 2000, 'the first line starts when its opening ad-lib does');
assert.deepEqual(openerOut[0].backgroundSyllables.map((x) => x.startTime), [2000, 2600]);
const openerTtml = lyricsToTtml({ lyrics: openerOut, title: 'x', artist: 'y', preserveOriginal: false });
assert.match(openerTtml, /<p begin="00:00:02.000"/);
const bgOnly = parseTtmlToLyrics('<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:itunes="http://music.apple.com/lyric-ttml-internal" itunes:timing="Word"><body><div>'
  + '<p begin="00:02.000" end="00:03.500"><span ttm:role="x-bg"><span begin="00:02.000" end="00:03.500">(Ooh)</span></span></p>'
  + '<p begin="00:06.000" end="00:08.000"><span begin="00:06.000" end="00:08.000">First</span></p></div></body></tt>');
const bgLyrics = bgOnly.lyrics ?? bgOnly;
assert.equal(bgLyrics.length, 2, 'a paragraph with only an ad-lib is imported');
assert.equal(S.projectFromLyrics(bgLyrics, meta).lines[0].background, true);

// Lines stage: re-tapping a word-synced line moves the whole line (2:13 → 2:08).
let moved = S.projectFromPlainText('a b', meta);
for (const t of [133000, 133500]) moved = S.tapWord(moved, 0, t).project;
moved = S.endLastWord(moved, 0, 134000);
const retapped = S.markLineStart(moved, 0, 128000);
assert.deepEqual(words(retapped.lines[0]), [['a', 128000, 128500], ['b', 128500, 129000]]);
assert.equal(S.rowStart(retapped.lines[0]), 128000);
assert.equal(retapped.lines[0].end, 129000);

// "Adjust timing": set a line's start and end by hand.
const typed = S.setLineTiming(moved, 0, { start: 128000 });
assert.deepEqual(words(typed.lines[0]), words(retapped.lines[0]), 'a typed start moves a word-synced line as a whole');
const ended = S.setLineTiming(typed, 0, { end: 130000 });
assert.equal(ended.lines[0].end, 130000);
assert.equal(ended.lines[0].words[1].end, 130000, 'the last word ends with the line');
assert.equal(S.setLineTiming(typed, 0, { end: 100 }).lines[0].end, 128500 + S.MIN_WORD_MS, 'an end never falls before the last word starts');
let plainRow = S.markLineStart(S.projectFromPlainText('x y', meta), 0, 5000);
plainRow = S.setLineTiming(plainRow, 0, { end: 7000 });
plainRow = S.setLineTiming(plainRow, 0, { start: 4000 });
assert.deepEqual([plainRow.lines[0].start, plainRow.lines[0].end], [4000, 7000], 'a line-synced row keeps its end when the start moves');

// Syllables: split a word, time each part, export as one word (isPartOfWord).
let syl = S.projectFromPlainText('say something', meta);
assert.deepEqual(S.wordGroups(syl.lines[0]), [{ from: 0, to: 0 }, { from: 1, to: 1 }]);
syl = S.toggleSplit(syl, 0, { from: 1, to: 1 }, 4);
assert.deepEqual(syl.lines[0].words.map((w) => [w.text, Boolean(w.joinNext)]), [['say ', false], ['some', true], ['thing', false]]);
assert.equal(S.unitSeparator(syl.lines[0], 1), '·', 'shown as some·thing');
assert.equal(S.unitSeparator(syl.lines[0], 0), ' ');
assert.deepEqual(S.wordGroups(syl.lines[0]), [{ from: 0, to: 0 }, { from: 1, to: 2 }]);
assert.equal(S.lineText(syl.lines[0]), 'say something', 'splitting never changes the text');
assert.equal(S.toggleSplit(syl, 0, { from: 1, to: 2 }, 4).lines[0].words.length, 2, 'toggling the same place joins it again');
const sylTimed = S.splitUnit(S.setWordTiming(S.setWordTiming(S.projectFromPlainText('abcd', meta), 0, 0, { start: 1000 }), 0, 0, { end: 2000 }), 0, 0, 1);
assert.deepEqual(words(sylTimed.lines[0]), [['a', 1000, 1250], ['bcd', 1250, 2000]], 'a timed word shares its time by letters');
// Moving a split: Craz·y to Cra·zy, the times stay where they were sung.
{
  let crazy = S.projectFromPlainText('so crazy now', meta);
  crazy = S.toggleSplit(crazy, 0, { from: 1, to: 1 }, 4);
  crazy = { ...crazy, lines: [{ ...crazy.lines[0], words: crazy.lines[0].words.map((w, i) => ({ ...w, start: 14000 + i * 1110, end: 14000 + (i + 1) * 1110 })) }] };
  const before = words(crazy.lines[0]);
  assert.deepEqual(before[1], ['craz', 15110, 16220]);
  const group = { from: 1, to: 2 };
  assert.deepEqual(S.splitRange(crazy.lines[0], group, 4), [1, 4], 'the split can go after c, r, a or z');
  const moved = S.moveSplit(crazy, 0, group, 4, 3);
  assert.deepEqual(words(moved.lines[0]), [before[0], ['cra', 15110, 16220], ['zy', 16220, 17330], before[3]], 'cra·zy, the same times');
  assert.equal(S.lineText(moved.lines[0]), 'so crazy now', 'the text never changes');
  assert.equal(moved.lines[0].words[1].joinNext, true);
  assert.equal(S.moveSplit(crazy, 0, group, 4, 5), crazy, 'not past the end of the word');
  assert.equal(S.moveSplit(crazy, 0, group, 3, 2), crazy, 'no split there');
  assert.equal(S.splitRange(crazy.lines[0], group, 3), null);
  // Three syllables: a split moves only between its own two.
  let three = S.projectFromPlainText('everything', meta);
  three = S.toggleSplit(three, 0, { from: 0, to: 0 }, 2);
  three = S.toggleSplit(three, 0, { from: 0, to: 1 }, 5);
  assert.deepEqual(three.lines[0].words.map((w) => w.text), ['ev', 'ery', 'thing']);
  assert.deepEqual(S.splitRange(three.lines[0], { from: 0, to: 2 }, 5), [3, 9]);
  assert.deepEqual(S.moveSplit(three, 0, { from: 0, to: 2 }, 5, 4).lines[0].words.map((w) => w.text), ['ev', 'er', 'ything']);
  assert.equal(S.moveSplit(three, 0, { from: 0, to: 2 }, 5, 2), three, 'not onto the split before it');
}
for (const t of [100, 400, 700]) syl = S.tapWord(syl, 0, t).project;
const sylOut = S.lyricsFromProject(syl)[0].syllables;
assert.deepEqual(sylOut.map((x) => [x.text, x.isPartOfWord]), [['say ', false], ['some', true], ['thing', false]]);
assert.match(S.lyricsFromProject(syl).length ? lyricsToTtml({ lyrics: S.lyricsFromProject(syl), title: 't', artist: 'a', preserveOriginal: false }) : '', />some<\/span><span[^>]*>thing</, 'no space inside the word in TTML');
assert.equal(S.unitSeparator(S.projectFromPlainText('夜空', meta).lines[0], 0), '', 'no dots between CJK characters');

// Tap keys: F starts, G commits (ends and starts the next), H ends (leaving a gap).
let keys = S.projectFromPlainText('one two three', meta);
keys = S.tapWord(keys, 0, 1000).project;                  // F: one starts
assert.equal(S.openUnit(keys.lines[0]), 0);
let hEnd = S.tapEnd(keys, 0, 1400);                      // H: one ends
assert.deepEqual([hEnd.ended, hEnd.finished], [true, false]);
keys = hEnd.project;
assert.equal(S.openUnit(keys.lines[0]), -1);
keys = S.tapWord(keys, 0, 2000).project;                  // F after a gap: two starts
keys = S.tapWord(keys, 0, 2500).project;                  // G: two ends, three starts
assert.deepEqual(words(keys.lines[0]), [['one', 1000, 1400], ['two', 2000, 2500], ['three', 2500, null]], 'the gap after H is kept');
assert.equal(S.tapEnd(S.projectFromPlainText('x', meta), 0, 10).ended, false, 'H with nothing open does nothing here');
const lastEnd = S.tapEnd(S.tapWord(S.tapWord(S.projectFromPlainText('a b', meta), 0, 100).project, 0, 300).project, 0, 900);
assert.deepEqual([lastEnd.ended, lastEnd.finished, lastEnd.project.lines[0].end], [true, true, 900], 'H on the last unit finishes the line');

// Batch: several picked lines (main lines and ad-libs) each copy to their own kind; picked lines are never overwritten.
let batch = S.projectFromPlainText('A b c\n(x y)\nD e\nA b c\n(x y)\nD e\nx y', meta);
for (const t of [1000, 1200, 1400]) batch = S.tapWord(batch, 0, t).project;
batch = S.tapEnd(batch, 0, 1800).project;
for (const t of [1500, 1700]) batch = S.tapWord(batch, 1, t).project;
batch = S.tapEnd(batch, 1, 2000).project;
batch = S.markLineStart(batch, 3, 10000);
batch = S.markLineStart(batch, 6, 30000);
batch = S.tapWord(batch, 4, 11000).project;
const batched = S.applyTimingFromLines(batch, [0, 1]);
assert.deepEqual(words(batched.project.lines[3]), [['A', 10000, 10200], ['b', 10200, 10400], ['c', 10400, 10800]], 'main line from the main source');
assert.deepEqual(words(batched.project.lines[4]), [['x', 11000, 11200], ['y', 11200, 11500]], 'ad-lib from the ad-lib source');
assert.equal(batched.project.lines[6], batch.lines[6], 'a main line with the ad-lib\'s words is not touched');
assert.equal(batched.applied, 2);
assert.equal(batched.skipped, 0);
const guarded = S.applyTimingFromLines(batched.project, [0, 3], { includeSynced: true });
assert.deepEqual(words(guarded.project.lines[3]), words(batched.project.lines[3]), 'a picked line is never overwritten by another picked line');

// Duet: main lines can be the other singer; ad-libs and instrumentals stay with their line; exported as agent v2.
let duet = S.projectFromPlainText('One line\n(echo)\nTwo line\n#INSTRUMENTAL\nThree line', meta);
duet = S.setDuet(duet, [0, 1, 3, 4], true);
assert.deepEqual(duet.lines.map((row) => Boolean(row.oppositeAligned)), [true, false, false, false, true], 'ad-lib and instrumental rows are not marked');
assert.equal(S.setDuet(duet, [0], true), duet, 'already a duet: nothing changes');
duet = S.setDuet(duet, [4], false);
assert.equal(duet.lines[4].oppositeAligned, undefined, 'back to the main singer');
assert.equal(S.insertLineAfter(duet, 0, 'New one').lines[1].oppositeAligned, true, 'a line added below a duet line keeps the singer');
assert.equal(S.insertLineAfter(duet, 0, 'echo', true).lines[1].oppositeAligned, undefined);

// Copy / Cut / Paste in the Lines stage: a pasted row is an untimed copy below the highlighted one.
{
  let clipProject = S.projectFromPlainText('Hold me close\nSecond line', meta);
  clipProject = S.toggleSplit(clipProject, 0, 1, 2);
  clipProject = S.markLineStart(clipProject, 0, 1000);
  const source = { ...clipProject.lines[0], oppositeAligned: true, words: clipProject.lines[0].words.map((word, i) => ({ ...word, start: 1000 + i * 100, end: 1090 + i * 100 })) };
  const pasted = S.pasteLineAfter(clipProject, 1, source);
  assert.equal(pasted.lines.length, 3);
  assert.equal(S.lineText(pasted.lines[2]), S.lineText(source), 'same words');
  assert.ok(pasted.lines[2].words.every((word) => word.start == null && word.end == null) && pasted.lines[2].start == null, 'untimed, ready to sync');
  assert.deepEqual(pasted.lines[2].words.map((word) => Boolean(word.joinNext)), source.words.map((word) => Boolean(word.joinNext)), 'syllable splits kept');
  assert.equal(pasted.lines[2].oppositeAligned, true, 'duet kept');
  assert.notEqual(pasted.lines[2].id, source.id, 'a new row');
  assert.equal(S.pasteLineAfter(clipProject, 0, source).lines[1].start, null, 'pastes right below the highlighted row');
  const instrumental = S.pasteLineAfter(clipProject, 0, { id: 'x', words: [], start: 5, end: 6, background: false, instrumental: true });
  assert.equal(instrumental.lines[1].instrumental, true);
  assert.equal(S.pasteLineAfter(clipProject, 0, { id: 'y', words: [], start: null, end: null, background: false }), clipProject, 'an empty row is not pasted');
  assert.match(screenSourceFor('copyLine'), /set\(\{ clip: current/);
}
for (const [i, t] of [[0, 1000], [0, 1400], [0, 1800]]) duet = S.tapWord(duet, i, t).project;
duet = S.markLineStart(duet, 2, 3000);
const duetOut = S.lyricsFromProject(duet);
assert.equal(duetOut[0].oppositeAligned, true);
assert.equal(duetOut[1].oppositeAligned, undefined);
assert.match(lyricsToTtml({ lyrics: duetOut, title: 't', artist: 'a', preserveOriginal: false }), /ttm:agent="v2"/);

// Spelling fixes can reach every line with exactly the same text, keeping timing.
let spell = S.projectFromPlainText('I love yuo\n(I love yuo)\nSomething else\nI love yuo', meta);
spell = S.toggleSplit(spell, 3, { from: 1, to: 1 }, 2);   // line 3 split differently: I lo·ve yuo
for (const t of [1000, 1300, 1700]) spell = S.tapWord(spell, 0, t).project;
assert.deepEqual(S.sameTextLines(spell, 0), [1, 3]);
const fixedOne = S.setWordTextEverywhere(spell, 0, 2, 'you');
assert.deepEqual(fixedOne.lines.map((row) => S.lineText(row)), ['I love you', 'I love yuo', 'Something else', 'I love yuo'], 'only this line');
const fixedAll = S.setWordTextEverywhere(spell, 0, 2, 'you', S.sameTextLines(spell, 0));
assert.deepEqual(fixedAll.lines.map((row) => S.lineText(row)), ['I love you', 'I love you', 'Something else', 'I love you']);
assert.deepEqual(words(fixedAll.lines[0]).at(-1), ['you', 1700, null], 'timing kept');

// Unlinked edges: only starts or only ends move, never past each other.
let edges = S.projectFromPlainText('one two three', meta);
for (const t of [1000, 2000, 3000]) edges = S.tapWord(edges, 0, t).project;
edges = S.tapWord(edges, 0, 4000).project;
const startsLater = S.shiftWordEdges(edges, 0, [0, 1], 250, 'start');
assert.deepEqual(words(startsLater.lines[0]), [['one', 1250, 2000], ['two', 2250, 3000], ['three', 3000, 4000]]);
assert.equal(startsLater.lines[0].start, 1250, 'the line start follows the first word');
const endsEarlier = S.shiftWordEdges(edges, 0, [2], -5000, 'end');
assert.deepEqual(words(endsEarlier.lines[0]).at(-1), ['three', 3000, 3000 + S.MIN_WORD_MS], 'an end never passes its start');
assert.deepEqual(words(S.shiftWords(edges, 0, [1], 100).lines[0])[1], ['two', 2100, 3100], 'linked: both move');

// Split similar lines: same text, however split; lines split differently kept unless included.
let sim = S.projectFromPlainText('say something\nsay something\nsay something\n(say something)\nsay something', meta);
sim = S.toggleSplit(sim, 0, { from: 1, to: 1 }, 4);            // line 0: say some·thing
sim = S.toggleSplit(sim, 2, { from: 1, to: 1 }, 2);            // line 2: say so·mething (different)
for (const t of [5000, 5600, 6000]) sim = S.tapWord(sim, 1, t).project; // line 1 unsplit, word-synced (third tap ends it)
assert.deepEqual(S.matchingLines(sim, 0), [1, 2, 4], 'split differently still matches; the ad-lib does not');
const units = (row) => row.words.map((w) => w.text.trim()).join('|');
const splitCopy = S.copySplitsToMatchingLines(sim, 0);
assert.deepEqual([splitCopy.applied, splitCopy.same, splitCopy.keptDifferent], [2, 0, 1]);
assert.equal(units(splitCopy.project.lines[1]), 'say|some|thing');
assert.equal(units(splitCopy.project.lines[2]), 'say|so|mething', 'split differently: kept');
assert.equal(units(splitCopy.project.lines[4]), 'say|some|thing');
assert.deepEqual(words(splitCopy.project.lines[1]).slice(1), [['some', 5600, 5778], ['thing', 5778, 6000]], 'synced timing shared by letters (4 of 9)');
assert.equal(S.isLineWordSynced(splitCopy.project.lines[1]), true);
const splitAll = S.copySplitsToMatchingLines(sim, 0, { includeDifferent: true });
assert.equal(splitAll.applied, 3);
assert.equal(units(splitAll.project.lines[2]), 'say|some|thing', 'ticked: different splits replaced');
assert.equal(S.copySplitsToMatchingLines(splitAll.project, 0).same, 3, 'already split this way');
// Copying timing from a split line also copies its splits.
let timedSplit = S.markLineStart(sim, 4, 20000);
for (const t of [1000, 1300, 1700]) timedSplit = S.tapWord(timedSplit, 0, t).project;
timedSplit = S.tapEnd(timedSplit, 0, 2100).project;
const copiedSplit = S.applyTimingToMatchingLines(timedSplit, 0);
assert.deepEqual(words(copiedSplit.project.lines[4]), [['say', 20000, 20300], ['some', 20300, 20700], ['thing', 20700, 21100]]);
assert.equal(copiedSplit.project.lines[4].words[1].joinNext, true);

// Guessed syllables: English (hyphenation patterns + spelling rules) and Hindi (aksharas, schwa deletion).
const dotted = (text) => { const letters = SW.characters(text); let out = ''; let from = 0;
  for (const at of SY.guessBreaks(text, /[\u0900-\u097F]/u.test(text) ? 'hi' : 'en')) { out += `${letters.slice(from, at).join('')}·`; from = at; } return out + letters.slice(from).join(''); };
for (const [word, expected] of [['something', 'some·thing'], ['beautiful,', 'beau·ti·ful,'], ['singing', 'sing·ing'], ['thing', 'thing'],
  // A hyphen always splits, then each piece is guessed on its own.
  ['b-b-b-beg', 'b-·b-·b-·beg'], ['well-known', 'well-·known'], ['self-destruction,', 'self-·de·struc·tion,'], ['oh-oh', 'oh-·oh'],
  ['tonight', 'to·night'], ['somebody', 'some·bo·dy'], ['little', 'lit·tle'], ["baby's", "ba·by's"], ['love', 'love'], ['(yeah', '(yeah'],
  ['दिल', 'दिल'], ['प्यार', 'प्यार'], ['समझना', 'स·मझ·ना'], ['जानता', 'जान·ता'], ['कहानी', 'क·हा·नी'], ['इश्क़', 'इश्क़'], ['हुए।', 'हु·ए।']]) {
  assert.equal(dotted(word), expected, `guess for ${word}`);
}
// "Remove all splits": a word becomes one unit again, first start to last end.
let joinAll = S.projectFromPlainText('say beautiful', meta);
joinAll = S.toggleSplit(joinAll, 0, { from: 1, to: 1 }, 4);
joinAll = S.toggleSplit(joinAll, 0, { from: 1, to: 2 }, 6);
assert.deepEqual(joinAll.lines[0].words.map((w) => w.text.trim()), ['say', 'beau', 'ti', 'ful']);
for (const t of [100, 400, 700, 900]) joinAll = S.tapWord(joinAll, 0, t).project;
joinAll = S.tapEnd(joinAll, 0, 1300).project;
const joined = S.joinWordGroup(joinAll, 0, { from: 1, to: 3 });
assert.deepEqual(words(joined.lines[0]), [['say', 100, 400], ['beautiful', 400, 1300]]);
assert.equal(joined.lines[0].words[1].joinNext, undefined);
assert.equal(S.lineText(joined.lines[0]), 'say beautiful');
assert.equal(S.joinWordGroup(joined, 0, { from: 0, to: 0 }), joined, 'an unsplit word is left as it is');

// Other languages: each guesses only its own script, so a mixed song is done language by language.
const dottedIn = (language, text) => { const letters = SW.characters(text); let out = ''; let from = 0;
  for (const at of SY.guessBreaks(text, language)) { out += `${letters.slice(from, at).join('')}·`; from = at; } return out + letters.slice(from).join(''); };
for (const [language, word, expected] of [
  ['es', 'corazón,', 'co·ra·zón,'], ['es', 'amor', 'a·mor'], ['es', 'despacito', 'des·pa·ci·to'],
  ['pt', 'saudade', 'sau·da·de'], ['it', 'amore', 'a·mo·re'], ['fr', 'toujours', 'tou·jours'], ['fr', "aujourd'hui", "au·jour·d'hui"],
  ['de', 'zusammen', 'zu·sam·men'], ['id', 'selamanya', 'se·la·ma·nya'], ['tr', 'seviyorum', 'se·vi·yo·rum'],
  ['pl', 'dziewczyna', 'dziew·czy·na'], ['ru', 'навсегда', 'на·все·гда'],
  ['pa', 'ਦਿਲ', 'ਦਿਲ'], ['pa', 'ਪਿਆਰ', 'ਪਿ·ਆਰ'], ['pa', 'ਮਿਲਣਾ', 'ਮਿਲ·ਣਾ'], ['pa', 'ਪੱਕਾ', 'ਪੱ·ਕਾ'],
  ['ko', '사랑해', '사·랑·해'], ['ko', '(너를', '(너·를'],
  ['es', 'समझना', 'समझना'], ['hi', 'corazón', 'corazón'], ['en', 'corazón', 'corazón'], ['ru', 'love', 'love'], ['ko', 'ਦਿਲ', 'ਦਿਲ'],
]) assert.equal(dottedIn(language, word), expected, `${language} guess for ${word}`);
assert.ok(SY.SYLLABLE_LANGUAGES.length >= 13);
let mixedLanguages = S.projectFromPlainText('Tum mera dil समझना corazón', meta);
mixedLanguages = SY.guessSongSyllables(mixedLanguages, 'hi').project;
assert.deepEqual(mixedLanguages.lines[0].words.map((w) => w.text.trim()), ['Tum', 'mera', 'dil', 'स', 'मझ', 'ना', 'corazón'], 'Hindi touches only Devanagari words');
mixedLanguages = SY.guessSongSyllables(mixedLanguages, 'es').project;
assert.equal(mixedLanguages.lines[0].words.map((w) => w.text.trim()).slice(-3).join('|'), 'co|ra|zón');
let guessed = S.projectFromPlainText('Something beautiful\n(singing)\nसमझना दिल', meta);
guessed = S.toggleSplit(guessed, 0, { from: 1, to: 1 }, 5);   // a hand-made split: beaut·iful
const englishGuess = SY.guessSongSyllables(guessed, 'en');
const hindiGuess = SY.guessSongSyllables(englishGuess.project, 'hi');
const songGuess = { project: hindiGuess.project, words: englishGuess.words + hindiGuess.words };
assert.equal(songGuess.words, 3, 'something, singing, समझना (दिल has one syllable)');
assert.deepEqual(songGuess.project.lines.map((row) => row.words.map((w) => w.text.trim()).join('|')),
  ['Some|thing|beaut|iful', 'sing|ing', 'स|मझ|ना|दिल'], 'words already split are left alone');
assert.equal(S.lineText(songGuess.project.lines[0]), 'Something beautiful', 'the text never changes');
assert.equal(SY.guessLineSyllables(songGuess.project, 0).words, 0, 'guessing again changes nothing');

// A finished line moves on at once; a delayed move let a quick Commit restart the finished line later in time.
const screenSource = screenSourceFor();
assert.ok(!/setTimeout\(advanceWords/.test(screenSource), 'no delayed move to the next line');
assert.match(screenSource, /const cursor = cursorRef\.current;/);
// "Last G: End": Commit on the last word ends the line like End instead of carrying on.
assert.match(screenSource, /if \(key === 'commit' && settings\(\)\.lastCommitEnds\) \{\n\s+apply\(\(p\) => tapEnd\(p, cursor, time\)\.project\);/);
// Leaving on purpose asks before keeping changes (back arrow and Android back); saving to the vault resets that.
assert.equal((screenSource.match(/else leaveProject\(\)/g) || []).length, 2);
assert.match(screenSource, /saveMobileVaultLyrics\([^)]*\);\n\s+\/\/ What is in the vault[^\n]*\n\s+studio\.markSaved\(\);/);
const hookSource = (await import('node:fs')).readFileSync(path.join(root, 'lib/sync-studio/history.ts'), 'utf8');
assert.match(hookSource, /else if \(current && original\?\.wasDraft\) return \{ remember: original\.project \};/, 'discard puts the opened version back');
// Commit onto the next line is two undo steps, so Undo restores that line's old sync and keeps this one finished.
assert.match(screenSource, /apply\(\(p\) => tapWord\(p, cursor, time\)\.project\);\n\s+const resyncing/);
// The tapped-row marker resets the moment the cursor moves, never in an effect after the render:
// a quick Start then Commit on a new line would otherwise restart it (the blue word lagged by one).
assert.ok(!/useEffect\(\(\) => \{ tappingRow\.current = -1; \}, \[cursor\]\)/.test(screenSource));
assert.match(screenSource, /if \(index !== cursorRef\.current\) \{ tappingRow\.current = -1; set\(\{ cursor: index, focus: null \}\); \}/);
assert.ok(!/set\(\{[^}]*\bcursor:/.test(screenSource.replace('set({ cursor: index, focus: null })', '').replace(/set\(\{\n\s+stage: needsLines[\s\S]*?mode: 'edit',\n\s+\}\);/, '')), 'every move goes through moveCursor (or opening a project)');

// Hindi / English script: Gemini's answer is applied only where it is safe, word by word, timing kept.
{
  const scriptBundle = await build({ entryPoints: [path.join(root, 'lib/sync-studio/script-convert.ts')], bundle: true, format: 'esm',
    platform: 'node', write: false, logLevel: 'silent', alias: { '@': root } });
  const C = await import(`data:text/javascript;base64,${Buffer.from(scriptBundle.outputFiles[0].text).toString('base64')}`);
  const song = S.projectFromPlainText('बेबी तू मेरी जान\nदिल है लव में\nमेरा हार्ट', { title: 'T', artist: 'A' });
  // Give the first line word timings to check they survive.
  song.lines[0].words = song.lines[0].words.map((word, i) => ({ ...word, start: 1000 + i * 300, end: 1250 + i * 300 }));
  // The third line's second word is split into syllables: it must never change.
  song.lines[2].words = [{ text: 'मेरा ', start: null, end: null }, { text: 'हा', start: null, end: null, joinNext: true }, { text: 'र्ट', start: null, end: null }];
  const lines = C.scriptLines(song, [0, 1, 2], 'english');
  assert.deepEqual(lines.map((line) => line.words), [['बेबी', 'तू', 'मेरी', 'जान'], ['दिल', 'है', 'लव', 'में'], ['मेरा', 'हार्ट']]);
  const result = C.applyScript(song, lines, [
    ['baby', 'तू', 'मेरी', 'जान'],
    ['दिल', 'hai', 'love', 'में'],      // a common Hindi word changed too: it stays, the rest is used
    ['मेरा', 'heart'],                  // a syllable-split word: the line stays
  ], 'english');
  assert.equal(S.lineText(result.project.lines[0]), 'baby तू मेरी जान');
  assert.deepEqual(result.project.lines[0].words.map((word) => [word.start, word.end]), song.lines[0].words.map((word) => [word.start, word.end]), 'timing is kept');
  assert.equal(S.lineText(result.project.lines[1]), 'दिल है love में');
  assert.equal(S.lineText(result.project.lines[2]), 'मेरा हार्ट');
  assert.deepEqual([result.changedWords, result.changedLines, result.keptLines], [2, 2, 1]);
  // A line that comes back with a different number of words, or none, stays.
  const short = C.applyScript(song, lines.slice(0, 1), [['baby', 'तू', 'मेरी']], 'english');
  assert.equal(short.changedWords, 0); assert.equal(short.keptLines, 1);
  assert.equal(C.applyScript(song, lines.slice(0, 1), [undefined], 'english').keptLines, 1);
  // The other way: Hindi in Latin letters to Devanagari; English words stay.
  const roman = S.projectFromPlainText('tera dil baby', { title: 'T', artist: 'A' });
  const romanLines = C.scriptLines(roman, [0], 'devanagari');
  const back = C.applyScript(roman, romanLines, [['तेरा', 'दिल', 'baby']], 'devanagari');
  assert.equal(S.lineText(back.project.lines[0]), 'तेरा दिल baby');
  assert.equal(S.lineText(C.applyScript(roman, romanLines, [['तेरा', 'दिल', 'बेबी']], 'devanagari').project.lines[0]), 'तेरा दिल baby',
    'a common English word turned to Devanagari keeps its spelling; the Hindi words still change');
  const rare = S.projectFromPlainText('khwaab sajna', { title: 'T', artist: 'A' });
  assert.equal(C.applyScript(rare, C.scriptLines(rare, [0], 'devanagari'), [['ख़्वाब', 'सजना']], 'devanagari').changedWords, 2, 'words outside the lists are the model\'s call');
  assert.equal(C.scriptLines(roman, [0], 'english').length, 0, 'nothing in Devanagari: nothing to send');
  await assert.rejects(C.convertScript(romanLines, 'devanagari', ''), /Gemini API key/);
}

// Every bracketed part of the song to ad-libs at once, timing kept.
{
  const song = S.projectFromPlainText('Hold on (hey) to me (yeah yeah)\n(Ooh baby)\nNo brackets here', { title: 'T', artist: 'A' });
  song.lines[0].words = song.lines[0].words.map((word, i) => ({ ...word, start: 1000 + i * 200, end: 1150 + i * 200 }));
  // Pasted text already makes a bracketed line an ad-lib; lyrics opened from the player keep it as a main line.
  assert.equal(song.lines[1].background, true);
  song.lines[1] = { ...song.lines[1], background: false, words: song.lines[1].words.map((word, i) => (i === 0 ? { ...word, text: `(${word.text}` } : { ...word, text: `${word.text})` })) };
  assert.equal(S.lineText(song.lines[1]), '(Ooh baby)');
  assert.deepEqual(S.bracketGroups(song.lines[0]), [{ from: 2, to: 2 }, { from: 5, to: 6 }]);
  const result = S.extractAllBracketed(song);
  assert.deepEqual([result.adLibs, result.lines], [3, 2]);
  const rows = result.project.lines.map((row) => [row.background, S.lineText(row)]);
  assert.deepEqual(rows, [[false, 'Hold on to me'], [true, 'hey'], [true, 'yeah yeah'], [true, 'Ooh baby'], [false, 'No brackets here']],
    'each part an ad-lib under its line, in order; a whole bracketed line becomes an ad-lib line');
  const hey = result.project.lines[1].words[0];
  assert.deepEqual([hey.start, hey.end], [1400, 1550], 'words keep their timing');
  assert.equal(S.extractAllBracketed(result.project).adLibs, 0, 'running it again changes nothing');
  assert.equal(S.extractAllBracketed(S.projectFromPlainText('(Intro)', { title: 'T', artist: 'A' })).adLibs, 0, 'a bracketed first line has no line to follow');
}

// The LRC export and session checks run here so the test command in package.json
// (part of the app's native fingerprint for Expo updates) never changes for them.
await import('./check-lrc-export.mjs');
await import('./check-sync-studio-session.mjs');

// Tap mode: the unit Start or Commit starts next stays underlined while another is blue.
{
  const pad = (await import('node:fs')).readFileSync(path.join(root, 'components/sync-studio/word-pad.tsx'), 'utf8');
  assert.match(pad, /const upcoming = tap && focus == null && index === next;/, 'the next unit is underlined even while one is being sung');
  assert.match(pad, /<Text style=\{styles\.hint\}[^>]*>\{hint\}<\/Text>\s+<View style=\{styles\.keys\}>/, 'tap mode shows the hint above the keys');
  // "Hold: End": a held Start or Commit ends the word it started when let go (End's own code), taps unchanged.
  assert.match(pad, /onPressOut=\{key === 'H' \? undefined : onRelease\}/, 'Start and Commit report their release; End does not');
  assert.match(screenSource, /export const HOLD_END_MS = 300;/);
  assert.match(screenSource, /export \{ HOLD_END_MS \} from '@\/lib\/sync-studio\/session';/);
  assert.match(screenSource, /if \(!settings\(\)\.holdEnds \|\| !press \|\| now\(\) - press\.at < HOLD_END_MS\) return;/, 'only with the setting on, and only after a hold');
  assert.match(screenSource, /word\.start != null && word\.end == null && \(cursor !== before\.row \|\| word\.start !== before\.starts\[i\]\)/,
    'only a unit the press itself started is remembered (Commit that only ends a unit remembers nothing)');
  assert.match(screenSource, /if \(press\.row !== cursorRef\.current \|\| !row \|\| !word \|\| word\.start == null \|\| word\.end != null\) return;/, 'still being sung, on the same row');
  assert.match(screenSource, /if \(picked != null \? picked !== press\.unit : openUnit\(row\) !== press\.unit\) return;\s+tapEndKey\(\);/);
  // What it does to the timing: start at the press, end at the release, and the next word's tap leaves a gap.
  let held = S.projectFromPlainText('hold this', meta);
  held = S.tapWord(held, 0, 1000).project;      // Start pressed
  held = S.tapEnd(held, 0, 1600).project;       // let go after a hold: End
  held = S.tapWord(held, 0, 2000).project;      // next word's tap
  assert.deepEqual(held.lines[0].words.map((w) => [w.start, w.end]), [[1000, 1600], [2000, null]], 'the held word ends at the release, leaving a gap');
}
{
  const ST = await import(`data:text/javascript;base64,${Buffer.from((await build({ entryPoints: [path.join(root, 'lib/sync-studio/storage.ts')], bundle: true, format: 'esm',
    platform: 'node', write: false, logLevel: 'silent', alias: { '@': root },
    plugins: [{ name: 'storage', setup(b) { b.onResolve({ filter: /^@react-native-async-storage\/async-storage$/ }, () => ({ path: 'as', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: 'export default { getItem: async () => null, setItem: async () => {}, removeItem: async () => {} };' })); } }] })).outputFiles[0].text).toString('base64')}`);
  assert.equal(ST.DEFAULT_SYNC_STUDIO_SETTINGS.holdEnds, false, '"Hold: End" starts off');
  // The preview plays at normal speed, and going back to syncing restores the speed set for it.
  assert.match(screenSource, /editRate\.current = current \? current\.rate : null;\s+if \(current && current\.rate !== 1\) setLocalRate\(1\);/);
  assert.match(screenSource, /if \(rate != null && rate !== 1 && useLocalAudio\.getState\(\)\.local\) setLocalRate\(rate\);/);
  // Preview fixes replay the line, and the fix buttons stay on it during the lead-in.
  for (const label of ['Line −50', 'Line \\+50', '1st word −50', '1st word \\+50']) {
    assert.match(screenSource, new RegExp(`label="${label}" onPress=\\{\\(\\) => nudgeAndReplay\\(playingRow,`), label);
  }
  assert.match(screenSource, /apply\(change\);\s+setFixRow\(row\);\s+goTo\(row, true\);/);
  assert.match(screenSource, /fixRow != null && project\.lines\[fixRow\] && nowRow <= fixRow \? fixRow : nowRow/);
}


// Commit nudges in Adjust words: ←C starts a word where the one before ends, C→ ends it where the next starts.
{
  const words = (list) => list.map(([text, start, end]) => ({ text, start, end }));
  const project = { version: 1, title: '', artist: '', lines: [
    { id: 'a', background: false, start: 1000, end: 2000, words: words([['one ', 1000, 1400], ['two', 1500, 2000]]) },
    { id: 'b', background: false, start: 2300, end: 3200, words: words([['three ', 2300, 2700], ['four', 2900, 3200]]) },
  ] };
  const started = S.snapWordEdge(project, 0, 1, 'start');
  assert.deepEqual([started.lines[0].words[1].start, started.lines[0].words[1].end], [1400, 2000], 'start to the end before it');
  const ended = S.snapWordEdge(project, 0, 0, 'end');
  assert.deepEqual([ended.lines[0].words[0].start, ended.lines[0].words[0].end], [1000, 1500], 'end to the start after it');
  const lineEnd = S.snapWordEdge(project, 0, 1, 'end');
  assert.equal(lineEnd.lines[0].words[1].end, 2300, 'the last word ends where the next line starts');
  assert.equal(lineEnd.lines[0].end, 2300, 'and so does its line');
  const lineStart = S.snapWordEdge(project, 1, 0, 'start');
  assert.equal(lineStart.lines[1].words[0].start, 2000, 'the first word starts where the line before ends');
  assert.equal(lineStart.lines[1].start, 2000);
  assert.equal(S.snapWordEdge(project, 0, 0, 'start'), project, 'nothing before the first line');
  assert.equal(S.previousEnd(project, 0, 0), null);
  const untimed = { ...project, lines: [project.lines[0], { ...project.lines[1], words: words([['three ', null, null], ['four', 2900, 3200]]) }] };
  assert.equal(S.snapWordEdge(untimed, 1, 1, 'start'), untimed, 'no time to snap to');
  // Lines with ad-libs: the commit nudges can snap to the main line's words or the ad-libs', by time across the two.
  const mixed = { ...project, lines: [
    { id: 'm', background: false, start: 1000, end: 3000, words: words([['Bet ', 1000, 1400], ['you ', 1500, 1800], ['won', 2500, 3000]]) },
    { id: 'x', background: true, start: 1900, end: 2300, words: words([['won', 1950, 2300]]) },
    { id: 'n', background: false, start: 4000, end: 4500, words: words([['next', 4000, 4500]]) },
  ] };
  assert.equal(S.hasAdLibsAround(mixed, 0), true);
  assert.equal(S.hasAdLibsAround(mixed, 1), true);
  assert.equal(S.hasAdLibsAround(mixed, 2), false);
  // The ad-lib "won": to the main line, start where "you" ended, end where "won" (main) starts.
  assert.equal(S.previousEnd(mixed, 1, 0, 'main'), 1800);
  assert.equal(S.nextStart(mixed, 1, 0, 'main'), 2500);
  assert.deepEqual([S.snapWordEdge(mixed, 1, 0, 'start', 'main').lines[1].words[0].start, S.snapWordEdge(mixed, 1, 0, 'end', 'main').lines[1].words[0].end], [1800, 2500]);
  // The main "won": to the ad-libs, start where the ad-lib ended; its own kind still snaps along the main line.
  assert.equal(S.previousEnd(mixed, 0, 2, 'adlib'), 2300);
  assert.equal(S.previousEnd(mixed, 0, 2, 'main'), 1800);
  assert.equal(S.nextStart(mixed, 0, 1, 'adlib'), 1950);
  assert.equal(S.nextStart(mixed, 0, 2, 'adlib'), null, 'no ad-lib after it');
}

// Ad-libs picked word by word: words alternating with the main words still make one ad-lib line.
{
  const meta = { title: 'T', artist: 'A' };
  const base = S.projectFromPlainText('I go (yeah) now (oh oh) home', meta);
  assert.deepEqual(S.bracketedUnits(base.lines[0]), [2, 4, 5], 'starts with the bracketed words');
  const out = S.extractAdLibWords(base, 0, [5, 2, 4]);
  assert.deepEqual(out.lines.map((l) => [S.lineText(l), l.background]), [['I go now home', false], ['yeah oh oh', true]]);
  const won = S.projectFromPlainText('Bet you think you won, won, won, won', meta);
  const one = S.extractAdLibWords(won, 0, [5, 6, 7]);
  assert.deepEqual(one.lines.map((l) => [S.lineText(l), l.background]), [['Bet you think you won,', false], ['won, won, won', true]]);
  assert.equal(S.extractAdLibWords(base, 0, [0, 1, 2, 3, 4, 5, 6]), base, 'every word is refused');
  // The same words in matching lines: found, and moved with this one, each under its own line.
  const twice = S.projectFromPlainText('Bet you won, won\nSomething else\nBet you won, won', meta);
  const matches = S.matchingAdLibWords(twice, 0, [3]);
  assert.deepEqual(matches, [{ line: 2, units: [3] }]);
  const both = S.extractAdLibWordsInLines(twice, [{ line: 0, units: [3] }, ...matches]);
  assert.deepEqual(both.lines.map((l) => [S.lineText(l), l.background]),
    [['Bet you won,', false], ['won', true], ['Something else', false], ['Bet you won,', false], ['won', true]]);
  assert.deepEqual(S.matchingAdLibWords(twice, 1, [0]), [], 'no matching lines');
  assert.equal(S.extractAdLibWords(base, 0, []), base);
}

console.log('Sync Studio checks passed: line marks, tap and swipe timing, ad-libs, editing, slide bar (free zone, sliding back), word spacing, instrumental breaks, ad-libs from words, word timing by hand, copying timing to matching lines, vault lyrics and Spicy-ready TTML, Hindi / English script, bracketed parts to ad-libs, next-unit underline, preview speed and fix replays, commit nudges, ad-libs picked word by word.');
