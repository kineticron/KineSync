const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const babel = require('@babel/core');

const cwd = path.resolve(__dirname, '..');
const marquee = path.join(cwd, 'components/ui/marquee-text.tsx');
delete process.env.KINESYNC_RENDERER; // Check the production default without a shell override.

for (const platform of ['ios', 'android']) {
  test(`Loom compiles the marquee focus effect for production ${platform}`, () => {
    const options = {
      cwd,
      envName: 'production',
      caller: { name: 'metro', platform, isDev: false },
    };
    const config = babel.loadPartialConfig({ ...options, filename: marquee });
    assert.ok(config.options.plugins.some(plugin => plugin.file?.request === 'react-native-loom/babel'));
    babel.transformFileSync(marquee, options);
    const row = babel.transformFileSync(path.join(cwd, 'components/lyrics/native/native-lyric-row.tsx'), options);
    assert.match(row.code, /react-native-loom\/runtime\/blocks/);
  });
}
