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
  { size: 100, highlight: '#FFFFFF', surrounding: 60, translationSize: 100, translationWholeLine: false });
for (const style of ['spicy', 'amll']) {
  const theme = { ...defaultTheme, style, translationSize: 135, translationWholeLine: true };
  assert.deepEqual(decodeTheme(encodeTheme(theme)), theme);
  const { translationSize, translationWholeLine } = rendererTheme(theme, '#FFFFFF');
  assert.deepEqual([translationSize, translationWholeLine], [135, true]);
}
// Untouched translation options leave existing codes unchanged.
assert.equal(encodeTheme({ ...defaultTheme, translationSize: 100, translationWholeLine: false }), encodeTheme(defaultTheme));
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
  'KS1;ts=75',
  'KS1;ts=165',
  'KS1;tw=0',
  'KS1;d=2',
  'KS1;other=1',
]) {
  assert.throws(() => decodeTheme(bad), /Invalid theme code/);
}

// Only the old palette has a noncanonical shared representation.
assert.equal(decodeTheme('KS1;o=2a0f2e').overlay, '#2A0F2E');
assert.throws(() => decodeTheme('KS1;o=aabbcc'), /Invalid theme code/);
const { frameKey, recordFrame, shouldCapture } = require('../lib/preset-frames.ts');
const card = { name: 'Album', description: 'Test', theme: { ...defaultTheme, highlight: 'album' } };
const unresolved = frameKey(card, '#FFFFFF', false);
const key = frameKey(card, '#FFCCAA', true);
let frames = new Map();
assert.equal(shouldCapture(frames, unresolved), false);
assert.equal(shouldCapture(frames, key), true);
frames = recordFrame(frames, key);
assert.equal(frames.get(key).uri, undefined);
assert.equal(shouldCapture(frames, key), true);
frames = recordFrame(frames, key, 'image');
assert.equal(shouldCapture(frames, key), false);
assert.equal(recordFrame(frames, key).get(key).uri, 'image');
const changed = frameKey(card, '#FFFFCC', true);
assert.equal(shouldCapture(frames, changed), true);
for (let i = 0; i < 3; i++) frames = recordFrame(frames, changed, '');
assert.equal(shouldCapture(frames, changed), false);
for (let i = 0; i < 30; i++) frames = recordFrame(frames, String(i), 'image');
assert.equal(frames.size, 24);
assert.equal(shouldCapture(frames, changed), true);

for (const base of [defaultTheme, ...Object.values(presets)])
  for (const overlay of ['#FFFFFF', '#0B132B', '#FFEE00'])
    for (const staticStyle of ['cover', 'solid'])
      for (const staticBlur of [0, 60, 100])
        for (const staticDim of [0, 50, 90]) {
          const code = encodeTheme({ ...base, overlay, staticStyle, staticBlur, staticDim });
          assert.equal(encodeTheme(decodeTheme(code)), code);
          assert.equal(decodeTheme(code).overlay, overlay);
        }

// Run the real queue with only the storage boundary injected.
const ts = require('typescript');
const fs = require('node:fs');
const storage = {
  raw: null, fail: false, writes: 0,
  async getItem() {
    if (this.fail) throw new Error('injected read failure');
    return this.raw;
  },
  async setItem(key, value) { this.raw = value; this.writes++; },
};
const custom = {};
const source = fs.readFileSync(require.resolve('../lib/custom-themes.ts'), 'utf8');
const compiled = ts.transpileModule(source, {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
}).outputText;
new Function('exports', 'require', compiled)(custom, id => {
  if (id === '@react-native-async-storage/async-storage') return storage;
  assert.equal(id, './lyric-theme');
  return require('../lib/lyric-theme.ts');
});
(async () => {
  const [first, both] = await Promise.all(['One', 'Two'].map(name => custom.saveCustomTheme(presets.Tide, name)));
  assert.equal(both.length, 2);
  storage.fail = true;
  await assert.rejects(custom.saveCustomTheme(defaultTheme));
  await assert.rejects(custom.renameCustomTheme(first[0].id, 'X'));
  await assert.rejects(custom.deleteCustomTheme(first[0].id));
  assert.equal(storage.writes, 2);
  storage.fail = false;
  await Promise.all([custom.renameCustomTheme(first[0].id, 'Three'), custom.deleteCustomTheme(both[0].id)]);
  assert.deepEqual((await custom.loadCustomThemes()).map(x => x.name), ['Three']);
  for (const invalid of ['{', '{}', '[null]']) {
    storage.raw = invalid;
    await assert.rejects(custom.saveCustomTheme(defaultTheme));
  }
  assert.equal(storage.writes, 4);
})().catch(error => { console.error(error); process.exitCode = 1; });

// Exercise the production component while controlling worker completion and
// recording the native image and scrim props. No Skia or device pixels here.
async function checkStaticCover() {
  const { buildSync } = require('esbuild');
  const path = require('node:path');
  const entry = path.join(__dirname, '../components/lyrics/artwork-background.tsx');
  const source = buildSync({
    entryPoints: [entry], format: 'cjs', platform: 'node', jsx: 'automatic',
    bundle: true, write: false, external: ['react', 'react-native', 'react-native-reanimated',
      '@shopify/react-native-skia', 'react-native-worklets', '@/components/*', './kawarp-*',
      './artwork-background-fallback'], tsconfig: path.resolve(__dirname, '../tsconfig.json'),
  }).outputFiles[0].text;
  let ready, cleanup, resolve, reject;
  const jsx = (type, props) => ({ type, props });
  const deps = {
    'react/jsx-runtime': { jsx, jsxs: jsx },
    react: {
      memo: fn => fn,
      useState: () => [ready, value => { ready = value; }],
      useEffect(fn) { cleanup?.(); cleanup = fn(); },
    },
    'react-native': { Image: 'Image', View: 'View', StyleSheet: { create: x => x } },
    '@shopify/react-native-skia': { FilterMode: {}, MipmapMode: {} },
    'react-native-reanimated': { Easing: { bezier() {} } },
    './kawarp-artwork-loader': {
      staticArtwork: () => new Promise((yes, no) => { resolve = yes; reject = no; }),
    },
  };
  const component = {};
  new Function('module', 'require', source)(component, id => deps[id] ?? {});
  const render = (uri, staticDim = 90, staticBlur = 0) => component.exports.StaticArtworkBackground({
    uri, active: true, staticDim, staticBlur, fallback: '#000000',
  }).props.children;
  const fallback = uri => {
    const [image, mask] = render(uri);
    assert.equal(image.props.source.uri, uri);
    assert.equal(image.props.blurRadius, 0);
    assert.equal(mask.props.style[1].backgroundColor, 'rgba(0,0,0,0.856)');
  };
  fallback('slow');
  resolve({ sample: { background: [255, 255, 255] }, uri: 'processed' });
  await new Promise(done => setImmediate(done));
  assert.equal(render('slow', 50, 60)[0].props.source.uri, 'processed');
  fallback('broken');
  reject(new Error('Sampling failed'));
  await new Promise(done => setImmediate(done));
  fallback('broken');
  assert.equal(render('other', 0)[1], false);
  cleanup?.();
}
checkStaticCover().catch(error => { console.error(error); process.exitCode = 1; });

async function checkDelayedPalette() {
  const { buildSync } = require('esbuild');
  const options = { platform: 'node', format: 'cjs', write: false, bundle: true };
  const colors = {};
  const colorsCode = buildSync({ ...options, entryPoints: [require.resolve('../lib/theme-colors.ts')] });
  new Function('module', colorsCode.outputFiles[0].text)(colors);
  const hook = {};
  let sample, resolvePalette, cleanup;
  const deps = {
    react: {
      useState: () => [sample, next => { sample = next; }],
      useEffect(fn) { cleanup = fn(); },
    },
    '@react-native-async-storage/async-storage': storage,
    '@/lib/theme-colors': colors.exports,
    '@/lib/lyric-theme': require('../lib/lyric-theme.ts'),
    './kawarp-artwork-loader': { staticArtwork: async () => ({ sample: {
      background: [10, 12, 14], thumbnail: 'cover',
      coverage: { hues: Array(36).fill(3), minimumSupport: 2 },
    } }) },
    'react-native-image-colors': { getColors: () => new Promise(resolve => { resolvePalette = resolve; }) },
  };
  const code = ts.transpileModule(fs.readFileSync(require.resolve('../components/lyrics/use-lyric-theme.ts'), 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  new Function('exports', 'require', code)(hook, id => {
    assert.ok(Object.hasOwn(deps, id), id);
    return deps[id];
  });
  const keyForSample = () => frameKey(card, hook.resolveAlbumColors(card.theme, sample).renderer.highlight, !!sample);
  hook.useAlbumSample('test-cover');
  await new Promise(done => setImmediate(done));
  assert.equal(typeof resolvePalette, 'function');
  assert.equal(keyForSample(), undefined);
  resolvePalette({ platform: 'android', vibrant: '#FF8800' });
  await new Promise(done => setImmediate(done));
  assert.ok(sample.palette);
  assert.notEqual(hook.resolveAlbumColors(card.theme, sample).renderer.highlight, '#FFFFFF');
  assert.ok(shouldCapture(new Map(), keyForSample()));
  cleanup();

  let calls = 0;
  sample = undefined;
  deps['react-native-image-colors'] = { getColors: async () => { calls++; throw new Error('picker failed'); } };
  hook.useAlbumSample('test-cover');
  for (let i = 0; i < 100 && !sample; i++) await new Promise(done => setTimeout(done, 50));
  cleanup();
  assert.equal(calls, 3);
  for (const field of ['highlight', 'accent']) {
    assert.notEqual(hook.resolveAlbumColors({ ...card.theme, highlight: 'album', accent: 'album' }, sample)[field], '#FFFFFF',
      `a failing picker must not leave the ${field} white on a colorful cover`);
  }
}
checkDelayedPalette().catch(error => { console.error(error); process.exitCode = 1; });

// Regression tests for P1 (retry budget + bounded scheduling), P2 (explicit builtinId),
// P2 (recoverable replacement, corrupt same-key cold reload, vanished durable file),
// and P3 (hydration merge bound).
async function checkPresetFrameCacheHardening() {
  const {
    confirmFrameDecoded,
    hasSharedFrameKey,
    invalidateFrame,
    markFrameSaved,
    MAX_FRAME_ENTRIES,
    pruneFrames,
    shouldCaptureDurable,
  } = require('../lib/preset-frames.ts');

  // 1. 25+ custom cards reach idle cleanly without recapturing evicted durable keys.
  const cards = Array.from({ length: 28 }, (_, i) => ({
    name: `User${i}`,
    description: `Custom ${i}`,
    theme: { ...defaultTheme, size: 100 + (i % 6) * 5 },
  }));
  const keys = cards.map(c => frameKey(c, '#FFFFFF', true));
  let lru = new Map();
  const durable = new Set();
  let captures = 0;
  for (let round = 0; round < 3; round++) {
    for (const k of keys) {
      if (shouldCaptureDurable(lru, k, durable)) {
        captures++;
        durable.add(k);
        lru = markFrameSaved(lru, k, `file:///${captures}.png`);
      }
    }
  }
  assert.equal(captures, 28, '28 distinct custom cards must capture exactly once even past 24-entry LRU');
  assert.equal(lru.size, MAX_FRAME_ENTRIES, 'in-memory LRU must remain capped at 24 entries');
  assert.equal(shouldCaptureDurable(lru, keys[0], durable), false, 'evicted durable card must not recapture');

  // 2. Hydration merge bound: 7 seeded + 24 hydrated stays capped at 24 (never 31).
  const seeded = new Map(Array.from({ length: 7 }, (_, i) => [`seed-${i}`, { uri: `asset:///${i}`, failures: 0 }]));
  for (let i = 0; i < 24; i++) seeded.set(`hydrated-${i}`, { uri: `file:///h-${i}.png`, failures: 0 });
  pruneFrames(seeded, MAX_FRAME_ENTRIES);
  assert.equal(seeded.size, MAX_FRAME_ENTRIES, 'merged hydration map must never exceed 24 entries');

  // 3. Alternating save -> decode error keeps retry budget through writes and unblocks waiting card.
  let seqFrames = new Map();
  const seqDurable = new Set();
  const [badKey, goodKey] = ['card-bad', 'card-good'];
  let badAttempts = 0;
  let goodAttempts = 0;
  for (let step = 0; step < 8; step++) {
    const next = [badKey, goodKey].find(k => shouldCaptureDurable(seqFrames, k, seqDurable));
    if (!next) break;
    if (next === badKey) {
      badAttempts++;
      // Write succeeds, then <Image onError> fires.
      seqDurable.add(badKey);
      seqFrames = markFrameSaved(seqFrames, badKey, `file:///bad-${badAttempts}.png`);
      assert.equal(seqFrames.get(badKey).failures, badAttempts - 1, 'markFrameSaved must preserve retry budget');
      seqDurable.delete(badKey);
      seqFrames = invalidateFrame(seqFrames, badKey);
    } else {
      goodAttempts++;
      seqDurable.add(goodKey);
      seqFrames = markFrameSaved(seqFrames, goodKey, 'file:///good.png');
      seqFrames = confirmFrameDecoded(seqFrames, goodKey);
    }
  }
  assert.equal(badAttempts, 3, 'alternating save/error card must stop strictly after 3 attempts');
  assert.equal(goodAttempts, 1, 'waiting card must be captured once bad card hits retry budget');
  assert.equal(seqFrames.get(goodKey).failures, 0, 'confirmFrameDecoded resets budget after decode');

  let retry = invalidateFrame(new Map(), goodKey);
  retry = invalidateFrame(retry, goodKey);
  assert.equal(retry.get(goodKey).failures, 2, 'consecutive errors accumulate');
  retry = markFrameSaved(retry, goodKey, 'file:///recovered.png');
  assert.equal(retry.get(goodKey).failures, 2, 'write must retain previous decode failures');
  retry = confirmFrameDecoded(retry, goodKey);
  assert.deepEqual(retry.get(goodKey), { uri: 'file:///recovered.png', failures: 0 });

  // 4. Shared reference protection.
  const sharedA = { name: 'Dup', description: 'Same', theme: { ...presets.Tide } };
  const sharedB = { name: 'Dup', description: 'Same', theme: { ...presets.Tide } };
  const sharedKey = frameKey(sharedA, '#7CF5D8', true);
  assert.equal(hasSharedFrameKey(sharedKey, [sharedB], c => frameKey(c, '#7CF5D8', true)), true);
  assert.equal(hasSharedFrameKey(sharedKey, [], c => frameKey(c, '#7CF5D8', true)), false);

  // Match Expo 58: create/delete are synchronous, writes and moves complete
  // later, and a successful move rebinds the source object's URI.
  const vfs = new Map();
  const dirs = new Set();
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let fault = '';
  let releaseWrite;
  let writing = 0;
  let maxWriting = 0;
  function loadCacheModule() {
    class FakeDirectory {
      constructor(base, name) {
        if (fault === 'dir') throw new Error('injected directory failure');
        this.uri = `${base.uri ?? base}/${name}`;
      }
      get exists() { return dirs.has(this.uri); }
      create() { dirs.add(this.uri); }
    }
    class FakeFile {
      constructor(base, name) { this.uri = `${base.uri ?? base}/${name}`; }
      get exists() { return vfs.has(this.uri); }
      get size() { return vfs.get(this.uri)?.length ?? 0; }
      create() {
        if (fault === 'delete-and-marker' && this.uri.endsWith('.del')) {
          throw new Error('injected tombstone create refusal');
        }
        vfs.set(this.uri, Buffer.alloc(0));
      }
      async base64() {
        await tick();
        return vfs.get(this.uri).toString('base64');
      }
      async write(data, options) {
        assert.equal(options.encoding, 'base64');
        maxWriting = Math.max(maxWriting, ++writing);
        try {
          await tick();
          if (fault === 'hold') await new Promise(resolve => { releaseWrite = resolve; });
          if (fault === 'write') throw new Error('write rejected');
          const bytes = Buffer.from(data, 'base64');
          vfs.set(this.uri, fault === 'short' ? bytes.subarray(0, 30) : bytes);
        } finally { writing--; }
      }
      move(dest) {
        if (fault === 'sync' && this.uri.endsWith('.tmp')) throw new Error('sync move failure');
        return this.relocate(dest);
      }
      async relocate(dest) {
        await tick();
        const from = this.uri;
        const publishing = from.endsWith('.tmp');
        if (publishing && ['publish', 'restore'].includes(fault)) throw new Error('publication rejected');
        if (from.endsWith('.bak') && fault === 'restore') throw new Error('restore rejected');
        if (dest.uri.endsWith('.bak') && fault === 'backup') throw new Error('backup rejected');
        if (!this.exists || dest.exists) throw new Error('missing source or existing destination');
        const bytes = vfs.get(from);
        vfs.set(dest.uri, publishing && fault === 'truncated' ? bytes.subarray(0, 30) : bytes);
        vfs.delete(from);
        this.uri = dest.uri;
      }
      delete() {
        if (fault === 'delete' && (this.uri.endsWith('.png') || this.uri.endsWith('.bak'))) {
          throw new Error('injected delete refusal');
        }
        if (fault === 'delete-marker' && this.uri.endsWith('.del')) {
          throw new Error('injected tombstone delete refusal');
        }
        if (fault === 'delete-and-marker' && (this.uri.endsWith('.png') || this.uri.endsWith('.bak'))) {
          throw new Error('injected delete refusal');
        }
        vfs.delete(this.uri);
      }
    }
    const cacheMod = {};
    const cacheSrc = fs.readFileSync(require.resolve('../lib/preset-frame-cache.ts'), 'utf8');
    const cacheJs = ts.transpileModule(cacheSrc, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const pathsObj = {
      get document() {
        if (fault === 'paths-getter') throw new Error('injected Paths.document getter failure');
        return { uri: 'file:///doc' };
      },
      cache: { uri: 'file:///cache' },
    };
    new Function('exports', 'require', cacheJs)(cacheMod, id => {
      if (id === 'expo-file-system') return { Directory: FakeDirectory, File: FakeFile, Paths: pathsObj };
      if (id === 'react-native') return { Platform: { OS: 'android' }, Image: { resolveAssetSource: src => ({ uri: `asset:///${src}` }), prefetch: async () => true } };
      if (id.startsWith('@/assets/preset-previews/')) return id.slice('@/assets/preset-previews/'.length);
      return require(id);
    });
    return cacheMod;
  }

  const cacheMod = loadCacheModule();

  // Explicit builtinId lookup: all 8 built-ins resolve; impersonating custom names NEVER match.
  for (const id of ['default-amll', 'default-spicy', 'Tide', 'Dusk', 'Moon', 'Ember', 'Orchid', 'Pure']) {
    assert.ok(cacheMod.getBundledPresetFrame({ name: id, description: 'Stock renderer look', theme: defaultTheme, builtinId: id }), `builtin ${id} must resolve`);
  }
  for (const name of ['Default', 'Tide', 'Dusk', 'Moon', 'Ember', 'Orchid', 'Pure']) {
    assert.equal(cacheMod.getBundledPresetFrame({ name, description: 'Stock renderer look', theme: { ...presets.Tide, style: 'spicy' } }), undefined, `custom named ${name} without builtinId must NEVER match bundled preview`);
    assert.equal(cacheMod.getBundledPresetFrame({ name, description: 'Wade in the water', theme: { ...presets.Tide, size: 130, highlight: '#123456' } }), undefined, `custom variant ${name} must NEVER match bundled preview`);
  }

  // Recoverable replacement failure.
  const validPngA = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const validPngB = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';
  assert.equal(await cacheMod.savePresetFrame('k-invalid', 'not-a-png'), undefined);
  assert.equal(vfs.size, 0, 'invalid base64 must not leave any file on disk');
  fault = 'publish';
  assert.equal(await cacheMod.savePresetFrame('new', validPngA), undefined);
  assert.equal(cacheMod.isPresetFrameDurable('new'), false);
  assert.equal(vfs.size, 0, 'rejected first publication must leave no file or durable flag');
  fault = '';
  const replaceUri = await cacheMod.savePresetFrame('k-replace', `data:image/png;base64,${validPngA}`);
  assert.ok(replaceUri && replaceUri.startsWith('file:///doc/preset-frames-v1/'), 'valid PNG must persist to Paths.document');
  // Replacement failures must leave the previous exact bytes at the original URI.
  const finalBytes = Buffer.from(validPngA, 'base64');
  const backup = replaceUri.replace(/\.png$/, '.bak');
  const temp = replaceUri.replace(/\.png$/, '.tmp');
  assert.ok(replaceUri.endsWith('.png'));
  assert.deepEqual(vfs.get(replaceUri), finalBytes);
  for (fault of ['sync', 'write', 'short', 'backup', 'publish', 'truncated']) {
    assert.equal(await cacheMod.savePresetFrame('k-replace', `data:image/png;base64,${validPngB}`), undefined, fault);
    assert.deepEqual(vfs.get(replaceUri), finalBytes, 'failed replacement must preserve previous PNG: ' + fault);
    assert.equal(cacheMod.isPresetFrameDurable('k-replace'), true);
    assert.equal(await cacheMod.getCachedPresetFrame('k-replace'), replaceUri);
    assert.deepEqual([...vfs.keys()], [replaceUri], 'no leftover .tmp or .bak after rollback');
  }
  fault = 'restore';
  assert.equal(await cacheMod.savePresetFrame('k-replace', validPngB), undefined);
  assert.equal(cacheMod.isPresetFrameDurable('k-replace'), false);
  assert.deepEqual([...vfs.keys()], [backup]);
  assert.deepEqual(vfs.get(backup), finalBytes);
  fault = '';
  vfs.set(temp, Buffer.from(validPngB, 'base64'));
  const recovered = loadCacheModule();
  const cold = await recovered.hydratePresetFrames(['k-replace']);
  assert.equal(cold.frames.get('k-replace').uri, replaceUri);
  assert.ok(cold.durable.has('k-replace'));
  assert.deepEqual([...vfs.keys()], [replaceUri]);
  assert.deepEqual(vfs.get(replaceUri), finalBytes);

  // Stop after publication, before cleanup. A complete new image wins, a
  // truncated image with a correct signature must give way to the backup.
  for (const complete of [false, true]) {
    const replacement = Buffer.from(validPngB, 'base64');
    vfs.set(backup, finalBytes);
    vfs.set(replaceUri, complete ? replacement : replacement.subarray(0, 30));
    assert.equal(await loadCacheModule().getCachedPresetFrame('k-replace'), replaceUri);
    assert.deepEqual(vfs.get(replaceUri), complete ? replacement : finalBytes);
    assert.deepEqual([...vfs.keys()], [replaceUri]);
  }

  // Use a real renderer capture, hold the write open and queue another save
  // and a read on this key. Nothing may announce the empty staging file.
  const tide = fs.readFileSync(require.resolve('../assets/preset-previews/tide.png'));
  fault = 'hold';
  const pending = cacheMod.savePresetFrame('slow', tide.toString('base64'));
  for (let n = 0; n < 10 && !releaseWrite; n++) await tick();
  assert.equal(typeof releaseWrite, 'function');
  assert.equal(cacheMod.isPresetFrameDurable('slow'), false);
  const second = cacheMod.savePresetFrame('slow', validPngB);
  const queuedRead = cacheMod.getCachedPresetFrame('slow');
  await tick();
  assert.equal(writing, 1);
  fault = '';
  releaseWrite();
  const slowUri = await pending;
  assert.ok(slowUri.endsWith('.png'));
  assert.deepEqual(vfs.get(slowUri), tide);
  assert.equal(await second, slowUri);
  assert.equal(await queuedRead, slowUri);
  assert.equal(maxWriting, 1);
  assert.deepEqual(vfs.get(slowUri), Buffer.from(validPngB, 'base64'));
  assert.equal(cacheMod.isPresetFrameDurable('slow'), true);
  await cacheMod.deletePresetFrame('slow');
  assert.equal(vfs.has(slowUri), false, 'direct deletion removes the physical PNG');
  assert.equal(cacheMod.isPresetFrameDurable('slow'), false);
  assert.equal(await loadCacheModule().getCachedPresetFrame('slow'), undefined);
  const lastSave = cacheMod.savePresetFrame('slow', validPngA);
  const lastDelete = cacheMod.deletePresetFrame('slow');
  assert.equal(await lastSave, slowUri);
  await lastDelete;
  assert.equal(vfs.has(slowUri), false, 'in-flight save cannot resurrect a deleted frame');
  assert.equal(cacheMod.isPresetFrameDurable('slow'), false);
  vfs.set(backup, finalBytes);
  vfs.set(temp, tide);
  await cacheMod.deletePresetFrame('k-replace');
  assert.equal(vfs.size, 0, 'direct delete removes recoverable siblings too');
  assert.equal(await loadCacheModule().getCachedPresetFrame('k-replace'), undefined);
  assert.equal(await cacheMod.savePresetFrame('k-replace', validPngA), replaceUri);

  // Same corrupted key after cold reload.
  vfs.set(replaceUri, Buffer.from('bad'));
  const reloadedCache = loadCacheModule();
  assert.equal(await reloadedCache.getCachedPresetFrame('k-replace'), undefined, 'cold reload must reject corrupted same key');
  assert.equal(vfs.has(replaceUri), false, 'corrupted same key must be deleted on read');
  assert.equal(reloadedCache.isPresetFrameDurable('k-replace'), false);

  // Vanished durable file reconciliation.
  const vanishedUri = await reloadedCache.savePresetFrame('k-vanished', validPngA);
  assert.equal(reloadedCache.isPresetFrameDurable('k-vanished'), true);
  vfs.delete(vanishedUri);
  assert.equal(await reloadedCache.getCachedPresetFrame('k-vanished'), undefined);
  assert.equal(reloadedCache.isPresetFrameDurable('k-vanished'), false, 'vanished file must clear durable state for regeneration');

  // Deletion refusal must reject, persist tombstone, block resurrection, and retry cleanly on recovery.
  const refusedUri = await reloadedCache.savePresetFrame('k-refuse-del', validPngA);
  const refusedBak = refusedUri.replace(/\.png$/, '.bak');
  const refusedDel = refusedUri.replace(/\.png$/, '.del');
  vfs.set(refusedBak, Buffer.from(validPngB, 'base64'));
  fault = 'delete';
  try {
    await assert.rejects(
      reloadedCache.deletePresetFrame('k-refuse-del'),
      /injected delete refusal/,
      'deletePresetFrame must surface deletion failure instead of resolving silently',
    );
    assert.equal(reloadedCache.isPresetFrameDurable('k-refuse-del'), false);
    assert.equal(vfs.has(refusedUri), true, 'file remained while refused');
    assert.equal(vfs.has(refusedDel), true, 'tombstone marker persisted for cold reload retry');
    // Still refused: must not resurrect stale PNG or recover backup.
    assert.equal(await reloadedCache.getCachedPresetFrame('k-refuse-del'), undefined);
    assert.equal(reloadedCache.isPresetFrameDurable('k-refuse-del'), false);
    // Cold reload after fault clears: retries deletion and removes PNG, backup, and tombstone.
    fault = '';
    const afterRefusalReload = loadCacheModule();
    assert.equal(await afterRefusalReload.getCachedPresetFrame('k-refuse-del'), undefined, 'cold lookup must not resurrect deleted PNG');
    assert.equal(vfs.has(refusedUri), false, 'pending deletion must remove stale PNG once fault clears');
    assert.equal(vfs.has(refusedBak), false, 'pending deletion must remove backup once fault clears');
    assert.equal(vfs.has(refusedDel), false, 'tombstone marker cleared after successful retry');
    assert.equal(afterRefusalReload.isPresetFrameDurable('k-refuse-del'), false);
  } finally {
    fault = '';
  }

  // 1) Stale .del marker refusal must make savePresetFrame fail instead of reporting false success.
  const edgeCache = loadCacheModule();
  const staleUri = await edgeCache.savePresetFrame('k-stale-del', validPngA);
  const staleDel = staleUri.replace(/\.png$/, '.del');
  fault = 'delete';
  await assert.rejects(edgeCache.deletePresetFrame('k-stale-del'), /injected delete refusal/);
  assert.equal(vfs.has(staleDel), true);
  // Now PNG can be deleted, but .del tombstone deletion fails during replacement.
  fault = 'delete-marker';
  assert.equal(await edgeCache.savePresetFrame('k-stale-del', validPngB), undefined, 'stale .del marker must prevent reporting replacement success');
  assert.equal(edgeCache.isPresetFrameDurable('k-stale-del'), false);
  fault = '';
  // After fault clears, replacement succeeds cleanly and survives cold reload.
  assert.equal(await edgeCache.savePresetFrame('k-stale-del', validPngB), staleUri);
  assert.equal(vfs.has(staleDel), false);
  assert.equal(await loadCacheModule().getCachedPresetFrame('k-stale-del'), staleUri, 'cold read must return replaced B');

  // 2) Directory constructor failure during deletePresetFrame must reject (not silently resolve).
  const dirUri = await edgeCache.savePresetFrame('k-dir-fail', validPngA);
  fault = 'dir';
  await assert.rejects(
    edgeCache.deletePresetFrame('k-dir-fail'),
    /directory unavailable, session-only suppression/,
    'directory access failure must reject deletePresetFrame',
  );
  // While still in this session, lookup suppresses the key instead of resurrecting it.
  fault = '';
  assert.equal(await edgeCache.getCachedPresetFrame('k-dir-fail'), undefined);
  assert.equal(vfs.has(dirUri), false, 'recovery retries pending delete after directory returns');

  // 3) Combined PNG delete + .del create refusal surfaces explicit session-only diagnostic.
  const totalUri = await edgeCache.savePresetFrame('k-total-refusal', validPngA);
  fault = 'delete-and-marker';
  await assert.rejects(
    edgeCache.deletePresetFrame('k-total-refusal'),
    /session-only; tombstone write failed/,
    'total write refusal must report session-only suppression explicitly',
  );
  assert.equal(await edgeCache.getCachedPresetFrame('k-total-refusal'), undefined);
  fault = '';
  assert.equal(await edgeCache.getCachedPresetFrame('k-total-refusal'), undefined);
  assert.equal(vfs.has(totalUri), false, 'same-session lookup clears pending delete once fault clears');

  // 3b) Throwing Paths.document getter during deletePresetFrame must reject (not look unsupported).
  const getterUri = await edgeCache.savePresetFrame('k-getter-fail', validPngA);
  fault = 'paths-getter';
  await assert.rejects(
    edgeCache.deletePresetFrame('k-getter-fail'),
    /directory unavailable, session-only suppression/,
    'throwing Paths.document getter must reject deletePresetFrame instead of returning unsupported',
  );
  fault = '';
  assert.equal(await edgeCache.getCachedPresetFrame('k-getter-fail'), undefined);
  assert.equal(vfs.has(getterUri), false, 'recovery retries pending delete after Paths.document getter recovers');

  // 4) Real watchdog guard verification: spawn check-lyric-theme.cjs itself with a hung
  // promise injected (guarded against recursion via KS_HUNG_PROBE=1).
  if (process.env.KS_HUNG_PROBE === '1') {
    await new Promise(() => {});
  } else {
    const { spawnSync } = require('node:child_process');
    const hangProbe = spawnSync(
      process.execPath,
      ['--experimental-strip-types', __filename],
      {
        encoding: 'utf8',
        timeout: 15000,
        env: { ...process.env, KS_HUNG_PROBE: '1' },
      },
    );
    assert.equal(hangProbe.error, undefined, 'hung probe must not fail to spawn');
    assert.equal(hangProbe.signal, null, 'hung probe must not be killed by external signal');
    assert.equal(hangProbe.status, 1, 'real watchdog guard must exit 1 on hung promise');
    assert.match(hangProbe.stderr || '', /checkPresetFrameCacheHardening (timed out|exited before settling)/);
  }
}
let cacheSuiteSettled = false;
const cacheSuiteWatchdog = setTimeout(() => {
  if (!cacheSuiteSettled) {
    console.error('checkPresetFrameCacheHardening timed out');
    process.exitCode = 1;
  }
}, 2500);
process.on('beforeExit', () => {
  if (!cacheSuiteSettled) {
    console.error('checkPresetFrameCacheHardening exited before settling');
    process.exitCode = 1;
  }
});
checkPresetFrameCacheHardening()
  .catch(error => { console.error(error); process.exitCode = 1; })
  .finally(() => {
    cacheSuiteSettled = true;
    clearTimeout(cacheSuiteWatchdog);
  });
