const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {validateMetadata,validateOwner,validateSwift,parseLinkMap,validateCompilation,validateIdentity}=require('../ios-dev-ci/ui-cadence-proof.cjs');
// SYNTHETIC parser contracts, not actual Apple tool output or native execution.
const metadata=[
'Contents of (__DATA_CONST,__objc_classlist) section',
'0000000100000100 0x100002000 _OBJC_CLASS_$_KineSyncUICadenceCollector',
' isa 0x100002100 _OBJC_METACLASS_$_KineSyncUICadenceCollector',
' baseProtocols 0x100003000',' count 1',
' list[0] 0x100004000 (struct protocol_t *)',
' name 0x100005000 KineSyncUICadenceSnapshot',
' classMethods 0x100006000 (struct method_list_t *)',
' name 0x100007000 uiCadenceSnapshot',' types 0x100008000 @16@0:8',
' Meta Class',' baseMethods 0x100009000 (struct method_list_t *)',
' name 0x100007000 uiCadenceSnapshot',' types 0x100008000 @16@0:8',
' imp 0x10000a000 +[KineSyncUICadenceCollector uiCadenceSnapshot]',
'Contents of (__DATA,__objc_classrefs) section',
].join('\n');
function owner(id=1){return [
'+['+(id===1?'RCTLoomDisplayLink':'RCTScheduler')+' load]:',
'0000000000000000 adrp x0, 0 ; Objc class ref: KineSyncUICadenceCollector',
'0000000000000004 ldr x0, [x0]',
'0000000000000008 ldr x1, [x1] ; Objc selector ref: registerOwner:debug:ndebug:optimized:',
'000000000000000c mov w8, #'+id,
'0000000000000010 mov x2, x8',
'0000000000000014 mov w3, #1',
'0000000000000018 mov w4, #0',
'000000000000001c mov w5, #0',
'0000000000000020 bl _objc_msgSend',
'0000000000000024 ret',
].join('\n');}
test('metadata proof requires actual record structure, adoption and typed class method',()=>{
 assert.doesNotThrow(()=>validateMetadata(metadata));
 for(const bad of [
  metadata.replace('baseProtocols 0x100003000','baseProtocols 0x0'),
  metadata.replaceAll('KineSyncUICadenceSnapshot','OtherProtocol'),
  metadata.replace('imp 0x10000a000 +[','imp 0x10000a000 -['),
  metadata.replaceAll('@16@0:8','v16@0:8'),metadata+metadata,
  '@interface KineSyncUICadenceCollector : NSObject <KineSyncUICadenceSnapshot>\n+ (NSArray *)uiCadenceSnapshot;',
  'KineSyncUICadenceCollector KineSyncUICadenceSnapshot uiCadenceSnapshot',
 ]) assert.throws(()=>validateMetadata(bad));
});
test('per-owner compiled bindings require class selector and known independent ABI constants',()=>{
 assert.deepEqual(validateOwner(owner(1),1),{owner:1,debug:true,ndebug:false,optimized:false});
 assert.equal(validateOwner(owner(2),2).owner,2);
 for(const bad of [
  owner().replace('mov w8, #1','mov w8, #2'),
  owner().replace('mov w3, #1','ldr w3, [x9]'),
  owner().replace('mov w4, #0','mov w4, #2'),
  owner().replace('mov w5, #0','mov w5, #1\n000000000000001e bl _unrelated'),
  owner().replace('KineSyncUICadenceCollector','OtherCollector'),
  owner().replace('registerOwner:debug:ndebug:optimized:','another:'),
  owner().replace('mov x2, x8','mov x2, x9'),
  owner().replace('mov w3, #1','mov x0, x9\n0000000000000015 mov w3, #1'),
  owner().replace('mov w3, #1','mov x1, x9\n0000000000000015 mov w3, #1'),
  owner().replace('mov w3, #1','b 0x40\n0000000000000016 mov w3, #1'),owner()+owner(),
 ]) assert.throws(()=>validateOwner(bad,1));
 assert.equal(validateOwner(owner().replace('mov w3, #1','mov w3, #0'),1).debug,false);
});
test('Swift proof rejects missing class or compiled provider metadata accessor dependency',()=>{
 const cls='KineSyncRustLyrics.KineSyncUICadenceDiagnosticsModule';
 const final='00000000 S type metadata for '+cls+'\n00000001 T '+cls+'.definition() -> ExpoModulesCore.ModuleDefinition';
 const provider='                 U type metadata accessor for '+cls;
 assert.doesNotThrow(()=>validateSwift(final,provider));
 assert.throws(()=>validateSwift(final.replace(' S ',' U '),provider));
 assert.throws(()=>validateSwift(final,provider.replace(cls,'OtherModule')));
 assert.throws(()=>validateSwift('public final class KineSyncUICadenceDiagnosticsModule: Module {}',provider));
});
test('link map proves unique live object members not dead stripped names',()=>{
 const text='# Object files:\n[ 1] /p/lib.a(RCTLoomDisplayLink.o)\n[ 2] /p/lib.a(RCTScheduler.o)\n# Sections:\n# Symbols:\n0x10 0x10 [ 1] +[RCTLoomDisplayLink load]\n0x20 0x10 [ 2] +[RCTScheduler load]\n# Dead Stripped Symbols:\n';
 assert.equal(parseLinkMap(text).live('RCTLoomDisplayLink.o','+[RCTLoomDisplayLink load]').id,1);
 assert.throws(()=>parseLinkMap(text.replace('0x10 0x10 [ 1] +[RCTLoomDisplayLink load]','')).live('RCTLoomDisplayLink.o','+[RCTLoomDisplayLink load]'));
 assert.throws(()=>parseLinkMap(text.replace('# Sections:','[ 3] /other/RCTLoomDisplayLink.o\n# Sections:')).live('RCTLoomDisplayLink.o','+[RCTLoomDisplayLink load]'));
});
test('same-run compilation requires compiler tasks for both TUs Swift and provider',()=>{
 const log='CompileC /d/RCTLoomDisplayLink.o /s/RCTLoomDisplayLink.mm normal arm64 objective-c++\nCompileC /d/RCTScheduler.o /s/RCTScheduler.mm normal arm64 objective-c++\nSwiftCompile normal arm64 /s/KineSyncUICadenceDiagnosticsModule.swift\nSwiftCompile normal arm64 /s/ExpoModulesProvider.swift\n';
 assert.doesNotThrow(()=>validateCompilation(log));
 for(const name of ['RCTLoomDisplayLink.mm','RCTScheduler.mm','KineSyncUICadenceDiagnosticsModule.swift','ExpoModulesProvider.swift'])
  assert.throws(()=>validateCompilation(log.replaceAll(name,'missing')));
 assert.throws(()=>validateCompilation(log.replaceAll('CompileC','echo').replaceAll('SwiftCompile','echo')));
});
test('artifact identity fails closed on source target and packaged executable bytes',()=>{
 const value={event:'a'.repeat(40),checkout:'a'.repeat(40),diagnostics:'a'.repeat(40),configuration:'Debug',platform:'iphoneos',arch:'arm64',built:'b'.repeat(64),packaged:'b'.repeat(64)};
 assert.doesNotThrow(()=>validateIdentity(value));
 for(const [key,val] of [['event','c'.repeat(40)],['diagnostics',''],['configuration','Release'],['platform','iphonesimulator'],['arch','arm64 x86_64'],['packaged','c'.repeat(64)],['built','']])
  assert.throws(()=>validateIdentity({...value,[key]:val}));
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
});

test('compiled lifecycle/tick bindings fail closed on wrong owners and orphan selectors',()=>{
 const {validateBindings}=require('../ios-dev-ci/ui-cadence-proof.cjs');
 function fixture(id){
  return ['token:','begin:token:','end:token:reason:','tick:token:link:monitor:'].map((s,i)=>[
   '-[Owner method'+i+']:',
   '0000000000000000 ldr x0, [x8] ; Objc class ref: KineSyncUICadenceCollector',
   '0000000000000004 ldr x1, [x8] ; Objc selector ref: '+s,
   '0000000000000008 mov w2, #'+id,
   '000000000000000c bl _objc_msgSend',
   '0000000000000010 ret',
  ].join('\n')).join('\n');
 }
 assert.equal(Object.keys(validateBindings(fixture(1),1)).length,4);
 assert.equal(Object.keys(validateBindings(fixture(2),2)).length,4);
 for(const bad of [
  fixture(1).replace('tick:token:link:monitor:','absent:'),
  fixture(1).replace('mov w2, #1','mov w2, #2'),
  fixture(1).replace('mov w2, #1','ldr w2, [x9]'),
  fixture(1).replace('mov w2, #1','b 0x40\n000000000000000a mov w2, #1'),
  fixture(1).replace('mov w2, #1','mov x0, x9\n000000000000000a mov w2, #1'),
  fixture(1).replace('KineSyncUICadenceCollector','OtherClass'),
  fixture(1).replace('mov w2, #1','mov w2, #1\n000000000000000a bl _other'),
 ])assert.throws(()=>validateBindings(bad,1),bad);
});
test('metadata never borrows adoption or ABI evidence across records',()=>{
 for(const bad of [
  metadata.replace('classMethods 0x100006000','instanceMethods 0x100006000'),
  metadata.replace('Meta Class','Meta Class\n Meta Class'),
  metadata.replace('classMethods 0x100006000','list[1] 0x100001000 (struct protocol_t *)\n classMethods 0x100006000'),
  metadata.replace('types 0x100008000 @16@0:8','types 0x100008000 v16@0:8'),
  metadata.replace(' name 0x100005000 KineSyncUICadenceSnapshot',' name 0x100005000 Wrong\nContents of (__OTHER,__section)\n name 0x100005000 KineSyncUICadenceSnapshot'),
 ])assert.throws(()=>validateMetadata(bad));
});
