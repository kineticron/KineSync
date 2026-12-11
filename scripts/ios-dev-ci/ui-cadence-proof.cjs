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
function validateMetadata(text){
 const matches=[...text.matchAll(/^[0-9a-fA-F]{8,16}\s+0x[0-9a-fA-F]+\s+_OBJC_CLASS_\$_KineSyncUICadenceCollector\s*$/gm)];
 need(matches.length===1,'Missing/ambiguous collector class');
 const tail=text.slice(matches[0].index+matches[0][0].length);
 const stop=tail.search(/^(?:Contents of |[0-9a-fA-F]{8,16}\s+0x[0-9a-fA-F]+\s+_OBJC_CLASS_)/m);
 const block=tail.slice(0,stop<0?undefined:stop);
 need(/\bbaseProtocols\s+0x0*[1-9a-fA-F][0-9a-fA-F]*\s*$/m.test(block),'No adopted protocol');
 need(block.split('Meta Class').length===2,'Missing/ambiguous metaclass record');
 const instance=block.split('Meta Class')[0],meta=block.split('Meta Class')[1];
 const protocols=instance.slice(instance.indexOf('baseProtocols'));
 need((protocols.match(/list\[\d+\]/g)||[]).length===1,'Unsupported ambiguous protocol list');
 need(/list\[\d+\][^\n]*\(struct protocol_t \*\)[\s\S]*?\bname\s+0x[0-9a-fA-F]+\s+KineSyncUICadenceSnapshot\s*$/m.test(protocols),'Wrong adopted protocol');
 need(/\bclassMethods\s+0x0*[1-9a-fA-F][0-9a-fA-F]*[\s\S]*?\bname\s+0x[0-9a-fA-F]+(?:\s+\(0x[0-9a-fA-F]+\))?\s+uiCadenceSnapshot\s*\n\s*types\s+0x[0-9a-fA-F]+(?:\s+\(0x[0-9a-fA-F]+\))?\s+@16@0:8/m.test(protocols),'Missing protocol class method ABI');
 need(/\bMeta Class\b[\s\S]*?\bname\s+0x[0-9a-fA-F]+(?:\s+\(0x[0-9a-fA-F]+\))?\s+uiCadenceSnapshot\s*\n\s*types\s+0x[0-9a-fA-F]+(?:\s+\(0x[0-9a-fA-F]+\))?\s+@16@0:8\s*\n\s*imp\s+[^\n]*\+\[KineSyncUICadenceCollector uiCadenceSnapshot\]/m.test('Meta Class'+meta),'Missing collector class method implementation');
}
function validateOwner(text,id){
 need(id===1||id===2,'Unknown owner');
 const name=id===1?'RCTLoomDisplayLink':'RCTScheduler',label='+['+name+' load]:';
 need(text.split(label).length===2,'Missing/ambiguous owner load');
 const tail=text.slice(text.indexOf(label)+label.length),end=tail.search(/^(?![0-9a-fA-F]{8,16}\s)\S.*:\s*$/m);
 const block=tail.slice(0,end<0?undefined:end),regs=new Map();
 let collector=false,selector=false;
 const tags=new Map();
 const reg=s=>/^[wx](?:[12]?\d|30)$/.test(s)?Number(s.slice(1)):null;
 const value=s=>s==='wzr'||s==='xzr'?0:reg(s)!==null?regs.get(reg(s)):/^#?(?:0x[0-9a-f]+|\d+)$/i.test(s)?Number(s.replace(/^#/,'')):undefined;
 for(const line of block.split('\n')){
  const m=line.match(/^\s*[0-9a-fA-F]{8,16}\s+([a-z][a-z0-9.]*)\s*(.*)$/);
  if(!m)continue;
  const op=m[1],rest=m[2],args=rest.split(/;|\/\/|##/)[0].trim().split(/\s*,\s*/);
  const classReference=/Objc class ref:\s*KineSyncUICadenceCollector\b/.test(rest);
  const selectorReference=/Objc selector ref:\s*registerOwner:debug:ndebug:optimized:/.test(rest);
  collector=tags.get(0)==='collector';selector=tags.get(1)==='selector';
  if(op==='bl'||op==='blr'||op==='b'){
   if(/_objc_msgSend\$registerOwner:debug:ndebug:optimized:/.test(rest))selector=true;
   need(op==='bl'&&/_objc_msgSend(?:\$registerOwner:debug:ndebug:optimized:)?(?:\s|$)/.test(rest)&&collector&&selector,'Unproven registration control flow');
   const a=[2,3,4,5].map(n=>regs.get(n));
   need(a[0]===id&&a.slice(1).every(n=>n===0||n===1),'Unknown/wrong owner ABI constants');
   return {owner:id,debug:!!a[1],ndebug:!!a[2],optimized:!!a[3]};
  }
  need(!/^(?:b\.|cb|tb|ret|br)/.test(op),'Unsupported branch');
  const dest=reg(args[0]);if(dest===null)continue;
  let tag;
  if(classReference)tag='collector';
  else if(selectorReference)tag='selector';
  else if(op==='mov')tag=tags.get(reg(args[1]));
  else if(op==='ldr'&&new RegExp('^\\[x'+dest+'(?:\\]|,)').test(args[1]||''))tag=tags.get(dest);
  if(tag)tags.set(dest,tag);else tags.delete(dest);
  let v;
  if(op==='mov'||op==='movz')v=value(args[1]);
  else if(op==='orr'&&(args[1]==='wzr'||args[1]==='xzr'))v=value(args[2]);
  if(v===undefined)regs.delete(dest);else regs.set(dest,v);
 }
 throw Error('No proven registration call');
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
   note:'Static structural evidence only. New IPA requires real schema 2 export and both owner identities. Old IPA fallback is not new-artifact acceptance.'};
  save('result.json',JSON.stringify(report,null,2));return report;
 }catch(error){
  save('failure.json',JSON.stringify({status:'FAIL',message:String(error.message),runtime:'NOT_RUN',device_artifact_verified:false},null,2));
  throw error;
 }
}

function validateBindings(text,id){
 need(id===1||id===2,'Unknown binding owner');
 const required=['token:','begin:token:','end:token:reason:','tick:token:link:monitor:'];
 const found=new Map(required.map(s=>[s,[]]));
 let method='',regs=new Map(),tags=new Map();
 const reset=()=>{regs.clear();tags.clear();};
 const reg=s=>/^[wx](?:[12]?\d|30)$/.test(s)?Number(s.slice(1)):null;
 for(const line of text.split('\n')){
  if(/^\S.*:\s*$/.test(line)&&!/^[0-9a-fA-F]{8,16}\s/.test(line)){method=line.trim().slice(0,-1);reset();continue;}
  const m=line.match(/^\s*[0-9a-fA-F]{8,16}\s+([a-z][a-z0-9.]*)\s*(.*)$/);if(!m)continue;
  const op=m[1],rest=m[2],a=rest.split(/;|\/\/|##/)[0].trim().split(/\s*,\s*/);
  if(/^(?:b\.|cb|tb|ret|br)/.test(op)){reset();continue;}
  if(op==='bl'||op==='blr'||op==='b'){
   const selector=rest.match(/_objc_msgSend\$([A-Za-z:]+)/)?.[1]||tags.get(1);
   if(found.has(selector)){
    need((op==='bl'||op==='b')&&/_objc_msgSend(?:\$[A-Za-z:]+)?(?:\s|$)/.test(rest),'Unsupported binding callee');
    need(tags.get(0)==='collector'&&regs.get(2)===id,'Unproven '+selector+' owner/class binding');
    need(method&&method!=='+'&&method!=='-','Missing caller symbol');
    found.get(selector).push({method,address:m[0].trim().split(/\s/)[0]});
   }
   reset();continue;
  }
  const d=reg(a[0]);if(d===null)continue;
  let tag,value;
  if(/Objc class ref:\s*KineSyncUICadenceCollector\b/.test(rest))tag='collector';
  else if(/Objc selector ref:\s*([A-Za-z:]+)/.test(rest))tag=rest.match(/Objc selector ref:\s*([A-Za-z:]+)/)[1];
  else if(op==='mov')tag=tags.get(reg(a[1]));
  else if(op==='ldr'&&new RegExp('^\\[x'+d+'(?:\\]|,)').test(a[1]||''))tag=tags.get(d);
  if(op==='mov'||op==='movz'){
   if(a[1]==='wzr'||a[1]==='xzr')value=0;
   else if(reg(a[1])!==null)value=regs.get(reg(a[1]));
   else if(/^#?(?:0x[0-9a-f]+|\d+)$/i.test(a[1]||''))value=Number(a[1].replace(/^#/,''));
  }
  if(tag)tags.set(d,tag);else tags.delete(d);
  if(value===undefined)regs.delete(d);else regs.set(d,value);
 }
 for(const [selector,calls] of found)need(calls.length>0,'Missing compiled binding '+selector);
 return Object.fromEntries(found);
}
module.exports.validateBindings=validateBindings;

module.exports.artifact=artifact;
if(require.main===module){
 need(process.argv.length===3&&process.argv[2]==='artifact','Expected artifact inspection');
 artifact();
}
