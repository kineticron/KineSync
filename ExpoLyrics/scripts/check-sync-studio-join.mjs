// Sync Studio's "Join short syllables": a word sung in less than the threshold
// becomes one syllable, and "Keep English compound words split" leaves a split
// between two English words in place.
import { Buffer } from 'node:buffer';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = async (file) => {
  const out = await build({ entryPoints: [path.join(root, file)], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent', alias: { '@': root } });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
};
// Sync Studio's "Join short syllables": saved into the project, in the picked lines or the whole song.
{
  const A = await load('lib/sync-studio/advanced.ts');
  const u = (text, start, end, joinNext) => ({ text, start, end, ...(joinNext ? { joinNext: true } : {}) });
  const row = (id, words) => ({ id, words, start: words[0].start, end: words.at(-1).end, background: false });
  const project = { version: 1, title: 't', artist: 'a', updatedAt: 0, lines: [
    row('a', [u('beau', 0, 80, true), u('ti', 80, 120, true), u('ful', 120, 400), u('day', 400, 700)]),
    row('b', [u('o', 1000, 1030, true), u('oh', 1030, 1300)]),
    row('c', [u('un', 2000, 2020, true), u('synced', null, null)]),
  ] };
  assert.equal(A.joinShortSyllablesIn(project, null, 100).joins, 0, 'words longer than the threshold keep their syllables');
  const all = A.joinShortSyllablesIn(project, null, 401);
  assert.deepEqual(all.project.lines[0].words.map((w) => w.text), ['beautiful', 'day']);
  assert.deepEqual([all.project.lines[0].words[0].start, all.project.lines[0].words[0].end, all.project.lines[0].words[0].joinNext], [0, 400, undefined], 'the whole word, ending where it did');
  assert.deepEqual(all.project.lines[1].words.map((w) => w.text), ['ooh']);
  assert.equal(all.project.lines[2], project.lines[2], 'a word with an unsynced syllable is left alone');
  assert.deepEqual([all.words, all.joins], [2, 3]);
  const picked = A.joinShortSyllablesIn(project, [1], 401);
  assert.equal(picked.project.lines[0], project.lines[0], 'only the picked lines');
  assert.deepEqual(picked.project.lines[1].words.map((w) => w.text), ['ooh']);
  const none = A.joinShortSyllablesIn(project, null, 10);
  assert.equal(none.project, project, 'nothing short enough: the same project');
  assert.match(fs.readFileSync(path.join(root, 'components/sync-studio/advanced-panel.tsx'), 'utf8'), /joinShortSyllablesIn\(p, scope, ms, /, 'the Advanced panel offers it');
}

// "Keep English compound words split": a split between two English words stays; each side joins on its own.
{
  const C = await load('lib/sync-studio/compound-words.ts');
  for (const [a, b] of [['some', 'thing'], ['flat', 'line'], ['heart', 'break'], ['no', 'thing'], ['to', 'night'], ['in', 'side'], ['my', 'self'],
    ['up', 'stairs'], ['in', 'to'], ['night', 'mare'], ['sun', 'shine'], ['every', 'thing'], ['Some', 'one’s'], ['self-', 'destruction']]) {
    assert.ok(C.isCompoundSplit(a, b), `${a}·${b} is a compound split`);
  }
  for (const [a, b] of [['beau', 'tiful'], ['hel', 'lo'], ['mo', 'ney'], ['to', 'gether'], ['som', 'ething'], ['someth', 'ing'], ['बे', 'वफ़ा'], ['ca', 'fé']]) {
    assert.ok(!C.isCompoundSplit(a, b), `${a}·${b} is not a compound split`);
  }
  const A = await load('lib/sync-studio/advanced.ts');
  const u = (text, start, end, joinNext) => ({ text, start, end, ...(joinNext ? { joinNext: true } : {}) });
  const project = { version: 1, title: 't', artist: 'a', updatedAt: 0, lines: [{ id: 'a', background: false, start: 0, end: 1000, words: [
    u('some', 0, 90, true), u('th', 90, 130, true), u('ing', 130, 300), u('flat', 400, 500, true), u('line', 500, 600), u('beau', 600, 700, true), u('ti', 700, 750, true), u('ful', 750, 1000)] }] };
  const kept = A.joinShortSyllablesIn(project, null, 350, { keepCompounds: true }).project.lines[0].words.map((w) => w.text);
  assert.deepEqual(kept, ['some', 'thing', 'flat', 'line', 'beau', 'ti', 'ful'], 'compound halves stay apart (each judged on its own), the long word keeps its syllables');
  const all = A.joinShortSyllablesIn(project, null, 350).project.lines[0].words.map((w) => w.text);
  assert.deepEqual(all, ['something', 'flatline', 'beau', 'ti', 'ful'], 'without the box, compounds are judged like any word');
  assert.match(fs.readFileSync(path.join(root, 'components/sync-studio/advanced-panel.tsx'), 'utf8'), /joinShortSyllablesIn\(p, scope, ms, \{ keepCompounds \}\)/);
}

console.log('Sync Studio syllable joining checks passed: short words whole again, longer ones keep their syllables, picked lines only, unsynced words left alone, and English compound words kept split.');
