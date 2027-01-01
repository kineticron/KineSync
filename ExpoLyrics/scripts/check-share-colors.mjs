// The share screen's colour picker maths (lib/share/colors.ts): hex to hue,
// saturation and brightness and back, and reading typed colours.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = await build({ entryPoints: [path.join(root, 'lib/share/colors.ts')], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' });
const C = await import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);

assert.equal(C.normalizeHex('ff8800'), '#FF8800');
assert.equal(C.normalizeHex('#f80'), '#FF8800', 'three digits');
assert.equal(C.normalizeHex(' #12abEF '), '#12ABEF');
assert.equal(C.normalizeHex('#12345'), null);
assert.equal(C.normalizeHex('red'), null);
assert.deepEqual(C.hexToHsv('#FF0000'), { h: 0, s: 1, v: 1 });
assert.deepEqual(C.hexToHsv('#000000'), { h: 0, s: 0, v: 0 });
assert.equal(C.hsvToHex({ h: 120, s: 1, v: 1 }), '#00FF00');
assert.equal(C.hsvToHex({ h: 0, s: 0, v: 1 }), '#FFFFFF');
assert.equal(C.hsvToHex({ h: 360, s: 1, v: 1 }), '#FF0000', 'hue wraps');
for (const hex of ['#FF8800', '#12ABEF', '#A0673A', '#7F7F7F', '#2DD4BF', '#010203']) assert.equal(C.hsvToHex(C.hexToHsv(hex)), hex, `round trip ${hex}`);
assert.equal(C.isLightHex('#FFFFFF'), true);
assert.equal(C.isLightHex('#111111'), false);
console.log('Share colour checks passed: typed hex codes, hue, saturation and brightness both ways, light or dark.');
