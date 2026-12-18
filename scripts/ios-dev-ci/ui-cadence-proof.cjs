// Loom Debug IPA symbol presence only. No registration, execution or cadence claim.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { linkedMachO } = require('./apple-tuning-proof.cjs');
const { resolvePaths } = require('./ci.cjs');
const { sourceMapSources } = require('./link-proof.cjs');

const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const need = (condition, message) => { if (!condition) throw new Error(message); };
const format = 'packaged-symbols-v1';
const required = [
  '_OBJC_CLASS_$_RCTLoomDisplayLink',
  '_OBJC_CLASS_$_RCTScheduler',
  '_OBJC_CLASS_$_KineSyncUICadenceCollector',
  '_$s18KineSyncRustLyrics0aB26UICadenceDiagnosticsModuleCN',
];

function presence(image) {
  linkedMachO(image);
  const sections = [null];
  let table;
  for (let offset = 32; offset < 32 + image.readUInt32LE(20); offset += image.readUInt32LE(offset + 4)) {
    const command = image.readUInt32LE(offset);
    if (command === 2) {
      need(!table && image.readUInt32LE(offset + 4) === 24, 'Invalid or duplicate LC_SYMTAB');
      table = offset;
    }
    if (command !== 0x19) continue;
    for (let index = 0; index < image.readUInt32LE(offset + 64); index++) {
      const section = offset + 72 + index * 80;
      sections.push({ address: image.readBigUInt64LE(section + 32), size: image.readBigUInt64LE(section + 40) });
    }
  }
  need(table, 'Missing LC_SYMTAB');
  const start = image.readUInt32LE(table + 8), count = image.readUInt32LE(table + 12);
  const strings = image.readUInt32LE(table + 16), length = image.readUInt32LE(table + 20);
  need(start >= 32 + image.readUInt32LE(20) && start + count * 16 <= strings &&
    strings + length <= image.length, 'Invalid symbol table bounds');
  const names = image.subarray(strings, strings + length);
  const found = new Map();
  for (let offset = start; offset < start + count * 16; offset += 16) {
    const type = image[offset + 4];
    const isDebug = type & 0xe0, isSection = (type & 0x0e) === 0x0e;
    if (isDebug || !isSection) continue;
    const index = image.readUInt32LE(offset);
    if (names[index] !== 0x5f) continue;
    const end = names.indexOf(0, index);
    need(end !== -1, 'Unterminated symbol name');
    const name = names.toString('latin1', index, end);
    if (!required.includes(name)) continue;
    const section = sections[image[offset + 5]];
    const address = image.readBigUInt64LE(offset + 8);
    need(section && address >= section.address && address < section.address + section.size,
      'Invalid definition for ' + name);
    need(!found.has(name), 'Duplicate definition for ' + name);
    found.set(name, '0x' + address.toString(16));
  }
  for (const name of required) need(found.has(name), 'Missing packaged definition for ' + name);
  return Object.fromEntries(found);
}

function validateLoomRef(ref) {
  const branch = ['loom-spike', 'ci/loom-dev-ipa-dec18-ui'].find(name => ref === name || ref === `refs/heads/${name}`);
  need(branch, 'Loom-only artifact proof');
  return branch;
}

function validateRun(env, state, build, checkout) {
  const branch = validateLoomRef(state.ref);
  need(env.GITHUB_REF === `refs/heads/${branch}` && state.schema === 1 &&
    /^[1-9]\d*$/.test(env.GITHUB_RUN_ID) && state.run_id === env.GITHUB_RUN_ID &&
    /^[1-9]\d*$/.test(env.GITHUB_RUN_ATTEMPT) && state.attempt === env.GITHUB_RUN_ATTEMPT, 'Stale run identity');
  need(/^[a-f0-9]{40}$/.test(checkout) && checkout === env.GITHUB_SHA &&
    checkout === env.EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA && checkout === state.sha, 'Source SHA mismatch');
  need(build.configuration === 'Debug' && build.platform === 'iphoneos', 'Wrong target');
  const paths = resolvePaths(env.GITHUB_WORKSPACE, env.HOME, env.RUNNER_TEMP);
  need(paths.evidence === env.CI_EVIDENCE_DIR && ['derived', 'evidence', 'ipa'].every(key =>
    paths[key] === state.paths[key]), 'Unexpected CI paths');
  need(build.app === path.resolve(build.app) && build.app.startsWith(paths.derived + path.sep) &&
    /^[\w .-]+\.app$/.test(path.basename(build.app)), 'Unexpected app path');
}

function inspectPackage({ build, ipa, manifest, link, executable, builtHash, plistHash, ipaHash, extract }) {
  need(typeof executable === 'string' && /^[\w-][\w .-]*$/.test(executable), 'Invalid executable name');
  need(manifest.ipa === ipa && manifest.sha256 === ipaHash, 'IPA provenance mismatch');
  need(link.app_image === path.join(build.app, executable) && link.sha256 === builtHash, 'Linked image mismatch');
  const prefix = 'Payload/' + path.basename(build.app) + '/';
  const entries = manifest.entries;
  need(entries.filter(entry => /^Payload\/[^/]+\.app\/Info\.plist$/.test(entry.path)).length === 1,
    'Expected one main app');
  function readMember(name, expected) {
    const member = prefix + name;
    const matches = entries.filter(entry => entry.path === member);
    need(matches.length === 1 && matches[0].type === 'file' && matches[0].sha256 === expected,
      'Wrong package entry ' + member);
    const bytes = extract(ipa, member);
    need(hash(bytes) === expected, 'Packaged bytes mismatch ' + member);
    return bytes;
  }
  readMember('Info.plist', plistHash);
  const bytes = readMember(executable, builtHash);
  return { bytes, member: prefix + executable, symbols: presence(bytes) };
}

function sourceChecks(root, evidence, checkout, save) {
  const vendor = path.join(root, 'vendor/react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720.tgz');
  const source = [];
  for (const name of ['RCTLoomDisplayLink', 'RCTScheduler']) {
    const relative = 'src/React/Fabric/' + name + '.mm';
    const bytes = execFileSync('tar', ['xOf', vendor, 'package/' + relative]);
    const installed = path.join(root, 'ExpoLyrics/node_modules/.loom/react-native', 'React/Fabric/' + name + '.mm');
    need(hash(bytes) === hash(fs.readFileSync(installed)), 'Shipped/installed source mismatch');
    save(name + '.mm', bytes);
    source.push({ path: installed, sha256: hash(bytes) });
  }
  const bundle = fs.readFileSync(path.join(evidence, 'rust-js-path.jsbundle'), 'utf8');
  const map = JSON.parse(fs.readFileSync(path.join(evidence, 'rust-js-path.map'), 'utf8'));
  need(bundle.includes('KineSyncUICadenceDiagnostics') && bundle.includes('uiCadenceSnapshot') &&
    bundle.includes(checkout) && sourceMapSources(map).some(name => name.endsWith('/lib/device-diagnostics.ts')),
    'Missing offline export path');
  return { source, vendor_sha256: hash(fs.readFileSync(vendor)) };
}

function artifact(env = process.env) {
  need(process.platform === 'darwin', 'Requires Apple artifact tooling');
  need(env.UI_CADENCE_PRESENCE_FORMAT === format, 'Unexpected cadence workflow format');
  const root = env.GITHUB_WORKSPACE, evidence = env.CI_EVIDENCE_DIR;
  need(path.isAbsolute(root) && evidence === resolvePaths(root, env.HOME, env.RUNNER_TEMP).evidence,
    'Unexpected CI roots');
  const out = path.join(evidence, 'ui-cadence');
  fs.mkdirSync(out);
  const save = (name, bytes) => fs.writeFileSync(path.join(out, name), bytes, { flag: 'wx' });
  const read = name => JSON.parse(fs.readFileSync(path.join(evidence, name), 'utf8'));
  try {
    const state = read('state.json'), build = read('built-app.json');
    const checkout = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trimEnd();
    validateRun(env, state, build, checkout);
    const { derived, ipa } = state.paths;
    need(fs.realpathSync(build.app).startsWith(fs.realpathSync(derived) + path.sep) &&
      !fs.lstatSync(build.app).isSymbolicLink() && fs.lstatSync(ipa).isFile() &&
      fs.realpathSync(ipa) === path.join(fs.realpathSync(root), path.relative(root, ipa)), 'Unexpected physical path');
    const plist = path.join(build.app, 'Info.plist');
    need(fs.lstatSync(plist).isFile(), 'Invalid built Info.plist');
    const plistBytes = fs.readFileSync(plist);
    const executable = JSON.parse(execFileSync('plutil', ['-convert', 'json', '-o', '-', '-'],
      { input: plistBytes })).CFBundleExecutable;
    const link = read('rust-link-proof.json');
    need(path.dirname(link.app_image) === build.app && fs.lstatSync(link.app_image).isFile(), 'Invalid built image');
    const builtHash = hash(fs.readFileSync(link.app_image)), ipaHash = hash(fs.readFileSync(ipa));
    const { bytes, member, symbols } = inspectPackage({
      build, ipa, manifest: read('ipa-manifest.json'), link, executable, builtHash, ipaHash, plistHash: hash(plistBytes),
      extract: (archive, entry) => execFileSync('unzip', ['-p', archive, entry], { maxBuffer: 512 * 1024 * 1024 }),
    });
    save('packaged-executable', bytes);
    const uuid = execFileSync('xcrun', ['dwarfdump', '--uuid', path.join(out, 'packaged-executable')]);
    save('uuid.txt', uuid);
    need(/^UUID: [A-Fa-f0-9-]{36} \(arm64\) .+/m.test(uuid.toString()), 'Missing executable UUID');
    const sources = sourceChecks(root, evidence, checkout, save);
    need(hash(fs.readFileSync(ipa)) === ipaHash && hash(fs.readFileSync(path.join(out, 'packaged-executable'))) === builtHash,
      'Artifact changed during inspection');
    const report = { status: 'PACKAGED_SYMBOL_PRESENCE_PASS', format, run_id: state.run_id, attempt: state.attempt,
      ref: state.ref, source_sha: checkout, configuration: build.configuration, platform: build.platform, arch: 'arm64',
      ipa, ipa_sha256: ipaHash, member, app_image: link.app_image, executable_sha256: builtHash, symbols, ...sources,
      runtime: 'NOT_RUN', device_artifact_verified: false,
      scope: 'Packaged definitions only. No registration, compiled behavior, runtime JS or cadence verification.' };
    save('result.json', JSON.stringify(report, null, 2) + '\n');
    return report;
  } catch (error) {
    save('failure.json', JSON.stringify({ status: 'FAIL', message: error.message, runtime: 'NOT_RUN' }) + '\n');
    throw error;
  }
}

module.exports = { validateLoomRef, validateRun, inspectPackage, presence };
if (require.main === module) {
  need(process.argv.length === 3 && process.argv[2] === 'artifact', 'Expected artifact inspection');
  artifact();
}
