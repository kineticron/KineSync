'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { createRequire } = require('node:module');
const { test } = require('node:test');

const app = path.resolve(__dirname, '../../ExpoLyrics');
const appRequire = createRequire(path.join(app, 'package.json'));
const babel = appRequire('@babel/core');
const terser = appRequire('terser');
const markers = [
  'Rust diagnostics',
  'Show Rust debug overlay',
  'Raw GSMTC position',
  'Simulated Latency',
  'Packet Drop Rate',
];

test('Loom keeps settings diagnostics in development without leaking release templates', async () => {
  const previousEnv = process.env.NODE_ENV;
  const previousRenderer = process.env.KINESYNC_RENDERER;
  process.env.NODE_ENV = 'production';
  process.env.KINESYNC_RENDERER = 'loom';
  try {
    for (const platform of ['ios', 'android']) {
      for (const isDev of [false, true]) {
        const transformed = babel.transformFileSync(path.join(app, 'app/(tabs)/explore.tsx'), {
          cwd: app,
          caller: {
            name: 'metro', bundler: 'metro', platform, isDev,
            isServer: false, supportsStaticESM: false,
          },
        });
        assert.match(transformed.code, /react-native-loom\/runtime/, 'Loom must be active');
        const result = await terser.minify(transformed.code, {
          compress: { global_defs: { __DEV__: isDev }, toplevel: true },
          mangle: false,
        });
        for (const marker of markers) {
          assert.equal(result.code.includes(marker), isDev,
            platform + ' ' + (isDev ? 'development missing ' : 'release leaked ') + marker);
        }
      }
    }
  } finally {
    if (previousEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previousEnv;
    if (previousRenderer === undefined) delete process.env.KINESYNC_RENDERER;
    else process.env.KINESYNC_RENDERER = previousRenderer;
  }
});
