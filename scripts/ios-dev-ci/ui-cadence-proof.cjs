// Static artifact inspection, never runtime registration or presented FPS proof.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const need=(ok,message)=>{if(!ok)throw Error(message);};
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
const read=f=>fs.readFileSync(f,'utf8');
const escape=s=>s.replace(/[.*+?^$()|[\]\\{}]/g,'\\$&');
function validateIdentity(v){
 need(/^[a-f0-9]{40}$/.test(v.event)&&v.event===v.checkout&&v.event===v.diagnostics,'Source SHA mismatch');
 need(v.configuration==='Debug'&&v.platform==='iphoneos'&&v.arch==='arm64','Wrong target');
 need(/^[a-f0-9]{64}$/.test(v.built)&&v.built===v.packaged,'Packaged executable mismatch');
}
function validateCompilation(log){
 for(const name of ['RCTLoomDisplayLink','RCTScheduler'])
  need(log.split('\n').some(l=>/^CompileC\s/.test(l)&&l.includes('/'+name+'.o ')&&l.includes('/'+name+'.mm ')&&/\barm64\b/.test(l)),'Missing compilation '+name);
 for(const name of ['KineSyncUICadenceDiagnosticsModule','ExpoModulesProvider'])
  need(log.split('\n').some(l=>/^SwiftCompile\s/.test(l)&&/\barm64\b/.test(l)&&l.includes('/'+name+'.swift')),'Missing compilation '+name);
}
function validateSwift(final,provider){
 const cls='KineSyncRustLyrics.KineSyncUICadenceDiagnosticsModule';
 const lines=final.split('\n').filter(l=>/\b[TDStds]\s/.test(l));
 need(lines.some(l=>l.endsWith('type metadata for '+cls)),'Missing linked Swift class');
 need(lines.some(l=>l.includes(cls+'.definition() -> ExpoModulesCore.ModuleDefinition')),'Missing linked definition');
 need(provider.split('\n').some(l=>/\bU\s/.test(l)&&l.endsWith('type metadata accessor for '+cls)),'Missing compiled provider reference');
}
function parseLinkMap(text){
 need(text.includes('# Object files:')&&text.includes('# Symbols:'),'Malformed LinkMap');
 const objects=[...text.split('# Object files:')[1].split('# Sections:')[0].matchAll(/^\[\s*(\d+)\]\s+(.+)$/gm)].map(m=>({id:Number(m[1]),member:m[2]}));
 const symbols=[...text.split('# Symbols:')[1].split('# Dead Stripped Symbols:')[0].matchAll(/^0x[0-9a-fA-F]+\s+0x[0-9a-fA-F]+\s+\[\s*(\d+)\]\s+(.+)$/gm)].map(m=>({id:Number(m[1]),name:m[2]}));
 return {live(name,symbol){
  const found=objects.filter(o=>new RegExp('(?:[/(:])'+escape(name)+'\\)?$').test(o.member));
  need(found.length===1,'Missing/ambiguous object '+name);
  need(symbols.some(s=>s.id===found[0].id&&(!symbol||s.name===symbol)),'Object not live '+name);
  return found[0];
 }};
}

function methodList(lines,key,implementation){
 const header=new RegExp('^'+key+'\\s+0x0*[1-9a-fA-F][0-9a-fA-F]*\\s+\\(struct method_list_t \\*\\)$');
 const indices=lines.flatMap((line,i)=>header.test(line)?[i]:[]);
 need(indices.length===1,'Missing/ambiguous '+key+' method list');
 const start=indices[0]+1;
 const boundary=/^(?:(?:optional)?(?:Instance|Class)Methods|instanceMethods|classMethods|baseMethods|baseProtocols|instanceProperties|properties|protocols|extendedMethodTypes|demangledName|flags|weakIvarLayout|ivars|instanceSize|instanceStart|ro_t|Meta Class|list\[\d+\])\b/;
 const body=[];
 for(const line of lines.slice(start)){if(boundary.test(line))break;body.push(line);}
 const counts=body.filter(l=>/^count\b/.test(l));
 need(counts.length===1&&/^count [1-9][0-9]*$/.test(counts[0]),'Missing/invalid method count');
 const count=Number(counts[0].slice(6));need(count<=64,'Unsupported method count');
 const entries=[];let entry;
 for(const line of body){
  if(/^(?:entsize|entsizeAndFlags) (?:0x[0-9a-fA-F]+|[0-9]+)$/.test(line)||line===counts[0])continue;
  const match=/^(name|types|imp)\s+0x[0-9a-fA-F]+(?:\s+\(0x[0-9a-fA-F]+\))?\s+(.+)$/.exec(line);
  need(match,'Unsupported method-list record '+line);
  const [,field,value]=match;
  if(field==='name'){need(body.indexOf(counts[0])<body.indexOf(line),'Method entry before count');entry={name:value};entries.push(entry);}
  else{
   need(entry&&!(field in entry),'Orphan/duplicate method field');
   if(field==='imp')need('types' in entry,'Implementation before ABI');
   entry[field]=value;
  }
 }
 need(entries.length===count&&entries.every(e=>typeof e.types==='string'&&(implementation?typeof e.imp==='string':!('imp' in e))),'Method count/entry mismatch');
 return entries;
}
function validateMetadata(text){
 const matches=[...text.matchAll(/^[0-9a-fA-F]{8,16}\s+0x[0-9a-fA-F]+\s+_OBJC_CLASS_\$_KineSyncUICadenceCollector\s*$/gm)];
 need(matches.length===1,'Missing/ambiguous collector class');
 const tail=text.slice(matches[0].index+matches[0][0].length);
 const stop=tail.search(/^(?:Contents of |[0-9a-fA-F]{8,16}\s+0x[0-9a-fA-F]+\s+_OBJC_CLASS_)/m);
 const block=tail.slice(0,stop<0?undefined:stop);
 const parts=block.split(/\bMeta Class\b/);need(parts.length===2,'Missing/ambiguous metaclass');
 const lines=parts[0].split('\n').map(l=>l.trim()).filter(Boolean);
 const adoption=lines.flatMap((line,i)=>/^baseProtocols 0x0*[1-9a-fA-F][0-9a-fA-F]*$/.test(line)?[i]:[]);
 need(adoption.length===1,'Missing/ambiguous protocol adoption');
 const protocol=lines.slice(adoption[0]+1);
 need(protocol[0]==='count 1'&&/^list\[0\] 0x0*[1-9a-fA-F][0-9a-fA-F]* \(struct protocol_t \*\)$/.test(protocol[1]||''),'Unsupported protocol list/count');
 need(protocol.filter(l=>/^list\[/.test(l)).length===1,'Ambiguous adopted protocols');
 const methodStart=protocol.findIndex(l=>/^(?:instanceMethods|classMethods)\b/.test(l));
 need(methodStart>=0,'Missing protocol methods');
 const names=protocol.slice(2,methodStart).filter(l=>/^name\b/.test(l));
 need(names.length===1&&/^name 0x[0-9a-fA-F]+ KineSyncUICadenceSnapshot$/.test(names[0]),'Wrong adopted protocol');
 const required=methodList(protocol,'classMethods',false).filter(e=>e.name==='uiCadenceSnapshot');
 need(required.length===1&&required[0].types==='@16@0:8','Missing/ambiguous protocol class ABI');
 const implementation=methodList(parts[1].split('\n').map(l=>l.trim()).filter(Boolean),'baseMethods',true)
  .filter(e=>e.name==='uiCadenceSnapshot');
 need(implementation.length===1&&implementation[0].types==='@16@0:8'&&implementation[0].imp==='+[KineSyncUICadenceCollector uiCadenceSnapshot]','Missing/ambiguous typed class implementation');
}

// Deliberately NOT an ARM decoder or CFG reconstructor. Apple tools decode bytes.
// This checker accepts only the bounded straight-line subset below, with exact
// operand semantics, and fails closed for unsupported control flow/encodings.
// MOVZ semantics: Arm armasm Reference Guide 100076/0100, MOVZ.
function register(s){
 const m=/^([wx])([0-9]|[12][0-9]|30)$/.exec(s||'');
 return m?{id:Number(m[2]),width:m[1]==='w'?32:64}:null;
}
function immediate(s){
 if(!/^#?(?:0x[0-9a-f]+|[0-9]+)$/i.test(s||''))return undefined;
 return BigInt(s.replace(/^#/,''));
}
function moveValue(op,a,regs){
 const dest=register(a[0]);need(dest,'Unsupported move destination');
 const mask=(1n<<BigInt(dest.width))-1n;
 if(op==='movz'){
  need(a.length===2||a.length===3,'Unsupported MOVZ operands');
  const imm=immediate(a[1]);
  need(imm!==undefined&&imm<=65535n,'Invalid MOVZ immediate');
  const shift=a.length===2?0:/^lsl #(?:0|16|32|48)$/.test(a[2])?Number(a[2].slice(5)):-1;
  need(shift>=0&&shift<dest.width,'Invalid MOVZ shift/width');
  return (imm<<BigInt(shift))&mask;
 }
 need(op==='mov'&&a.length===2,'Unsupported MOV operands');
 const source=register(a[1]);
 if(source){
  need(source.width===dest.width,'Invalid mixed-width MOV');
  const value=regs.get(source.id);return value===undefined?undefined:value&mask;
 }
 if(a[1]===(dest.width===32?'wzr':'xzr'))return 0n;
 const imm=immediate(a[1]);need(imm!==undefined&&imm<=mask,'Unsupported MOV immediate');
 return imm;
}
function methods(text){
 const records=[];let current;
 for(const line of text.split('\n')){
  if(!line.trim()||/^Contents of /.test(line)||!current&&/^\/[^\n]+:$/.test(line))continue;
  if(/^\S.*:\s*$/.test(line)&&!/^[0-9a-fA-F]{8,16}\s/.test(line)){
   need(/^(?:[-+]\[.+\]|_[_A-Za-z0-9.$]+):$/.test(line),'Unsupported/ambiguous code label');
   const name=line.slice(0,-1);need(!records.some(r=>r.name===name),'Duplicate method');
   current={name,instructions:[]};records.push(current);continue;
  }
  const m=line.match(/^\s*([0-9a-fA-F]{8,16})\s+([a-z][a-z0-9.]*)\s*(.*)$/);
  need(m&&current,'Unsupported disassembly record');
  const address=BigInt('0x'+m[1]),previous=current.instructions.at(-1);
  need(address%4n===0n&&(!previous||address===previous.address+4n),'Noncontiguous/duplicate instruction address');
  const rest=m[3],code=rest.split(/;|\/\/|##/)[0].trim();
  current.instructions.push({address,op:m[2],rest,args:code?code.split(/\s*,\s*/):[]});
 }
 need(records.length>0,'No disassembled methods');return records;
}
function step(instruction,regs,tags){
 const {op,args:a,rest}=instruction,dest=register(a[0]);
 // No unmodeled data processing is allowed to silently preserve registers.
 need(['mov','movz','adrp','add','sub','ldr','ldur','stp','str','stur','nop','paciasp','pacibsp'].includes(op),'Unsupported straight-line instruction '+op);
 if(op==='nop'||op==='paciasp'||op==='pacibsp'){need(a.length===0,'Unexpected operands');return;}
 if(['ldr','ldur'].includes(op))need(!/!|],/.test(a.join(',')),'Unsupported load writeback');
 if(['stp','str','stur'].includes(op)){
  need(!/!|],/.test(a.join(',')),'Unsupported memory writeback');return;
 }
 need(dest||a[0]==='sp','Unsupported destination');
 if(!dest)return;
 let value,tag;
 if(op==='mov'||op==='movz'){
  value=moveValue(op,a,regs);
  if(op==='mov'&&register(a[1])?.width===64&&dest.width===64)tag=tags.get(register(a[1]).id);
 }else{
  // Addresses are not numeric owner values. Loads/arithmetics kill constants.
  if(/Objc class ref:\s*KineSyncUICadenceCollector\s*$/.test(rest))tag='collector';
  else if(/Objc selector ref:\s*([A-Za-z:]+)\s*$/.test(rest))tag=rest.match(/Objc selector ref:\s*([A-Za-z:]+)\s*$/)[1];
  else if(op==='ldr'&&a.length===2&&a[1]==='[x'+dest.id+']')tag=tags.get(dest.id);
 }
 if(dest.width!==64)tag=undefined;
 if(value===undefined)regs.delete(dest.id);else regs.set(dest.id,value);
 if(tag)tags.set(dest.id,tag);else tags.delete(dest.id);
}
function exitKind(op){
 if(['ret','retaa','retab','eret','br','braa','brab','b'].includes(op))return 'exit';
 if(/^(?:b\.|bc\.|cbz$|cbnz$|tbz$|tbnz$)/.test(op))return 'unsupported';
 return null;
}
function validateOwner(text,id){
 need(id===1||id===2,'Unknown owner');
 const name=id===1?'RCTLoomDisplayLink':'RCTScheduler',label='+['+name+' load]';
 const record=one(methods(text).filter(r=>r.name===label),'owner load');
 const regs=new Map(),tags=new Map();
 for(const instruction of record.instructions){
  const {op,rest}=instruction;
  need(!exitKind(op),'Unsupported control flow before registration');
  if(op==='bl'||op==='blr'){
   need(op==='bl'&&/_objc_msgSend(?:\$registerOwner:debug:ndebug:optimized:)?(?:\s|$)/.test(rest),'Unsupported registration call');
   const selector=rest.includes('_objc_msgSend$registerOwner:debug:ndebug:optimized:')?'registerOwner:debug:ndebug:optimized:':tags.get(1);
   need(tags.get(0)==='collector'&&selector==='registerOwner:debug:ndebug:optimized:','Unproven registration target');
   const args=[2,3,4,5].map(n=>regs.get(n));
   need(args[0]===BigInt(id)&&args.slice(1).every(n=>n===0n||n===1n),'Wrong/unknown owner ABI constants');
   return {owner:id,debug:!!args[1],ndebug:!!args[2],optimized:!!args[3]};
  }
  step(instruction,regs,tags);
 }
 throw Error('No reachable registration');
}

module.exports={validateMetadata,validateOwner,validateSwift,parseLinkMap,validateCompilation,validateIdentity};

function walk(dir,predicate){
 const found=[];
 for(const e of fs.readdirSync(dir,{withFileTypes:true})){
  const f=path.join(dir,e.name);
  if(e.isDirectory())found.push(...walk(f,predicate));
  else if(e.isFile()&&predicate(f))found.push(f);
 }
 return found;
}
function one(values,label){need(values.length===1,'Missing/ambiguous '+label);return values[0];}
function artifact(env=process.env){
 need(process.platform==='darwin','Requires Apple artifact tooling');
 const root=env.GITHUB_WORKSPACE,evidence=env.CI_EVIDENCE_DIR;
 need(root&&evidence&&path.isAbsolute(root)&&path.isAbsolute(evidence),'Missing CI roots');
 const out=path.join(evidence,'ui-cadence');
 fs.mkdirSync(out); // Existing proof directories are never replaced.
 const save=(name,data)=>fs.writeFileSync(path.join(out,name),data,{flag:'wx'});
 const run=(cmd,args,options={})=>execFileSync(cmd,args,{encoding:'utf8',maxBuffer:128*1024*1024,...options});
 const tool=(name,args,file,input)=>{
  save(file+'.command.json',JSON.stringify(['xcrun',name,...args]));
  const result=run('xcrun',[name,...args],input===undefined?{}:{input});
  save(file,result);return result;
 };
 try{
  const state=JSON.parse(read(path.join(evidence,'state.json')));
  const built=JSON.parse(read(path.join(evidence,'built-app.json')));
  need(state.ref==='loom-spike','Loom-only artifact proof');
  need(state.sha===env.GITHUB_SHA&&String(state.run_id)===env.GITHUB_RUN_ID&&String(state.attempt)===env.GITHUB_RUN_ATTEMPT,'Stale run identity');
  const derived=fs.realpathSync(state.paths.derived),app=fs.realpathSync(built.app);
  need(app.startsWith(derived+path.sep),'App outside DerivedData');
  const plist=JSON.parse(run('plutil',['-convert','json','-o','-',path.join(app,'Info.plist')]));
  need(typeof plist.CFBundleExecutable==='string'&&!/[\\/]/.test(plist.CFBundleExecutable),'Invalid executable');
  const binary=path.join(app,plist.CFBundleExecutable),ipa=state.paths.ipa;
  const arch=tool('lipo',['-archs',binary],'architecture.txt').trim();
  const uuid=tool('dwarfdump',['--uuid',binary],'uuid.txt');
  need(/^UUID: [A-Fa-f0-9-]{36} \(arm64\) .+/m.test(uuid),'Missing executable UUID');
  const entries=run('unzip',['-Z1',ipa]).trim().split('\n');
  const entry=one(entries.filter(n=>/^Payload\/[^/]+\.app\/[^/]+$/.test(n)&&n.endsWith('/'+plist.CFBundleExecutable)),'packaged executable');
  const packaged=execFileSync('unzip',['-p',ipa,entry],{maxBuffer:512*1024*1024});
  const identity={event:env.GITHUB_SHA,checkout:run('git',['rev-parse','HEAD'],{cwd:root}).trim(),
   diagnostics:env.EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA,configuration:built.configuration,platform:built.platform,
   arch,built:hash(fs.readFileSync(binary)),packaged:hash(packaged)};
  save('identity.json',JSON.stringify(identity,null,2));validateIdentity(identity);
  validateCompilation(read(path.join(evidence,'native-build.log')));
  const link=read(path.join(evidence,'app-rust-LinkMap.txt'));save('LinkMap.txt',link);
  const map=parseLinkMap(link),names=['RCTLoomDisplayLink','RCTScheduler','KineSyncUICadenceDiagnosticsModule','ExpoModulesProvider'],objects={};
  for(const name of names){
   const member=map.live(name+'.o',names.indexOf(name)<2?'+['+name+' load]':undefined);
   const object=one(walk(path.join(derived,'Build/Intermediates.noindex'),f=>path.basename(f)===name+'.o'&&f.includes('/Objects-normal/arm64/')),name+' object');
   const bytes=fs.readFileSync(object);
   if(member.member.endsWith('('+name+'.o)')){
    const archive=member.member.slice(0,-('('+name+'.o)').length);
    const members=run('ar',['-t',archive]).trim().split('\n');
    need(members.filter(m=>m===name+'.o').length===1,'Ambiguous archive member');
    need(hash(execFileSync('ar',['-p',archive,name+'.o'],{maxBuffer:128*1024*1024}))===hash(bytes),'Archive/object mismatch');
   }else need(fs.realpathSync(member.member)===fs.realpathSync(object),'Linked object path mismatch');
   save(name+'.o',bytes);
   const nm=tool('nm',['-a',object],name+'.nm.txt');
   const demangled=tool('swift-demangle',[],name+'.demangled.txt',nm);
   objects[name]={object,member,sha256:hash(bytes),demangled};
  }
  const provider=one(walk(path.join(root,'ExpoLyrics/ios/Pods/Target Support Files'),f=>path.basename(f)==='ExpoModulesProvider.swift'&&/\bKineSyncUICadenceDiagnosticsModule\.self\b/.test(read(f))),'generated provider');
  save('ExpoModulesProvider.swift',read(provider));
  const final=tool('nm',['-a',binary],'final.nm.txt');
  validateSwift(tool('swift-demangle',[],'final.demangled.txt',final),objects.ExpoModulesProvider.demangled);
  validateMetadata(tool('otool',['-ov',binary],'final.objc-metadata.txt'));
  const owners=[];
  for(const [index,name] of names.slice(0,2).entries()){
   const dis=tool('otool',['-tvV',objects[name].object],name+'.disassembly.txt');
   const bindings=validateBindings(dis,index+1);
   for(const calls of Object.values(bindings))for(const call of calls){
    map.live(name+'.o',call.method);
    need(final.split('\n').some(l=>l.endsWith(' '+call.method)), 'Bound caller missing in final image');
   }
   owners.push({...validateOwner(dis,index+1),bindings});
   need(final.includes('+['+name+' load]'),'Missing final owner load');
  }
  const vendor=path.join(root,'vendor/react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720.tgz');
  const source=[];
  for(const name of names.slice(0,2)){
   const relative='src/React/Fabric/'+name+'.mm';
   const bytes=execFileSync('tar',['xOf',vendor,'package/'+relative],{maxBuffer:16*1024*1024});
   const installed=path.join(root,'ExpoLyrics/node_modules/.loom/react-native',relative);
   need(hash(bytes)===hash(fs.readFileSync(installed)),'Shipped/installed source mismatch');
   save(name+'.mm',bytes);source.push({path:installed,sha256:hash(bytes)});
  }
  const swift=path.join(root,'ExpoLyrics/modules/kinesync-rust-lyrics/ios/KineSyncUICadenceDiagnosticsModule.swift');
  save('KineSyncUICadenceDiagnosticsModule.swift',read(swift));
  const js=read(path.join(evidence,'rust-js-path.jsbundle'));
  const {sourceMapSources}=require('./link-proof.cjs');
  need(js.includes('KineSyncUICadenceDiagnostics')&&js.includes('uiCadenceSnapshot')&&js.includes(identity.event)&&
   sourceMapSources(JSON.parse(read(path.join(evidence,'rust-js-path.map')))).some(s=>s.endsWith('/lib/device-diagnostics.ts')),'Missing offline export path');
  for(const o of Object.values(objects))delete o.demangled;
  const report={status:'STATIC_ARTIFACT_PROOF_PASS',identity,run_id:state.run_id,attempt:state.attempt,
   ipa_sha256:hash(fs.readFileSync(ipa)),vendor_sha256:hash(fs.readFileSync(vendor)),source,objects,owners,
   provider_sha256:hash(fs.readFileSync(provider)),swift_sha256:hash(fs.readFileSync(swift)),
   runtime_module_lookup:'NOT_RUN',runtime_protocol_cast:'NOT_RUN',runtime_export:'NOT_RUN',
   packaged_runtime_js_proven:false,device_artifact_verified:false,
   control_flow_scope:'Validated contiguous method-entry straight-line prefixes only; no CFG reconstruction or runtime reachability claim',
   note:'Bounded static structural evidence only. Unsupported encodings and control flow fail closed. New IPA requires real schema 2 export and both owner identities. Old IPA fallback is not new-artifact acceptance.'};
  save('result.json',JSON.stringify(report,null,2));return report;
 }catch(error){
  save('failure.json',JSON.stringify({status:'FAIL',message:String(error.message),runtime:'NOT_RUN',device_artifact_verified:false},null,2));
  throw error;
 }
}


function validateBindings(text,id){
 need(id===1||id===2,'Unknown binding owner');
 const found=new Map(['token:','begin:token:','end:token:reason:','tick:token:link:monitor:'].map(s=>[s,[]]));
 for(const record of methods(text)){
  const regs=new Map(),tags=new Map();
  for(const instruction of record.instructions){
   const {op,rest}=instruction;
   // Only method entry straight-line prefixes are accepted. No branch targets
   // are guessed, and no unreachable suffix can become a new entry point.
   if(exitKind(op))break;
   need(op!=='blr','Unsupported indirect control flow');
   if(op==='bl'){
    const selector=rest.match(/_objc_msgSend\$([A-Za-z:]+)/)?.[1]||tags.get(1);
    if(found.has(selector)){
     need(op==='bl'&&/_objc_msgSend(?:\$[A-Za-z:]+)?(?:\s|$)/.test(rest),'Unsupported binding callee');
     need(tags.get(0)==='collector'&&regs.get(2)===BigInt(id),'Wrong/unknown binding class or owner');
     found.get(selector).push({method:record.name,address:instruction.address.toString(16)});
    }
    // ABI caller-saved state, conservatively forget ALL state across calls.
    regs.clear();tags.clear();continue;
   }
   step(instruction,regs,tags);
  }
 }
 for(const [selector,calls] of found)need(calls.length>0,'Missing reachable straight-line binding '+selector+' (unsupported control flow is not proof)');
 return Object.fromEntries(found);
}
module.exports.validateBindings=validateBindings;


module.exports.artifact=artifact;
if(require.main===module){
 need(process.argv.length===3&&process.argv[2]==='artifact','Expected artifact inspection');
 artifact();
}
