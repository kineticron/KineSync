/* global __dirname */
// Share looks drawn with Skia's real CPU backend (CanvasKit): clear backgrounds,
// the song details on and off, lyrics over a photo, and lines that scroll away.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { buildSync } = require('esbuild');
const CanvasKitInit = require('canvaskit-wasm/bin/full/canvaskit.js');
const root = path.resolve(__dirname, '..');

// React Native pieces the card's shared lyric modules import but never call here.
const stub = new Proxy(function stub() {}, { get: (_, key) => (key === '__esModule' ? false : stub), apply: () => stub, construct: () => stub });
const react = { memo: (fn) => fn, createContext: () => ({}), useMemo: (fn) => fn(), useCallback: (fn) => fn, useRef: (value) => ({ current: value }),
  useState: (value) => [value, () => {}], useEffect: () => {}, useContext: () => null };

function load(contents, dependencies) {
  const source = buildSync({
    stdin: { contents, resolveDir: root, loader: 'ts' }, bundle: true, platform: 'node', format: 'cjs', write: false, logLevel: 'silent',
    external: ['@shopify/react-native-skia', 'react', 'react/jsx-runtime', 'react-native', 'react-native-*', 'expo-*', '@shopify/flash-list'],
  }).outputFiles[0].text;
  const module = { exports: {} };
  const requireDependency = (name) => Object.hasOwn(dependencies, name) ? dependencies[name]
    : /^(react-native|expo-|@shopify\/flash-list)/.test(name) ? stub : require(name);
  // The same JavaScript realm as CanvasKit, which checks arrays with instanceof.
  vm.runInThisContext(`(function (module, exports, require) {${source}\n})`)(module, module.exports, requireDependency);
  return module.exports;
}

(async () => {
  const kit = await CanvasKitInit({ locateFile: (file) => path.join(path.dirname(require.resolve('canvaskit-wasm/bin/full/canvaskit.js')), file) });
  const adapter = load(['export { JsiSkApi } from "./node_modules/@shopify/react-native-skia/src/skia/web/JsiSkia";',
    'export * from "./node_modules/@shopify/react-native-skia/src/skia/types";'].join('\n'), {});
  const Skia = adapter.JsiSkApi(kit);
  const share = load(['export * from "./components/share/share-card";', 'export * from "./components/share/share-scene";',
    'export * from "./lib/share/share-timeline";'].join('\n'),
  { '@shopify/react-native-skia': { ...adapter, Skia }, react, 'react/jsx-runtime': { jsx: () => null, jsxs: () => null, Fragment: 'Fragment' } });

  const fonts = Skia.TypefaceFontProvider.Make();
  for (const file of ['SF-Pro-Display-Regular.otf', 'SF-Pro-Display-Bold.otf']) {
    const data = Skia.Data.fromBytes(new Uint8Array(fs.readFileSync(path.join(root, 'assets/fonts', file))));
    fonts.registerFont(Skia.Typeface.MakeFreeTypeFaceFromData(data), 'SF Pro Display');
  }
  const solid = (width, height, color) => {
    const surface = Skia.Surface.Make(width, height);
    surface.getCanvas().clear(Skia.Color(color));
    surface.flush();
    return surface.makeImageSnapshot();
  };
  const art = solid(64, 64, '#7a3cff');
  const photo = solid(1600, 1200, '#2080ff');
  const words = (text, start) => text.split(' ').map((word, index, all) =>
    ({ text: word + (index < all.length - 1 ? ' ' : ''), startTime: start + index * 400, endTime: start + (index + 1) * 400 }));
  const lyrics = ['First line of words', 'Second line of words', 'Third line of words', 'Fourth line of words'].map((text, index) => {
    const syllables = words(text, 1000 + index * 3000);
    return { lineStartTime: syllables[0].startTime, lineEndTime: syllables.at(-1).endTime, syllables };
  });
  const lines = share.shareLines(lyrics, 0, 3, {});
  const card = (options) => share.prepareCard({ width: 540, maxHeight: 960, art, logo: null, title: 'Song', artist: 'Artist', lines, fonts, mode: 'picture', ...options });
  const pixels = (frame, time = null) => {
    const image = share.renderFrameImage(frame, time);
    const data = image.readPixels(0, 0, { width: frame.width, height: frame.height, colorType: adapter.ColorType.RGBA_8888, alphaType: adapter.AlphaType.Unpremul });
    return { at: (x, y) => Array.from(data.slice((Math.round(y) * frame.width + Math.round(x)) * 4, (Math.round(y) * frame.width + Math.round(x)) * 4 + 4)), data };
  };

  // The card is opaque; a clear background leaves the corners transparent and keeps the text.
  const plain = card({});
  assert.equal(pixels(share.cardFrame(plain)).at(2, 2)[3], 255, 'the card has a solid background');
  const clear = card({ clear: true });
  const clearPixels = pixels(share.cardFrame(clear));
  assert.equal(clearPixels.at(2, 2)[3], 0, 'a clear picture is transparent where nothing is drawn');
  let opaque = 0;
  for (let i = 3; i < clearPixels.data.length; i += 4) if (clearPixels.data[i] > 200) opaque++;
  assert.ok(opaque > 500, 'the lyrics are still drawn on a clear background');

  // Without the details the lyrics start near the top and the card is shorter.
  const bare = card({ details: false });
  assert.ok(bare.area.top < plain.area.top && bare.height < plain.height, 'no header: lyrics move up, the card shrinks');

  // Over a photo: the photo's shape, the photo around the lyrics.
  const onPhoto = share.shareFrame(clear, 'photo', photo, { x: 0.5, y: 0.5, scale: 0.6 }, { width: 1080, height: 1920 });
  assert.deepEqual([onPhoto.width, onPhoto.height], [1440, 1072], 'a landscape photo keeps its shape');
  assert.deepEqual(pixels(onPhoto).at(4, 4), [32, 128, 255, 255], 'the photo shows around the lyrics');
  assert.equal(share.effectiveBackground({ background: 'photo', details: true, flow: 'stay' }, 'picture', null), 'card', 'no photo yet: the card');
  // A colour panel behind the lyrics: on the photo, see-through by its opacity; on a clear background, solid where asked.
  const place = { x: 0.5, y: 0.5, scale: 0.6 };
  const backed = share.shareFrame(clear, 'photo', photo, place, { width: 1080, height: 1920 }, { color: '#FF0000', opacity: 0.5 });
  const inner = { x: Math.round(backed.width / 2), y: Math.round(backed.height / 2 - 0.3 * backed.width * clear.height / clear.width + 4) };
  const mixed = pixels(backed).at(inner.x, inner.y);
  assert.ok(Math.abs(mixed[0] - 144) <= 6 && Math.abs(mixed[2] - 128) <= 6, `half red over the blue photo: ${mixed}`);
  assert.deepEqual(pixels(backed).at(4, 4), [32, 128, 255, 255], 'the photo outside the panel is untouched');
  const sticker = share.shareFrame(clear, 'clear', null, place, { width: 1080, height: 1920 }, { color: '#00FF00', opacity: 1 });
  assert.deepEqual(pixels(sticker).at(Math.round(clear.width / 2), 4), [0, 255, 0, 255], 'clear background: a solid green panel');
  assert.equal(pixels(sticker).at(0, 0)[3], 0, 'its rounded corner stays clear');
  assert.equal(share.lookBacking({ backingColor: '#00FF00', backingOpacity: 1 }, 'card'), null, 'never on the card itself');
  assert.equal(share.lookBacking({ backingColor: null, backingOpacity: 1 }, 'photo'), null, 'no colour chosen: no panel');
  assert.equal(share.mixHex([[255, 0, 0], [0, 0, 255]]), '#800080', 'mixing colours averages them');
  // Text size on Photo and Clear: bigger lyrics make a taller card, smaller a shorter one; never on the card itself.
  const sized = (textScale) => card({ clear: true, textScale });
  assert.ok(sized(1.5).height > sized(1).height && sized(0.6).height < sized(1).height, 'text size changes the card');
  assert.equal(share.cardLook({ ...share.DEFAULT_LOOK, textScale: 1.5 }, 'card').textScale, 1, 'the card keeps its own size');
  assert.equal(share.cardLook({ ...share.DEFAULT_LOOK, textScale: 1.5 }, 'photo').textScale, 1.5);
  assert.equal(share.effectiveBackground({ background: 'clear', details: true, flow: 'stay' }, 'video', photo), 'card', 'videos cannot be clear');

  // Scroll: the current line glides to the top; sung lines leave the lyrics area.
  const video = (flow) => card({ mode: 'video', width: 720, maxHeight: 1280, flow, animated: false });
  const scrolling = video('scroll');
  assert.equal(share.scrollOffset(scrolling, 500), 0, 'before the first line nothing moves');
  assert.equal(share.scrollOffset(scrolling, 7000 + 1000), scrolling.items[2].top, 'the third line sits at the top once it has started');
  // At the end, 'stay' still shows the fourth line in its place; 'scroll' has moved it to the top, so its place is empty.
  const lastLineY = scrolling.area.top + scrolling.items[3].top + scrolling.items[3].height / 2;
  const row = (frame, time) => { const p = pixels(frame, time); let lit = 0; for (let x = 0; x < frame.width; x++) if (p.at(x, lastLineY)[0] > 150) lit++; return lit; };
  assert.ok(row(share.cardFrame(video('stay')), 11500) > 20, 'stay: the last line is where it started');
  assert.equal(row(share.cardFrame(scrolling), 11500), 0, 'scroll: the last line has moved up to the top');
  // Alignment: the lyrics' ink sits left, centred or right; clear cards keep only a thin margin.
  const inkSpan = (frame) => { const p = pixels(frame); let min = frame.width, max = 0;
    for (let y = 0; y < frame.height; y++) for (let x = 0; x < frame.width; x++) if (p.data[(y * frame.width + x) * 4 + 3] > 200) { min = Math.min(min, x); max = Math.max(max, x); }
    return { min, max }; };
  const aligned = (align) => inkSpan(share.cardFrame(card({ clear: true, details: false, align })));
  const left = aligned('left'), centre = aligned('center'), right = aligned('right');
  assert.ok(left.min < 540 * 0.06, 'clear, left: the text starts near the edge');
  assert.ok(right.max > 540 * 0.94, 'clear, right: the text ends near the edge');
  assert.ok(Math.abs((centre.min + centre.max) / 2 - 270) < 6, 'centred text is centred');

  // Text colour without the card: the lyrics take the colour; the album swatch comes from the art.
  const coloured = pixels(share.cardFrame(card({ clear: true, details: false, textColor: '#FF0000' })));
  let red = 0, other = 0;
  for (let i = 0; i < coloured.data.length; i += 4) if (coloured.data[i + 3] > 230) {
    if (coloured.data[i] > 200 && coloured.data[i + 1] < 60 && coloured.data[i + 2] < 60) red++; else other++;
  }
  assert.ok(red > 500 && red > other * 4, 'red text is drawn red');
  assert.equal(share.albumColor(art), '#7A3CFF', 'the album colour is the art\'s most vivid colour');
  assert.equal(share.TEXT_COLORS.length, 12);

  // Next lines only: three short lines at a time, so the lyrics take less room, and the window moves with the song.
  const windowed = card({ mode: 'video', width: 720, maxHeight: 1280, flow: 'stay', nextOnly: true, animated: false });
  assert.deepEqual(windowed.windowEnds, [2, 3, 3, 3], 'each line shows with the next two that fit');
  assert.ok(windowed.height < video('stay').height, 'the lyrics take less room than all the lines');
  // On a clear background every drawn line shows in the alpha channel, sung or not.
  const drawn = (options) => { const p = pixels(share.cardFrame(card({ mode: 'video', width: 720, maxHeight: 1280, animated: false, clear: true, details: false, ...options })), 500);
    let count = 0; for (let i = 3; i < p.data.length; i += 4) if (p.data[i] > 60) count++; return count; };
  const all = drawn({ flow: 'stay' });
  const next = drawn({ flow: 'stay', nextOnly: true });
  assert.ok(next < all * 0.9 && next > all * 0.5, 'before the song moves on, three of the four lines show');
  // Scrolling lines: the current line and the whole lines after it that fit in four rows.
  const longWords = (text, index) => { const syllables = words(text, 1000 + index * 6000);
    return { lineStartTime: syllables[0].startTime, lineEndTime: syllables.at(-1).endTime, syllables }; };
  const wrapped = share.shareLines(['A long made up line that wraps onto a second row', 'Another made up line that also wraps onto two rows',
    'One more made up line long enough to wrap as well', 'Short end'].map(longWords), 0, 3, {});
  const scrollWindow = share.prepareCard({ width: 540, maxHeight: 960, art, logo: null, title: 'Song', artist: 'Artist', lines: wrapped, fonts, mode: 'video', flow: 'scroll', animated: false });
  assert.equal(scrollWindow.items[0].main.getLineMetrics().length, 2, 'the test lines wrap onto two rows');
  assert.deepEqual(scrollWindow.windowEnds, [1, 2, 3, 3], 'a two-row line shows with the next two-row line, never a part of a third');
  assert.ok(scrollWindow.area.height < scrollWindow.items.at(-1).top + scrollWindow.items.at(-1).height, 'the card fits the window, not every line');
  assert.equal(share.cardLook({ background: 'photo', details: false, flow: 'scroll', nextOnly: true }, 'photo').nextOnly, false, 'next lines only goes with lines that stay');
  console.log('Share look checks passed: clear background, details off, lyrics over a photo, scrolling lines, next lines only, alignment, text colour, colour behind the lyrics, text size.');
})().catch((error) => { console.error(error); process.exit(1); });
