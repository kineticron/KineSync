// "Ask Gemini" in Sync Studio (lib/sync-studio/ask-gemini.ts): what Gemini is
// told, checking its commands with the parser, sending broken ones back once,
// and running several as one edit. Gemini itself is a stand-in here.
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
const G = await load('lib/sync-studio/ask-gemini.ts');
const C = await load('lib/sync-studio/commands.ts');

const row = (spec, extra = {}) => ({
  id: `r${Math.random()}`, background: false, ...extra,
  words: spec.map(([text, start, end], i) => ({ text: i < spec.length - 1 ? `${text} ` : text, start, end })),
  start: spec[0][1], end: spec.at(-1)[2],
});
const song = { version: 1, title: 'Song', artist: 'Artist', updatedAt: 0, lines: [
  row([['Oh', 1000, 1300], ['yeah', 1300, 1600]]),
  row([['Hold', 3000, 3400], ['on', 3400, 3800]]),
  { id: 'b', background: false, instrumental: true, words: [], start: 4000, end: null },
  row([['Oh', 9000, 9300], ['yeah', 9300, 9600]], { oppositeAligned: true }),
] };

// What Gemini sees: numbers, text, kind, start; no audio.
const described = G.describeSong(song, { selection: [1] });
assert.deepEqual(described.selected, [2]);
assert.deepEqual(described.lines[2], { n: 3, text: '(instrumental break)', kind: 'break', synced: false, start: '0:04.00' });
assert.equal(described.lines[3].duet, true);
assert.equal(described.lines[0].start, '0:01.00');

// A stand-in Gemini that answers from a script, recording what it was sent.
const fake = (answers) => {
  const calls = [];
  const send = async (model, body) => {
    calls.push({ model, body });
    const next = answers.shift();
    if (next instanceof Error) throw next;
    return JSON.stringify(next);
  };
  return { send, calls };
};

// Good commands come back with their previews; nothing runs.
{
  const { send, calls } = fake([{ commands: ['lines *1*: shift +100ms', 'words "yeah" in all lines: move end +50ms'], note: 'Moves the "Oh yeah" lines.' }]);
  const out = await G.askForCommands(song, 'move the oh yeah lines later', send, {});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].model, G.ASK_MODELS[0]);
  const asked = JSON.parse(calls[0].body.contents[0].parts[0].text);
  assert.equal(asked.request, 'move the oh yeah lines later');
  assert.equal(asked.song.lines.length, 4);
  assert.match(calls[0].body.systemInstruction.parts[0].text, /\[word part of\] lines \[filters\] : action/);
  assert.equal(out.note, 'Moves the "Oh yeah" lines.');
  assert.deepEqual(out.commands[0].preview.lines, [0, 3]);
  assert.deepEqual([out.commands[1].preview.ok, out.commands[1].preview.words], [true, 2]);
}

// A command that does not parse goes back once, with the error; the fixed answer replaces it.
{
  const { send, calls } = fake([
    { commands: ['lines 1-2: shfit +1s'], note: 'Moves them.' },
    { commands: ['lines 1-2: shift +1s'], note: 'Moves lines 1 and 2 a second later.' },
  ]);
  const out = await G.askForCommands(song, 'move the first two lines a second later', send, {});
  assert.equal(calls.length, 2);
  assert.match(calls[1].body.contents[2].parts[0].text, /shfit.*Did you mean “shift”/s);
  assert.deepEqual(out.commands.map((entry) => [entry.text, entry.preview.ok]), [['lines 1-2: shift +1s', true]]);
}

// A command that reaches no lines is not sent back (it parses).
{
  const { send, calls } = fake([{ commands: ['lines containing "zzz": flag'], note: '' }]);
  const out = await G.askForCommands(song, 'flag zzz', send, {});
  assert.equal(calls.length, 1);
  assert.match(out.commands[0].preview.error, /No lines match/);
}

// The first model failing: the next one answers.
{
  const { send, calls } = fake([new Error('Gemini answered 503.'), { commands: ['all lines: flag'], note: 'Flags all.' }]);
  const out = await G.askForCommands(song, 'flag everything', send, {});
  assert.deepEqual(calls.map((call) => call.model), G.ASK_MODELS);
  assert.equal(out.commands.length, 1);
}
await assert.rejects(G.askForCommands(song, '   ', async () => '{}', {}), /Say what to change/);

// Several commands as one edit: each on the result of the one before; a failing one is skipped and named.
{
  const out = G.runCommands(song, ['line 1: shift +100ms', 'lines 9: flag', 'line 2: flag'], {}, C.runCommand);
  assert.equal(out.project.lines[0].words[0].start, 1100);
  assert.equal(out.project.lines[1].flagged, true);
  assert.equal(out.done.length, 2);
  assert.match(out.failed[0], /^lines 9: flag: There are 4 lines/);
}

// The phone's HTTP sender: the REST endpoint with the key, and the answer's text.
{
  let seen = null;
  const fetcher = async (url, init) => { seen = { url, init }; return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"commands":[],"note":"x"}' }] } }] }) }; };
  const text = await G.geminiOverHttp('KEY123', fetcher)('gemini-3.5-flash', { a: 1 });
  assert.equal(text, '{"commands":[],"note":"x"}');
  assert.match(seen.url, /models\/gemini-3\.5-flash:generateContent\?key=KEY123$/);
  assert.equal(seen.init.body, '{"a":1}');
  const failing = async () => ({ ok: false, status: 429 });
  await assert.rejects(G.geminiOverHttp('K', failing)('m', {}), /429/);
}

console.log('Sync Studio Ask Gemini checks passed: what Gemini sees, commands checked by the parser, one retry for broken ones, model fallback, running several as one edit, the HTTP sender.');
