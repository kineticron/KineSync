const assert = require('node:assert/strict');
const { rendererTheme, defaultTheme, contrast, presets, encodeTheme, decodeTheme } = require('../lib/lyric-theme.ts');
for (const [name, theme] of Object.entries(presets)) {
  const h = contrast(theme.highlight, theme.tint);
  const a = contrast(theme.accent, theme.tint);
  console.log(name, h.toFixed(3), a.toFixed(3));
  assert.ok(h >= 10 && a >= 6);
  assert.equal(theme.overlay, 'native');
  const overlay = { ...theme, dynamic: true, overlay: theme.tint };
  assert.deepEqual(decodeTheme(encodeTheme(overlay)), overlay);
  assert.deepEqual(decodeTheme(encodeTheme(theme)), theme);
}
assert.deepEqual(decodeTheme(encodeTheme(defaultTheme)), defaultTheme);
for (const accent of ['album', '#000000', '#123456']) {
  const theme = { ...presets.Moon, accent, highlight: 'album', size: 130, surrounding: 40 };
  assert.deepEqual(decodeTheme(encodeTheme(theme) + ';future=test'), theme);
}
assert.deepEqual(decodeTheme('KS1;s=a'), { ...defaultTheme, style: 'amll' });
assert.deepEqual(decodeTheme('KS1;s=a;z=105;h=FFB38A;a=FF5E8F;d=0;b=2A0F2E;l=55'), presets.Dusk);
assert.deepEqual(decodeTheme('KS1;s=s;z=100;h=7CF5D8;a=3FA7FF;d=1;b=06202B;l=60'), presets.Tide);
assert.equal(rendererTheme(defaultTheme, '#FFFFFF').highlight, '');
const explicit = { ...defaultTheme, explicitBrightness: true };
assert.deepEqual(rendererTheme(decodeTheme(encodeTheme(explicit)), '#FFFFFF'),
  { size: 100, highlight: '#FFFFFF', surrounding: 60 });
for (const surrounding of [40, 60, 75, 80, 85, 90]) {
  const theme = { ...presets.Tide, highlight: 'album', surrounding };
  assert.deepEqual(decodeTheme(encodeTheme(theme)), theme);
}
for (const bad of [
  '',
  'KS1',
  'KS1;z=81',
  'KS1;o=*',
  'KS1;o=ffffff',
  'KS1;b=*',
  'KS1;b=FFFFFF',
  'KS1;h=123',
  'KS1;a=12345G',
  'KS1;s=a;s=s',
  'KS1;l=95',
  'KS1;d=2',
  'KS1;other=1',
]) {
  assert.throws(() => decodeTheme(bad), /Invalid theme code/);
}
