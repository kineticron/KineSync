// The shared Sync Studio session controller, tapped through its scenarios
// (sync-studio-session-scenarios.mjs). Run from check-sync-studio.mjs.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { runSessionScenarios } from './sync-studio-session-scenarios.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const entry = `export { createStudioHistory } from './lib/sync-studio/history';
export { createStudioController, HOLD_END_MS } from './lib/sync-studio/session';
export { projectFromPlainText } from './lib/sync-studio/engine';
export { normalizeSyncStudioSettings, hearRange, learnHearEnd, hearEndTrim } from './lib/sync-studio/settings';`;
const bundled = await build({ stdin: { contents: entry, resolveDir: root, loader: 'ts' }, bundle: true, format: 'esm', platform: 'node',
  write: false, logLevel: 'silent', alias: { '@': root } });
const api = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString('base64')}`);
runSessionScenarios(api, assert);
// The Hear it offset: off until turned on, kept within ±1 s, and only moves where Hear it plays.
{
  const { normalizeSyncStudioSettings: normalize, hearRange } = api;
  const plain = normalize(null);
  assert.deepEqual([plain.hearOffsetEnabled, plain.hearOffsetMs], [false, 0]);
  assert.deepEqual(hearRange({ ...plain, hearOffsetMs: 200 }, 1000, 2000), { start: 1000, end: 2000 }, 'no offset while off');
  const on = normalize({ hearOffsetEnabled: true, hearOffsetMs: -250 });
  assert.deepEqual(hearRange(on, 1000, 2000), { start: 750, end: 1750 });
  assert.deepEqual(hearRange(on, 100, 400), { start: 0, end: 150 }, 'never before the song starts');
  assert.equal(normalize({ hearOffsetMs: 5000 }).hearOffsetMs, 1000);
  assert.equal(normalize({ hearOffsetEnabled: 'yes' }).hearOffsetEnabled, false);
  // Stopping earlier: only with the offset on, and never shorter than a sliver.
  const trimmed = normalize({ hearOffsetEnabled: true, hearOffsetMs: 0, hearEndTrimMs: 150 });
  assert.deepEqual(hearRange(trimmed, 1000, 2000), { start: 1000, end: 1850 });
  assert.deepEqual(hearRange(trimmed, 1000, 1100), { start: 1000, end: 1050 });
  assert.deepEqual(hearRange({ ...trimmed, hearOffsetEnabled: false }, 1000, 2000), { start: 1000, end: 2000 });
  assert.equal(normalize({ hearEndTrimMs: -20 }).hearEndTrimMs, 0);
  // Auto: the stop delay learned from presses; the value set by hand until something is learned, or with Auto off.
  const { learnHearEnd, hearEndTrim } = api;
  let auto = normalize({ hearOffsetEnabled: true, hearEndTrimMs: 40 });
  assert.equal(auto.hearEndAuto, true, 'Auto by default');
  assert.equal(hearEndTrim(auto), 40, 'nothing learned yet');
  auto = { ...auto, ...learnHearEnd(auto, 200) };
  assert.deepEqual([auto.hearEndLearnedMs, auto.hearEndSamples], [200, 1], 'the first press counts fully');
  auto = { ...auto, ...learnHearEnd(auto, 100) };
  assert.equal(auto.hearEndLearnedMs, 150, 'then an average of recent presses');
  assert.equal(learnHearEnd(auto, 4000), null, 'impossible readings are left out');
  assert.equal(learnHearEnd(auto, -300), null);
  assert.deepEqual(hearRange(auto, 1000, 2000), { start: 1000, end: 1850 });
  assert.equal(hearEndTrim({ ...auto, hearEndAuto: false }), 40);
  for (let i = 0; i < 40; i++) auto = { ...auto, ...learnHearEnd(auto, 300) };
  assert.ok(auto.hearEndLearnedMs > 290, 'old presses fade out');
}
console.log('Sync Studio session checks passed: carrying into the next line, Last G, Hold, picked units, End, restarts, rewind, tap offset, lines stage, slide passes, leaving, settings, Hear it offset.');
