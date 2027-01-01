import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { mountPlayer } from './test-support/behavior/player.cjs';

async function load(name) {
  const result = await build({ entryPoints: [fileURLToPath(new URL('../lib/share/' + name + '.ts', import.meta.url))],
    bundle: true, format: 'esm', platform: 'node', write: false });
  return import('data:text/javascript;base64,' + Buffer.from(result.outputFiles[0].contents).toString('base64'));
}
const { shareRows, initialSelection, canShare } = await load('selection');
const { sceneSize, stickerRect, moveSticker, resizeSticker, DEFAULT_PLACEMENT } = await load('sticker-placement');
const lyrics = Array.from({ length: 20 }, (_, id) => ({
  lineStartTime: id * 1000, lineEndTime: (id + 1) * 1000,
  syllables: [{ text: 'Line ' + id, startTime: id * 1000, endTime: (id + 1) * 1000 }],
}));
const playback = { lyrics, lyricsSource: 'lrc-red', lyricsMetadata: {}, playbackMode: 'mobile',
  currentTrack: { id: 'fixture' }, anchorPositionMs: 7000, anchorMonotonicMs: 1000, isPlaying: true };
const routes = [], alerts = [];
const player = mountPlayer({ playback, router: { push: route => routes.push(route) },
  commands: { playbackCommands: { getSnapshot: () => ({}) } }, alert: (...args) => alerts.push(args) });
const open = () => player.find(node => node.props.onOpenShareMenu).props.onOpenShareMenu();
open();
assert.equal(routes[0].params.lines, '7,8,9,10,11,12');
for (const index of [4, 2]) player.find(node => node.type === 'RustLyricsView').props.onLineLongPress(lyrics[index]);
open();
assert.deepEqual({ ...routes[1].params }, { track: 'fixture', lines: '2,4' });
const rows = shareRows(lyrics);
assert.deepEqual(initialSelection(routes[1].params.lines, rows), [2, 4]);
assert.deepEqual(initialSelection('1,,1,-1,2.2,99', rows), [1]);
assert.equal(initialSelection(rows.map(row => row.index).join(','), rows).length, 12);
assert.deepEqual(shareRows([{ syllables: [] }, { syllables: [], backgroundSyllables: [{ text: ' Echo ' }],
  backgroundTranslatedText: ' Écho ' }]), [{ index: 1, text: 'Echo', translation: 'Écho' }]);
assert.equal(canShare(playback, playback, 'fixture'), true);
assert.equal(canShare(playback, playback, 'other'), false);
assert.equal(canShare(playback, { ...playback, lyrics: [...lyrics] }, 'fixture'), false);
const restricted = { ...playback, lyricsMetadata: { vault: { originalSource: 'spicy-lyrics' } } };
assert.equal(canShare(playback, restricted, 'fixture'), false);
assert.equal(canShare(restricted, playback, 'fixture'), false);
playback.lyricsMetadata = { spicyApi: { fetchedAt: 123 } };
open();
assert.equal(routes.length, 2);
assert.equal(alerts.at(-1)[0], 'Sharing unavailable');

for (const photo of [{ width: 3000, height: 4000 }, { width: 6000, height: 600 }, { width: 500, height: 500 }]) {
  const scene = sceneSize(photo, { width: 1080, height: 1920 });
  assert.ok(Math.max(scene.width, scene.height) <= 1920);
  const card = { width: 1080, height: 1920 };
  for (const factor of [0.01, 1, 20]) {
    const resized = resizeSticker(DEFAULT_PLACEMENT, factor, scene, card);
    const moved = moveSticker(resized, 5000, -3000, scene, card);
    const rect = stickerRect(moved, scene, card);
    assert.ok(rect.x >= -1e-6 && rect.y >= -1e-6);
    assert.ok(rect.x + rect.width <= scene.width + 1e-6 && rect.y + rect.height <= scene.height + 1e-6);
  }
}
console.log('Share player navigation, selection, provenance and sticker bounds passed.');
