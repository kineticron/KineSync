import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { mountPlayer } from './test-support/behavior/player.cjs';
import { loadShareSkia } from './test-support/share-skia.cjs';

const require = createRequire(import.meta.url);
const kit = await loadShareSkia();
const { shareRows, startRow, toggleRow, skipsLines, canExport, MAX_LINES } = kit.load('lib/share/selection.ts');
const { videoTimeline, paceLines, DOT_SPEED } = kit.load('lib/share/timeline.ts');
const line = (text, start, end, extra = {}) => ({ lineStartTime: start, lineEndTime: end,
  syllables: [{ text, startTime: start, endTime: end }], ...extra });
const lyrics = Array.from({ length: 20 }, (_, id) => line('Line ' + id, id * 1000, (id + 1) * 1000));

// Player: Share opens over the lyrics with a copy of the song, and the renderer rests meanwhile.
const alerts = [];
const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
const playback = { lyrics, lyricsSource: 'lrc-red', lyricsMetadata: {}, playbackMode: 'mobile', holdToShare: true,
  currentTrack: { id: 'fixture', title: 'Song', artist: 'Band' }, anchorPositionMs: 7000, anchorMonotonicMs: 1000, isPlaying: true };
const player = mountPlayer({ playback, commands: { playbackCommands: { getSnapshot: () => ({}) } },
  alert: (...args) => alerts.push(args) });
const sheet = () => player.draw().find(node => node.type === 'ShareSheet');
const renderer = () => player.find(node => node.type === 'RustLyricsView').props;
const shareButton = () => player.find(node => node.props.onOpenShareMenu).props.onOpenShareMenu();
const hold = async index => { renderer().onLineLongPress(lyrics[index]); await settle(); };

assert.equal(sheet(), undefined);
assert.equal(renderer().active, true);
shareButton();
await settle();
const opened = sheet().props.source;
assert.deepEqual([opened.title, opened.artist, opened.position, opened.held], ['Song', 'Band', 7000, undefined]);
assert.equal(renderer().active, false);
playback.currentTrack = { id: 'next', title: 'Next song', artist: 'Other' };
playback.lyrics = [line('Other words', 0, 900)];
assert.equal(sheet().props.source, opened, 'the next song leaves an open share alone');
assert.equal(opened.lyrics, lyrics);
sheet().props.close();
assert.equal(sheet(), undefined);
assert.equal(renderer().active, true);

Object.assign(playback, { lyrics, currentTrack: { id: 'fixture', title: 'Song', artist: 'Band' } });
await hold(4);
assert.equal(sheet().props.source.held, lyrics[4]);
sheet().props.close();
playback.holdToShare = false;
player.draw();
assert.equal(renderer().onLineLongPress, undefined, 'the setting turns the two second hold off');
playback.lyricsMetadata = { spicyApi: { fetchedAt: 123 } };
shareButton();
await settle();
assert.equal(sheet(), undefined);
assert.equal(alerts.at(-1)[0], 'Sharing unavailable');
assert.equal(canExport(playback), false);
assert.equal(canExport({ lyricsSource: 'lrc-red', lyricsMetadata: { vault: { originalSource: 'spicy-lyrics' } } }), false);
assert.equal(canExport({ lyricsSource: 'lrc-red', lyricsMetadata: {} }), true);

// Selection: starts at the held or current line, keeps song order, remembers what was skipped.
const gappy = [line('', 0, 500), ...lyrics];
const rows = shareRows(gappy);
assert.equal(rows.length, 20, 'empty lines are not offered');
assert.equal(startRow(rows, gappy, 7500), 7);
assert.equal(startRow(rows, gappy, 7500, lyrics[3]), 3);
assert.equal(startRow(rows, gappy, 0, gappy[0]), 0, 'an empty line starts at the next one');
assert.equal(startRow(rows, gappy, 7500, line('Old copy', 0, 1)), 7, 'a line from replaced lyrics falls back to the one being sung');
const pause = [line('Before', 5000, 8000), line('After', 30000, 33000)];
assert.deepEqual([0, 15000, 29000, 31000, 60000].map(time => startRow(shareRows(pause), pause, time)), [0, 0, 0, 1, 1]);
const duet = [line('Lead', 10000, 20000), line('Duet', 12000, 14000), line('Next', 25000, 28000)];
assert.deepEqual([13000, 18000, 22000].map(time => startRow(shareRows(duet), duet, time)), [0, 0, 1], 'a line still being sung wins over one that ended');
const partly = [line('A', 0, 5000), line('B', 5000, 10000), line('C', 0, 0), line('D', 15000, 20000)];
assert.equal(startRow(shareRows(partly), partly, 7000), 1);
const plain = [line('One', 0, 0), line('Two', 0, 0)];
assert.equal(startRow(shareRows(plain), plain, -1), 0, 'plain lyrics start at the top');
assert.deepEqual([5, 2, 3].reduce(toggleRow, []), [2, 3, 5]);
assert.deepEqual(toggleRow([2, 3, 5], 3), [2, 5]);
assert.deepEqual([2, 3, 5].map((_, at) => skipsLines([2, 3, 5], at)), [false, false, true]);
assert.equal(rows.reduce((all, _, row) => toggleRow(all, row), []).length, MAX_LINES);
assert.equal(shareRows([{ syllables: [], backgroundSyllables: [{ text: ' Echo ' }] }])[0].text, 'Echo');

// Video time: short breaks play as they are, long ones become dots at three times the speed.
const clip = videoTimeline([line('a', 10000, 12000), line('b', 14000, 15000), line('c', 21000, 22000), line('d', 90000, 91000)]);
assert.equal(DOT_SPEED, 3);
assert.deepEqual(clip.rows.map(row => row.gap), [0, 0, 6000, 12000]);
assert.equal(clip.rows[1].start - clip.rows[0].end, 2000);
assert.equal(clip.rows[2].start - clip.rows[2].dotsAt, 2000, 'a 6 second break takes 2 seconds');
assert.equal(clip.rows[3].start - clip.rows[3].dotsAt, 4000, 'a skipped verse never takes longer than 4');
for (const row of clip.rows) assert.ok(row.end > row.start && row.start >= row.dotsAt);
assert.ok(clip.duration > clip.rows[3].end);
const paced = paceLines(shareRows([line('No timing here', 0, 0), line('Or here', 0, 0)]));
assert.ok(paced[0].lineEndTime > paced[0].lineStartTime && paced[1].lineStartTime >= paced[0].lineEndTime);

// Drawing: the same scene feeds the preview and both exports.
const { buildShareScene } = kit.load('components/share/share-scene.ts');
const { makeKawarpEffects, makeKawarpTexture } = kit.load('components/lyrics/kawarp-texture.ts');
const { resolveAlbumColors } = kit.load('components/lyrics/use-lyric-theme.ts');
const { defaultTheme } = kit.load('lib/lyric-theme.ts');
const cover = kit.image('assets/images/R.png'), effects = makeKawarpEffects();
const art = { cover, texture: makeKawarpTexture(cover, effects), warp: effects.warp, logo: kit.image('assets/images/share-watermark.png') };
const solid = { ...defaultTheme, dynamic: false, staticStyle: 'solid', tint: '#203040' };
const scene = (look, extra = {}) => buildShareScene({ fonts: kit.fonts, theme: resolveAlbumColors(solid), art, translated: false,
  title: 'Song', artist: 'Band', lines: lyrics.slice(0, 3), skipped: [false, false, false], ...extra,
  look: { kind: 'photo', transparent: false, details: true, watermark: 1, ...look } });
const pixels = image => image.readPixels(0, 0, { width: image.width(), height: image.height(),
  colorType: kit.api.ColorType.RGBA_8888, alphaType: kit.api.AlphaType.Unpremul });
const draw = (made, time = 0) => pixels(kit.render(made, time, 0.25));
const changed = (a, b) => a.reduce((sum, value, i) => sum + (Math.abs(value - b[i]) > 8 ? 1 : 0), 0);

const photo = scene({});
assert.deepEqual([photo.width, photo.height, photo.duration], [1080, 1080, 0]);
const full = draw(photo);
assert.deepEqual([...full.slice(0, 4)], [0x20, 0x30, 0x40, 255]);
const clear = draw(scene({ transparent: true, details: false, watermark: 0 }));
assert.equal(clear[3], 0, 'a transparent photo has no background');
assert.ok(clear.some((value, i) => i % 4 === 3 && value === 255), 'its words stay solid');
assert.ok(changed(full, draw(scene({ watermark: 0 }))) > 200, 'hiding the watermark removes it');
assert.ok(changed(full, draw(scene({ details: false }))) > 200, 'song details can be hidden');
assert.ok(scene({}, { skipped: [false, true, true], lines: lyrics.slice(0, 9).filter((_, i) => i % 4 === 0) }).height >= 1080);
assert.ok(scene({}, { lines: lyrics.slice(0, 12), skipped: Array(12).fill(true) }).height <= 1920, 'a long photo zooms out');

const clipScene = scene({ kind: 'video', transparent: true }, { lines: [lyrics[0], lyrics[1], line('Later words', 12000, 14000)] });
assert.deepEqual([clipScene.width, clipScene.height], [1080, 1080], 'videos are square');
assert.ok(clipScene.duration > 5000);
const first = draw(clipScene, 900);
assert.equal(first[3], 255, 'a video always has a background');
const later = draw(clipScene, 4200);
assert.ok(changed(first, later) > 200, 'the video moves');
assert.equal(changed(first, draw(clipScene, 900)), 0, 'playing it again draws the same frame');

// Encoding: every frame reaches the encoder in order, and the encoder has no way to take sound.
const sent = [];
const files = new Set();
const cached = [`KineSync-${Date.now() - 7_200_000}.mp4`, `KineSync-${Date.now() - 1000}.png`, 'cover.png', 'KineSync-backup.json']
  .map(name => ({ name, delete() { files.add(name); } }));
const native = { start: async (...args) => sent.push(['start', ...args]), append: frame => sent.push(['frame', frame.length]),
  ready: async () => {}, finish: async () => sent.push(['finish']), cancel: async () => sent.push(['cancel']) };
const surface = { getCanvas: () => ({ clear() {}, readPixels: (x, y, info, into) => into }), flush() {}, dispose() { sent.push(['freed']); },
  makeImageSnapshot: () => ({ encodeToBytes: () => 'the photo', dispose() {} }) };
const { buildSync } = require('esbuild');
const code = buildSync({ entryPoints: [new URL('../components/share/share-export.ts', import.meta.url).pathname.replace(/^\/([A-Z]:)/i, '$1')],
  bundle: false, format: 'cjs', write: false }).outputFiles[0].text;
const exporter = { exports: {} };
const app = { currentState: 'active' };
new Function('require', 'module', 'exports', code)(id => ({
  '@shopify/react-native-skia': { ...kit.api, Skia: { Color: () => 0, Surface: { Make: () => surface, MakeOffscreen: () => surface } } },
  expo: { requireOptionalNativeModule: () => native },
  'expo-file-system': {
    Paths: {},
    Directory: class { list() { return cached; } },
    File: class {
      uri = 'file:///clip.mp4'; exists = true;
      delete() { files.add('deleted'); }
      write() { return new Promise(() => {}); }
      writeSync(bytes) { files.add(bytes); }
    },
  },
  'react-native': { AppState: app, Platform: { OS: 'ios' } },
  '@/components/lyrics/kawarp-texture': {},
})[id], exporter, exporter.exports);
const { exportPhoto, exportVideo } = exporter.exports;
const times = [];
const tiny = { width: 4, height: 4, duration: 200, draw: (_, time) => times.push(Math.round(time)) };
const percents = [];
assert.ok(await exportVideo(tiny, value => percents.push(value), () => false));
assert.deepEqual(times, [0, 33, 67, 100, 133, 167]);
assert.deepEqual(sent.map(([name]) => name), ['start', ...Array(6).fill('frame'), 'finish', 'freed']);
assert.deepEqual(sent[0].slice(2, 4), [4, 30]);
assert.equal(percents.at(-1), 100);
assert.deepEqual([...files], [cached[0].name], 'only share files over an hour old are cleared');
sent.length = 0;
assert.equal(await exportVideo(tiny, () => {}, () => sent.length > 2), null, 'stopping leaves no video');
assert.deepEqual(sent.slice(-2).map(([name]) => name), ['freed', 'cancel']);
assert.ok(files.has('deleted'));
app.currentState = 'background';
await assert.rejects(exportVideo(tiny, () => {}, () => false), /Keep KineSync open/);

files.clear();
exportPhoto(tiny);
assert.ok(files.has('the photo'), 'a photo is on disk before it is shared');

console.log('Share opening, selection, gaps, video timing, photo and video drawing, and silent encoding passed.');
