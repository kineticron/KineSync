/* The real React Native Skia API over CanvasKit, so share drawings can be rendered on a computer. */
const fs = require('node:fs');
const path = require('node:path');
const { buildSync } = require('esbuild');

const app = path.resolve(__dirname, '../..');

async function loadShareSkia() {
  const ck = await require('canvaskit-wasm/bin/full/canvaskit.js')();
  const { JsiSkApi } = require('@shopify/react-native-skia/lib/commonjs/skia/web/JsiSkia.js');
  const { JsiSkParagraph } = require('@shopify/react-native-skia/lib/commonjs/skia/web/JsiSkParagraph.js');
  const { JsiSkFont } = require('@shopify/react-native-skia/lib/commonjs/skia/web/JsiSkFont.js');
  // CanvasKit offers shaped lines instead of the native glyph visitor. Same glyphs, other shape.
  JsiSkParagraph.prototype.extendedVisit = function (visit) {
    this.ref.getShapedLines().forEach((line, index) => line.runs.forEach(run => {
      const font = new ck.Font(run.typeface, run.size);
      const bounds = font.getGlyphBounds(run.glyphs);
      visit(index, { glyphs: Array.from(run.glyphs), origin: { x: 0, y: 0 }, font: new JsiSkFont(ck, font),
        positions: Array.from(run.glyphs, (_, i) => ({ x: run.positions[i * 2], y: run.positions[i * 2 + 1] })),
        bounds: Array.from(run.glyphs, (_, i) => ({ x: bounds[i * 4], y: bounds[i * 4 + 1],
          width: bounds[i * 4 + 2] - bounds[i * 4], height: bounds[i * 4 + 3] - bounds[i * 4 + 1] })) });
    }));
  };
  const Skia = JsiSkApi(ck);
  const api = { ...require('@shopify/react-native-skia/lib/commonjs/skia/types'), Skia,
    createPicture(draw, bounds) {
      const recorder = Skia.PictureRecorder();
      draw(recorder.beginRecording(bounds ?? Skia.XYWHRect(0, 0, 2000, 2000)));
      return recorder.finishRecordingAsPicture();
    } };
  const fonts = Skia.TypefaceFontProvider.Make();
  for (const face of ['Bold', 'Regular']) {
    const data = Skia.Data.fromBytes(fs.readFileSync(path.join(app, `assets/fonts/InterDisplay-${face}.otf`)));
    fonts.registerFont(Skia.Typeface.MakeFreeTypeFaceFromData(data), 'KineSync Lyrics');
  }
  const image = file => Skia.Image.MakeImageFromEncoded(Skia.Data.fromBytes(fs.readFileSync(path.join(app, file))));
  const load = entry => {
    const { text } = buildSync({ entryPoints: [path.join(app, entry)], bundle: true, format: 'cjs', platform: 'node', write: false,
      alias: { '@': app }, external: ['react', 'react-native', 'react-native-reanimated', 'react-native-worklets', '@shopify/react-native-skia',
        '@react-native-async-storage/async-storage', 'react-native-image-colors'] }).outputFiles[0];
    const module = { exports: {} };
    new Function('require', 'module', 'exports', text)(id => id === '@shopify/react-native-skia' ? api
      : id === 'react' ? { memo: value => value, createContext: () => ({}) }
        : id.startsWith('react-native') || id.startsWith('@react-native') ? { Easing: { bezier: () => 0 } } : require(id), module, module.exports);
    return module.exports;
  };
  // Software frames cost by the pixel, so checks usually draw them small.
  const render = (scene, time = 0, scale = 1 / 3) => {
    const surface = Skia.Surface.Make(Math.round(scene.width * scale), Math.round(scene.height * scale));
    const canvas = surface.getCanvas();
    canvas.scale(scale, scale);
    scene.draw(canvas, time);
    const image = surface.makeImageSnapshot();
    surface.ref.delete();
    return image;
  };
  return { Skia, api, fonts, image, load, render };
}

module.exports = { loadShareSkia };
