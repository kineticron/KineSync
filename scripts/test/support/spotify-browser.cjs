const path = require('node:path');
const { createRequire } = require('node:module');
const { runInThisContext } = require('node:vm');

const entry = path.resolve(__dirname, '../../../ExpoLyrics/lib/spotify-browser.ts');
const { buildSync } = createRequire(entry)('esbuild');

module.exports = function loadSpotifyBrowser() {
  const { outputFiles } = buildSync({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  });
  const bundled = { exports: {} };
  const initialize = runInThisContext(`(function (module, exports, require) {
${outputFiles[0].text}
})`, { filename: entry });
  initialize(bundled, bundled.exports, createRequire(entry));
  return bundled.exports;
};
