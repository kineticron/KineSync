// LRC export: line, word and syllable timing; syllables of a word stay joined; ad-libs as bracketed lines or left out.
// Run from check-sync-studio.mjs (npm run test:lyrics), so package.json and the app's fingerprint stay the same.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = await build({ entryPoints: [path.join(root, 'lib/lyrics-lrc-export.ts')], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
  alias: { '@': root } });
const L = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

const s = (text, startTime, endTime, isPartOfWord) => ({ text, startTime, endTime, ...(isPartOfWord === undefined ? {} : { isPartOfWord }) });
// Sync Studio style: a word's last syllable ends with a space; joined syllables are flagged.
const studio = [
  { lineStartTime: 1200, lineEndTime: 3500, syllables: [s('Made ', 1200, 1450, false), s('up ', 1450, 1780, false),
    s('beau', 1780, 1900, true), s('ti', 1900, 2000, true), s('ful ', 2000, 2300, false), s('day', 2300, 3400, false)],
    backgroundSyllables: [s('(oh ', 2500, 2800, false), s('yeah)', 2800, 3300, false)] },
  { lineStartTime: 6000, lineEndTime: 7000, syllables: [s('Next ', 6000, 6400, false), s('line', 6400, 7000, false)] },
];
// Spicy style: no spaces, word ends flagged only.
const spicy = [{ lineStartTime: 0, lineEndTime: 1000, syllables: [s('Sun', 0, 300, true), s('shine', 300, 600, false), s('now', 600, 1000, false)] }];

assert.equal(L.lrcTime(61234), '01:01.23');
assert.equal(L.lrcTime(5), '00:00.01', 'rounded to hundredths');

const words = L.lyricsToLrc(studio, { timing: 'word', adLibs: 'lines', title: 'Song', artist: 'Someone', durationMs: 200000 }).split('\n');
assert.deepEqual(words.slice(0, 4), ['[ti:Song]', '[ar:Someone]', '[length:03:20]', '[by:KineSync]']);
assert.equal(words[4], '[00:01.20]<00:01.20>Made <00:01.45>up <00:01.78>beautiful <00:02.30>day <00:03.50>', 'a tag per word, the line end closing it');
assert.equal(words[5], '[00:02.50](<00:02.50>oh <00:02.80>yeah) <00:03.30>', 'the ad-lib is its own bracketed line at its own time');
assert.equal(words[6], '[00:06.00]<00:06.00>Next <00:06.40>line <00:07.00>');

const syllables = L.lyricsToLrc(studio, { timing: 'syllable', adLibs: 'drop' }).split('\n');
assert.equal(syllables[1], '[00:01.20]<00:01.20>Made <00:01.45>up <00:01.78>beau<00:01.90>ti<00:02.00>ful <00:02.30>day <00:03.50>',
  'syllables of a word stay joined, no space inserted');
assert.ok(!syllables.some((line) => line.includes('oh')), 'ad-libs left out');

const lines = L.lyricsToLrc(studio, { timing: 'line', adLibs: 'lines' }).split('\n');
assert.deepEqual(lines.slice(1, 6), ['[00:01.20]Made up beautiful day', '[00:02.50](oh yeah)', '[00:03.50]', '[00:06.00]Next line', '[00:07.00]'],
  'plain LRC: no tags, an empty line clears a line before a long gap');

assert.equal(L.lyricsToLrc(spicy, { timing: 'word', adLibs: 'drop' }).split('\n')[1], '[00:00.00]<00:00.00>Sunshine <00:00.60>now <00:01.00>',
  'Spicy-style flags without spaces still make words');
assert.equal(L.buildDefaultLrcFilename({ title: 'A/B: C', artist: 'Someone' }), 'Someone - A_B_ C.lrc');

console.log('LRC export checks passed: line, word and syllable timing, joined syllables, line ends, ad-libs as lines or left out.');
