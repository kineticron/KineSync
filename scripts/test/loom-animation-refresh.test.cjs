const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const root = path.resolve(__dirname, '../..');
const name = 'react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720';
const archive = path.join(root, 'vendor', name + '.tgz');
const baseline = 'f2f244c8e20dd858b6dd197fdf7e81f23a354c91';
const member = 'package/src/React/Fabric/RCTScheduler.mm';
const source = execFileSync('tar', ['xOf', archive, member], { encoding: 'utf8' });
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex');

test('approved f2 package changes only the actual shared animation clock', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-refresh-package-'));
  const original = execFileSync('git', ['show', baseline + ':vendor/' + name + '.tgz'],
    { cwd: root, maxBuffer: 8 * 1024 * 1024 });
  const oldArchive = path.join(dir, 'f2.tgz');
  fs.writeFileSync(oldArchive, original);
  const entries = file => execFileSync('tar', ['tzf', file], { encoding: 'utf8' }).trimEnd().split('\n');
  const oldEntries = entries(oldArchive), newEntries = entries(archive);
  assert.deepEqual(newEntries, oldEntries);
  const unpack = path.join(dir, 'unpack'), current = path.join(dir, 'current');
  fs.mkdirSync(unpack); fs.mkdirSync(current);
  execFileSync('tar', ['xzf', oldArchive, '-C', unpack]);
  execFileSync('tar', ['xzf', archive, '-C', current]);
  const changed = [];
  for (const entry of oldEntries.filter(entry => !entry.endsWith('/'))) {
    if (hash(fs.readFileSync(path.join(unpack, entry))) !== hash(fs.readFileSync(path.join(current, entry)))) changed.push(entry);
  }
  assert.deepEqual(changed, [member], 'other display links, renderer and packaging sources remain byte-identical');
  execFileSync('patch', ['-p1', '--batch', '-i', path.join(root, 'vendor', name + '-promotion.patch')],
    { cwd: path.join(unpack, 'package') });
  assert.equal(fs.readFileSync(path.join(unpack, member), 'utf8'), source);
  const manifest = JSON.parse(execFileSync('tar', ['xOf', archive, 'package/overrides.json'], { encoding: 'utf8' }));
  assert.equal(manifest.overrides.find(entry => entry.file === 'React/Fabric/RCTScheduler.mm').type, 'patch');
  const lock = JSON.parse(fs.readFileSync(path.join(root, 'ExpoLyrics/package-lock.json')));
  assert.equal(lock.packages['node_modules/react-native-loom'].integrity,
    'sha512-' + crypto.createHash('sha512').update(fs.readFileSync(archive)).digest('base64'));
  assert.ok(fs.readFileSync(path.join(root, 'scripts/loom-benchmark/build.sh'), 'utf8').includes(hash(fs.readFileSync(archive))));
  // Retain this task's fresh fixtures. No repository or preexisting files are removed.
});

test('production rate arithmetic compiles and bounds 60 Hz, high refresh and unavailable-screen inputs', () => {
  // Execute actual production arithmetic with only UIKit properties and range construction injected.
  // This is not UIKit, presented-FPS, power-mode, or device lifecycle proof.
  const maximum = source.match(/    const NSInteger screenMaximum = screen.maximumFramesPerSecond;\n    const NSInteger maximum = [^;]+;/)?.[0];
  const range = source.match(/      const float target = static_cast<float>\(maximum\);\n      _animationDisplayLink.preferredFrameRateRange = [^;]+;/)?.[0];
  assert.ok(maximum); assert.ok(range);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loom-refresh-policy-'));
  const cpp = [
    '#include <cassert>',
    '#define MIN(a,b) ((a) < (b) ? (a) : (b))',
    'using NSInteger = long;',
    'struct Range { float minimum, maximum, preferred; };',
    'Range CAFrameRateRangeMake(float a,float b,float c) { return {a,b,c}; }',
    'Range policy(NSInteger hz) {',
    'struct { NSInteger maximumFramesPerSecond; } screen{hz};',
    'struct { Range preferredFrameRateRange; } _animationDisplayLink;',
    maximum, range, 'return _animationDisplayLink.preferredFrameRateRange; }',
    'void check(long hz, float lo, float hi) { auto r=policy(hz);',
    'assert(r.minimum==lo && r.maximum==hi && r.preferred==hi);',
    'assert(r.minimum>0 && r.minimum<=r.maximum && r.preferred>=r.minimum && r.preferred<=r.maximum); }',
    'int main() { check(60,60,60); check(120,80,120); check(90,80,90);',
    'check(144,80,120); check(240,80,120); check(80,80,80); check(30,30,30);',
    'check(0,60,60); check(-1,60,60); check(1,1,1); }',
  ].join('\n');
  const file = path.join(dir, 'policy.cpp'), binary = path.join(dir, 'policy');
  fs.writeFileSync(file, cpp);
  execFileSync(process.env.CXX || 'c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', file, '-o', binary]);
  execFileSync(binary);
});

test('source configures only the choreographer on every resume using a foreground screen and availability fallback', () => {
  const resume = source.split('void resume() override')[1].split('void pause() override')[0];
  assert.ok(resume);
  assert.match(resume, /#if LOOM_RENDERER/);
  assert.match(resume, /UIApplication.sharedApplication.connectedScenes/);
  assert.match(resume, /UISceneActivationStateForegroundActive/);
  assert.match(resume, /isKindOfClass:\[UIWindowScene class\]/);
  assert.match(resume, /window.isKeyWindow[\s\S]*screen = window.screen/);
  assert.match(resume, /if \(screen == nil\) screen = UIScreen.mainScreen/);
  assert.match(resume, /if \(@available\(iOS 15.0, \*\)\)/);
  assert.match(resume, /else \{\s*_animationDisplayLink.preferredFramesPerSecond = maximum;/);
  assert.ok(resume.indexOf('preferredFrameRateRange =') < resume.indexOf('[_animationDisplayLink setPaused:NO]'));
  const creationEnd = resume.indexOf('forMode:NSRunLoopCommonModes];\n    }');
  assert.ok(creationEnd >= 0 && resume.indexOf('screenMaximum =') > creationEnd, 'recalculate on an existing link, not a sticky cache');
  assert.doesNotMatch(resume, /static (?:UIScreen|NSInteger)|isLowPowerModeEnabled|thermalState|setPreferredFrameRateRange/);
  assert.equal((source.match(/preferredFrameRateRange =/g) || []).length, 1);
});
