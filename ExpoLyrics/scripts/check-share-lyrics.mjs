import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { mountPlayer } from './test-support/behavior/player.cjs';

const require = createRequire(import.meta.url);
const CanvasKitInit = require('canvaskit-wasm/bin/full/canvaskit.js');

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
// Exercise share-card.ts against CanvasKit while mirroring @shopify/react-native-skia 2.14.0's
// JsiSkParagraphBuilder (which has no dispose() method, unlike JsiSkImage and JsiSkSurface).
const ck = await CanvasKitInit();
const fontProvider = ck.TypefaceFontProvider.Make();
fontProvider.registerFont(fs.readFileSync(fileURLToPath(new URL('../assets/fonts/InterDisplay-Bold.otf', import.meta.url))), 'KineSync Lyrics');
fontProvider.registerFont(fs.readFileSync(fileURLToPath(new URL('../assets/fonts/InterDisplay-Regular.otf', import.meta.url))), 'KineSync Lyrics');
const nativeSkia = {
  Skia: {
    ParagraphBuilder: {
      Make(style, fonts) {
        const pb = ck.ParagraphBuilder.MakeFromFontProvider(new ck.ParagraphStyle(style), fonts);
        return {
          addText(text) { pb.addText(text); return this; },
          build() {
            const p = pb.build();
            pb.delete();
            return {
              layout: width => p.layout(width),
              getHeight: () => p.getHeight(),
              paint: (canvas, x, y) => canvas.drawParagraph(p, x, y),
            };
          },
          reset: () => pb.reset(),
          addPlaceholder(...args) { pb.addPlaceholder(...args); return this; },
          pushStyle(textStyle) { pb.pushStyle(textStyle); return this; },
          pop() { pb.pop(); return this; },
        };
      },
    },
    Color: value => ck.parseColorString(value),
    PictureRecorder: () => new ck.PictureRecorder(),
    XYWHRect: (x, y, width, height) => ck.XYWHRect(x, y, width, height),
    Paint: () => new ck.Paint(),
    Surface: {
      Make(width, height) {
        const surface = ck.MakeSurface(width, height);
        if (!surface) return null;
        return {
          getCanvas: () => surface.getCanvas(),
          flush: () => surface.flush(),
          makeImageSnapshot() {
            const snapshot = surface.makeImageSnapshot();
            return {
              encodeToBytes: (format, quality) => snapshot.encodeToBytes(format, quality),
              dispose: () => snapshot.delete(),
            };
          },
          dispose: () => surface.dispose(),
        };
      },
    },
  },
  TextAlign: ck.TextAlign,
  ImageFormat: ck.ImageFormat,
};
const cardBundle = await build({
  entryPoints: [fileURLToPath(new URL('../components/share/share-card.ts', import.meta.url))],
  bundle: true, format: 'cjs', platform: 'node', write: false,
  external: ['@shopify/react-native-skia'],
  alias: { '@/lib/share/sticker-placement': fileURLToPath(new URL('../lib/share/sticker-placement.ts', import.meta.url)) },
});
const cardMod = { exports: {} };
new Function('require', 'module', 'exports', cardBundle.outputFiles[0].text)(
  id => id === '@shopify/react-native-skia' ? nativeSkia : require(id), cardMod, cardMod.exports);
const { prepareCard, composePhoto, encodePicture } = cardMod.exports;
const card = prepareCard({
  fonts: fontProvider,
  rows: [{ index: 0, text: 'Line one', translation: 'Translation one' }],
  translated: true, details: 'Song · Artist', align: ck.TextAlign.Center,
  color: '#FFFFFF', backing: '#23354A', size: 62,
});
assert.ok(card && card.width === 1080 && card.height > 0 && card.height <= 1920);
const png = encodePicture(card);
assert.deepEqual([...png.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
const photoSurface = ck.MakeSurface(640, 800);
photoSurface.getCanvas().clear(ck.parseColorString('#112233'));
const photo = photoSurface.makeImageSnapshot();
const composed = composePhoto(card, photo, DEFAULT_PLACEMENT);
assert.ok(composed.width > 0 && composed.height > 0);
const composedPng = encodePicture(composed);
assert.deepEqual([...composedPng.slice(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10]);
photo.delete();
photoSurface.dispose();
fontProvider.delete();
console.log('Share player navigation, selection, provenance, card PNG export and sticker bounds passed.');
