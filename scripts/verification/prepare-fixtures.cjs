#!/usr/bin/env node
'use strict';
// Real parser and mobile preparation, no replacement model or hand-built paint.
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');
const root = path.resolve(__dirname, '../..');
const app = path.join(root, 'ExpoLyrics');
const appRequire = createRequire(path.join(app, 'package.json'));
const { buildSync } = appRequire('esbuild');
const { parseTtmlToLyrics } = require('../../ExpoLyrics/lib/lyrics-ttml-import');
const code = buildSync({ entryPoints: [path.join(app, 'lib/rust-lyrics-preparation.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false,
  tsconfig: path.join(app, 'tsconfig.json') }).outputFiles[0].text;
const mod = { exports: {} };
vm.runInNewContext(code, { module: mod, exports: mod.exports, require: appRequire, Intl });
const { prepareRustTrack } = mod.exports;
const layoutCode = buildSync({ entryPoints: [path.join(app, 'constants/player-layout.ts')],
  bundle: true, platform: 'node', format: 'cjs', write: false }).outputFiles[0].text;
const layoutMod = { exports: {} };
vm.runInNewContext(layoutCode, { module: layoutMod, exports: layoutMod.exports });
const { LANDSCAPE_FONT_SCALE } = layoutMod.exports;
const out = path.resolve(process.argv[2] || '.verification/fixtures');
fs.mkdirSync(out, { recursive: true });
const fixtures = [
  ['seesaw', 'DesktopBridge/test/fixtures/crush-seesaw.ttml'],
  ['background', 'DesktopBridge/test/fixtures/lrc-red/KRA381702796.ttml'],
];
const manifest = [];
for (const [name, source] of fixtures) {
  const { lyrics, metadata } = parseTtmlToLyrics(fs.readFileSync(path.join(root, source), 'utf8'));
  const bg = lyrics.find(row => row.backgroundSyllables?.length || row.spicyBackgrounds?.length);
  if (name === 'background' && !bg) throw Error('Recorded TTML contains no background voices');
  // Explicit replay credit fixture. Uses the same wire contract, not a claim
  // that the provider supplied these names.
  const credits = { songwriters: ['Verification fixture'],
    attribution: { provider: 'Recorded TTML fixture', maker: 'KineSync verification' } };
  for (const style of ['amll', 'spicy']) for (const landscape of [false, true]) {
    const file = path.join(out, name + '-' + style + '-' + (landscape ? 'landscape' : 'portrait') + '.json');
    const fontScale = landscape ? LANDSCAPE_FONT_SCALE : 1;
    const packet = prepareRustTrack(name, 1, lyrics, style, fontScale, landscape, true, credits);
    fs.writeFileSync(file, packet);
    const row = bg || lyrics[0];
    const times = [Math.round((row.lineStartTime + row.lineEndTime) / 2),
      Math.ceil(Math.max(...lyrics.map(r => r.lineEndTime)) + 3000)];
    manifest.push({ name, source, metadata, file, style, landscape, fontScale, times,
      creditProvenance: 'verification-only supplied metadata', recordedLyrics: true });
  }
}
fs.writeFileSync(path.join(out, 'manifest.json'), JSON.stringify(manifest, null, 2));
console.log(path.join(out, 'manifest.json'));
