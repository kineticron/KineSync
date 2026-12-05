/* global __dirname */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const babel = require('@babel/core');

// Transform every local dependency separately, as Metro does. Transforming only
// the renderer leaves imported helpers as JS functions and hides closure bugs.
const modules = new Map();
function load(filename) {
  if (modules.has(filename)) return modules.get(filename).exports;
  const module = { exports: {} };
  modules.set(filename, module);
  const code = babel.transformSync(fs.readFileSync(filename, 'utf8'), {
    filename, presets: ['babel-preset-expo'], plugins: ['react-native-worklets/plugin'],
    configFile: false, babelrc: false,
  }).code;
  vm.runInNewContext(code, { module, exports: module.exports, global: { Error },
    require: name => name.startsWith('.') ? load(path.resolve(path.dirname(filename), `${name}.ts`)) : require(name),
  }, { filename });
  return module.exports;
}
const directory = path.join(__dirname, '../components/lyrics/native');
const api = load(path.join(directory, 'blur-layer-bounds.ts'));
// No module globals or require exist on this runtime. Reconstruct functions only
// from serialized worklet code and recursively transferred captured values.
const ui = vm.createContext({});
const transferred = new Map();
function transfer(value) {
  if (value === null || typeof value !== 'object' && typeof value !== 'function') return value;
  if (transferred.has(value)) return transferred.get(value);
  if (typeof value === 'function') {
    assert.ok(value.__initData, 'UI closures must contain worklets, never plain JS callbacks');
    const receiver = {};
    const fn = vm.runInContext(value.__initData.code, ui).bind(receiver);
    transferred.set(value, fn);
    receiver.__closure = transfer(value.__closure ?? []);
    receiver._recur = fn;
    return fn;
  }
  const copy = Array.isArray(value) ? [] : {};
  transferred.set(value, copy);
  for (const key of Object.keys(value)) copy[key] = transfer(value[key]);
  return copy;
}
const bounds = transfer(api.blurLayerBounds);
for (const sigma of [0, 0.01, 0.125, 2, 8, 20.5, 100]) {
  const clip = { x: -21.125, y: -14.75, width: 137.5, height: 91.25 };
  const result = bounds(clip, sigma);
  const pad = Math.ceil(4 * Math.max(0.01, sigma)) + 2;
  assert.equal(JSON.stringify(result), JSON.stringify({ x: clip.x - pad, y: clip.y - pad,
    width: clip.width + 2 * pad, height: clip.height + 2 * pad }));
  assert.ok(result.x <= clip.x - 3 * sigma && result.y <= clip.y - 3 * sigma);
}
const { mount, source } = require('./check-native-glyph-idle.cjs');
for (const [spicy, emphasized, bounded] of [[false, true, true], [true, true, true], [true, false, false]]) {
  const rect = { x: 0, y: 0, width: 20, height: 24 };
  const clip = { x: 2, y: 3, width: 12, height: 17 };
  const words = [{
    word: { text: 'a', start: 5000, end: 5500, letters: ['a'], emphasized,
      emphasis: emphasized ? { start: 5000, end: 5500, index: 0, count: 1, last: true } : undefined },
    rects: [rect], letters: [[rect]], revealRects: [rect], width: 20, before: 0,
    clips: [{ getBounds: () => clip }], pictures: [{}], emojiMask: [false], runs: [[{ glyphs: [1], positions: [{ x: 0, y: 20 }], font: 'font' }]],
  }];
  const view = mount(source, spicy, 1, 5000, 1, words);
  view.active.value = true;
  for (let time = 5000; time <= 5250; time += 10) view.tick(time);
  const layers = JSON.parse(view.picture).filter(([command, paint]) => command === 'saveLayer' && paint?.filter?.blur);
  assert.ok(layers.length, 'The active fixture must record a blurred glow');
  for (const [, paint, layer] of layers) {
    if (!bounded) {
      assert.equal(layer, undefined, 'Ordinary Spicy glow uses the full surface');
      continue;
    }
    const pad = Math.ceil(4 * paint.filter.blur[0]) + 2;
    assert.deepEqual(layer, {
      x: clip.x - pad, y: clip.y - pad, width: clip.width + 2 * pad, height: clip.height + 2 * pad,
    });
  }
  view.unmount();
}
console.log('Blur bounds: serialized UI worklets and recorded glyph glow layers passed.');
