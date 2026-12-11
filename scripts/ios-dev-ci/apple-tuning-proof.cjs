// Artifact evidence only. No dispatch, cleanup, cache publication or runtime claims.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const config = require('./config.json');
const { inspect, inventory, effectiveRust, validateRustIdentity } = require('./rust-device.cjs');
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex');
const json = file => JSON.parse(fs.readFileSync(file, 'utf8'));
const write = (file, value) => fs.writeFileSync(file, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const run = (cmd, args, options = {}) => execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 128 * 1024 * 1024, ...options });
const normalMarkers = ['fn blur(', 'fn downsample(', 'fn reconstructed(', '@fragment fn fs_main('];
const tuningMarkers = ['DEV_TUNING_BEGIN', 'LyricTint', '@group(0) @binding(7) var<uniform> tint',
  'kinesync-rust-lyrics-12-parameters', 'Incompatible tuning schema or renderer contract'];
const jsMarkers = ['connectRustLyricsDevTuning', 'onDevTuningOwner', 'applyDevTuning',
  'EXPO_PUBLIC_RUST_LYRICS_TUNING', 'sequenceFloor'];
function owned(dir) { fs.mkdirSync(dir); return dir; }
function scan(file, markers, hashOnly = false) {
  const found = Object.fromEntries(markers.map(s => [s, false]));
  const overlap = markers.length ? Math.max(...markers.map(s => Buffer.byteLength(s))) - 1 : 0;
  const bytes = Buffer.alloc(1024 * 1024);
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    let retained = 0;
    for (;;) {
      const size = fs.readSync(fd, bytes, retained, bytes.length - retained, null);
      if (!size) break;
      hash.update(bytes.subarray(retained, retained + size));
      const window = bytes.subarray(0, retained + size);
      for (const marker of markers) if (window.includes(marker)) found[marker] = true;
      retained = Math.min(overlap, window.length);
      window.copy(bytes, 0, window.length - retained);
    }
    return hashOnly ? hash.digest('hex') : found;
  } finally { fs.closeSync(fd); }
}
const digest = file => scan(file, [], true);
function checkMarkers(nm, found, expected) {
  if (!expected || !['release', 'development'].includes(expected.kind) || !Array.isArray(expected.features)) {
    throw new Error('Explicit identity and feature expectations required');
  }
  const positive = expected.kind === 'development' && expected.features.includes('dev-live-tuning');
  const has = symbol => new RegExp('\\b[Tt]\\s+_' + symbol + '$', 'm').test(nm);
  for (const symbol of ['kr_render', 'kr_dev_tuning_available', 'kr_apply_dev_tuning']) {
    if (!has(symbol)) throw new Error('Missing normal/C ABI symbol ' + symbol);
  }
  for (const [marker, present] of [
    ['kr_dev_live_tuning_build_marker', positive],
    ['kr_frame_trace_build_marker', expected.features.includes('dev-frame-trace')],
  ]) {
    if (has(marker) !== present) throw new Error('Development marker mismatch ' + marker);
  }
  for (const marker of normalMarkers) if (!found[marker]) throw new Error('Missing normal shader ' + marker);
  for (const marker of tuningMarkers) {
    if (Boolean(found[marker]) !== positive) throw new Error('Tuning content mismatch ' + marker);
  }
}
function lanes(root, inherited, sdk) {
  const common = { ...inherited };
  for (const key of ['CARGO_ENCODED_RUSTFLAGS', 'RUST_PREBUILT_DIR', 'RUST_DEVICE_KEY', 'RUST_PREBUILT_HIT']) delete common[key];
  Object.assign(common, {
    SDKROOT: sdk, CARGO_BUILD_TARGET: config.rust.target, RUSTUP_TOOLCHAIN: config.rust.toolchain,
    RUSTFLAGS: config.rust.rustflags, IPHONEOS_DEPLOYMENT_TARGET: config.rust.iosDeploymentTarget,
    CARGO_PROFILE_RELEASE_OPT_LEVEL: String(config.rust.optLevel),
    CARGO_PROFILE_RELEASE_DEBUG: String(config.rust.debugInfo), CARGO_PROFILE_RELEASE_LTO: config.rust.lto,
    CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS: String(config.rust.debugAssertions),
    CARGO_TARGET_DIR: path.join(root, 'target'),
  });
  return [
    { name: 'release-with-features', kind: 'release', features: [...config.developmentRustFeatures] },
    { name: 'development-without-features', kind: 'development', features: [...config.rust.features] },
  ].map(lane => ({ ...lane, env: { ...common, KINESYNC_RUST_BUILD_KIND: lane.kind },
    args: ['+' + config.rust.toolchain, 'build', '--locked', '--lib', '--manifest-path',
      'native/lyrics-renderer/Cargo.toml', '--target', config.rust.target, '--profile', config.rust.profile,
      '--message-format=json-render-diagnostics',
      ...(lane.features.length ? ['--features', lane.features.join(',')] : [])],
  }));
}
function cargoEvidence(log, lane, library) {
  const messages = fs.readFileSync(log, 'utf8').split('\n').filter(line => line.startsWith('{')).map(line => JSON.parse(line));
  const artifacts = messages.filter(m => m.reason === 'compiler-artifact' &&
    m.target?.name === 'lyrics_renderer' && m.filenames?.includes(library));
  if (artifacts.length !== 1 || artifacts[0].fresh ||
    JSON.stringify([...artifacts[0].features].sort()) !== JSON.stringify([...lane.features].sort())) {
    throw new Error('No fresh exact-feature Cargo artifact for lane ' + lane.name);
  }
  const scripts = messages.filter(m => m.reason === 'build-script-executed' &&
    m.package_id === artifacts[0].package_id);
  if (scripts.length !== 1 ||
    scripts[0].cfgs.includes('kinesync_development_build') !== (lane.kind === 'development')) {
    throw new Error('Actual build-script identity mismatch');
  }
  return { artifact: artifacts[0], build_script: scripts[0] };
}
function appleObject(library, output) {
  const members = run('xcrun', ['ar', '-t', library]).trim().split('\n');
  const member = members.find(name => /^lyrics_renderer.*\.rcgu\.o$/.test(name));
  if (!member) throw new Error('No actual renderer archive object');
  const bytes = run('xcrun', ['ar', '-p', library, member], { encoding: 'buffer' });
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf || bytes.readUInt32LE(4) !== 0x100000c) {
    throw new Error('Renderer object is not Mach-O arm64');
  }
  let ios = false, offset = 32;
  for (let i = 0; i < bytes.readUInt32LE(16); i++) {
    if (offset + 8 > bytes.length) throw new Error('Malformed Mach-O load command');
    const cmd = bytes.readUInt32LE(offset), size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || offset + size > bytes.length) throw new Error('Malformed Mach-O command size');
    if (cmd === 0x25 || (cmd === 0x32 && size >= 24 && bytes.readUInt32LE(offset + 8) === 2)) ios = true;
    offset += size;
  }
  if (!ios) throw new Error('Renderer object lacks iPhoneOS platform');
  fs.writeFileSync(path.join(output, 'renderer-sample.o'), bytes, { flag: 'wx' });
  return { member, sha256: sha(bytes), format: 'Mach-O arm64 iPhoneOS', scope: 'Representative renderer object, not every archive member' };
}
function archiveEvidence(library, expected, output) {
  const arch = run('xcrun', ['lipo', '-archs', library]).trim();
  if (arch !== 'arm64') throw new Error('Expected Apple arm64 archive');
  const nm = inventory(library);
  fs.writeFileSync(path.join(output, 'symbols.txt'), nm, { flag: 'wx' });
  const markers = scan(library, [...normalMarkers, ...tuningMarkers]);
  checkMarkers(nm, markers, expected);
  const result = { library, sha256: digest(library), arch, object: appleObject(library, output), markers, expected, positive: expected.kind === 'development' && expected.features.includes('dev-live-tuning'),
    scope: 'Apple static archive, not executed iPhoneOS code or a Release IPA' };
  write(path.join(output, 'archive.json'), result);
  return result;
}
function snapshotFramework() {
  const framework = path.join(process.env.RUST_PREBUILT_DIR, config.rust.framework);
  const checked = inspect(framework);
  return { library: checked.library, files: checked.files,
    manifest: digest(path.join(process.env.RUST_PREBUILT_DIR, 'manifest.json')) };
}
function archiveGate() {
  if (process.env.KINESYNC_IOS_BUILD_KIND !== 'development') throw new Error('Expected existing development job');
  // The real archive was built/validated with these exact CI profile settings.
  const expected = lanes('/unused', process.env, '/unused')[0].env;
  for (const key of ['RUSTFLAGS', 'CARGO_PROFILE_RELEASE_OPT_LEVEL', 'CARGO_PROFILE_RELEASE_DEBUG',
    'CARGO_PROFILE_RELEASE_LTO', 'CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS', 'IPHONEOS_DEPLOYMENT_TARGET']) {
    if (process.env[key] !== expected[key]) throw new Error('Actual development compiler setting mismatch ' + key);
  }
  if (process.env.CARGO_ENCODED_RUSTFLAGS) throw new Error('Unexpected encoded Rust flags in real build');
  const before = snapshotFramework();
  const manifest = json(path.join(process.env.RUST_PREBUILT_DIR, 'manifest.json'));
  validateRustIdentity(manifest, process.env.RUST_DEVICE_KEY, effectiveRust());
  if (JSON.stringify(manifest.files) !== JSON.stringify(before.files)) throw new Error('Manifest/archive mismatch');
  const root = owned(path.join(process.env.CI_EVIDENCE_DIR, 'apple-tuning'));
  const positive = archiveEvidence(before.library, {kind: 'development', features: [...config.developmentRustFeatures]}, owned(path.join(root, 'development-positive')));
  const sdk = run('xcrun', ['--sdk', 'iphoneos', '--show-sdk-path']).trim();
  const work = owned(path.join(process.env.RUNNER_TEMP, 'kinesync-apple-negative-' +
    process.env.GITHUB_RUN_ID + '-' + process.env.GITHUB_RUN_ATTEMPT));
  const results = [];
  for (const lane of lanes(work, process.env, sdk)) {
    const out = owned(path.join(root, lane.name));
    const keys = ['KINESYNC_RUST_BUILD_KIND', 'SDKROOT', 'CARGO_TARGET_DIR', 'RUSTFLAGS',
      'CARGO_BUILD_TARGET', 'RUSTUP_TOOLCHAIN', 'IPHONEOS_DEPLOYMENT_TARGET',
      'CARGO_PROFILE_RELEASE_OPT_LEVEL', 'CARGO_PROFILE_RELEASE_DEBUG',
      'CARGO_PROFILE_RELEASE_LTO', 'CARGO_PROFILE_RELEASE_DEBUG_ASSERTIONS'];
    write(path.join(out, 'command.json'), { command: 'cargo', args: lane.args,
      env: Object.fromEntries(keys.map(key => [key, lane.env[key]])), features: lane.features });
    const log = fs.openSync(path.join(out, 'cargo.log'), 'wx');
    try {
      execFileSync('cargo', lane.args, { cwd: process.env.GITHUB_WORKSPACE, env: lane.env, stdio: ['ignore', log, log] });
    } finally { fs.closeSync(log); }
    const library = path.join(lane.env.CARGO_TARGET_DIR, config.rust.target, config.rust.profile, 'liblyrics_renderer.a');
    write(path.join(out, 'cargo-artifact.json'), cargoEvidence(path.join(out, 'cargo.log'), lane, library));
    const saved = path.join(out, 'liblyrics_renderer.a');
    const space = fs.statfsSync(out);
    if (space.bavail * space.bsize < fs.statSync(library).size) throw new Error('Insufficient space to retain Apple archive, no cleanup permitted');
    fs.copyFileSync(library, saved, fs.constants.COPYFILE_EXCL);
    results.push({ lane: lane.name, ...archiveEvidence(saved, lane, out) });
    const build = path.join(lane.env.CARGO_TARGET_DIR, config.rust.target, config.rust.profile, 'build');
    const cfgOutputs = [];
    for (const name of fs.readdirSync(build).filter(n => n.startsWith('lyrics-renderer-'))) {
      const file = path.join(build, name, 'output');
      if (fs.existsSync(file)) cfgOutputs.push({ path: file, text: fs.readFileSync(file, 'utf8') });
    }
    if (!cfgOutputs.length) throw new Error('Missing actual Cargo build script output');
    write(path.join(out, 'build-script-outputs.json'), cfgOutputs);
  }
  const after = snapshotFramework();
  if (JSON.stringify(before) !== JSON.stringify(after)) throw new Error('Development archive/cache was overwritten');
  write(path.join(root, 'result.json'), {
    source: run('git', ['rev-parse', 'HEAD']).trim(), rustc: run('rustc', ['+' + config.rust.toolchain, '-vV']),
    xcode: run('xcodebuild', ['-version']), sdk: run('xcrun', ['--sdk', 'iphoneos', '--show-sdk-version']),
    positive, negative: results, unchanged_development_framework: after, runtime: 'NOT_RUN', release_ipa: 'NOT_RUN',
  });
}
function mapMetadata(map) {
  const sources = [];
  function visit(node, origin) {
    if (!node || node.version !== 3 || Array.isArray(node)) throw new Error('Malformed source map');
    if ('sections' in node) {
      if (!Array.isArray(node.sections) || 'sources' in node || 'mappings' in node) throw new Error('Malformed indexed map');
      for (const [i, section] of node.sections.entries()) {
        if (!section || section.url || !section.map || !section.offset ||
          !Number.isInteger(section.offset.line) || section.offset.line < 0 ||
          !Number.isInteger(section.offset.column) || section.offset.column < 0) throw new Error('Malformed map section');
        visit(section.map, origin.concat(i));
      }
      return;
    }
    if (!Array.isArray(node.sources) || !node.sources.every(s => typeof s === 'string') ||
      !Array.isArray(node.names) || !node.names.every(s => typeof s === 'string') ||
      typeof node.mappings !== 'string') throw new Error('Malformed flat map');
    if (node.sourcesContent != null && (!Array.isArray(node.sourcesContent) ||
      node.sourcesContent.length !== node.sources.length ||
      !node.sourcesContent.every(s => s === null || typeof s === 'string'))) throw new Error('Malformed sourcesContent');
    for (const [i, source] of node.sources.entries()) {
      const text = node.sourcesContent?.[i];
      sources.push({ source, sourceRoot: node.sourceRoot ?? '', section: origin,
        has_content: typeof text === 'string', sha256: typeof text === 'string' ? sha(text) : null,
        markers: typeof text === 'string' ? jsMarkers.filter(marker => text.includes(marker)) : [] });
    }
  }
  visit(map, []);
  return { sources, retained_tuning_metadata: sources.some(s => s.markers.length) };
}
function classify(name, head) {
  if (head.subarray(0, 8).equals(Buffer.from('c61fbc03c103191f', 'hex'))) return 'hermes';
  if (/\.hbc$/i.test(name)) return 'opaque-bytecode';
  if (/\.jsbundle$/i.test(name)) return 'bundle';
  if (/\.(?:[cm]?js)$/i.test(name)) return 'javascript';
  const text = head.toString('utf8');
  if (/\.map$/i.test(name) && !/^\s*#/.test(text)) return 'sourcemap';
  if (/^\s*\{/.test(text) && /"version"\s*:\s*3/.test(text) && /"(?:sources|sections)"/.test(text)) return 'sourcemap';
  if (/\.bundle$/i.test(name) || /(?:__d\s*\(|__BUNDLE_START_TIME__|sourceMappingURL=)/.test(text)) return 'bundle';
  return null;
}
function mappingReferences(urls, display, knownPaths) {
  return urls.map(url => {
    if (url.startsWith('data:')) {
      const match = url.match(/^data:application\/json(?:;charset=[^;,]+)?(;base64)?,(.*)$/);
      if (!match) throw new Error('Unsupported inline source map');
      if (match[1] && (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(match[2]))) {
        throw new Error('Malformed inline map base64');
      }
      const text = match[1] ? Buffer.from(match[2], 'base64').toString('utf8') : decodeURIComponent(match[2]);
      return { kind: 'inline', sha256: sha(text), metadata: mapMetadata(JSON.parse(text)) };
    }
    if (/^[a-z][a-z\d+.-]*:/i.test(url) || url.startsWith('//')) return { kind: 'external', url, inspected: false };
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(display), decodeURIComponent(url)));
    if (resolved.startsWith('../') || path.posix.isAbsolute(url)) return { kind: 'outside-root', url, inspected: false };
    return { kind: 'local', url, path: resolved, exists: knownPaths.has(resolved) };
  });
}
// Only standalone real comments with a syntactically complete preceding script
// qualify. Ambiguous contexts retain raw markers, never an exemption.
// vm parses but never executes input. This conservative boundary is not a JS optimizer.
function scriptPayload(text) {
  const vm = require('node:vm');
  const urls = [];
  const ranges = [];
  const comments = /^[ \t]*(\/\/[#@][^\r\n]*|\/\*[#@][\s\S]*?\*\/)/gm;
  for (const match of text.matchAll(comments)) {
    try { new vm.Script(text.slice(0, match.index)); } catch { continue; }
    const body = match[1].startsWith('//') ? match[1].slice(3) : match[1].slice(3, -2);
    const directive = body.trim().match(/^sourceMappingURL=(\S+)$/);
    if (!directive) continue;
    const url = directive[1];
    // Parsing and full metadata validation must succeed BEFORE exclusion.
    if (url.startsWith('data:')) {
      mappingReferences([url], '', new Set());
      ranges.push([match.index, match.index + match[0].length]);
    }
    urls.push(url);
  }
  let payload = '', start = 0;
  for (const [from, to] of ranges) {
    payload += text.slice(start, from) + '\n';
    start = to;
  }
  return { text: payload + text.slice(start), urls };
}
function artifact(file, display, container) {
  const fd = fs.openSync(file, 'r');
  const head = Buffer.alloc(8192);
  let size;
  try { size = fs.readSync(fd, head, 0, head.length, 0); } finally { fs.closeSync(fd); }
  let type = classify(display, head.subarray(0, size));
  // Native objects, archives and resources are not standalone JS artifact files.
  if (!type && head.subarray(0, size).includes(0)) return null;
  // Include extensionless bundles with a map reference anywhere, not only in the header.
  if (!type && scan(file, ['sourceMappingURL='])['sourceMappingURL=']) type = 'bundle';
  if (!type && /\.json$/i.test(display)) {
    const value = json(file);
    if (value?.version === 3) type = 'sourcemap';
  }
  if (!type) return null;
  const entry = { path: display, container, type, size: fs.statSync(file).size, sha256: digest(file) };
  if (type === 'sourcemap') entry.metadata = mapMetadata(json(file));
  else if (type === 'hermes' || type === 'opaque-bytecode') entry.executable_inspection = 'NOT_RUN, opaque Hermes bytecode is not text-exclusion proof';
  else {
    const text = fs.readFileSync(file, 'utf8');
    const payload = scriptPayload(text);
    entry.executable_markers = jsMarkers.filter(s => payload.text.includes(s));
    entry.source_mapping_urls = payload.urls;
  }
  return entry;
}
function walkArtifacts(root, container) {
  let enumerated = 0;
  const artifacts = [], symlinks = [], files = new Set();
  function visit(dir) {
    for (const item of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, item.name);
      const relative = path.relative(root, file);
      if (item.isSymbolicLink()) {
        const target = fs.readlinkSync(file);
        const resolved = fs.realpathSync(file);
        const inside = resolved.startsWith(fs.realpathSync(root) + path.sep);
        const link = { path: relative, target, resolved, inside_root: inside, directory: fs.statSync(file).isDirectory() };
        symlinks.push(link);
        if (!link.directory && inside) {
          files.add(relative.split(path.sep).join('/'));
          const result = artifact(file, relative, container);
          if (result) artifacts.push({ ...result, symlink: true, target });
        } else if (!link.directory && /\.(?:map|jsbundle|[cm]?js|hbc)$/i.test(relative)) {
          throw new Error('Cannot inventory external artifact symlink ' + file);
        }
        continue;
      }
      if (item.isDirectory()) visit(file);
      else if (item.isFile()) {
        enumerated++;
        files.add(relative.split(path.sep).join('/'));
        const result = artifact(file, relative, container);
        if (result) artifacts.push(result);
      } else throw new Error('Unsupported inventory file ' + file);
    }
  }
  visit(root);
  for (const entry of artifacts) if (entry.source_mapping_urls) {
    entry.map_references = mappingReferences(entry.source_mapping_urls, entry.path, files);
  }
  return { root, container, enumerated_files: enumerated, artifacts, symlinks,
    symlink_policy: 'Internal file aliases inspected, directory aliases enumerated without recursion, external targets listed' };
}
const zipScript = [
  'import sys, json, zipfile, hashlib, os, stat, re',
  'ipa, out = sys.argv[1:]',
  'entries = []',
  'names = set()',
  'with zipfile.ZipFile(ipa) as z:',
  '    for i, item in enumerate(z.infolist()):',
  '        name = item.filename',
  "        if name in names or name.startswith('/') or '..' in name.split('/'):",
  "            raise ValueError('Unsafe or duplicate ZIP member')",
  '        names.add(name)',
  '        mode = item.external_attr >> 16',
  "        kind = 'directory' if item.is_dir() else 'symlink' if stat.S_ISLNK(mode) else 'file'",
  '        data = z.read(item)',
  '        entry = dict(path=name, size=len(data), sha256=hashlib.sha256(data).hexdigest(), type=kind)',
  "        if kind == 'file':",
  '            head = data[:8192]',
  "            candidate = (re.search(r'\\.(jsbundle|hbc|bundle|map|[cm]?js|json)$', name, re.I) or",
  "                head.startswith(bytes.fromhex('c61fbc03c103191f')) or",
  "                (b'\\0' not in head and (b'sourceMappingURL=' in data or re.search(rb'__d\\s*\\(|__BUNDLE_START_TIME__|\"version\"\\s*:\\s*3', head))))",
  '            if candidate:',
  '                dest = os.path.join(out, str(i))',
  "                with open(dest, 'xb') as f: f.write(data)",
  "                entry['candidate_file'] = dest",
  "        if kind == 'symlink': entry['target'] = data.decode('utf8')",
  '        entries.append(entry)',
  'print(json.dumps(entries))',
].join('\n');
function inventoryZip(ipa, output) {
  const entries = JSON.parse(run('python3', ['-c', zipScript, ipa, output]));
  const artifacts = entries.filter(e => e.candidate_file).map(e =>
    artifact(e.candidate_file, e.path, 'packaged-ipa')).filter(Boolean);
  for (const entry of entries.filter(e => e.type === 'symlink')) {
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(entry.path), entry.target));
    const resolved = entries.find(e => e.path === target && e.type === 'file');
    if (resolved?.candidate_file) {
      const result = artifact(resolved.candidate_file, entry.path, 'packaged-ipa');
      if (result) artifacts.push({ ...result, symlink: true, target });
    } else if (/\.(?:map|jsbundle|[cm]?js|hbc)$/i.test(entry.path)) {
      throw new Error('Unresolved packaged JS artifact symlink ' + entry.path);
    }
  }
  const files = new Set(entries.filter(e => e.type === 'file' || e.type === 'symlink').map(e => e.path));
  for (const entry of artifacts) if (entry.source_mapping_urls) {
    entry.map_references = mappingReferences(entry.source_mapping_urls, entry.path, files);
  }
  return { ipa, sha256: digest(ipa), entries, artifacts, symlinks: entries.filter(e => e.type === 'symlink') };
}
function verifyPackagedExecutable(zip, member, expected) {
  if (!zip.entries.some(e => e.path === member && e.type === 'file' && e.sha256 === expected)) {
    throw new Error('IPA executable differs from proven built image');
  }
}
function linkedArchive(linkText, expectedHash) {
  const inputs = new Map();
  for (const match of linkText.matchAll(/^\[\s*(\d+)\]\s+(.+?liblyrics_renderer\.a)\([^\n]+\)$/gm)) {
    inputs.set(match[1], match[2]);
  }
  const symbol = linkText.match(/^[0-9a-fx]+\s+[0-9a-fx]+\s+\[\s*(\d+)\]\s+_kr_apply_dev_tuning\s*$/mi);
  const input = symbol && inputs.get(symbol[1]);
  if (!input || digest(input) !== expectedHash) throw new Error('Actual linked Rust archive differs from gated positive');
  return { path: input, sha256: expectedHash, symbol: 'kr_apply_dev_tuning', object_index: symbol[1] };
}
// Diagnostic bytes only. This does not replace any existing proof gate.
function captureLinkedEvidence(root, executable, library, identity, execute = execFileSync) {
  const out = owned(path.join(root, 'exact-linked-bytes'));
  const manifest = { identity, scope: 'Diagnostic capture only, not semantic or device proof', files: [], commands: [] };
  const save = () => fs.writeFileSync(path.join(out, 'capture.json'), JSON.stringify(manifest, null, 2) + '\n');
  for (const [source, name, expected] of [
    [executable, 'linked-executable', identity.executable_sha256],
    [library, 'development-positive.a', identity.archive_sha256],
  ]) {
    const destination = path.join(out, name);
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    const entry = { source, file: name, bytes: fs.statSync(destination).size, sha256: digest(destination) };
    manifest.files.push(entry);
    save();
    if (entry.sha256 !== expected || digest(source) !== expected) {
      throw new Error('Diagnostic capture identity mismatch ' + name);
    }
  }
  // Stream full instructions, operands and raw bytes to disk, not the JS output buffer.
  // Full disassembly retains parser/apply callees as well as exported entry points.
  const image = path.join(out, 'linked-executable');
  for (const [name, args] of [
    ['arm64-disassembly.txt', ['llvm-objdump', '--arch=arm64', '--disassemble', '--demangle', image]],
    ['load-commands.txt', ['otool', '-arch', 'arm64', '-l', image]],
    ['all-symbols.txt', ['nm', '-arch', 'arm64', '-an', image]],
  ]) {
    const fd = fs.openSync(path.join(out, name), 'wx');
    const err = fs.openSync(path.join(out, name + '.stderr'), 'wx');
    const record = { command: 'xcrun', args, file: name, status: 'started' };
    manifest.commands.push(record);
    save();
    try {
      execute('xcrun', args, { stdio: ['ignore', fd, err] });
      record.status = 'success';
    } catch (error) {
      record.status = 'failure';
      record.exit = error.status ?? null;
      record.error = String(error.message);
    } finally {
      fs.closeSync(fd);
      fs.closeSync(err);
      record.sha256 = digest(path.join(out, name));
      record.bytes = fs.statSync(path.join(out, name)).size;
      record.stderr_sha256 = digest(path.join(out, name + '.stderr'));
      save();
    }
  }
  if (manifest.commands.some(c => c.status !== 'success')) throw new Error('Diagnostic tool capture failed, bytes retained');
  return manifest;
}
// Deliberately no relocation normalization. Unknown compiler/linker shapes fail closed.
const arm64Template = require('./apple-tuning-arm64-template.json');
const linkedProofs = new WeakSet();
function *lines(file) {
  const fd = fs.openSync(file, 'r'), buffer = Buffer.alloc(1024 * 1024);
  let pending = '';
  try {
    for (;;) {
      const size = fs.readSync(fd, buffer, 0, buffer.length, null);
      if (!size) break;
      const parts = (pending + buffer.toString('utf8', 0, size)).split('\n');
      pending = parts.pop();
      if (pending.length > 1024 * 1024) throw new Error('Unbounded tool line');
      yield *parts;
    }
    if (pending) yield pending;
  } finally { fs.closeSync(fd); }
}
function linkedMachO(bytes) {
  const fail = message => { throw new Error('Linked semantic Mach-O ' + message); };
  if (bytes.length < 32 || bytes.readUInt32LE(0) !== 0xfeedfacf ||
      bytes.readUInt32LE(4) !== 0x100000c || bytes.readUInt32LE(8) !== 0 ||
      bytes.readUInt32LE(12) !== 2) fail('requires thin arm64 executable');
  const count = bytes.readUInt32LE(16), commandsEnd = 32 + bytes.readUInt32LE(20);
  if (count > 4096 || commandsEnd > bytes.length) fail('invalid commands');
  const integer = at => {
    const value = bytes.readBigUInt64LE(at);
    if (value > BigInt(Number.MAX_SAFE_INTEGER)) fail('unsafe integer');
    return Number(value);
  };
  const sections = [], mappings = [];
  let offset = 32, ios = 0;
  for (let i = 0; i < count; i++) {
    if (offset + 8 > commandsEnd) fail('truncated command');
    const cmd = bytes.readUInt32LE(offset), size = bytes.readUInt32LE(offset + 4);
    if (size < 8 || size % 8 || offset + size > commandsEnd) fail('command bounds');
    if (cmd === 0x32) {
      if (size < 24 || bytes.readUInt32LE(offset + 8) !== 2) fail('non-iPhoneOS platform');
      ios++;
    }
    if (cmd === 0x19) {
      if (size < 72) fail('segment bounds');
      const address = integer(offset + 24), vmSize = integer(offset + 32);
      const fileOffset = integer(offset + 40), fileSize = integer(offset + 48);
      const n = bytes.readUInt32LE(offset + 64);
      if (72 + n * 80 !== size || fileSize > vmSize || fileOffset + fileSize > bytes.length ||
          !Number.isSafeInteger(address + vmSize)) fail('segment sizes');
      if (fileSize) mappings.push({address, size: fileSize, offset: fileOffset});
      for (let j = 0; j < n; j++) {
        const at = offset + 72 + j * 80;
        const name = bytes.subarray(at, at + 16).toString().split('\0')[0];
        const segment = bytes.subarray(at + 16, at + 32).toString().split('\0')[0];
        const addr = integer(at + 32), length = integer(at + 40), off = bytes.readUInt32LE(at + 48);
        const flags = bytes.readUInt32LE(at + 64);
        if (flags & 0x80000400) {
          if (addr < address || addr + length > address + fileSize || off !== fileOffset + addr - address ||
              off + length > bytes.length) fail('instruction section bounds');
          sections.push({segment, name, address: addr, size: length, offset: off, flags});
        }
      }
    }
    offset += size;
  }
  if (offset !== commandsEnd || ios !== 1 || !sections.length) fail('ambiguous platform/commands');
  for (const ranges of [mappings, sections]) {
    const sorted = [...ranges].sort((a, b) => a.address - b.address);
    const files = [...ranges].sort((a, b) => a.offset - b.offset);
    for (const list of [sorted, files]) for (let i = 1; i < list.length; i++) {
      const field = list === sorted ? 'address' : 'offset';
      if (list[i][field] < list[i - 1][field] + list[i - 1].size) fail('overlapping mappings');
    }
  }
  const at = (address, length) => {
    const matches = mappings.filter(s => address >= s.address && address + length <= s.address + s.size);
    if (matches.length !== 1 || length < 0) fail('unmapped/ambiguous address');
    const off = matches[0].offset + address - matches[0].address;
    return bytes.subarray(off, off + length);
  };
  return {sections, at};
}
function attestLinkedCode(bytes, symbolLines, instructionLines) {
  const image = linkedMachO(bytes);
  const required = arm64Template.symbols, symbols = new Map();
  let parserCount = 0;
  for (const line of symbolLines) {
    const match = /^([a-f0-9]{16}) ([A-Za-z]) (\S+)$/.exec(line);
    if (!match) continue;
    const [, value, type, name] = match;
    if (/lyrics_renderer.*dev_tuning.*Revision5parse/.test(name)) parserCount++;
    if (Object.hasOwn(required, name)) {
      if (symbols.has(name) || !/[Tt]/.test(type) ||
          (name.startsWith('_kr_') && type !== 'T') || Number.parseInt(value, 16) !== required[name]) {
        throw new Error('Semantic export/parser mismatch ' + name);
      }
      symbols.set(name, Number.parseInt(value, 16));
    }
  }
  if (parserCount !== 1 || symbols.size !== Object.keys(required).length) throw new Error('Missing/ambiguous semantic parser/exports');
  const observed = Object.fromEntries(Object.keys(arm64Template.functions).map(k => [k, []]));
  for (const line of instructionLines) {
    const match = /^([a-f0-9]+): ([a-f0-9]{8})\s/.exec(line);
    if (!match) continue;
    const address = Number.parseInt(match[1], 16), word = match[2];
    for (const [name, fn] of Object.entries(arm64Template.functions)) {
      if (address < fn.address || address >= fn.address + 4 * fn.words.length) continue;
      const index = observed[name].length;
      if (address !== fn.address + 4 * index || word !== fn.words[index] ||
          image.at(address, 4).readUInt32LE(0) !== Number.parseInt(word, 16)) {
        throw new Error('Semantic opcode/image/template mismatch ' + name + ':' + index);
      }
      observed[name].push(word);
    }
  }
  for (const [name, fn] of Object.entries(arm64Template.functions)) {
    if (observed[name].length !== fn.words.length) throw new Error('Truncated semantic function ' + name);
  }
  // Whole instruction sections additionally bind all helpers, stubs and entry paths.
  if (image.sections.length !== arm64Template.code_sections.length) throw new Error('Semantic code section count mismatch');
  for (let i = 0; i < image.sections.length; i++) {
    const actual = image.sections[i], expected = arm64Template.code_sections[i];
    if (Object.keys(actual).some(k => actual[k] !== expected[k]) ||
        sha(image.at(actual.address, actual.size)) !== expected.sha256) throw new Error('Semantic code section mismatch');
  }
  const rejection = arm64Template.rejection;
  if (!image.at(rejection.address, Buffer.byteLength(rejection.text)).equals(Buffer.from(rejection.text))) {
    throw new Error('Semantic rejection data mismatch');
  }
  return true;
}
function linkedSemantics(executable, captured, identity) {
  const manifest = json(path.join(captured, 'capture.json'));
  if (JSON.stringify(manifest.identity) !== JSON.stringify(identity) ||
      !/^[a-f0-9]{40}$/.test(identity.source) || !/^\d+$/.test(identity.run_id) ||
      !/^\d+$/.test(identity.run_attempt) || !/^[a-f0-9]{64}$/.test(identity.archive_sha256) ||
      digest(executable) !== identity.executable_sha256) throw new Error('Linked semantic identity mismatch');
  const toolFiles = [
    ['arm64-disassembly.txt', ['llvm-objdump', '--arch=arm64', '--disassemble', '--demangle']],
    ['load-commands.txt', ['otool', '-arch', 'arm64', '-l']],
    ['all-symbols.txt', ['nm', '-arch', 'arm64', '-an']],
  ];
  if (manifest.commands.length !== toolFiles.length) throw new Error('Missing semantic tools');
  for (const [file, prefix] of toolFiles) {
    const matches = manifest.commands.filter(c => c.file === file);
    const expected = [...prefix, path.join(captured, 'linked-executable')];
    if (matches.length !== 1 || matches[0].status !== 'success' || matches[0].command !== 'xcrun' ||
        JSON.stringify(matches[0].args) !== JSON.stringify(expected) ||
        digest(path.join(captured, file)) !== matches[0].sha256 ||
        fs.statSync(path.join(captured, file)).size !== matches[0].bytes ||
        digest(path.join(captured, file + '.stderr')) !== matches[0].stderr_sha256) {
      throw new Error('Missing/failed/mismatched semantic tool ' + file);
    }
  }
  for (const [file, hash] of [['linked-executable', identity.executable_sha256],
    ['development-positive.a', identity.archive_sha256]]) {
    if (digest(path.join(captured, file)) !== hash) throw new Error('Semantic captured bytes mismatch');
  }
  attestLinkedCode(fs.readFileSync(executable),
    lines(path.join(captured, 'all-symbols.txt')), lines(path.join(captured, 'arm64-disassembly.txt')));
  const proof = {schema: 1, identity, template_sha256: digest(path.join(__dirname, 'apple-tuning-arm64-template.json')),
    normalization: 'NONE', functions: Object.fromEntries(Object.entries(arm64Template.functions).map(([k, f]) =>
      [k, {address: f.address, instructions: f.words.length}])), reviewed_edges: arm64Template.reviewed_edges,
    schema_value: 1, contract_length: 34, contract: 'kinesync-rust-lyrics-12-parameters',
    proof: 'Exact reviewed full functions and all instruction sections, byte-bound to current image; includes input wiring, flags, rejection construction and caller failure propagation',
    device: 'NOT_RUN', release_ipa: 'NOT_RUN'};
  linkedProofs.add(proof);
  return Object.freeze(proof);
}
function checkLinkedMarkers(nm, found, expected, semantic) {
  if (!semantic || !linkedProofs.has(semantic) || semantic.schema_value !== 1 || semantic.contract_length !== 34 ||
      semantic.contract !== 'kinesync-rust-lyrics-12-parameters') throw new Error('Linked semantic proof required');
  // Only the compiled contract observation is supplemented. All other checks unchanged.
  checkMarkers(nm, {...found, 'kinesync-rust-lyrics-12-parameters': true}, expected);
}

function packageInventory() {
  const evidence = process.env.CI_EVIDENCE_DIR;
  const build = json(path.join(evidence, 'built-app.json'));
  const state = json(path.join(evidence, 'state.json'));
  const root = owned(path.join(evidence, 'package-tuning-inventory'));
  const archiveProof = json(path.join(evidence, 'apple-tuning/result.json'));
  const current = snapshotFramework();
  if (JSON.stringify(current) !== JSON.stringify(archiveProof.unchanged_development_framework)) {
    throw new Error('Development framework differs from gated artifact');
  }
  const plist = JSON.parse(run('plutil', ['-convert', 'json', '-o', '-', path.join(build.app, 'Info.plist')]));
  const executable = path.join(build.app, plist.CFBundleExecutable);
  const currentSource = run('git', ['rev-parse', 'HEAD']).trim();
  if (state.sha !== currentSource || archiveProof.source !== currentSource ||
      state.run_id !== process.env.GITHUB_RUN_ID || state.attempt !== process.env.GITHUB_RUN_ATTEMPT) {
    throw new Error('Linked source/run identity mismatch');
  }
  const identity = {
    source: run('git', ['rev-parse', 'HEAD']).trim(),
    run_id: process.env.GITHUB_RUN_ID, run_attempt: process.env.GITHUB_RUN_ATTEMPT,
    executable_sha256: json(path.join(evidence, 'rust-link-proof.json')).sha256,
    archive_sha256: archiveProof.positive.sha256,
  };
  captureLinkedEvidence(root, executable, current.library, identity);
  const semantic = linkedSemantics(executable, path.join(root, 'exact-linked-bytes'), identity);
  const nm = run('xcrun', ['nm', '-gU', executable]);
  fs.writeFileSync(path.join(root, 'linked-nm.txt'), nm, { flag: 'wx' });
  checkLinkedMarkers(nm, scan(executable, [...normalMarkers, ...tuningMarkers]),
    {kind: 'development', features: [...config.developmentRustFeatures]}, semantic);
  const link = json(path.join(evidence, 'rust-link-proof.json'));
  if (link.sha256 !== digest(executable)) throw new Error('Linked executable proof mismatch');
  const linkText = fs.readFileSync(path.join(evidence, 'app-rust-LinkMap.txt'), 'utf8');
  const linkedInput = linkedArchive(linkText, archiveProof.positive.sha256);
  const installed = inspect(path.join(process.env.GITHUB_WORKSPACE,
    'ExpoLyrics/modules/kinesync-rust-lyrics/ios/Frameworks', config.rust.framework));
  if (JSON.stringify(installed.files) !== JSON.stringify(current.files)) throw new Error('Linked framework input mismatch');
  const zip = inventoryZip(state.paths.ipa, owned(path.join(root, 'zip-candidates')));
  const member = 'Payload/' + path.basename(build.app) + '/' + plist.CFBundleExecutable;
  verifyPackagedExecutable(zip, member, link.sha256);
  const inventories = [walkArtifacts(build.app, 'built-app'),
    walkArtifacts(state.paths.derived, 'derived-data'), walkArtifacts(evidence, 'ci-evidence-upload')];
  write(path.join(root, 'result.json'), { source: run('git', ['rev-parse', 'HEAD']).trim(),
    linked_image: { path: executable, sha256: link.sha256, positive: true, archive: linkedInput, semantic }, zip, inventories,
    swift: 'Compiled by the actual Debug iPhoneOS Xcode build',
    production_bundle_plus_map_exclusion: 'NOT_RUN here, prior host proof retains guarded source metadata',
    device: 'NOT_RUN', release_ipa: 'NOT_RUN',
    note: 'Debug IPA can load JS from Metro. Offline evidence is not live Metro proof. No maps deleted or sanitized.',
  });
}
if (require.main === module) {
  if (process.argv[2] === 'archive-gate') archiveGate();
  else if (process.argv[2] === 'package-inventory') packageInventory();
  else throw new Error('Expected archive-gate or package-inventory');
}
module.exports = { attestLinkedCode, linkedSemantics, linkedMachO, checkLinkedMarkers, captureLinkedEvidence, lanes, checkMarkers, normalMarkers, tuningMarkers, mapMetadata, classify,
  walkArtifacts, inventoryZip, scan, owned, cargoEvidence, mappingReferences, linkedArchive, verifyPackagedExecutable };
