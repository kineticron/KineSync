const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const root = path.resolve(__dirname, '../..');
const mergeScript = path.join(root, 'scripts/merge-android-apks.py');
const workflow = fs.readFileSync(path.join(root, '.github/workflows/android-apk.yml'), 'utf8');
const python = process.platform === 'win32' ? 'python' : 'python3';

function runPy(code, args = []) {
  return execFileSync(python, ['-c', code, ...args], { encoding: 'utf8' });
}

function makeFixtureApks(dir, spec) {
  const py = `
import json, struct, sys, zipfile
from pathlib import Path

out_dir = Path(sys.argv[1])
spec = json.loads(sys.argv[2])
elf_map = {
    "armeabi-v7a": (1, 1, 40),
    "arm64-v8a": (2, 1, 183),
    "x86": (1, 1, 3),
    "x86_64": (2, 1, 62),
}

def make_elf(abi, tag):
    ei_class, ei_data, e_machine = elf_map[abi]
    buf = bytearray(64)
    buf[0:4] = b"\\x7fELF"
    buf[4] = ei_class
    buf[5] = ei_data
    struct.pack_into("<H", buf, 18, e_machine)
    buf[24:24+len(tag)] = tag.encode("ascii")
    return bytes(buf)

for item in spec:
    abi = item["abi"]
    apk = out_dir / f"KineSync-Android-{abi}.apk"
    compress = zipfile.ZIP_STORED if item.get("stored", True) else zipfile.ZIP_DEFLATED
    shared = {
        "AndroidManifest.xml": "manifest-shared",
        "classes.dex": "dex-bytes",
        "resources.arsc": "resources-bytes",
        "assets/fonts/font.otf": "font-bytes",
        "META-INF/services/com.example.Provider": "impl",
    }
    if item.get("bundle", "same-bundle") is not None:
        shared["assets/index.android.bundle"] = item.get("bundle", "same-bundle")
    for k, v in item.get("shared_overrides", {}).items():
        if v is None:
            shared.pop(k, None)
        else:
            shared[k] = v
    with zipfile.ZipFile(apk, "w") as zf:
        for name, body in shared.items():
            zf.writestr(name, body.encode(), compress_type=zipfile.ZIP_DEFLATED)
        for name, body in item.get("extra_shared", []):
            zf.writestr(name, body.encode(), compress_type=zipfile.ZIP_DEFLATED)
        # Signature entries may legitimately differ per input APK and must be stripped.
        zf.writestr("META-INF/MANIFEST.MF", f"Manifest-Version: 1.0\\r\\nX-ABI: {abi}\\r\\n".encode(), compress_type=zipfile.ZIP_DEFLATED)
        zf.writestr("META-INF/ANDROIDD.SF", f"sigfile-{abi}".encode(), compress_type=zipfile.ZIP_DEFLATED)
        zf.writestr("META-INF/ANDROIDD.RSA", f"sig-{abi}".encode(), compress_type=zipfile.ZIP_DEFLATED)
        for lib in item.get("libs", ["libkinesync_rust_lyrics.so", "libreactnative.so", "libhermesvm.so"]):
            target_abi = item.get("elf_abi", abi)
            zf.writestr(f"lib/{abi}/{lib}", make_elf(target_abi, f"{abi}:{lib}"), compress_type=compress)
        if item.get("extra_entry"):
            entry_name, entry_body = item["extra_entry"]
            zf.writestr(entry_name, entry_body.encode(), compress_type=compress)
`;
  runPy(py, [dir, JSON.stringify(spec)]);
}

function inspectZip(apkPath) {
  const py = `
import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    rows = {i.filename: {"compress_type": i.compress_type, "size": i.file_size} for i in zf.infolist()}
print(json.dumps(rows))
`;
  return JSON.parse(runPy(py, [apkPath]));
}

function runMerge(args) {
  return execFileSync(python, [mergeScript, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

test('merges all four ABIs, verifies identical shared entries, preserves stored native libs and strips signatures only', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-apk-ok-'));
  try {
    const abis = ['armeabi-v7a', 'arm64-v8a', 'x86', 'x86_64'];
    makeFixtureApks(dir, abis.map(abi => ({ abi, bundle: 'same-bundle', stored: true })));
    const out = path.join(dir, 'merged.apk');
    const meta = path.join(dir, 'meta.env');
    runMerge(['--primary-abi', 'arm64-v8a', '--abis', abis.join(','), '--input-dir', dir, '--output', out, '--metadata-out', meta]);
    assert.equal(fs.readFileSync(meta, 'utf8').trim(), 'NATIVE_LIBS_STORED=true');
    const entries = inspectZip(out);
    assert.ok(entries['AndroidManifest.xml']);
    assert.ok(entries['classes.dex']);
    assert.ok(entries['resources.arsc']);
    assert.ok(entries['assets/fonts/font.otf']);
    assert.ok(entries['assets/index.android.bundle']);
    assert.ok(entries['META-INF/services/com.example.Provider']);
    assert.equal(entries['META-INF/MANIFEST.MF'], undefined);
    assert.equal(entries['META-INF/ANDROIDD.SF'], undefined);
    assert.equal(entries['META-INF/ANDROIDD.RSA'], undefined);
    for (const abi of abis) {
      for (const lib of ['libkinesync_rust_lyrics.so', 'libreactnative.so', 'libhermesvm.so']) {
        assert.equal(entries[`lib/${abi}/${lib}`].compress_type, 0);
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('supports single-ABI deflated development APKs without JS bundle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-apk-single-'));
  try {
    makeFixtureApks(dir, [{ abi: 'x86_64', bundle: null, stored: false }]);
    const out = path.join(dir, 'single.apk');
    const meta = path.join(dir, 'meta.env');
    runMerge(['--primary-abi', 'x86_64', '--abis', 'x86_64', '--input-dir', dir, '--output', out, '--metadata-out', meta]);
    assert.equal(fs.readFileSync(meta, 'utf8').trim(), 'NATIVE_LIBS_STORED=false');
    const entries = inspectZip(out);
    assert.equal(entries['lib/x86_64/libhermesvm.so'].compress_type, 8);
    assert.equal(entries['META-INF/ANDROIDD.RSA'], undefined);
    assert.equal(entries['assets/index.android.bundle'], undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('rejects mismatched ABI libraries, wrong ELF architecture, extra ABIs, and shared entry drift', () => {
  const cases = [
    ['missing required lib', [{ abi: 'arm64-v8a', libs: ['libkinesync_rust_lyrics.so', 'libreactnative.so'] }], 'arm64-v8a', 'arm64-v8a', /missing required native libraries/],
    ['mismatched lib set', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', libs: ['libkinesync_rust_lyrics.so', 'libreactnative.so', 'libhermesvm.so', 'libextra.so'] }], 'arm64-v8a', 'arm64-v8a,x86_64', /native library mismatch/],
    ['wrong ELF machine', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', elf_abi: 'arm64-v8a' }], 'arm64-v8a', 'arm64-v8a,x86_64', /ELF mismatch/],
    ['extra ABI entry', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', extra_entry: ['lib/x86/libfoo.so', 'bad'] }], 'arm64-v8a', 'arm64-v8a,x86_64', /unexpected native entry/],
    ['differing manifest', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', shared_overrides: { 'AndroidManifest.xml': 'manifest-x86_64' } }], 'arm64-v8a', 'arm64-v8a,x86_64', /shared entry content differs.*AndroidManifest\.xml/],
    ['differing DEX', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', shared_overrides: { 'classes.dex': 'dex-x86_64' } }], 'arm64-v8a', 'arm64-v8a,x86_64', /shared entry content differs.*classes\.dex/],
    ['differing resources.arsc', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', shared_overrides: { 'resources.arsc': 'res-x86_64' } }], 'arm64-v8a', 'arm64-v8a,x86_64', /shared entry content differs.*resources\.arsc/],
    ['differing asset', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', shared_overrides: { 'assets/fonts/font.otf': 'font-x86_64' } }], 'arm64-v8a', 'arm64-v8a,x86_64', /shared entry content differs.*assets\/fonts\/font\.otf/],
    ['bundle drift', [{ abi: 'arm64-v8a', bundle: 'a' }, { abi: 'x86_64', bundle: 'b' }], 'arm64-v8a', 'arm64-v8a,x86_64', /shared entry content differs.*assets\/index\.android\.bundle/],
    ['bundle presence mismatch', [{ abi: 'arm64-v8a', bundle: 'a' }, { abi: 'x86_64', bundle: null }], 'arm64-v8a', 'arm64-v8a,x86_64', /shared entry mismatch.*assets\/index\.android\.bundle/],
    ['missing shared entry in secondary APK', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', shared_overrides: { 'assets/fonts/font.otf': null } }], 'arm64-v8a', 'arm64-v8a,x86_64', /shared entry mismatch.*missing=\['assets\/fonts\/font\.otf'\]/],
    ['extra shared entry in secondary APK', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', extra_shared: [['assets/extra.bin', 'extra']] }], 'arm64-v8a', 'arm64-v8a,x86_64', /shared entry mismatch.*extra=\['assets\/extra\.bin'\]/],
    ['duplicate shared entry in secondary APK', [{ abi: 'arm64-v8a' }, { abi: 'x86_64', extra_shared: [['classes.dex', 'dex-bytes']] }], 'arm64-v8a', 'arm64-v8a,x86_64', /x86_64: duplicate shared entry classes\.dex/],
    ['duplicate shared entry in primary APK', [{ abi: 'arm64-v8a', extra_shared: [['classes.dex', 'dex-bytes']] }, { abi: 'x86_64' }], 'arm64-v8a', 'arm64-v8a,x86_64', /arm64-v8a: duplicate shared entry classes\.dex/],
    ['compression mismatch', [{ abi: 'arm64-v8a', stored: true }, { abi: 'x86_64', stored: false }], 'arm64-v8a', 'arm64-v8a,x86_64', /compression mismatch/],
    ['missing ABI APK', [{ abi: 'arm64-v8a' }], 'arm64-v8a', 'arm64-v8a,x86_64', /Missing or empty APK/],
  ];
  for (const [label, spec, primary, abis, pattern] of cases) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'merge-apk-bad-'));
    try {
      makeFixtureApks(dir, spec);
      assert.throws(() => runMerge(['--primary-abi', primary, '--abis', abis, '--input-dir', dir, '--output', path.join(dir, 'out.apk')]),
        err => pattern.test(String(err.stderr || err.message)), label);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

test('android-apk workflow splits universal builds by ABI, pre-installs CMake, and saves caches only after verified signing and upload', () => {
  assert.match(workflow, /^  prepare-android-matrix:$/m);
  assert.match(workflow, /^  build-android-abi:$/m);
  assert.match(workflow, /^  build-android-apk:$/m);
  assert.match(workflow, /^  publish-android-apk:$/m);
  assert.match(workflow, /abis=\["armeabi-v7a","arm64-v8a","x86","x86_64"\]/);
  assert.match(workflow, /"cmake;\$\{cmake_version\}"/);
  assert.match(workflow, /rust_prefix=android-rust-v1-\$\{CACHE_EPOCH\}-\$\{rust_inputs\}-\$\{RUST_ANDROID_ABIS\}/);
  assert.match(workflow, /--max-workers=1/);
  assert.match(workflow, /-Dorg\.gradle\.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g/);
  assert.match(workflow, /python3 scripts\/merge-android-apks\.py/);
  assert.match(workflow, /"\$\{zipalign\}" -f -P 16 4/);
  assert.match(workflow, /"\$\{zipalign\}" -c -P 16 4/);
  assert.match(workflow, /"\$\{apksigner\}" sign/);
  assert.match(workflow, /"\$\{apksigner\}" verify --verbose/);
  assert.match(workflow, /needs:\s*\n\s*- prepare-android-matrix\n\s*- build-android-abi/);
  assert.match(workflow, /publish-android-apk:[\s\S]*needs: build-android-apk/);

  const abiJob = workflow.slice(workflow.indexOf('  build-android-abi:'), workflow.indexOf('  build-android-apk:'));
  const apkJob = workflow.slice(workflow.indexOf('  build-android-apk:'), workflow.indexOf('  publish-android-apk:'));
  // Signing secrets and cache publication must not happen in the unsigned ABI compile jobs.
  assert.doesNotMatch(abiJob, /ANDROID_KEYSTORE|ANDROID_KEY_ALIAS|ANDROID_KEY_PASSWORD/);
  assert.doesNotMatch(abiJob, /actions\/cache\/save@/);
  assert.doesNotMatch(abiJob, /RUST_CACHE_WITHIN_BUDGET=true/);
  // All cache saves live in build-android-apk strictly after Upload APK artifact.
  const uploadIdx = apkJob.indexOf('      - name: Upload APK artifact');
  assert.ok(uploadIdx >= 0);
  for (const saveStep of ['Save cargo-ndk binaries', 'Save Gradle downloads', 'Publish Android Rust cache']) {
    const saveIdx = apkJob.indexOf(`      - name: ${saveStep}`);
    assert.ok(saveIdx > uploadIdx, `${saveStep} must run after Upload APK artifact`);
  }
});


test('Android CI pins the release dev-server IP without overriding development discovery', () => {
  const buildStep = workflow.slice(workflow.indexOf('      - name: Build single-ABI Android APK'));
  const selection = buildStep.match(/^          if \[\[ "\$\{BUILD_VARIANT\}" == "development" \]\]; then\n[\s\S]*?^          fi$/m);
  const invocation = buildStep.match(/^          \(cd android && \.\/gradlew[\s\S]*?\)\s*$/m);
  assert.ok(selection, 'expected the build variant selection');
  assert.ok(invocation, 'expected the actual Gradle invocation');
  const shell = process.platform === 'win32'
    ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
    : 'bash';
  const script = 'set -euo pipefail\n' +
    [selection[0], invocation[0]].map(block => block.replace(/^          /gm, '')).join('\n');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-gradle-ip-'));
  try {
    fs.mkdirSync(path.join(dir, 'android'));
    fs.writeFileSync(path.join(dir, 'android', 'gradlew'),
      '#!/usr/bin/env bash\nprintf "%s\\n" "$@" > args.txt\n', { mode: 0o755 });
    for (const variant of ['release', 'development']) {
      execFileSync(shell, ['-c', script], {
        cwd: dir,
        env: { ...process.env, BUILD_VARIANT: variant, RUST_ANDROID_ABIS: 'arm64-v8a' },
        encoding: 'utf8',
      });
      const args = fs.readFileSync(path.join(dir, 'android', 'args.txt'), 'utf8').trim().split('\n');
      assert.ok(args.includes('-PreactNativeArchitectures=arm64-v8a'));
      assert.ok(args.includes('--max-workers=1'));
      assert.ok(args.includes('-Dorg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1g'));
      const ipArgs = args.filter(arg => arg.startsWith('-PreactNativeDevServerIp='));
      assert.deepEqual(ipArgs, variant === 'release' ? ['-PreactNativeDevServerIp=localhost'] : []);
      assert.equal(args.at(-1), variant === 'release' ? 'assembleRelease' : 'assembleDebug');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ABI version stamping preserves the main release metadata gates', () => {
  const vm = require('node:vm');
  const start = workflow.indexOf('      - name: Build single-ABI Android APK');
  const block = workflow.slice(start).match(/node <<'NODE'\n([\s\S]*?)^          NODE$/m);
  assert.ok(block, 'expected actual producer metadata script');
  assert.match(workflow, /RELEASE_MARKETING_VERSION: '1\.3\.2'/);
  assert.match(workflow, /release-version\.js "\$RELEASE_MARKETING_VERSION"/);
  const execute = (source, runNumber = '17') => {
    let written;
    vm.runInNewContext(block[1].replace(/^          /gm, ''), {
      require: name => {
        assert.equal(name, 'fs');
        return {
          readFileSync: file => { assert.equal(file, 'android/app/build.gradle'); return source; },
          writeFileSync: (file, value) => { assert.equal(file, 'android/app/build.gradle'); written = value; },
        };
      },
      process: { env: { GITHUB_RUN_NUMBER: runNumber, RELEASE_MARKETING_VERSION: '1.3.2' } },
      console: { log() {} },
    });
    return written;
  };
  const source = '    versionName "1.3.2"\n    versionCode 108\n';
  assert.equal(execute(source), '    versionName "1.3.2"\n    versionCode 100017\n');
  assert.throws(() => execute(source.replace('1.3.2', '1.3.1')), /Expected prebuild Android versionName/);
  assert.throws(() => execute(source, '0'), /Invalid GITHUB_RUN_NUMBER/);
  assert.throws(() => execute(source, '1e2'), /Invalid GITHUB_RUN_NUMBER/);
  assert.throws(() => execute(source.replace('versionCode', 'wrongCode')), /Could not locate Android versionCode/);
});

test('final APK metadata and diagnostics gates run before publication and reject failures', () => {
  const start = workflow.indexOf('          aapt="$(dirname');
  const end = workflow.indexOf('          (cd ExpoLyrics && sha256sum', start);
  assert.ok(start > workflow.indexOf('"${apksigner}" verify --verbose'));
  assert.ok(end > start && end < workflow.indexOf('      - name: Upload APK artifact'));
  const script = 'set -euo pipefail\n' + workflow.slice(start, end).replace(/^          /gm, '');
  const shell = process.platform === 'win32'
    ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : 'bash';
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'android-release-gates-'));
  try {
    // Inject only external-tool results. Execute the real workflow gate body.
    const prefix = [
      'aapt() { printf "%s\\n" "$TEST_BADGING"; }',
      'dirname() { printf "%s\\n" "."; }',
      './aapt() { aapt "$@"; }',
      'node() { printf "%s\\n" "$*" > diagnostics-called.txt; return "$TEST_DIAGNOSTICS_EXIT"; }',
    ].join('\n');
    const valid = "package: name='dev.kineticron.KineSync' versionCode='100017' versionName='1.3.2'";
    const invoke = (badging, diagnostics = '0', variant = 'release') => {
      const { spawnSync } = require('node:child_process');
      return spawnSync(shell, ['-c', prefix + '\n' + script], {
        cwd: dir, encoding: 'utf8',
        env: { ...process.env, TEST_BADGING: badging, TEST_DIAGNOSTICS_EXIT: diagnostics,
          GITHUB_RUN_NUMBER: '17', RELEASE_MARKETING_VERSION: '1.3.2',
          BUILD_VARIANT: variant, apksigner: './apksigner' },
      });
    };
    let result = invoke(valid);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(path.join(dir, 'diagnostics-called.txt'), 'utf8').trim(),
      'scripts/check-release-diagnostics.cjs android ExpoLyrics/KineSync-Android.apk');
    result = invoke(valid.replace("versionName='1.3.2'", "versionName='1.3.1'"));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unexpected APK version metadata/);
    result = invoke(valid.replace("versionCode='100017'", "versionCode='100016'"));
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unexpected APK version metadata/);
    assert.notEqual(invoke(valid, '19').status, 0, 'diagnostic failure must stop publication');
    assert.equal(invoke(valid, '19', 'development').status, 0, 'development retains intentional diagnostics');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('ABI producer exports build kind to Rust and Expo release configuration', () => {
  const vm = require('node:vm');
  const job = workflow.slice(workflow.indexOf('  build-android-abi:'), workflow.indexOf('  build-android-apk:'));
  const jobEnvironment = job.slice(0, job.indexOf('\n    steps:'));
  const binding = jobEnvironment.match(/^      KINESYNC_BUILD_KIND: \$\{\{ (.+) \}\}$/m);
  assert.ok(binding, 'ABI job env must export KINESYNC_BUILD_KIND for Rust compilation and Expo prebuild');
  assert.match(job, /- name: Build Android Rust static libraries/);
  assert.match(job, /- name: Expo prebuild \(Android\)/);
  assert.doesNotMatch(job.slice(job.indexOf('\n    steps:')), /^\s+KINESYNC_BUILD_KIND:/m,
    'steps must inherit the shared build kind, not override it');

  const configure = require(path.join(root, 'ExpoLyrics/app.config.js'));
  const base = require(path.join(root, 'ExpoLyrics/app.json')).expo;
  const previous = process.env.KINESYNC_BUILD_KIND;
  try {
    for (const [variant, expected] of [
      ['release', 'release'], ['development', 'development'], ['', 'release'], [undefined, 'release'],
    ]) {
      const buildKind = vm.runInNewContext(binding[1], { inputs: { build_variant: variant } });
      assert.equal(buildKind, expected, 'job expression must preserve release defaults and development builds');
      process.env.KINESYNC_BUILD_KIND = buildKind;
      const config = configure({ config: base });
      assert.equal(config.plugins.includes('./plugins/without-expo-dev-tools.js'), expected === 'release',
        'actual Expo config must enable release-only dev-tool stripping only for release builds');
      assert.equal(config.plugins.some(plugin => Array.isArray(plugin) &&
        plugin[0] === 'expo-dev-client' && plugin[1].addGeneratedScheme === false), expected === 'release');
    }
  } finally {
    if (previous === undefined) delete process.env.KINESYNC_BUILD_KIND;
    else process.env.KINESYNC_BUILD_KIND = previous;
  }
});
