const assert = require('node:assert/strict');
const { defaultTheme, contrast, presets, encodeTheme, decodeTheme } = require('../lib/lyric-theme.ts');
for (const [name, theme] of Object.entries(presets)) {
  const h = contrast(theme.highlight, theme.tint);
  const a = contrast(theme.accent, theme.tint);
  console.log(name, h.toFixed(3), a.toFixed(3));
  assert.ok(h >= 10 && a >= 6);
  assert.deepEqual(decodeTheme(encodeTheme(theme)), theme);
}
assert.deepEqual(decodeTheme(encodeTheme(defaultTheme)), defaultTheme);
for (const accent of ['album', '#000000', '#123456']) {
  const theme = { ...presets.Moon, accent, highlight: 'album', size: 130, surrounding: 40 };
  assert.deepEqual(decodeTheme(encodeTheme(theme) + ';future=test'), theme);
}
assert.deepEqual(decodeTheme('KS1;s=a'), { ...defaultTheme, style: 'amll' });
for (const bad of [
  '',
  'KS1',
  'KS1;z=81',
  'KS1;b=*',
  'KS1;b=FFFFFF',
  'KS1;h=123',
  'KS1;a=12345G',
  'KS1;s=a;s=s',
  'KS1;l=80',
  'KS1;d=2',
  'KS1;other=1',
]) {
  assert.throws(() => decodeTheme(bad), /Invalid theme code/);
}
