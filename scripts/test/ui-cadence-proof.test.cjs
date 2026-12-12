const {test}=require('node:test');
const assert=require('node:assert/strict'),fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const proof=require(process.env.UI_CADENCE_PROOF_TEST_MODULE||'../ios-dev-ci/ui-cadence-proof.cjs');
const {validateOwner,validateBindings,validateMetadata,parseObject,checkedOutput,validateIdentity,validateCompilation,validateSwift,parseLinkMap}=proof;
const hash=x=>crypto.createHash('sha256').update(x).digest('hex');
const {spawnSync}=require('node:child_process');
function toolFixture(result,maxBuffer=1024,args=[],toolPath=__filename){
 const saved=new Map(),input=Buffer.from('bound input'),file='synthetic.txt';
 const identity={toolPath,toolSha256:hash(fs.readFileSync(toolPath)),version:process.version};
 const record=()=>proof.recordToolResult({result,identity,args,file,maxBuffer,inputSha256:hash(input),
  save:(name,data)=>saved.set(name,data)});
 const metadata=()=>JSON.parse(saved.get(file+'.record.json'));
 return {saved,input,file,identity,record,metadata};
}
test('tool capture raises only final executable nm and demangle limits',()=>{
 for(const [name,file,limit] of [['nm','final.nm.txt',512],['swift-demangle','final.demangled.txt',512],
  ['nm','capture-RCTScheduler.nm.txt',128],['swift-demangle','ExpoModulesProvider.demangled.txt',128],
  ['otool','final.objc-metadata.txt',128],['nm','final.demangled.txt',128],['xcodebuild','xcode-version.txt',128]])
  assert.equal(proof.toolLimit(name,file),limit*1024*1024);
});
test('controlled child overflow retains actual error, signal, status and partial streams before rejection',()=>{
 const args=['-e','process.stdout.write(Buffer.alloc(1048576,65))'],maxBuffer=1024;
 const result=spawnSync(process.execPath,args,{encoding:null,maxBuffer});
 const {saved,file,record,metadata}=toolFixture(result,maxBuffer,args,process.execPath);
 assert.throws(record,/inspection failed/);
 const receipt=metadata();
 assert.equal(receipt.errorCode,'ENOBUFS');assert.equal(receipt.errorMessage,result.error.message);
 assert.equal(receipt.signal,result.signal);assert.equal(receipt.status,result.status);
 assert.equal(receipt.maxBuffer,maxBuffer);assert.equal(receipt.stdoutLength,result.stdout.length);
 assert(receipt.stdoutLength>0&&receipt.stdoutLength<1048576);
 assert.equal(receipt.stdoutSha256,hash(saved.get(file)));assert.equal(receipt.stderrSha256,hash(saved.get(file+'.stderr.txt')));
 assert.deepEqual(saved.get(file),result.stdout);assert.deepEqual(saved.get(file+'.stderr.txt'),result.stderr);
});
test('complete child output stays byte bound without Buffer.toJSON or duplicated stdout text',()=>{
 const args=['-e','process.stdout.write(Buffer.alloc(65536,65))'],maxBuffer=131072;
 const result=spawnSync(process.execPath,args,{encoding:null,maxBuffer});
 for(const stream of [result.stdout,result.stderr])stream.toJSON=()=>{throw Error('Buffer serialization');};
 const {record,metadata,saved,file,input}=toolFixture(result,maxBuffer,args,process.execPath);
 const output=record(),receipt=metadata();
 assert.equal(receipt.status,0);assert.equal(receipt.signal,null);assert.equal(receipt.errorCode,null);
 assert.equal(receipt.stdoutLength,65536);assert.equal(receipt.stderrLength,0);
 assert.equal(receipt.stdoutSha256,hash(Buffer.alloc(65536,65)));assert.equal(receipt.inputSha256,hash(input));
 assert(!('stdout' in receipt||'stdoutBytes' in receipt||'stderr' in receipt));
 assert(saved.get(file+'.record.json').length<2048);
 assert.equal(checkedOutput(output,input),'A'.repeat(65536));
 assert.throws(()=>checkedOutput(output,Buffer.from('different input')),/hash mismatch/);
 output.stdoutBytes[0]=66;
 assert.throws(()=>checkedOutput(output,input),/ambiguous tool output/);
});
test('failed, incomplete or undecodable tool output leaves raw evidence and metadata, never proof',()=>{
 const success={status:0,signal:null,stdout:Buffer.from('ok'),stderr:Buffer.alloc(0)};
 for(const change of [{status:9},{status:null},{status:undefined},{signal:'SIGTERM'},{signal:undefined},
  {error:Object.assign(Error('spawn failed'),{code:'EIO'})},{stderr:Buffer.from('warning')},{stderr:Buffer.from([255])},
  {stdout:Buffer.from([255])},{stdout:Buffer.from([0])},{stdout:Buffer.alloc(1025)},{stdout:null},{stderr:null}]){
  const result={...success,...change};
  const {record,metadata,saved,file}=toolFixture(result);
  assert.throws(record);
  const receipt=metadata();
  assert.equal(receipt.status,result.status??null);assert.equal(receipt.signal,result.signal??null);
  assert.equal(receipt.errorCode,result.error?.code??null);assert.equal(receipt.errorMessage,result.error?.message??null);
  assert.deepEqual(saved.get(file),result.stdout??Buffer.alloc(0));assert.deepEqual(saved.get(file+'.stderr.txt'),result.stderr??Buffer.alloc(0));
  assert.equal(receipt.stdoutSha256,hash(saved.get(file)));assert.equal(receipt.stderrSha256,hash(saved.get(file+'.stderr.txt')));
 }
 const changed=toolFixture(success);changed.identity.toolSha256='0'.repeat(64);
 assert.throws(changed.record,/Tool bytes changed/);assert.equal(changed.metadata().status,0);
});
// All object bytes and Apple text below are SYNTHETIC parser fixtures.
// They are not actual Apple output, compiled native code, or native evidence.
function fixture(id=1){
 const bytes=Buffer.alloc(0x4000),names=['registerOwner:debug:ndebug:optimized:','token:','begin:token:','end:token:reason:','tick:token:link:monitor:'];
 const cls='_OBJC_CLASS_$_KineSyncUICadenceCollector';
 const sections=[['__text','__TEXT',0x1000,0x800],['__objc_classrefs','__DATA',0x2000,8],['__objc_selrefs','__DATA',0x2100,40],['__objc_methname','__TEXT',0x2200,0x200]];
 const sectionText=sections.map(([name,segment,address,size])=>[
  'Section',' sectname '+name,' segname '+segment,' addr 0x'+address.toString(16),
  ' size 0x'+size.toString(16),' offset '+address,' flags 0x0',
 ].join('\n')).join('\n');
 const symbols=['0000000000002000 (__DATA,__objc_classrefs) non-external _classSlot'];
 const relocs={__text:[],__objc_classrefs:['0000000000000000 ARM64_RELOC_UNSIGNED '+cls],__objc_selrefs:[]};
 const dis=['Contents of (__TEXT,__text) section'];let stringOffset=0;
 for(let i=0;i<names.length;i++){
  const base=0x1000+i*0x100,sel='_selector'+i,str='_methodName'+i,name=i===0?'+['+(id===1?'RCTLoomDisplayLink':'RCTScheduler')+' load]':'-[Owner binding'+i+']';
  symbols.push(base.toString(16).padStart(16,'0')+' (__TEXT,__text) non-external '+name);
  symbols.push((0x2100+i*8).toString(16).padStart(16,'0')+' (__DATA,__objc_selrefs) non-external '+sel);
  symbols.push((0x2200+stringOffset).toString(16).padStart(16,'0')+' (__TEXT,__objc_methname) non-external '+str);
  bytes.write(names[i]+'\0',0x2200+stringOffset,'ascii');stringOffset+=Buffer.byteLength(names[i])+1;
  relocs.__objc_selrefs.push((i*8).toString(16).padStart(16,'0')+' ARM64_RELOC_UNSIGNED '+str);
  const ops=['adrp x0, 0','ldr x0, [x0]','adrp x1, 0','ldr x1, [x1]','mov w2, #'+id];
  if(i===0)ops.push('mov w3, #1','mov w4, #0','mov w5, #0');
  const call=ops.length*4;ops.push('bl _objc_msgSend','ret');
  dis.push(name+':',...ops.map((op,j)=>(base+j*4).toString(16).padStart(16,'0')+' '+op));
  for(const [offset,type,target] of [[0,'PAGE21','_classSlot'],[4,'PAGEOFF12','_classSlot'],[8,'PAGE21',sel],[12,'PAGEOFF12',sel],[call,'BRANCH26','_objc_msgSend']])
   relocs.__text.push((base-0x1000+offset).toString(16).padStart(16,'0')+' ARM64_RELOC_'+type+' '+target);
 }
 const relocationText=Object.entries(relocs).map(([section,rows])=>{
  const segment=section==='__text'?'__TEXT':'__DATA';
  const converted=rows.map(row=>{
   const [offset,type,target]=row.split(' '),kind=type.replace('ARM64_RELOC_','');
   const word={PAGE21:'PAGE21',PAGEOFF12:'PAGOF12',UNSIGNED:'UNSIGND',BRANCH26:'BR26'}[kind];
   return offset+' '+(['PAGE21','BRANCH26'].includes(kind)?'True':'False')+' '+(kind==='UNSIGNED'?'?( 3)':'long')+' True '+word+' False '+target;
  });
  return 'Relocation information ('+segment+','+section+') '+rows.length+' entries\naddress pcrel length extern type scattered symbolnum/value\n'+converted.join('\n');
 }).join('\n');
 const e={bytes,sha256:hash(bytes),outputs:{}};
 for(const [kind,stdout] of Object.entries({sections:sectionText,symbols:symbols.join('\n'),relocations:relocationText,disassembly:dis.join('\n')}))
  e.outputs[kind]={inputSha256:e.sha256,toolSha256:'a'.repeat(64),toolPath:'/synthetic/AppleTool',version:'SYNTHETIC Apple fixture v1',status:0,stderr:'',stdout,stdoutBytes:Buffer.from(stdout,'utf8'),stdoutSha256:hash(stdout)};
 return e;
}
function text(e,key,fn){e.outputs[key].stdout=fn(e.outputs[key].stdout);e.outputs[key].stdoutBytes=Buffer.from(e.outputs[key].stdout,'utf8');e.outputs[key].stdoutSha256=hash(e.outputs[key].stdoutBytes);return e;}
function mutate(key,fn){return text(fixture(),key,fn);}
const rejects=e=>{assert.throws(()=>validateOwner(e,1));};
test('synthetic exact raw records prove separate registration and four owner bindings',()=>{
 for(const id of [1,2]){
  assert.deepEqual(validateOwner(fixture(id),id),{owner:id,debug:true,ndebug:false,optimized:false});
  const bindings=validateBindings(fixture(id),id);assert.equal(Object.keys(bindings).length,4);
  for(const list of Object.values(bindings)){assert.equal(list.length,1);assert.equal(list[0].object,fixture(id).sha256);assert.equal(list[0].section,'__TEXT,__text');}
 }
});
test('P1 shifted and wrong-width constants fail without an ARM evaluator',()=>{
 for(const op of ['movz w2, #1, lsl #16','movz w2, #1','mov x2, #0x100000001','mov w2, #0x100000001','mov w2, x9','mov w2, #1, lsl #16','movk w2, #1'])
  rejects(mutate('disassembly',s=>s.replaceAll('mov w2, #1',op)));
});
test('P1 unreachable suffix is never a new canonical entry',()=>{
 for(const op of ['ret','b 0x1004','br x9','blr x9','cbz x0, 0x1004'])
  rejects(mutate('disassembly',s=>s.replaceAll('adrp x0, 0',op)));
 assert.throws(()=>validateBindings(mutate('disassembly',s=>s.replaceAll('adrp x0, 0','ret')),1));
});
test('P1 class page alone never becomes a loaded pointer',()=>{
 rejects(mutate('disassembly',s=>s.replaceAll('ldr x0, [x0]','nop')));
});
test('P1 extra class or selector dereference loses proof rather than preserving a tag',()=>{
 for(const op of ['ldr x0, [x0]','ldr x1, [x1]','ldur x0, [x0]'])
  rejects(mutate('disassembly',s=>s.replace('mov w3, #1',op)));
 const bad=mutate('disassembly',s=>s.replaceAll('mov w2, #1','ldr x0, [x0]'));
 assert.throws(()=>validateBindings(bad,1));
});
test('P1 exact call operand and matching branch relocation are both required',()=>{
 for(const target of ['_not_objc_msgSend','_objc_msgSend_extra','_other ; _objc_msgSend','0x0 ; _objc_msgSend','_objc_msgSend$token:'])
  rejects(mutate('disassembly',s=>s.replaceAll('bl _objc_msgSend','bl '+target)));
 rejects(mutate('relocations',s=>s.replaceAll('True long True BR26 False _objc_msgSend','True long True BR26 False _not_objc_msgSend')));
 const comments=mutate('disassembly',s=>s.replaceAll('adrp x0, 0','adrp x0, 0 ; Objc class ref: Wrong'));
 assert.equal(validateOwner(comments,1).owner,1); // Comments are deliberately irrelevant.
});
test('raw record joins reject stale object and output hashes, tool identity and unsuccessful tools',()=>{
 const mutations=[
  e=>{e.sha256='b'.repeat(64);},
  e=>{e.bytes[0]=1;},
  e=>{e.outputs.relocations.inputSha256='b'.repeat(64);},
  e=>{e.outputs.disassembly.stdout+='garbage';},
  e=>{e.outputs.relocations.toolSha256='';},
  e=>{e.outputs.relocations.toolPath='relative';},
  e=>{e.outputs.relocations.version='';},
  e=>{e.outputs.relocations.status=1;},
  e=>{e.outputs.relocations.stderr='warning';},
  e=>{delete e.outputs.relocations;},
 ];
 for(const change of mutations){const e=fixture();change(e);rejects(e);}
 assert.throws(()=>checkedOutput({status:0},Buffer.alloc(4)));
});
test('reference relocation object/section/instruction-site correspondence is mandatory',()=>{
 for(const transform of [
  s=>s.replace('0000000000000000 True long True PAGE21 False','0000000000000001 True long True PAGE21 False'),
  s=>s.replace('Relocation information (__TEXT,__text)','Relocation information (__TEXT,__objc_methname)'),
  s=>s.replace('True long True PAGE21 False _classSlot','True long True PAGE21 False _selector0'),
  s=>s.replace('False long True PAGOF12 False _classSlot','False long True PAGOF12 False _selector0'),
  s=>s.replace('True long True PAGE21 False _classSlot','True long True GOTLDP False _classSlot'),
  s=>s.replace('False long True PAGOF12 False _classSlot','False long True PAGOF12 False _classSlot+8'),
  s=>s.replace('False ?( 3) True UNSIGND False _OBJC_CLASS_$_KineSyncUICadenceCollector','False ?( 3) True UNSIGND False _WrongClass'),
 ])rejects(mutate('relocations',transform));
});
test('duplicate/missing site and symbol records fail rather than selecting a convenient row',()=>{
 rejects(mutate('relocations',s=>s+'\n0000000000000000 False ?( 3) True UNSIGND False _methodName0'));
 rejects(mutate('relocations',s=>s.replace('address pcrel length extern type scattered symbolnum/value','address pcrel length extern type scattered symbolnum/value\n0000000000000000 True long True PAGE21 False _classSlot')));
 rejects(mutate('relocations',s=>s.replace('0000000000000004 False long True PAGOF12 False _classSlot\n','')));
 rejects(mutate('symbols',s=>s+'\n0000000000002000 (__DATA,__objc_classrefs) non-external _classSlot'));
 rejects(mutate('sections',s=>s+'\nSection\n sectname __text\n segname __TEXT\n addr 0x1000\n size 0x800\n offset 4096\n flags 0x0'));
});
test('wrong instruction address, symbol extent and data section cannot be borrowed',()=>{
 rejects(mutate('disassembly',s=>s.replace('0000000000001004','0000000000001008')));
 rejects(mutate('symbols',s=>s.replace('0000000000001000','0000000000001004')));
 rejects(mutate('symbols',s=>s.replace('0000000000002000 (__DATA,__objc_classrefs)','0000000000002200 (__TEXT,__objc_methname)')));
 rejects(mutate('symbols',s=>s.replace('0000000000002200','0000000000002300')));
 rejects(mutate('sections',s=>s.replace('offset 4096','offset 999999')));
});
test('pointer addends, extra offsets, non-64-bit loads and selector termination fail closed',()=>{
 for(const instruction of ['ldr w0, [x0]','ldr x0, [x0, #8]','ldr x0, [x0]!','ldr x0, [x0, x8]'])
  rejects(mutate('disassembly',s=>s.replaceAll('ldr x0, [x0]',instruction)));
 rejects(mutate('disassembly',s=>s.replaceAll('adrp x0, 0','adrp x0, 1')));
 for(const offset of [0x2000,0x2100]){
  const e=fixture();e.bytes[offset]=1;e.sha256=hash(e.bytes);for(const o of Object.values(e.outputs))o.inputSha256=e.sha256;rejects(e);
 }
 const e=fixture();e.bytes.fill(65,0x2200,0x2280);e.sha256=hash(e.bytes);for(const o of Object.values(e.outputs))o.inputSha256=e.sha256;rejects(e);
});
test('unsupported tool formats and comment-only identities fail closed',()=>{
 for(const key of ['sections','symbols','relocations','disassembly'])rejects(mutate(key,s=>'Unsupported output\n'+s));
 rejects(mutate('relocations',s=>s.replace('True long True PAGE21 False _classSlot','False long True ADDEND False 0x8')));
 assert.throws(()=>validateOwner('adrp x0, 0 ; Objc class ref: KineSyncUICadenceCollector',1));
});
test('copies preserve typed evidence only with exact supported width and no unknown clobber',()=>{
 for(const op of ['add x0, x0, #0','mov w0, w0','mov x0, x9','str x0, [x8]','ldr x0, [x0]'])
  rejects(mutate('disassembly',s=>s.replace('mov w3, #1',op)));
});
test('owner constants and each lifecycle binding remain independent',()=>{
 rejects(mutate('disassembly',s=>s.replace('mov w3, #1','mov w3, #2')));
 assert.throws(()=>validateOwner(fixture(2),1));
 assert.throws(()=>validateBindings(fixture(2),1));
 const e=fixture();e.bytes.write('X',0x2200+Buffer.byteLength('registerOwner:debug:ndebug:optimized:')+1,'ascii');
 e.sha256=hash(e.bytes);for(const o of Object.values(e.outputs))o.inputSha256=e.sha256;
 assert.throws(()=>validateBindings(e,1));
});

const metadata=[
'Contents of (__DATA_CONST,__objc_classlist) section',
'0000000100000100 0x100002000 _OBJC_CLASS_$_KineSyncUICadenceCollector',
' isa 0x100002100 _OBJC_METACLASS_$_KineSyncUICadenceCollector',
' baseProtocols 0x100003000',' count 1',
' list[0] 0x100004000 (struct protocol_t *)',
' name 0x100005000 KineSyncUICadenceSnapshot',
' classMethods 0x100006000 (struct method_list_t *)',' count 1',
' name 0x100007000 uiCadenceSnapshot',' types 0x100008000 @16@0:8',
' Meta Class',' baseMethods 0x100009000 (struct method_list_t *)',' count 1',
' name 0x100007000 uiCadenceSnapshot',' types 0x100008000 @16@0:8',
' imp 0x10000a000 +[KineSyncUICadenceCollector uiCadenceSnapshot]',
'Contents of (__DATA,__objc_classrefs) section',
].join('\n');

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
 const text=exactMap;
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
test('Loom ref accepts only exact short or single heads-prefixed branch',()=>{
 for(const ref of ['loom-spike','refs/heads/loom-spike'])
  assert.equal(proof.validateLoomRef(ref),'loom-spike');
 for(const ref of [undefined,null,0,{},[],['loom-spike'],'','main','rust-renderer-spike',
  'refs/heads/main','refs/heads/refs/heads/loom-spike','refs/heads/refs/heads/refs/heads/loom-spike',
  'refs/tags/loom-spike','refs/remotes/origin/loom-spike','refs/pull/1/head',
  'heads/loom-spike','refs/heads//loom-spike','/refs/heads/loom-spike',
  'prefixloom-spike','loom-spike-suffix','refs/heads/loom-spike/child','LOOM-SPIKE',
  ...['loom-spike','refs/heads/loom-spike'].flatMap(ref=>
   [' ', '\t', '\n', '\r', '\r\n', '\0', '\u00a0'].flatMap(pad=>[pad+ref,ref+pad]))])
  assert.throws(()=>proof.validateLoomRef(ref),/Loom-only artifact proof/);
 const source=fs.readFileSync(path.resolve(__dirname,'../ios-dev-ci/ui-cadence-proof.cjs'),'utf8');
 assert.match(source,/validateLoomRef\(state\.ref\);/);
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



const finalSnapshot='000000010000a000 t +[KineSyncUICadenceCollector uiCadenceSnapshot]';
test('bounded metadata class ABI and final-image implementation address are jointly required',()=>{
 assert.doesNotThrow(()=>validateMetadata(metadata,finalSnapshot));
 for(const bad of [
  metadata.replace('classMethods 0x100006000','instanceMethods 0x100006000'),
  metadata.replace('types 0x100008000 @16@0:8','types 0x100008000 v16@0:8'),
  metadata.replace('classMethods 0x100006000 (struct method_list_t *)',
   'classMethods 0x100006000 (struct method_list_t *)\n name 0x100007000 wrong\n types 0x100008000 v16@0:8\n instanceMethods 0x100006010 (struct method_list_t *)'),
  metadata.replace('count 1','count 2'),
  metadata.replace('baseProtocols 0x100003000','baseProtocols 0x0'),
  metadata.replace('imp 0x10000a000','imp 0x10000a004'),
  metadata+metadata,
 ])assert.throws(()=>validateMetadata(bad,finalSnapshot));
 for(const bad of ['',finalSnapshot.replace('a000','a004'),finalSnapshot+'\n'+finalSnapshot,finalSnapshot.replace(' t ',' U ')])
  assert.throws(()=>validateMetadata(metadata,bad));
});
test('actual option support is checked without guessed decoder fallback',()=>{
 assert.doesNotThrow(()=>proof.validateToolHelp(' --macho -m\n --reloc -r\n --full-contents -s\n'));
 for(const bad of ['', '--reloc', '--full-contents','--reloc-extra --full-contents-extra'])
  assert.throws(()=>proof.validateToolHelp(bad));
});
test('canonical relocation widths, PC-relative modes, external slots and counts are exact',()=>{
 for(const [before,after] of [
  ['False ?( 3) True UNSIGND False','False long True UNSIGND False'],
  ['True long True PAGE21 False','False long True PAGE21 False'],
  ['False long True PAGOF12 False','True long True PAGOF12 False'],
  ['True long True BR26 False','False long True BR26 False'],
  ['True long True BR26 False','True long False BR26 False'],
  ['False ?( 3) True UNSIGND False','False ?( 3) True UNSIGND True'],
  ['25 entries','24 entries'],
 ])rejects(mutate('relocations',s=>{assert(s.includes(before));return s.replace(before,after);}));
});
test('workflow pins the exact proof format without adding a native build',()=>{
 const workflow=fs.readFileSync(path.resolve(__dirname,'../../.github/workflows/ios-development-build.yml'),'utf8');
 assert.match(workflow,/env:\n          UI_CADENCE_STATIC_PROOF_FORMAT: apple-slot-relocations-v1\n        run: node scripts\/ios-dev-ci\/ui-cadence-proof.cjs artifact/);
});
test('frame-only prologue cannot preserve a previously loaded class in x29',()=>{
 rejects(mutate('disassembly',s=>s.replace('mov w3, #1','mov x29, sp')));
});

function highBitSelectorFixture(id,selectors,allBytes){
 const e=fixture(id);
 for(const selector of selectors){
  const raw=Buffer.from(selector,'ascii'),offset=e.bytes.indexOf(raw);
  assert(offset>=0&&e.bytes[offset+raw.length]===0,'Exact synthetic selector and NUL required');
  if(allBytes)for(let i=0;i<raw.length;i++)e.bytes[offset+i]|=0x80;
  else e.bytes[offset]|=0x80;
 }
 e.sha256=hash(e.bytes);
 for(const output of Object.values(e.outputs))output.inputSha256=e.sha256;
 return e;
}
test('P1 high-bit registration bytes reject after proper object hash rebinding',()=>{
 for(const id of [1,2])for(const allBytes of [false,true]){
  const e=highBitSelectorFixture(id,['registerOwner:debug:ndebug:optimized:'],allBytes);
  assert.throws(()=>validateOwner(e,id));
  // An unrelated malformed registration cannot erase the four valid bindings.
  assert.equal(Object.keys(validateBindings(e,id)).length,4);
 }
});
test('P1 each high-bit lifecycle selector independently rejects after proper hash rebinding',()=>{
 for(const id of [1,2])for(const selector of ['token:','begin:token:','end:token:reason:','tick:token:link:monitor:'])for(const allBytes of [false,true]){
  const e=highBitSelectorFixture(id,[selector],allBytes);
  assert.throws(()=>validateBindings(e,id));
  assert.equal(validateOwner(e,id).owner,id);
 }
});
test('P1 all five high-bit selectors reject in both production validators',()=>{
 for(const id of [1,2])for(const allBytes of [false,true]){
  const e=highBitSelectorFixture(id,['registerOwner:debug:ndebug:optimized:','token:','begin:token:','end:token:reason:','tick:token:link:monitor:'],allBytes);
  assert.throws(()=>validateOwner(e,id));
  assert.throws(()=>validateBindings(e,id));
 }
});

function rawToolMutation(kind,transform){
 const e=fixture(),record=e.outputs[kind];
 record.stdoutBytes=transform(Buffer.from(record.stdoutBytes));
 record.stdout=record.stdoutBytes.toString('utf8'); // Deliberately untrusted claimed text.
 record.stdoutSha256=hash(record.stdoutBytes);
 e.sha256=hash(e.bytes);for(const output of Object.values(e.outputs))output.inputSha256=e.sha256;
 return e;
}
test('raw tool evidence rejects malformed UTF8, NUL, high-bit and normalized/trimmed identities with hashes rebound',()=>{
 for(const kind of ['sections','symbols','relocations','disassembly']){
  for(const bytes of [
   Buffer.from([0x80]),Buffer.from([0xc0,0xaf]),Buffer.from([0xe2,0x82]),
   Buffer.from([0]),Buffer.from('\u00a0'),Buffer.from('\u212a'),
   Buffer.from('\uFFFD'),Buffer.from([0xef,0xbb,0xbf]),
  ]){
   const e=rawToolMutation(kind,raw=>Buffer.concat([bytes,raw]));
   assert.throws(()=>validateOwner(e,1),kind+' '+bytes.toString('hex'));
   assert.throws(()=>validateBindings(e,1),kind+' '+bytes.toString('hex'));
  }
 }
});
test('raw versus supplied tool text is checked independently of correct hash fields',()=>{
 const e=fixture();e.outputs.symbols.stdoutBytes=Buffer.from(e.outputs.symbols.stdout.replace('_classSlot','_wrongSlot'));
 e.outputs.symbols.stdoutSha256=hash(e.outputs.symbols.stdoutBytes);
 assert.throws(()=>validateOwner(e,1));
});
test('fatal UTF8 preserves valid path codepoints but never replacement, BOM removal or silent truncation',()=>{
 for(const raw of [Buffer.from([0x80]),Buffer.from([0xc0,0xaf]),Buffer.from([0xf0,0x9f]),Buffer.from('x\0y'),Buffer.from('\uFFFD')])
  assert.throws(()=>proof.strictUtf8(raw));
 for(const text of ['/tmp/caf\u00e9','/tmp/cafe\u0301','/tmp/ full width \uff21'])
  assert.equal(proof.strictUtf8(Buffer.from(text)),text);
 assert.equal(proof.strictUtf8(Buffer.from([0xef,0xbb,0xbf,65])),'\uFEFFA');
 assert.throws(()=>proof.asciiIdentity('\uFEFFA'));
 assert.equal(proof.oneLine('/tmp/ name \n'),'/tmp/ name ');
 for(const text of ['/tmp/a\n/tmp/b\n','/tmp/a\0b\n'])assert.throws(()=>proof.oneLine(text));
});
test('ABI class/protocol and defined symbol records reject NUL/high-bit/Unicode whitespace without normalization',()=>{
 for(const bad of [
  metadata.replace('@16@0:8','@16@0:8\0junk'),
  metadata.replace('KineSyncUICadenceSnapshot','\u212aineSyncUICadenceSnapshot'),
  metadata.replace(' types','\u00a0types'),
  metadata.replace('uiCadenceSnapshot','uiCadenceSnapsho\u00f4'),
  metadata.replace('Meta Class','Meta\u00a0Class'),
 ])assert.throws(()=>validateMetadata(bad,finalSnapshot));
 for(const bad of [finalSnapshot+'\0',finalSnapshot.replace(' t ','\u00a0t '),finalSnapshot.replace('Snapshot','Snapsho\u00f4')])
  assert.throws(()=>validateMetadata(metadata,bad));
});
test('raw selector identity has exact case, finite length and bounded first NUL',()=>{
 for(const replacement of ['Token:','token','token:X','to\0en:']){
  const e=fixture(),offset=e.bytes.indexOf(Buffer.from('token:\0'));
  e.bytes.fill(0,offset,offset+8);e.bytes.write(replacement,offset,'ascii');
  e.sha256=hash(e.bytes);for(const output of Object.values(e.outputs))output.inputSha256=e.sha256;
  assert.throws(()=>validateBindings(e,1));
 }
});

function checkedText(value){
 const input=Buffer.from('SYNTHETIC metadata/linkmap input'),stdoutBytes=Buffer.from(value);
 return checkedOutput({inputSha256:hash(input),toolSha256:'a'.repeat(64),toolPath:'/synthetic/tool',version:'synthetic',status:0,stderr:'',stdout:value,stdoutBytes,stdoutSha256:hash(stdoutBytes)},input);
}
test('metadata payload suffix and prefix whitespace remains identity in rehashed records',()=>{
 const lines=metadata.split('\n');
 for(let i=0;i<lines.length;i++){
  if(!/^ (?:name|types|imp) /.test(lines[i]))continue;
  for(const suffix of [' ','\t','  ',' \t']){
   const mutation=[...lines];mutation[i]+=suffix;
   assert.throws(()=>validateMetadata(checkedText(mutation.join('\n')),finalSnapshot),'suffix line '+i);
  }
  const mutation=[...lines];mutation[i]=mutation[i].replace(/(0x[0-9a-f]+) /,'$1  ');
  assert.throws(()=>validateMetadata(checkedText(mutation.join('\n')),finalSnapshot),'extra payload separator '+i);
 }
 for(const key of ['_OBJC_CLASS_$_KineSyncUICadenceCollector','Meta Class']){
  const mutation=metadata.replace(key+'\n',key+' \n');
  assert.throws(()=>validateMetadata(checkedText(mutation),finalSnapshot),key);
 }
 assert.doesNotThrow(()=>validateMetadata(checkedText(metadata.replace(/^ /gm,'\t  ')),finalSnapshot));
});
const exactMap='# Path: /p/App\n# Arch: arm64\n# Object files:\n[ 1] /p/lib.a(RCTLoomDisplayLink.o)\n[ 2] /p/lib.a(RCTScheduler.o)\n# Sections:\n# Address\tSize    \tSegment\tSection\n0x10\t0x20\t__TEXT\t__text\n# Symbols:\n# Address\tSize    \tFile  Name\n0x10 0x10 [ 1] +[RCTLoomDisplayLink load]\n0x20 0x10 [ 2] +[RCTScheduler load]\n\n# Dead Stripped Symbols:\n#        \tSize    \tFile  Name\n';
const terminal='\n# Dead Stripped Symbols:\n#        \tSize    \tFile  Name\n';
const required='+[RCTLoomDisplayLink load]',requiredLine='0x10 0x10 [ 1] '+required+'\n';
const descriptor='___block_descriptor_40_ea8_32c80_ZTSKZZ54-[RCTAnimatedModuleProvider getTurboModule:jsInvoker:]ENK3$_2clEbEUlvE__e5_v8\x01?0l';
const address=0x103b79e30n;
function mapBytes(live,dead='',base=exactMap){
 return Buffer.from(base.replace(terminal,()=>live+terminal+dead),'latin1');
}
function imageFixture(payload,types=[]){
 const image=Buffer.alloc(2048+payload.length+1);
 const word=(offset,value)=>image.writeUInt32LE(value,offset);
 const wide=(offset,value)=>image.writeBigUInt64LE(value,offset);
 word(0,0xfeedfacf);word(4,0x0100000c);word(12,2);word(16,3);word(20,216);
 word(32,0x19);word(36,152);wide(56,address-2048n);wide(64,BigInt(image.length));
 wide(80,BigInt(image.length));word(96,1);
 image.write('__objc_methname',104);wide(136,address);wide(144,BigInt(payload.length+1));
 word(152,2048);word(168,types.length?0:0x80000002);
 word(184,0x32);word(188,40);word(204,2);word(208,1);word(216,3);word(220,27037*65536+256);
 word(224,2);word(228,24);word(232,256);word(236,types.length);word(240,352);word(244,descriptor.length+2);
 image.write(descriptor,353,'latin1');
 types.forEach((type,index)=>{
  const offset=256+16*index;
  word(offset,1);image[offset+4]=type;image[offset+5]=1;wide(offset+8,address);
 });
 payload.copy(image,2048);return image;
}
function literalLine(size,serialized){
 return '0x103B79E30\t0x'+size.toString(16)+'\t[  1] literal string: '+serialized+'\n';
}
test('LinkMap literal bytes require exact executable mapping, serialization, extent and terminator',()=>{
 const raw=Buffer.from([129,10,13,9,34,92]),encoded='\x81\\n\\r\\t\\"\\';
 const image=imageFixture(raw),line=literalLine(7,encoded),map=mapBytes(line,'<<dead>> 0x7 [ 1] literal string: \x81\n');
 assert.equal(parseLinkMap(map,image).dead_metadata,'UNVERIFIED');
 assert.throws(()=>parseLinkMap(map));
 for(const mutation of [line.replace('E30','E31'),line.replace('0x7','0x6'),line.replace('0x7','0x8'),
  line.replace('\x81','A'),line.replace('\\n','\n# Dead Stripped Symbols:\n'),line.replace('string: ','string:'),
  line.replace('\\t','\t'),line.replace('\\r','\r'),line.replace('\n',' \n')])
  assert.throws(()=>parseLinkMap(mapBytes(mutation),image));
 for(const [offset,value] of [[0,0],[4,7],[12,1],[20,215],[36,160],[80,1],[96,2],[144,6],[152,2047],[168,0],[2049,0],[2054,1]]){
  const changed=Buffer.from(image);changed[offset]=value;
  assert.throws(()=>parseLinkMap(map,changed),String(offset));
 }
 const overlap=Buffer.alloc(image.length);
 image.copy(overlap,0,0,184);image.copy(overlap,184,104,184);image.copy(overlap,264,184,248);image.copy(overlap,2048,2048);
 overlap.writeUInt32LE(296,20);overlap.writeUInt32LE(232,36);overlap.writeUInt32LE(2,96);
 overlap.writeUInt32LE(336,312);
 assert.throws(()=>parseLinkMap(map,overlap),/Ambiguous VA/);
});
test('LinkMap accepts full serialization or exactly 4095 serialized bytes only for unique supported linker',()=>{
 const payload='a'.repeat(4094)+'\nZ',encoded='a'.repeat(4094)+'\\nZ';
 const image=imageFixture(Buffer.from(payload)),make=value=>mapBytes(literalLine(payload.length+1,value));
 for(const length of [4095,encoded.length])assert.doesNotThrow(()=>parseLinkMap(make(encoded.slice(0,length)),image));
 for(const length of [4094,4096])assert.throws(()=>parseLinkMap(make(encoded.slice(0,length)),image));
 const truncated=make(encoded.slice(0,4095));
 for(const [offset,value] of [[221,0],[216,2],[208,3],[204,1],[184,1],[image.length-1,65],[image.length-2,0]]){
  const changed=Buffer.from(image);changed[offset]=value;
  assert.throws(()=>parseLinkMap(truncated,changed));
 }
 assert.throws(()=>parseLinkMap(make('a'.repeat(4095)),image));
});
test('LinkMap exact framing and original required identities cannot be swallowed or rescued',()=>{
 const lookup=bytes=>parseLinkMap(bytes).live('RCTLoomDisplayLink.o',required);
 for(const value of [exactMap.slice(0,-1),exactMap+'\n',exactMap+'# Symbols:\n',exactMap+requiredLine,
  exactMap+'unknown\n',exactMap.replace('Size    ','Size '),exactMap.replace('arm64','arm64\r'),
  exactMap.replace('/p/','/p\x81/'),exactMap.replace('[ 1]','[ 01]'),exactMap.replace('[ 1]','[ \x811]'),
  exactMap.replace(required,required+'\x01'),exactMap.replace(requiredLine,''),exactMap.replace(requiredLine,requiredLine.replace('[ 1]','[ 2]')),
  exactMap.replace(requiredLine,'')+'<<dead>> 0x10 [ 1] '+required+'\n',
  exactMap.replace(requiredLine,'')+'<<dead>> 0x10 [ 1] literal string: '+required+'\n',
  exactMap.replace(terminal,'0x30 0x10 [ 2] '+required+'\n'+terminal),
  exactMap.replace(terminal,'0x30 0x10 [ 1] '+required+'\n'+terminal),
  exactMap.replace('[ 1] /p/lib.a(RCTLoomDisplayLink.o)\n',''),
  exactMap+'<<dead>> 0x1 [ 7] bad\n',exactMap+terminal])assert.throws(()=>lookup(Buffer.from(value,'latin1')));
 const image=imageFixture(Buffer.from(required));
 const map=parseLinkMap(mapBytes(literalLine(required.length+1,required),'',exactMap.replace(requiredLine,'')),image);
 assert.throws(()=>map.live('RCTLoomDisplayLink.o',required));
 assert.throws(()=>map.live('RCTLoomDisplayLink.o'));
});
test('LinkMap accepts a single empty separator only before the exact dead header',()=>{
 for(const replacement of [terminal.slice(1),'\n'+terminal,terminal.replace('File','file'),'\n# Symbols:\n'+terminal])
  assert.throws(()=>parseLinkMap(exactMap.replace(terminal,replacement)));
 assert.throws(()=>parseLinkMap(exactMap.replace(requiredLine,requiredLine+'\n')));
 assert.throws(()=>parseLinkMap(exactMap+'<<dead>> 0x8 [ 2] row\n\n<<dead>> 0x8 [ 2] other\n'));
});
test('LinkMap raw block descriptor with spaces requires one matching defined N_SECT, never proof identity',()=>{
 const line='0x104060340 0x30 [ 1] '+descriptor+'\n';
 const live=line.replace('104060340','103B79E30'),dead=line.replace('0x104060340','<<dead>>');
 const image=types=>imageFixture(Buffer.alloc(47),types);
 const bytes=mapBytes(live,dead,exactMap.replace(requiredLine,''));
 const map=parseLinkMap(bytes,image([0x01,0xe,0xee]));
 assert.throws(()=>map.live('RCTLoomDisplayLink.o'));
 assert.throws(()=>map.live('RCTLoomDisplayLink.o',required));
 assert.throws(()=>map.live('RCTLoomDisplayLink.o',descriptor));
 assert.equal(parseLinkMap(mapBytes('',dead)).dead_metadata,'UNVERIFIED');
 for(const types of [[],[0x01],[0xee],[0x02],[0xe,0xf],[0xe,0x02]])assert.throws(()=>parseLinkMap(bytes,image(types)));
 const conflict=image([0xe,0xe]);conflict.writeBigUInt64LE(address+1n,280);
 assert.throws(()=>parseLinkMap(bytes,conflict));
 for(const changed of [line,live+live,live.replace('0x30','0x31'),live.replace('0x30','0x0'),live.replace('RCT','RXT')])
  assert.throws(()=>parseLinkMap(mapBytes(changed),image([0xe])));
 for(const [offset,value] of [[224,1],[228,16],[232,249],[236,9],[240,1],[245,255],[256,255],[261,0],[261,2],[264,0],[353+descriptor.length,1]]){
  const changed=image([0xe]);changed[offset]=value;
  assert.throws(()=>parseLinkMap(bytes,changed),String(offset));
 }
 const duplicate=image([0xe]);duplicate.copy(duplicate,272,256,272);
 duplicate.writeUInt32LE(272,232);duplicate.copy(duplicate,248,224,248);
 duplicate.writeUInt32LE(4,16);duplicate.writeUInt32LE(240,20);
 assert.throws(()=>parseLinkMap(bytes,duplicate),/duplicate LC_SYMTAB/);
});
test('LinkMap dead descriptor grammar rejects malformed signatures, controls and high bytes',()=>{
 const row=name=>mapBytes('','<<dead>> 0x30 [ 1] '+name+'\n');
 for(const name of [descriptor+' ',descriptor.replace('_e5_','_e6_'),descriptor.replace('40_e','40_'),descriptor.replace('v8','v '),
  descriptor.replace('\x01',''),descriptor.replace('?0','?1'),descriptor.replace('RCT','A'.repeat(584)),'___block_descriptor_40_e\x01'])
  assert.throws(()=>parseLinkMap(row(name)));
 for(let byte=0;byte<256;byte++){
  if(byte===1||byte>=32&&byte<127)continue;
  assert.throws(()=>parseLinkMap(row(descriptor.replace('\x01',String.fromCharCode(byte)))),String(byte));
 }
});
function captureFixture(change=()=>{}){
 const root='/derived/Build/',arm=root+'Intermediates.noindex/Mod/Objects-normal/arm64/';
 const files=new Map(),saved=new Map(),calls=[];
 const names=['RCTLoomDisplayLink','RCTScheduler','KineSyncUICadenceDiagnosticsModule','ExpoModulesProvider'];
 for(const name of names)files.set(arm+name+'.o',Buffer.from(name));
 for(const name of ['libReact-RCTFabric.a','libKineSyncRustLyrics.a'])files.set(root+'Products/'+name,Buffer.from(name));
 files.set(arm.replace('arm64','x86_64')+'RCTScheduler.o',Buffer.from('wrong architecture'));
 const setup={derived:'/derived',out:'/out',state:{sha:'a'.repeat(40),run_id:'42',attempt:'3'},linkPath:'/map',
  find:(base,match)=>[...files.keys()].filter(file=>file.startsWith(base+'/')&&match(file)),
  readBytes:file=>{
   if(file==='/map')return Buffer.from('malformed\n');
   return files.get(file)||saved.get(file);
  },
  save:(file,data)=>saved.set('/out/'+file,Buffer.from(data)),
  tool:(command,args,file,input,bytes)=>{
   calls.push({command,args,file,input,bytes});
   return 'output:'+file;
  }};
 change({files,arm,setup});
 assert.throws(()=>proof.captureAndParse(setup),/LinkMap framing/);
 return {saved,calls,files,arm,receipt:JSON.parse(saved.get('/out/capture-tools.json'))};
}
test('early capture retains all synthetic inputs and bound inspection calls before LinkMap failure',()=>{
 const {saved,calls,files,receipt}=captureFixture();
 assert.equal(receipt.purpose,'CAPTURE_ONLY_NOT_PROOF');
 assert.deepEqual([receipt.sha,receipt.run_id,receipt.attempt],['a'.repeat(40),'42','3']);
 assert.equal(receipt.inputs.length,6);assert.equal(calls.length,18);
 assert(saved.has('/out/capture-inputs.json'));assert.equal([...saved.keys()].at(-1),'/out/LinkMap.txt');
 for(const record of receipt.inputs){
  assert.equal(record.status,'RETAINED');assert.deepEqual(record.candidates,[record.source]);
  assert.equal(record.source_sha256,hash(files.get(record.source)));
  assert.equal(record.retained_sha256,hash(saved.get(record.retained)));
  assert.equal(record.source_sha256,record.retained_sha256);
  if(!record.tools)continue;
  const commands=Object.values(record.tools).map(entry=>calls.find(call=>call.file===entry.file));
  const owner=/RCTScheduler|RCTLoomDisplayLink/.test(record.target);
  assert.deepEqual(commands.map(call=>call.args[0]),owner?['-a',undefined,'-l','-nm','--macho','-tvV','--full-contents']:['-a',undefined]);
  assert.equal(commands[1].input,'output:'+commands[0].file);
  for(const call of commands.filter(call=>call.command!=='swift-demangle')){
   assert.equal(call.args.at(-1),record.retained);assert.equal(hash(call.bytes),record.source_sha256);
  }
 }
});
test('early capture never substitutes missing, ambiguous or changed inputs or failed tool output',()=>{
 const {receipt,calls}=captureFixture(({files,arm,setup})=>{
  files.set(arm.replace('/Mod/','/Other/')+'RCTScheduler.o',Buffer.from('duplicate'));
  const find=setup.find,read=setup.readBytes,tool=setup.tool;
  setup.find=(base,match)=>find(base,match).filter(file=>!file.endsWith('ExpoModulesProvider.o')&&!file.endsWith('libReact-RCTFabric.a'));
  setup.readBytes=file=>file==='/out/capture-KineSyncUICadenceDiagnosticsModule.o'?Buffer.from('changed'):read(file);
  setup.tool=(command,...args)=>{if(command==='nm')throw Error('tool failed');return tool(command,...args);};
 });
 const [owner,ambiguous,changed,missing,archive]=receipt.inputs;
 assert.equal(owner.tools.nm.status,'NOT_AVAILABLE');assert.equal(owner.tools.demangled.status,'NOT_AVAILABLE');
 for(const record of [ambiguous,changed,missing,archive])assert.equal(record.status,'NOT_AVAILABLE');
 assert.equal(ambiguous.candidates.length,2);assert.deepEqual(missing.candidates,[]);
 assert.notEqual(changed.source_sha256,changed.retained_sha256);
 assert(calls.every(call=>call.args.at(-1)===owner.retained));
});
test('LinkMap ID-to-path bijection rejects duplicate IDs, paths, rows, headers and unknown symbol IDs',()=>{
 for(const row of ['[ 1] /wrong/Other.o','[ 1] /p/lib.a(RCTLoomDisplayLink.o)','[ 3] /p/lib.a(RCTLoomDisplayLink.o)','[ 01] /wrong/Other.o','[ 9007199254740993] /wrong/Other.o','unparsed object row']){
  const mutation=exactMap.replace('# Sections:',row+'\n# Sections:');
  assert.throws(()=>parseLinkMap(checkedText(mutation)).live('RCTLoomDisplayLink.o','+[RCTLoomDisplayLink load]'),row);
 }
 for(const mutation of [
  exactMap.replace('[ 2] +[RCTScheduler load]','[ 3] +[RCTScheduler load]'),
  exactMap.replace('# Symbols:','# Symbols:\n# Symbols:'),
  exactMap.replace('# Object files:','# Object files:\n# Object files:'),
  exactMap.replace('# Sections:','# Sections:\n# Sections:'),
  exactMap.replace('# Dead Stripped Symbols:','# Dead Stripped Symbols:\n# Dead Stripped Symbols:'),
  exactMap.replace('# Dead Stripped Symbols:','0x10 0x10 [ 1] +[RCTLoomDisplayLink load]\n# Dead Stripped Symbols:'),
  exactMap.replace('# Symbols:','# Symbols:\ninvalid symbol row'),
 ])assert.throws(()=>parseLinkMap(checkedText(mutation)));
});
test('section and relocation identities cannot lose suffix bytes through trim',()=>{
 for(const key of ['sectname __text','segname __TEXT'])
  rejects(mutate('sections',s=>s.replace(key+'\n',key+' \n')));
 for(const suffix of [' ','\t']){
  rejects(mutate('relocations',s=>s.replaceAll('False _classSlot','False _classSlot'+suffix)));
  rejects(mutate('relocations',s=>s.replaceAll('False _objc_msgSend','False _objc_msgSend'+suffix)));
 }
});

test('LF record boundaries and exact final-symbol/callee payload boundaries are not whitespace normalization',()=>{
 for(const mutation of [
  metadata.replaceAll('\n','\r\n'),
  metadata.replace(' name 0x100005000 KineSyncUICadenceSnapshot',' name 0x100005000 \nKineSyncUICadenceSnapshot'),
  metadata.replace(' name 0x100005000 KineSyncUICadenceSnapshot',' name 0x100005000\tKineSyncUICadenceSnapshot'),
 ])assert.throws(()=>validateMetadata(checkedText(mutation),finalSnapshot));
 for(const suffix of [' ','\t','\r']){
  assert.throws(()=>validateMetadata(checkedText(metadata),finalSnapshot+suffix));
  rejects(mutate('disassembly',s=>s.replaceAll('bl _objc_msgSend','bl _objc_msgSend'+suffix)));
 }
 assert.throws(()=>validateMetadata(metadata,finalSnapshot.replace(' t ',' t  ')));
 rejects(mutate('disassembly',s=>s.replaceAll('bl _objc_msgSend','bl  _objc_msgSend')));
});

test('raw build decorations never rewrite original compilation identities',()=>{
 const log='CompileC /d/RCTLoomDisplayLink.o /s/RCTLoomDisplayLink.mm normal arm64 objective-c++\nCompileC /d/RCTScheduler.o /s/RCTScheduler.mm normal arm64 objective-c++\nSwiftCompile normal arm64 /s/KineSyncUICadenceDiagnosticsModule.swift\nSwiftCompile normal arm64 /s/ExpoModulesProvider.swift\n';
 assert.doesNotThrow(()=>validateCompilation(Buffer.from("        ➜ Explicit dependency on target 'Pods'\n\x1b[36m\x1b[1m[Codegen]\x1b[0m Analyzing package.json\n"+log)));
 for(const [from,to] of [
  ['CompileC','Com\x1b[31mpileC'],['SwiftCompile','Swift\x1b[0mCompile'],
  ['/s/','/s/\x1b[31m'],['arm64','arm\x1b[0m64'],
  ['/s/','/s/é'],['arm64','arm６4'],['CompileC','CompileC\r'],
  ['/s/','/s/\b'],['/s/','/s/\x1b[2D'],['/s/','/s/\x1b]0;title\x07'],
 ])assert.throws(()=>validateCompilation(log.replaceAll(from,to)),JSON.stringify(to));
 for(const tail of ['\r','\b','\x1b[2D','\x1b]0;title\x07','\x00'])
  assert.throws(()=>validateCompilation(log+'diagnostic'+tail));
 for(const bytes of [Buffer.from([0xff]),Buffer.from([0xc3,0x28]),Buffer.from([0xe9])])
  assert.throws(()=>validateCompilation(Buffer.concat([Buffer.from(log),bytes])));
});
