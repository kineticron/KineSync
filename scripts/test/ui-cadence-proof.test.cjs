const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const proof = require('../ios-dev-ci/ui-cadence-proof.cjs');
const { resolvePaths } = require('../ios-dev-ci/ci.cjs');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const symbols = [
  '_OBJC_CLASS_$_RCTLoomDisplayLink',
  '_OBJC_CLASS_$_RCTScheduler',
  '_OBJC_CLASS_$_KineSyncUICadenceCollector',
  '_$s18KineSyncRustLyrics0aB26UICadenceDiagnosticsModuleCN',
];

function image(names = symbols) {
  const strings = Buffer.from('\0' + names.join('\0') + '\0___block_descriptor_3_e\x01\xff\0', 'latin1');
  const count = names.length + 1;
  const table = 320, pool = table + 16 * count;
  const bytes = Buffer.alloc(pool + strings.length);
  const write = (offset, ...words) => words.forEach((word, index) => bytes.writeUInt32LE(word, offset + index * 4));
  write(0, 0xfeedfacf, 0x100000c, 0, 2, 3, 200);
  write(32, 0x32, 24, 2);
  write(56, 0x19, 152);
  write(80, 0x1000, 0, bytes.length, 0, 0, 0, bytes.length, 0, 7, 5, 1);
  bytes.write('__text', 128);
  bytes.write('__TEXT', 144);
  write(160, 0x1100, 0, 64, 0, 256);
  write(192, 0x80000400);
  write(208, 2, 24, table, count, pool, strings.length);
  strings.copy(bytes, pool);
  let index = 1;
  for (let row = 0; row < count; row++) {
    write(table + row * 16, index, 0x10f, 0x1100 + row * 4);
    index = strings.indexOf(0, index) + 1;
  }
  return bytes;
}

test('exact definitions tolerate unrelated raw descriptor bytes', () => {
  assert.deepEqual(Object.keys(proof.presence(image())), symbols);
});

test('each owner, collector and module requires its own exact definition', () => {
  for (const [index, name] of symbols.entries()) {
    const others = symbols.filter(symbol => symbol !== name);
    for (const decoys of [[], ['other' + name], [name + 'Other'], [name + '\x01'], [name + '\xff']]) {
      assert.throws(() => proof.presence(image([...others, ...decoys])), /Missing packaged definition/);
    }
    assert.throws(() => proof.presence(image([...symbols, name])), /Duplicate definition/);
    for (const type of [0x01, 0x03, 0x0b, 0xef]) {
      const bytes = image();
      bytes[320 + index * 16 + 4] = type;
      assert.throws(() => proof.presence(bytes), /Missing packaged definition/);
    }
  }
});

test('wrong image, platform, symbol bounds, section or address fail closed', () => {
  assert.throws(() => proof.presence(Buffer.from(symbols.join('\0'))), /thin arm64/);
  for (const [offset, value] of [[4, 7], [12, 1], [40, 7], [208, 0], [220, 500], [228, 999],
    [320, 0], [324, 0x20f], [328, 0x1140]]) {
    const bytes = image();
    bytes.writeUInt32LE(value, offset);
    assert.throws(() => proof.presence(bytes));
  }
});

function fixture() {
  const checkout = 'a'.repeat(40);
  const env = { GITHUB_WORKSPACE: '/work/repo', HOME: '/home/runner', RUNNER_TEMP: '/temp',
    GITHUB_REF: 'refs/heads/loom-spike', GITHUB_RUN_ID: '12', GITHUB_RUN_ATTEMPT: '3',
    GITHUB_SHA: checkout, EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA: checkout };
  const paths = resolvePaths(env.GITHUB_WORKSPACE, env.HOME, env.RUNNER_TEMP);
  env.CI_EVIDENCE_DIR = paths.evidence;
  const state = { schema: 1, paths, sha: checkout, ref: env.GITHUB_REF, run_id: '12', attempt: '3' };
  const build = { app: paths.derived + '/Build/Products/Debug-iphoneos/Client.app',
    platform: 'iphoneos', configuration: 'Debug' };
  const executable = 'Client', ipa = paths.ipa;
  const plist = Buffer.from('synthetic plist'), bytes = image();
  const builtHash = hash(bytes), plistHash = hash(plist), ipaHash = hash('synthetic ipa');
  const link = { app_image: build.app + '/Client', sha256: builtHash };
  const members = new Map([['Payload/Client.app/Info.plist', plist], ['Payload/Client.app/Client', bytes]]);
  const entries = Array.from(members, ([path, data]) => ({ path, type: 'file', sha256: hash(data) }));
  const manifest = { ipa, sha256: ipaHash, entries };
  function extract(archive, member) {
    assert.equal(archive, '/work/repo/ExpoLyrics/ExpoLyrics-development.ipa');
    return members.get(member);
  }
  return { env, state, build, checkout, ipa, manifest, link, executable, builtHash, plistHash, ipaHash, extract };
}

test('run identity binds checkout, diagnostics, attempt, target and owned paths', () => {
  const { env, state, build, checkout } = fixture();
  proof.validateRun(env, state, build, checkout);
  for (const key of ['GITHUB_SHA', 'GITHUB_RUN_ID', 'GITHUB_RUN_ATTEMPT', 'GITHUB_REF',
    'EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA', 'CI_EVIDENCE_DIR']) {
    assert.throws(() => proof.validateRun({ ...env, [key]: '' }, state, build, checkout));
  }
  for (const key of ['ref', 'run_id', 'attempt', 'sha']) {
    assert.throws(() => proof.validateRun(env, { ...state, [key]: 'stale' }, build, checkout));
  }
  for (const key of ['ipa', 'derived', 'evidence']) {
    const paths = { ...state.paths, [key]: '/other' };
    assert.throws(() => proof.validateRun(env, { ...state, paths }, build, checkout));
  }
  for (const change of [{ app: '/other/Client.app' }, { app: state.paths.derived + '/../Client.app' },
    { platform: 'iphonesimulator' }, { configuration: 'Release' }]) {
    assert.throws(() => proof.validateRun(env, state, { ...build, ...change }, checkout));
  }
  assert.throws(() => proof.validateRun(env, state, build, 'b'.repeat(40)));
});

test('only the manifest-bound IPA executable and matching main plist are accepted', () => {
  const input = fixture();
  const result = proof.inspectPackage(input);
  assert.equal(result.member, 'Payload/Client.app/Client');
  assert.deepEqual(result.bytes, image());
  assert.deepEqual(Object.keys(result.symbols), symbols);
  for (const change of [{ ipa: '/other.ipa' }, { ipaHash: hash('other') }, { builtHash: hash('other') },
    { plistHash: hash('other') }, { executable: '../Client' }, { executable: '*' },
    { link: { ...input.link, app_image: '/other/Client' } }, { link: { ...input.link, sha256: hash('other') } }]) {
    assert.throws(() => proof.inspectPackage({ ...input, ...change }));
  }
  const [plist, binary] = input.manifest.entries;
  for (const entries of [[plist], [plist, binary, binary], [plist, binary, { ...plist, path: 'Payload/Other.app/Info.plist' }],
    [plist, { ...binary, path: 'Payload/Other.app/Client' }], [plist, { ...binary, type: 'symlink' }]]) {
    assert.throws(() => proof.inspectPackage({ ...input, manifest: { ...input.manifest, entries } }));
  }
});

test('wrong bytes fail even with all symbols and matching digests cannot replace module presence', () => {
  const input = fixture();
  const extract = (ipa, member) => member.endsWith('/Client') ? image([...symbols, '_extra']) : input.extract(ipa, member);
  assert.throws(() => proof.inspectPackage({ ...input, extract }), /Packaged bytes mismatch/);
  const missing = image(symbols.slice(0, -1));
  input.builtHash = input.link.sha256 = input.manifest.entries[1].sha256 = hash(missing);
  const incomplete = (ipa, member) => member.endsWith('/Client') ? missing : input.extract(ipa, member);
  assert.throws(() => proof.inspectPackage({ ...input, extract: incomplete }), /Missing packaged definition/);
});

test('dedicated Loom proof requires the dispatched branch to match the recorded ref', () => {
  const { env, state, build, checkout } = fixture();
  env.GITHUB_REF = 'refs/heads/ci/loom-dev-ipa-dec18-ui';
  assert.throws(() => proof.validateRun(env, state, build, checkout), /Stale run identity/);
  state.ref = env.GITHUB_REF;
  proof.validateRun(env, state, build, checkout);
});

test('Loom ref accepts only exact short or single heads-prefixed branch',()=>{
 for(const branch of ['loom-spike','ci/loom-dev-ipa-dec18-ui']) {
  for(const ref of [branch,'refs/heads/'+branch])
   assert.equal(proof.validateLoomRef(ref),branch);
  assert.throws(()=>proof.validateLoomRef('refs/tags/'+branch));
  assert.throws(()=>proof.validateLoomRef('refs/heads/'+branch+'-other'));
 }
 for(const ref of [undefined,null,0,{},[],['loom-spike'],'','main','rust-renderer-spike',
  'refs/heads/main','refs/heads/refs/heads/loom-spike','refs/heads/refs/heads/refs/heads/loom-spike',
  'refs/tags/loom-spike','refs/remotes/origin/loom-spike','refs/pull/1/head',
  'heads/loom-spike','refs/heads//loom-spike','/refs/heads/loom-spike',
  'prefixloom-spike','loom-spike-suffix','refs/heads/loom-spike/child','LOOM-SPIKE',
  ...['loom-spike','refs/heads/loom-spike'].flatMap(ref=>
   [' ', '\t', '\n', '\r', '\r\n', '\0', '\u00a0'].flatMap(pad=>[pad+ref,ref+pad]))])
  assert.throws(()=>proof.validateLoomRef(ref),/Loom-only artifact proof/);
});
test('workflow proof shares the single build with unchanged existing Apple gates',()=>{
 const w=fs.readFileSync(path.resolve(__dirname,'../../.github/workflows/ios-development-build.yml'),'utf8');
 assert.equal((w.match(/ui-cadence-proof\.cjs artifact/g)||[]).length,1);
 assert.equal((w.match(/ci\.cjs build\b/g)||[]).length,1);
 assert.equal((w.match(/apple-tuning-proof\.cjs archive-gate/g)||[]).length,1);
 assert.equal((w.match(/apple-tuning-proof\.cjs package-inventory/g)||[]).length,1);
 assert(w.indexOf('ui-cadence-proof.cjs artifact')>w.indexOf('ci.cjs package'));
 assert(w.indexOf('ui-cadence-proof.cjs artifact')<w.indexOf('Start cache publication timing'));
 assert(w.includes('tee "$CI_EVIDENCE_DIR/native-build.log"'));
 assert(w.includes('ci.cjs package'));
 assert(w.indexOf('ui-cadence-proof.cjs artifact')>w.indexOf('apple-tuning-proof.cjs package-inventory'));
 assert.match(w,/if: github\.ref == 'refs\/heads\/loom-spike' \|\| github\.ref == 'refs\/heads\/ci\/loom-dev-ipa-dec18-ui'\n        env:\n          UI_CADENCE_PRESENCE_FORMAT: packaged-symbols-v1\n        run: node scripts\/ios-dev-ci\/ui-cadence-proof\.cjs artifact/);
});

test('source receipts use materialized override paths, never archive src paths or fallback roots', () => {
  const os = require('node:os');
  const vm = require('node:vm');
  const { createRequire } = require('node:module');
  const { execFileSync } = require('node:child_process');
  const checker = path.resolve(__dirname, '../ios-dev-ci/ui-cadence-proof.cjs');
  const context = { require: createRequire(checker), module: { exports: {} }, process, Buffer };
  vm.runInNewContext(fs.readFileSync(checker, 'utf8') + '\nmodule.exports.sourceChecks = sourceChecks;', context);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cadence-source-path-'));
  const archiveName = 'react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720.tgz';
  const vendor = path.resolve(__dirname, '../../vendor', archiveName);
  fs.mkdirSync(path.join(root, 'vendor'));
  fs.symlinkSync(vendor, path.join(root, 'vendor', archiveName));
  const installed = path.join(root, 'ExpoLyrics/node_modules/.loom/react-native');
  const checkout = 'a'.repeat(40);
  const evidence = path.join(root, 'evidence');
  fs.mkdirSync(evidence);
  fs.writeFileSync(path.join(evidence, 'rust-js-path.jsbundle'), 'KineSyncUICadenceDiagnostics uiCadenceSnapshot ' + checkout);
  fs.writeFileSync(path.join(evidence, 'rust-js-path.map'), JSON.stringify({
    version: 3, sources: ['/lib/device-diagnostics.ts'], names: [], mappings: '',
  }));
  const manifest = JSON.parse(execFileSync('tar', ['xOf', vendor, 'package/overrides.json']));
  const expected = new Map();
  for (const name of ['RCTLoomDisplayLink', 'RCTScheduler']) {
    const relative = 'React/Fabric/' + name + '.mm';
    assert(manifest.overrides.some(entry => entry.file === relative));
    const bytes = execFileSync('tar', ['xOf', vendor, 'package/src/' + relative]);
    const file = path.join(installed, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
    expected.set(name + '.mm', hash(bytes));
  }
  const check = () => context.module.exports.sourceChecks(root, evidence, checkout, (name, bytes) => {
    assert.equal(hash(bytes), expected.get(name));
  });
  const result = check();
  assert.equal(result.source.length, 2);
  assert(result.source.every(entry => entry.path.startsWith(installed + '/React/Fabric/')));
  const source = path.join(installed, 'React/Fabric/RCTLoomDisplayLink.mm');
  const original = fs.readFileSync(source);
  fs.writeFileSync(source, 'wrong version');
  assert.throws(check, /Shipped\/installed source mismatch/);
  fs.writeFileSync(source, original);
  const decoy = path.join(installed, 'src/React/Fabric/RCTLoomDisplayLink.mm');
  fs.mkdirSync(path.dirname(decoy), { recursive: true });
  fs.renameSync(source, decoy);
  assert.throws(check, /ENOENT/);
  fs.renameSync(decoy, source);
  fs.writeFileSync(path.join(evidence, 'rust-js-path.jsbundle'), 'wrong checkout');
  assert.throws(check, /Missing offline export path/);
  // Retain this test's private fixture for inspection. No existing paths are removed.
});
