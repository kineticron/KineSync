const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');

const source = fs.readFileSync(path.join(__dirname, '../lib/incoming-vault-share.ts'), 'utf8');
const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
const loaded = { exports: {} };
new Function('module', 'exports', compiled)(loaded, loaded.exports);
const { readIncomingVaultShare, incomingTtmlFilePayload, SHARE_BUILD_MESSAGE } = loaded.exports;
const nativeIntent = { exports: {} };
const intentCode = ts.transpileModule(fs.readFileSync(path.join(__dirname, '../app/+native-intent.ts'), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS },
}).outputText;
new Function('module', 'exports', 'require', intentCode)(nativeIntent, nativeIntent.exports, name => {
  assert.equal(name, '../lib/incoming-vault-share');
  return loaded.exports;
});


async function main() {
  const { TTML_SHARE_OPTIONS, buildDefaultTtmlFilename } = require('../lib/lyrics-ttml-export');
  const ios = JSON.parse(fs.readFileSync(path.join(__dirname, '../app.json'), 'utf8')).expo.ios.infoPlist;
  const declared = ios.UTImportedTypeDeclarations.find(type => type.UTTypeIdentifier === TTML_SHARE_OPTIONS.UTI);
  assert.deepEqual(declared.UTTypeConformsTo, ['public.xml']);
  assert.deepEqual(declared.UTTypeTagSpecification['public.filename-extension'], ['ttml']);
  assert.equal(declared.UTTypeTagSpecification['public.mime-type'], TTML_SHARE_OPTIONS.mimeType);
  assert.equal(TTML_SHARE_OPTIONS.mimeType, 'application/ttml+xml');
  assert.ok(ios.CFBundleDocumentTypes.some(type => type.LSItemContentTypes.includes(TTML_SHARE_OPTIONS.UTI)));
  assert.equal(ios.LSSupportsOpeningDocumentsInPlace, false);
  assert.ok(buildDefaultTtmlFilename({ title: 'Song', artist: 'Artist' }).endsWith('.ttml'));

  // Execute production redirection for cold and warm native file-open events.
  for (const uri of [
    'file:///private/var/mobile/Inbox/Josh%20%26%20juna%20-%20crush.ttml',
    'file:///private/Inbox/%E6%AD%8C.TTML',
    'content://documents/lyrics/test.ttml',
  ]) {
    for (const initial of [true, false]) {
      const route = nativeIntent.exports.redirectSystemPath({ path: uri, initial });
      assert.equal(route.split('?')[0], '/vault');
      const incomingFile = new URL(route, 'expolyrics://app').searchParams.get('incomingFile');
      assert.equal(incomingFile, uri);
      const payload = incomingTtmlFilePayload(incomingFile);
      assert.equal(payload.contentUri, uri);
      assert.equal(payload.contentType, 'file');
      assert.ok(payload.originalName.endsWith('.ttml') || payload.originalName.endsWith('.TTML'));
    }
  }
  for (const value of [undefined, ['file:///test.ttml'], '', '/vault', 'not a URL',
    'https://example.com/test.ttml', 'file://remote/test.ttml', 'file:///test.xml',
    'file:///test.ttml.exe', 'file:///bad%ZZ.ttml', 'file:///nested%2Ftest.ttml']) {
    assert.equal(incomingTtmlFilePayload(value), null);
  }
  for (const initial of [true, false]) {
    assert.equal(nativeIntent.exports.redirectSystemPath({ path: 'expolyrics://expo-sharing', initial }), '/vault');
    assert.equal(nativeIntent.exports.redirectSystemPath({ path: '/renderer-lab', initial }), '/renderer-lab');
    assert.equal(nativeIntent.exports.redirectSystemPath({ path: 'file:///test.xml', initial }), 'file:///test.xml');
  }

  // Execute the production hook with persistent refs and dependency-aware
  // rerenders. Only React, Router and native I/O boundaries are injected.
  const hookSource = fs.readFileSync(path.join(__dirname, '../hooks/use-vault-incoming-share.ts'), 'utf8');
  const hookCode = ts.transpileModule(hookSource, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const slots = [], cleanups = [];
  let effects = [], slot = 0, nativeClears = 0, nativeReads = 0;
  let params = { incomingFile: 'file:///A.ttml' };
  let nativePayloads = [], resolveNative;
  let deferNative = false;
  let onAppState;
  const same = (a, b) => a && b && a.length === b.length && a.every((v, i) => Object.is(v, b[i]));
  const hook = { exports: {} };
  new Function('module', 'exports', 'require', hookCode)(hook, hook.exports, name => {
    if (name === 'react') return {
      useState(initial) { const i = slot++; if (!(i in slots)) slots[i] = initial; return [slots[i], value => { slots[i] = value; }]; },
      useRef(value) { const i = slot++; return slots[i] ?? (slots[i] = { current: value }); },
      useCallback(fn, deps) { const i = slot++; if (!same(slots[i]?.deps, deps)) slots[i] = { fn, deps }; return slots[i].fn; },
      useEffect(fn, deps) { const i = slot++; if (!same(slots[i], deps)) { slots[i] = deps; effects.push(() => { cleanups[i]?.(); cleanups[i] = fn(); }); } },
    };
    if (name === 'expo-router') return {
      useLocalSearchParams: () => params,
      router: { setParams: values => { params = { ...params, ...values }; } },
    };
    if (name === 'react-native') return {
      Platform: { OS: 'ios' },
      AppState: { addEventListener: (_, callback) => { onAppState = callback; return { remove() {} }; } },
    };
    if (name === 'expo-sharing') return {
      getSharedPayloads() { nativeReads++; return nativePayloads; },
      getResolvedSharedPayloadsAsync: () => deferNative ? new Promise(resolve => { resolveNative = resolve; }) : Promise.resolve(nativePayloads),
      clearSharedPayloads() { nativeClears++; },
    };
    assert.equal(name, '@/lib/incoming-vault-share');
    return loaded.exports;
  });
  function render() {
    slot = 0;
    const value = hook.exports.useVaultIncomingShare();
    const pending = effects; effects = []; pending.forEach(fn => fn());
    return value;
  }
  render();
  const A = render(), payloadA = A.resolvedSharedPayloads[0];
  assert.equal(payloadA.contentUri, 'file:///A.ttml');
  onAppState('active');
  assert.equal(render().resolvedSharedPayloads[0], payloadA, 'Foreground must preserve an in-flight direct owner');
  params = { incomingFile: 'file:///B.ttml' };
  render();
  const B = render(), payloadB = B.resolvedSharedPayloads[0];
  assert.equal(A.isCurrentShare(payloadA), false);
  assert.equal(B.isCurrentShare(payloadB), true);
  A.clearSharedPayloads();
  assert.equal(params.incomingFile, 'file:///B.ttml');
  assert.equal(render().resolvedSharedPayloads[0], payloadB);
  B.clearSharedPayloads();
  render(); await Promise.resolve();
  const completed = render();
  assert.equal(params.incomingFile, undefined);
  assert.deepEqual(completed.resolvedSharedPayloads, []);
  assert.equal(completed.error, null);
  assert.equal(nativeReads, 0, 'Direct completion must not query a missing share extension');
  assert.equal(nativeClears, 0, 'Direct files do not own the native inbox');
  // The same URL can be delivered again after terminal cleanup, including errors.
  params = { incomingFile: 'file:///B.ttml' }; render();
  const repeated = render();
  assert.equal(repeated.isCurrentShare(repeated.resolvedSharedPayloads[0]), true);
  assert.notEqual(repeated.resolvedSharedPayloads[0], payloadB);
  repeated.clearSharedPayloads(); render(); render();

  // Native intake still works later, and stale native callbacks cannot clear B.
  nativePayloads = [{ contentUri: 'file:///native-A.ttml', contentType: 'file' }];
  onAppState('active'); await Promise.resolve(); await Promise.resolve();
  const nativeA = render();
  nativePayloads = [{ contentUri: 'file:///native-B.ttml', contentType: 'file' }];
  deferNative = true;
  onAppState('active');
  assert.equal(nativeA.isCurrentShare(nativeA.resolvedSharedPayloads[0]), false, 'New inbox must invalidate A before B resolves');
  nativeA.clearSharedPayloads();
  assert.equal(nativeClears, 0);
  resolveNative(nativePayloads); await Promise.resolve(); await Promise.resolve();
  const nativeB = render();
  nativeA.clearSharedPayloads();
  assert.equal(render().resolvedSharedPayloads[0], nativeB.resolvedSharedPayloads[0]);
  assert.equal(nativeClears, 0);
  nativeB.clearSharedPayloads();
  assert.equal(nativeClears, 1);

  // Exercise the real async import body with deferred reads and saves. This
  // proves state-machine ownership, not iOS provider or device behavior.
  const vault = fs.readFileSync(path.join(__dirname, '../app/(tabs)/vault.tsx'), 'utf8');
  const start = vault.indexOf('  const prepareImport =');
  const segment = vault.slice(start, vault.indexOf('\n  useEffect(() => {', start));
  const reads = {}, saves = [], published = {};
  let metadata = { title: '', artist: '' }, current = 'A', clearCount = 0;
  const env = {
    useCallback: fn => fn, setMessage: v => { published.message = v; },
    File: class { constructor(uri) { this.uri = uri; this.size = 1; } text() { return new Promise(resolve => { reads[this.uri] = resolve; }); } },
    MAX_IMPORT_BYTES: 2097152,
    parseTtmlToLyrics: text => ({ lyrics: [{ text }], durationMs: 1 }),
    extractTtmlMetadata: () => metadata,
    setEditing() {}, setTitle: v => { published.title = v; }, setArtist() {},
    setDraft: v => { published.draft = v; }, setBusy() {},
    saveMobileVaultLyrics: () => new Promise(resolve => saves.push(resolve)),
    clearSharedPayloads() { clearCount++; }, reload: async () => {},
  };
  const prepareCode = ts.transpileModule(segment + '\nreturn prepareImport;', { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText;
  const prepare = new Function(...Object.keys(env), prepareCode)(...Object.values(env));
  const oldRead = prepare('file:///read-A.ttml', 'A.ttml', true, () => current === 'A');
  current = 'B';
  const newRead = prepare('file:///read-B.ttml', 'B.ttml', true, () => current === 'B');
  reads['file:///read-B.ttml']('<tt>B</tt>'); await newRead;
  const draftB = published.draft;
  reads['file:///read-A.ttml']('<tt>A</tt>'); await oldRead;
  assert.equal(published.title, 'B');
  assert.equal(published.draft, draftB);
  metadata = { title: 'A', artist: 'artist' }; current = 'A';
  const oldSave = prepare('file:///save-A.ttml', 'A.ttml', true, () => current === 'A');
  reads['file:///save-A.ttml']('<tt>A</tt>'); await Promise.resolve();
  current = 'B';
  saves[0](); await oldSave;
  assert.equal(clearCount, 0, 'Stale save cannot clear the newer share');
  assert.equal(published.draft, draftB);
  cleanups.forEach(fn => fn?.());

  // Reproduce a development binary without the newly configured iOS App Group.
  const oldBuild = await readIncomingVaultShare({
    getSharedPayloads() { throw new Error('Expo-sharing has failed to fetch the app group id'); },
    getResolvedSharedPayloadsAsync() { assert.fail('Must not resolve after the native getter throws'); },
  });
  assert.deepEqual(oldBuild.payloads, []);
  assert.equal(oldBuild.error.message, SHARE_BUILD_MESSAGE);
  assert.equal((await readIncomingVaultShare({})).error.message, SHARE_BUILD_MESSAGE);
  assert.equal((await readIncomingVaultShare({
    getSharedPayloads() { throw new TypeError('SharingNativeModule.getSharedPayloads is not a function'); },
    getResolvedSharedPayloadsAsync() { assert.fail('Missing native API'); },
  })).error.message, SHARE_BUILD_MESSAGE);

  const empty = await readIncomingVaultShare({
    getSharedPayloads: () => [],
    getResolvedSharedPayloadsAsync() { assert.fail('An empty inbox needs no resolution'); },
  });
  assert.deepEqual(empty, { payloads: [], error: null });

  const payload = { shareType: 'file', value: 'file:///sample.ttml', contentUri: 'file:///sample.ttml', originalName: 'sample.ttml' };
  assert.deepEqual(await readIncomingVaultShare({
    getSharedPayloads: () => [payload],
    getResolvedSharedPayloadsAsync: async () => [payload],
  }), { payloads: [payload], error: null });

  const unreadable = await readIncomingVaultShare({
    getSharedPayloads: () => [payload],
    getResolvedSharedPayloadsAsync: async () => { throw new Error('Permission denied'); },
  });
  assert.match(unreadable.error.message, /Could not read the shared file: Permission denied/);
  console.log('Vault incoming-share checks passed: missing native API, missing iOS App Group, empty inbox, shared TTML and resolution errors.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
