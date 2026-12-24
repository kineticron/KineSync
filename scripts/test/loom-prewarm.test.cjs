const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync, mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const path = require('node:path');
const root = path.resolve(__dirname, '../..');
const archive = path.join(root, 'vendor/react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720.tgz');
const source = execFileSync('tar', ['xOf', archive, 'package/src/React/Fabric/Mounting/RCTComponentViewRegistry.mm'], { encoding: 'utf8' });

test('the installed archive matches the exact lock integrity', () => {
  const { createHash } = require('node:crypto');
  const expected = require('../../ExpoLyrics/package-lock.json').packages['node_modules/react-native-loom'].integrity;
  assert.equal('sha512-' + createHash('sha512').update(readFileSync(archive)).digest('base64'), expected);
});

test('the actual prewarm policy rejects unknown classes, nil and subclasses', () => {
  // Execute the production predicate, substituting only Objective-C class lookup
  // with distinct pointer identities. This is a host policy test, not UIKit proof.
  const policy = source.match(/static bool RCTLoomCanPrewarmViewClass\(Class viewClass\)\n\{[\s\S]*?\n\}/)?.[0];
  assert.ok(policy, 'production predicate must exist');
  const classes = ['RCTViewComponentView', 'RCTImageComponentView', 'RCTParagraphComponentView'];
  let cpp = policy;
  for (const name of classes) cpp = cpp.replaceAll('[' + name + ' class]', '&' + name);
  const dir = mkdtempSync(path.join(tmpdir(), 'loom-prewarm-'));
  try {
    writeFileSync(path.join(dir, 'policy.cpp'), `
#include <cassert>
#include <initializer_list>
using Class = const void *;
static int RCTViewComponentView, RCTImageComponentView, RCTParagraphComponentView;
` + cpp + `
int main() {
  static int LinearGradientView, ExpoFabricView, CustomView, ViewSubclass;
  assert(RCTLoomCanPrewarmViewClass(&RCTViewComponentView));
  assert(RCTLoomCanPrewarmViewClass(&RCTImageComponentView));
  assert(RCTLoomCanPrewarmViewClass(&RCTParagraphComponentView));
  for (Class rejected : {Class(nullptr), Class(&LinearGradientView), Class(&ExpoFabricView),
                         Class(&CustomView), Class(&ViewSubclass)}) {
    assert(!RCTLoomCanPrewarmViewClass(rejected));
  }
}
`);
    execFileSync(process.env.CXX || 'c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', path.join(dir, 'policy.cpp'), '-o', path.join(dir, 'policy')]);
    execFileSync(path.join(dir, 'policy'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('saved and new entries both go through the same policy before insertion', () => {
  // Structural integration checks only. Native replay remains a device check.
  const load = source.slice(source.indexOf('- (void)_startLaunchPrewarm'), source.indexOf('- (void)_prewarmSlice'));
  assert.match(load, /if \(RCTLoomCanPrewarmViewClass\(viewClass\) && count > 0\) \{\s*_launchViews.push_back/);
  const record = source.slice(source.indexOf('- (void)_recordLaunchView:'), source.indexOf('- (void)_endLaunchRecord'));
  assert.match(record, /Class viewClass = \[descriptor.view class\];\s*if \(!RCTLoomCanPrewarmViewClass\(viewClass\)\) \{\s*return;/);
  assert.ok(record.indexOf('return;') < record.indexOf('_launchRecord['));
  assert.match(record, /entry.first = viewClass;/);
  assert.ok(!source.includes('isSubclassOfClass:'));
});
