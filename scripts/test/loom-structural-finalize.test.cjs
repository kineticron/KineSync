const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { readFileSync, writeFileSync, mkdtempSync, rmSync } = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '../..');
const name = 'react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720';
const archive = path.join(root, 'vendor', name + '.tgz');
const source = file => execFileSync('tar', ['xOf', archive, 'package/' + file], { encoding: 'utf8' });
const presenter = source('src/React/Fabric/RCTSurfacePresenter.mm');

test('production incarnation guard rejects retirement and same-pointer same-tag reuse', () => {
  const guard = presenter.match(/static bool RCTLoomFinalizeIdentityIsCurrent\([\s\S]*?\n\}/)?.[0];
  assert.ok(guard);
  const dir = mkdtempSync(path.join(tmpdir(), 'loom-finalize-'));
  try {
    writeFileSync(path.join(dir, 'check.cpp'), [
      '#include <cassert>', 'using NSInteger = long long;', guard, 'int main() {',
      'assert(RCTLoomFinalizeIdentityIsCurrent(0,0,101,101,true));',
      'assert(RCTLoomFinalizeIdentityIsCurrent(9,9,101,101,true));',
      'assert(!RCTLoomFinalizeIdentityIsCurrent(0,1,101,101,true));',
      'assert(!RCTLoomFinalizeIdentityIsCurrent(9,10,101,101,true));',
      'assert(!RCTLoomFinalizeIdentityIsCurrent(9,9,101,103,true));',
      'assert(!RCTLoomFinalizeIdentityIsCurrent(9,9,101,101,false));',
      'assert(!RCTLoomFinalizeIdentityIsCurrent(9,10,101,0,false));', '}',
    ].join('\n'));
    execFileSync(process.env.CXX || 'c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror',
      path.join(dir, 'check.cpp'), '-o', path.join(dir, 'check')]);
    execFileSync(path.join(dir, 'check'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('source integration defers the actual parent with None only after structural invocation', () => {
  // Source integration, not a UIKit behavioral reproduction.
  for (const [operation, method] of [['Remove', 'unmount'], ['Insert', 'mount']]) {
    const section = presenter.split('std::is_same_v<Operation, Direct' + operation + 'Operation>')[1].split('} else if constexpr')[0].split('} else {')[0];
    const invoke = section.indexOf('[parent ' + method + 'ChildComponentView:child');
    const defer = section.indexOf('[self directDeferFinalize:parent mask:RNComponentViewUpdateMaskNone]');
    assert(invoke > section.indexOf('if (parent && child) {'));
    assert(defer > invoke);
    assert.equal(section.match(/directDeferFinalize:/g)?.length, 1);
  }
  assert.match(presenter, /try_emplace\(\(__bridge const void \*\)view, mask\)/);
  assert.match(presenter, /entry->second = entry->second \| mask/);
  assert.match(presenter, /_directFinalizeMasks\.erase[\s\S]*?removeObjectIdenticalTo:view/);
  assert.match(presenter, /RCTLoomFinalizeGenerationKey, @\(generation\.unsignedLongLongValue \+ 1\)/);
  assert.match(presenter, /for \(NSUInteger index = 0; index < views.count; index\+\+\) \{\s*if \(!isCurrent\(index\)\) continue/);
  assert.match(presenter, /if \(isCurrent\(index\)\) \[self directEmitParagraphTextLayout:views\[index\]\]/);
  const legacy = source('src/React/Fabric/Mounting/ComponentViews/LegacyViewManagerInterop/RCTLegacyViewManagerInteropComponentView.mm');
  assert.match(legacy, /for \(NSDictionary \*mountInstruction in _viewsToBeMounted\)/);
  assert.match(legacy, /\[_adapter.paperView didUpdateReactSubviews\]/);
  assert.match(legacy, /if \(updateMask & RNComponentViewUpdateMaskProps\)/);
});

test('canonical patch exactly reconstructs shipped overlay from approved baseline', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'loom-overlay-'));
  try {
    const old = execFileSync('git', ['show', '01f0ea8426ffa865de4bc96f6a5a1d7f5828c607:vendor/' + name + '.tgz'],
      { cwd: root, maxBuffer: 8 * 1024 * 1024 });
    execFileSync('tar', ['xz', '-C', dir], { input: old });
    execFileSync('patch', ['-p3', '--batch', '-i', path.join(root, 'vendor', name + '-structural-trace.patch')],
      { cwd: path.join(dir, 'package') });
    const files = ['overrides.json', 'src/React/Fabric/RCTSurfacePresenter.mm', 'src/React/Fabric/RCTLoomMountTrace.h',
      'src/React/Fabric/Mounting/ComponentViews/LegacyViewManagerInterop/RCTLegacyViewManagerInteropComponentView.mm'];
    for (const file of files) assert.equal(readFileSync(path.join(dir, 'package', file), 'utf8'), source(file), file);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('archive integrity, inherited override base and Android pin agree', () => {
  const digest = crypto.createHash('sha256').update(readFileSync(archive)).digest('hex');
  assert(readFileSync(path.join(root, 'scripts/loom-benchmark/build.sh'), 'utf8').includes(digest));
  const manifest = JSON.parse(source('overrides.json'));
  const legacy = manifest.overrides.find(o => o.file.endsWith('/RCTLegacyViewManagerInteropComponentView.mm'));
  assert.equal(legacy.type, 'patch');
  assert.equal(legacy.baseHash, 'a3a784252039eebc269180d4e55fbd8a825200b6e16ca14573243708582815f3');
  assert(manifest.overrides.some(o => o.file === 'React/Fabric/RCTLoomMountTrace.h' && o.type === 'platform'));
  assert.match(presenter, /RCTLoomTraceRows.count == 96/);
  assert.match(presenter, /hierarchy.count == 128/);
  assert.match(presenter, /weakObjectsHashTable/);
  assert.match(presenter, /RCTLoomTraceMasks.count < 8/);
  assert.match(presenter, /depth < 32/);
});

test('production deferred scheduling deduplicates zero masks and merges real update masks', () => {
  // Execute the actual C++ scheduling body. NSArray retention and dispatch are injected
  // as vector push and a fallback counter. This is not native interop or UIKit proof.
  let body = presenter.split('- (void)directDeferFinalize:')[1].split('\n{')[1].split('\n}\n')[0];
  body = body.replace(/\s*\[RCTLoomMountTrace event:2[^\n]*\n/, '\n')
    .replace(/  if \(!_directFinalizeViews\) \{\s*_directFinalizeViews = \[NSMutableArray new\];\s*\}/, '')
    .replace('(__bridge const void *)view', 'view')
    .replace('[_directFinalizeViews addObject:view];', '_directFinalizeViews.push_back(view);')
    .replaceAll('_directFinalizeViews.count', '_directFinalizeViews.size()')
    .replace(/      __weak RCTSurfacePresenter \*weakSelf = self;[\s\S]*?      \}\);/, '      ++fallbacks;');
  assert(!body.includes('dispatch_async'));
  assert(!body.includes('RCTLoomMountTrace'));
  const dir = mkdtempSync(path.join(tmpdir(), 'loom-defer-'));
  try {
    writeFileSync(path.join(dir, 'check.cpp'), [
      '#include <cassert>', '#include <unordered_map>', '#include <vector>',
      'std::unordered_map<const void *, int> _directFinalizeMasks;',
      'std::vector<const void *> _directFinalizeViews;', 'int fallbacks = 0;',
      'void defer(const void *view, int mask) {' + body + '}',
      'int main() {', 'int parent = 0, child = 0;',
      'defer(&parent, 0); defer(&parent, 0); defer(&parent, 0);',
      'assert(_directFinalizeViews.size() == 1 && _directFinalizeViews[0] == &parent);',
      'assert(_directFinalizeMasks.at(&parent) == 0 && fallbacks == 1);',
      'defer(&parent, 1); defer(&parent, 8); defer(&parent, 0);',
      'assert(_directFinalizeViews.size() == 1 && _directFinalizeMasks.at(&parent) == 9);',
      'defer(&child, 0); assert(_directFinalizeViews.size() == 2 && fallbacks == 1);',
      'assert(_directFinalizeViews[1] == &child && _directFinalizeMasks.at(&child) == 0);',
      '_directFinalizeMasks.clear(); _directFinalizeViews.clear();',
      'defer(&parent, 0); assert(_directFinalizeViews.size() == 1 && fallbacks == 2);', '}',
    ].join('\n'));
    execFileSync(process.env.CXX || 'c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror',
      path.join(dir, 'check.cpp'), '-o', path.join(dir, 'check')]);
    execFileSync(path.join(dir, 'check'));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('interop source contract waits for coordinator without consuming pending props or children', () => {
  // Packaging/source guard only. Does not execute Objective-C or prove UIKit behavior.
  const file = 'src/React/Fabric/Mounting/ComponentViews/LegacyViewManagerInterop/RCTLegacyViewManagerInteropComponentView.mm';
  const legacy = source(file);
  const finalize = legacy.split('- (void)finalizeUpdates:')[1].split('- (void)_setPropsWithUpdateMask:')[0];
  const superCall = finalize.indexOf('[super finalizeUpdates:updateMask]');
  const probe = finalize.indexOf('[self loom_traceCoordinator:coordinator]');
  const gate = finalize.indexOf('if (!_adapter && !coordinator) {\n    return;\n  }');
  const adapter = finalize.indexOf('initWithCoordinator:coordinator');
  const props = finalize.indexOf('updatePropsIfNeeded(updateMask | RNComponentViewUpdateMaskProps)');
  const content = finalize.indexOf('self.contentView = _adapter.paperView');
  const mount = finalize.indexOf('for (NSDictionary *mountInstruction in _viewsToBeMounted)');
  const remove = finalize.indexOf('for (UIView *view in _viewsToBeUnmounted)');
  assert(superCall >= 0 && probe > superCall && gate > probe);
  assert(adapter > gate && props > adapter && content > props && mount > content && remove > mount);
  assert(!finalize.slice(0, gate).includes('_adapter.paperView'));
  assert(!finalize.slice(0, gate).includes('removeAllObjects'));
  assert(!finalize.includes('initWithCoordinator:[self _coordinator]'));
  const trace = legacy.split('- (void)loom_traceCoordinator:')[1].split('#endif')[0];
  assert.match(trace, /event:21 parent:self child:nil index:masked \? 0 : -1 paper:nil/);
  assert.match(trace, /mask:coordinator != nil/);
  assert(!trace.includes('_adapter.paperView'));
  const beforeArchive = execFileSync('git', ['show', '2851b7a035df997c77612e4493d22bf157c4c31e:vendor/' + name + '.tgz'],
    { cwd: root, maxBuffer: 8 * 1024 * 1024 });
  const before = execFileSync('tar', ['xzOf', '-', 'package/' + file], { input: beforeArchive, encoding: 'utf8' });
  // Preserve actual child-operation ordering, recycle reset, state delivery and prop storage.
  for (const method of ['prepareForRecycle', 'mountChildComponentView:', 'unmountChildComponentView:', 'updateState:', '_setPropsWithUpdateMask:']) {
    const body = text => text.split('- (void)' + method)[1].split('\n}')[0];
    assert.equal(body(legacy), body(before), method);
  }
});
