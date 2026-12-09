const path = require('node:path');
const assert = require('node:assert/strict');
const { test } = require('node:test');
const babel = require('@babel/core');

const cwd = path.resolve(__dirname, '..');
const marquee = path.join(cwd, 'components/ui/marquee-text.tsx');
process.env.KINESYNC_RENDERER = 'loom';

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
  });
}
