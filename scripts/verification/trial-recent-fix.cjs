#!/usr/bin/env node
'use strict';
// Execute the existing behavioral journey with the historical production service.
// No provider/parser/store implementation is replaced by a behavioral model.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const mode = process.argv[2];
if (!['before', 'after'].includes(mode)) throw Error('Use before or after');
if (mode === 'before') {
  const filename = path.join(root, 'ExpoLyrics/lib/mobile-lyrics-service.js');
  const prior = execFileSync('git', ['show', '4b1debd5:ExpoLyrics/lib/mobile-lyrics-service.js'], { cwd: root });
  const readFile = fs.readFileSync;
  fs.readFileSync = function (file, options) {
    if (typeof file === 'string' && path.resolve(file) === filename) {
      const encoding = typeof options === 'string' ? options : options?.encoding;
      return encoding ? prior.toString(encoding) : Buffer.from(prior);
    }
    return readFile.apply(this, arguments);
  };
}
console.log(JSON.stringify({ journey: 'lrc.red TTML arrival ownership', mode,
  serviceRevision: mode === 'before' ? '4b1debd5 (before 1fd4afe9)' : 'current checkout',
  boundary: 'actual historical/current provider, parser and store with injected network/native IO' }));
require('../../ExpoLyrics/scripts/check-lyrics-arrival-integration.cjs');
