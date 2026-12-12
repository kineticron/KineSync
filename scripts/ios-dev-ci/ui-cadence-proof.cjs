// Static artifact inspection, never runtime registration or presented FPS proof.
const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
const {execFileSync,spawnSync}=require('node:child_process');
const need=(ok,message)=>{if(!ok)throw Error(message);};
const hash=b=>crypto.createHash('sha256').update(b).digest('hex');
// Preserve raw byte identity. UTF-8 decoding never substitutes or strips a BOM.
function strictUtf8(bytes){
 need(Buffer.isBuffer(bytes),'Raw UTF-8 bytes required');
 const text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);
 need(!text.includes('\0')&&!text.includes('\uFFFD'),'NUL/replacement character in text evidence');
 return text;
}
function asciiIdentity(text){
 need(typeof text==='string'&&/^[\x09\x0a\x20-\x7e]*$/.test(text),'Unsupported non-ASCII/control identity text');
 return text;
}
const indentation=text=>text.replace(/^[ \t]+/,'');
function oneLine(text){need(typeof text==='string'&&!text.includes('\0')&&strictUtf8(Buffer.from(text,'utf8'))===text&&/^[^\r\n]+\r?\n?$/.test(text),'Ambiguous line output');return text.replace(/\r?\n$/,'');}
const read=f=>strictUtf8(fs.readFileSync(f));
const escape=s=>s.replace(/[.*+?^$()|[\]\\{}]/g,'\\$&');
function validateLoomRef(ref){
 need(typeof ref==='string','Loom-only artifact proof');
 const branch=ref.startsWith('refs/heads/')?ref.slice('refs/heads/'.length):ref;
 need(branch==='loom-spike','Loom-only artifact proof');
 return branch;
}
function validateIdentity(v){
 need(/^[a-f0-9]{40}$/.test(v.event)&&v.event===v.checkout&&v.event===v.diagnostics,'Source SHA mismatch');
 need(v.configuration==='Debug'&&v.platform==='iphoneos'&&v.arch==='arm64','Wrong target');
 need(/^[a-f0-9]{64}$/.test(v.built)&&v.built===v.packaged,'Packaged executable mismatch');
}
function validateCompilation(log){
 // Decode the original bytes strictly. Decorations never become identity bytes.
 if(Buffer.isBuffer(log))log=strictUtf8(log);
 need(typeof log==='string'&&strictUtf8(Buffer.from(log,'utf8'))===log,'Invalid compilation UTF-8');
 const lines=log.split('\n');
 for(const line of lines){
  // A task record or named input is validated intact, before any decoration handling.
  const identity=/^(?:CompileC|SwiftCompile)/.test(line)||/RCTLoomDisplayLink|RCTScheduler|KineSyncUICadenceDiagnosticsModule|ExpoModulesProvider/.test(line);
  if(identity){asciiIdentity(line);continue;}
  // Only SGR color decorations are allowed outside identity-bearing records.
  // This copy is used solely to reject other controls, never to discover records.
  const decoration=line.replace(/\x1b\[[0-9;]*m/g,'');
  need(!/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(decoration),'Unsupported raw-log control');
 }

 for(const name of ['RCTLoomDisplayLink','RCTScheduler'])
  need(log.split('\n').some(l=>/^CompileC[ \t]/.test(l)&&l.includes('/'+name+'.o ')&&l.includes('/'+name+'.mm ')&&/\barm64\b/.test(l)),'Missing compilation '+name);
 for(const name of ['KineSyncUICadenceDiagnosticsModule','ExpoModulesProvider'])
  need(log.split('\n').some(l=>/^SwiftCompile[ \t]/.test(l)&&/\barm64\b/.test(l)&&l.includes('/'+name+'.swift')),'Missing compilation '+name);
}
function validateSwift(final,provider){
 asciiIdentity(final);asciiIdentity(provider);
 const cls='KineSyncRustLyrics.KineSyncUICadenceDiagnosticsModule';
 const lines=final.split('\n').filter(l=>/\b[TDStds][ \t]/.test(l));
 need(lines.some(l=>l.endsWith('type metadata for '+cls)),'Missing linked Swift class');
 need(lines.some(l=>l.endsWith(cls+'.definition() -> ExpoModulesCore.ModuleDefinition')),'Missing linked definition');
 need(provider.split('\n').some(l=>/\bU[ \t]/.test(l)&&l.endsWith('type metadata accessor for '+cls)),'Missing compiled provider reference');
}
const descriptorPrefix=Buffer.from('___block_descriptor_');
function descriptorName(field){
 need(field.length<=583,'Oversized block descriptor');
 const name=field.toString('latin1');
 const match=/^___block_descriptor_([1-9]\d{1,2})(?:_ea?8_(?:32|40)[rbswc][ A-Za-z0-9$:\[\]_-]*)?_e([1-9]\d{0,2})_([\x01 "#()*,0-9:<=>?A-Za-z\[\]^_{}]+)$/.exec(name);
 need(match&&Number(match[1])>=32&&Number(match[1])<=260,'Unsupported block descriptor');
 const length=Number(match[2]),signature=match[3].slice(0,length);
 need(/^l(?:u(?:32|40|48)l8)?$/.test(match[3].slice(length))&&
  /^(?:[vBdq#]|\x01(?:"[A-Za-z<>]+"|\?<v\x01\?>)?|\{[A-Za-z0-9_:<>=^\x01{}]+\})[1-9]\d{0,2}\x01\?0(?:.*\d)?$/.test(signature),
  'Malformed block descriptor signature');
 return name;
}
function descriptorIndex(bytes,table,ordinals){
 need(table,'Missing LC_SYMTAB');
 const {symbols,count,strings,size}=table,end=strings+size,index=new Map();
 for(let pos=symbols;pos<symbols+count*16;pos+=16){
  const type=bytes[pos+4];
  if((type&0xe0)!==0||(type&0x0e)===0)continue;
  const start=strings+bytes.readUInt32LE(pos);
  need(start<end,'Invalid symbol string offset');
  if(start+descriptorPrefix.length>end||!bytes.subarray(start,start+descriptorPrefix.length).equals(descriptorPrefix))continue;
  const stop=bytes.indexOf(0,start);
  need(stop>=start&&stop<end,'Unterminated symbol string');
  const name=bytes.toString('latin1',start,stop);
  const definition={type:type&0x0e,section:ordinals[bytes[pos+5]-1],address:bytes.readBigUInt64LE(pos+8)};
  index.set(name,index.has(name)?null:definition);
 }
 return index;
}
function linkMapImage(bytes){
 need(Buffer.isBuffer(bytes)&&bytes.length>=32&&bytes.readUInt32LE(0)===0xfeedfacf&&
  bytes.readUInt32LE(4)===0x0100000c&&bytes.readUInt32LE(12)===2,'Expected thin arm64 Mach-O executable');
 const count=bytes.readUInt32LE(16),end=32+bytes.readUInt32LE(20),sections=[],segments=[];
 need(end<=bytes.length,'Truncated load commands');
 let offset=32,buildVersion=false,table,indexByName;
 const ordinals=[];
 const linkers=[];
 for(let index=0;index<count;index++){
  need(offset+8<=end,'Missing load command');
  const command=bytes.readUInt32LE(offset),length=bytes.readUInt32LE(offset+4);
  need(length>=8&&length%8===0&&offset+length<=end,'Invalid load command size');
  if(command===2){
   need(!table&&length===24,'Invalid or duplicate LC_SYMTAB');
   const symbols=bytes.readUInt32LE(offset+8),entries=bytes.readUInt32LE(offset+12);
   const strings=bytes.readUInt32LE(offset+16),size=bytes.readUInt32LE(offset+20);
   need(symbols>=end&&symbols+entries*16<=strings&&strings+size<=bytes.length,'Invalid symbol table bounds');
   table={symbols,count:entries,strings,size};
  }
  if(command===0x32){
   need(!buildVersion&&length>=24&&length===24+8*bytes.readUInt32LE(offset+20),'Invalid LC_BUILD_VERSION');
   buildVersion=true;
   for(let pos=offset+24;pos<offset+length;pos+=8)
    if(bytes.readUInt32LE(pos)===3)linkers.push(bytes.readUInt32LE(pos+4));
  }
  if(command===0x19){
   need(length>=72&&length===72+80*bytes.readUInt32LE(offset+64),'Invalid segment command');
   const start=bytes.readBigUInt64LE(offset+24),limit=start+bytes.readBigUInt64LE(offset+32);
   const file=bytes.readBigUInt64LE(offset+40),size=bytes.readBigUInt64LE(offset+48);
   need(limit<=1n<<64n&&size<=limit-start&&file+size<=bytes.length,'Invalid segment bounds');
   if(limit>start)segments.push({start,limit});
   for(let pos=offset+72;pos<offset+length;pos+=80){
    const address=bytes.readBigUInt64LE(pos+32),stop=address+bytes.readBigUInt64LE(pos+40);
    need(address>=start&&stop<=limit,'Section outside segment');
    const literal=(bytes.readUInt32LE(pos+64)&255)===2,base=BigInt(bytes.readUInt32LE(pos+48));
    if(literal)need(base===file+address-start&&base>=end&&stop-start<=size,'Invalid literal file mapping');
    const section={start:address,limit:stop,literal,base};
    ordinals.push(section);
    if(stop>address)sections.push(section);
   }
  }
  offset+=length;
 }
 need(offset===end,'Unconsumed load commands');
 for(const ranges of [segments,sections]){
  ranges.sort((left,right)=>left.start<right.start?-1:left.start>right.start?1:0);
  need(ranges.every((range,index)=>!index||ranges[index-1].limit<=range.start),'Ambiguous VA mapping');
 }
 const literals=sections.filter(section=>section.literal);
 function literal(address,size,payload){
  need(linkers.length===1&&linkers[0]===27037*65536+256,'Expected unique linker 27037.1.0');
  const section=literals.find(range=>address>=range.start&&address<range.limit);
  need(section&&size>0n&&address+size<=section.limit,'Unmapped literal extent');
  const begin=Number(section.base+address-section.start),last=begin+Number(size)-1;
  need(bytes[last]===0,'Missing literal terminator');
  let written=0;
  const emit=value=>{
   if(written<4095||payload.length!==4095)need(payload[written]===value,'Literal byte mismatch');
   written++;
  };
  for(let pos=begin;pos<last;pos++){
   const value=bytes[pos];
   need(value!==0,'Embedded literal terminator');
   if(value===10||value===13||value===9||value===34){
    emit(92);emit(value===10?110:value===13?114:value===9?116:34);
   }else emit(value);
  }
  need(payload.length===written||payload.length===4095&&written>4095,'Invalid literal length');
 }
 function descriptor(address,size,name){
  indexByName??=descriptorIndex(bytes,table,ordinals);
  const definition=indexByName.get(name);
  need(definition&&definition.type===0x0e&&definition.address===address,'Missing or conflicting block descriptor definition');
  const section=definition.section;
  need(section&&!section.literal&&size>0n&&address>=section.start&&address+size<=section.limit,'Invalid descriptor section extent');
 }
 return {literal,descriptor};
}
function parseLinkMap(input,executable){
 const bytes=typeof input==='string'?Buffer.from(asciiIdentity(input)):input;
 need(Buffer.isBuffer(bytes),'Expected LinkMap bytes');
 const verify=executable===undefined?null:linkMapImage(executable);
 const descriptors=new Set();
 let cursor=0;
 const next=()=>{
  const end=bytes.indexOf(10,cursor);
  need(end>=0,'Expected LF-terminated LinkMap record');
  const row=bytes.subarray(cursor,end);cursor=end+1;return row;
 };
 const ascii=row=>asciiIdentity(row.toString('latin1'));
 const expect=pattern=>need(pattern.test(ascii(next())),'Invalid LinkMap framing '+pattern);
 const id=value=>{const number=Number(value);need(Number.isSafeInteger(number)&&number>=0,'Unsupported object ID');return number;};
 const objects=[],ids=new Set(),paths=new Set(),symbols=[],keys=new Set();
 expect(/^# Path: \/[ -~]*[!-~]$/);
 expect(/^# Arch: arm64$/);
 expect(/^# Object files:$/);
 for(let line=ascii(next());line!=='# Sections:';line=ascii(next())){
  const match=/^\[[ \t]*(0|[1-9][0-9]*)\] ([!-~](?:[ -~]*[!-~])?)$/.exec(line);
  need(match,'Unsupported object table row');
  const number=id(match[1]),member=match[2];
  need(!ids.has(number)&&!paths.has(member),'Duplicate object ID/path');
  ids.add(number);paths.add(member);objects.push({id:number,member});
 }
 need(objects.length,'Missing objects');
 expect(/^# Address\tSize    \tSegment\tSection$/);
 for(let line=ascii(next());line!=='# Symbols:';line=ascii(next()))
  need(/^0x[\da-fA-F]{1,16}[ \t]+0x[\da-fA-F]{1,16}[ \t]+[!-~]+[ \t]+[!-~]+$/.test(line),'Unsupported section row');
 expect(/^# Address\tSize    \tFile  Name$/);
 const terminal=Buffer.from('# Dead Stripped Symbols:'),literal=Buffer.from('literal string: ');
 let dead=false;
 while(cursor<bytes.length){
  const row=next();
  if(!dead&&row.length===0){
   need(next().equals(terminal),'Expected terminal dead table after separator');
   dead=true;expect(/^#        \tSize    \tFile  Name$/);continue;
  }
  const close=row.indexOf(93);
  need(close>=0&&row[close+1]===32&&row.length>close+2,'Malformed symbol row');
  const match=/^(0x[\da-fA-F]{1,16}|<<dead>>)[ \t]+(0x[\da-fA-F]{1,16})[ \t]+\[[ \t]*(0|[1-9][0-9]*)\]$/.exec(ascii(row.subarray(0,close+1)));
  need(match&&(match[1]==='<<dead>>')===dead,'Unexpected LinkMap row or table reentry');
  const number=id(match[3]),size=BigInt(match[2]),field=row.subarray(close+2);
  need(ids.has(number),'Unknown symbol object ID');
  const data=field.subarray(0,literal.length).equals(literal);
  if(data){
   const payload=field.subarray(literal.length);
   need(!payload.includes(0)&&!payload.includes(13)&&!payload.includes(9),'Invalid literal framing');
   if(dead)continue;
   need(verify,'Missing literal executable');
   verify.literal(BigInt(match[1]),size,payload);
  }else if(field.subarray(0,descriptorPrefix.length).equals(descriptorPrefix)){
   const descriptor=descriptorName(field);
   if(dead)continue;
   need(verify&&!descriptors.has(descriptor),'Missing executable or repeated descriptor');
   verify.descriptor(BigInt(match[1]),size,descriptor);
   descriptors.add(descriptor);continue;
  }
  const name=data?null:ascii(field);
  if(!data)need(/^[!-~]/.test(name)&&!name.startsWith('literal string:'),'Malformed symbol name');
  if(dead)continue;
  const address=BigInt(match[1]),key=[address,size,number,name].join('|');
  need(!keys.has(key),'Duplicate symbol table row');keys.add(key);
  if(!data)symbols.push({address,size,id:number,name});
 }
 need(dead,'Missing dead table');
 return {dead_metadata:'UNVERIFIED',live(name,symbol){
  const found=objects.filter(object=>new RegExp('(?:[/(:])'+escape(name)+'\\)?$').test(object.member));
  need(found.length===1,'Missing/ambiguous object '+name);
  const definitions=symbols.filter(row=>symbol===undefined?row.id===found[0].id:row.name===symbol);
  need(definitions.length&&(symbol===undefined||definitions.length===1&&definitions[0].id===found[0].id),'Missing/ambiguous live identity '+name);
  return {...found[0],definitions};
 }};
}

function methodList(lines,key,implementation){
 const header=new RegExp('^'+key+'[ \\t]+0x0*[1-9a-fA-F][0-9a-fA-F]*[ \\t]+\\(struct method_list_t \\*\\)$');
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
  const match=/^(name|types|imp)[ \t]+0x[0-9a-fA-F]+(?:[ \t]+\(0x[0-9a-fA-F]+\))? (.+)$/.exec(line);
  need(match,'Unsupported method-list record '+line);
  const [,field,value]=match;
  if(field==='name'){need(body.indexOf(counts[0])<body.indexOf(line),'Method entry before count');entry={name:value};entries.push(entry);}
  else{
   need(entry&&!(field in entry),'Orphan/duplicate method field');
   if(field==='imp')need('types' in entry,'Implementation before ABI');
   entry[field]=value;
   if(field==='imp')entry.impAddress=BigInt(/^imp[ \t]+(0x[0-9a-fA-F]+)/.exec(line)[1]).toString(16);
  }
 }
 need(entries.length===count&&entries.every(e=>typeof e.types==='string'&&(implementation?typeof e.imp==='string':!('imp' in e))),'Method count/entry mismatch');
 return entries;
}
function validateMetadata(text,finalSymbols){
 asciiIdentity(text);asciiIdentity(finalSymbols);
 const matches=[...text.matchAll(/^[0-9a-fA-F]{8,16}[ \t]+0x[0-9a-fA-F]+ _OBJC_CLASS_\$_KineSyncUICadenceCollector$/gm)];
 need(matches.length===1,'Missing/ambiguous collector class');
 const tail=text.slice(matches[0].index+matches[0][0].length);
 const stop=tail.search(/^(?:Contents of |[0-9a-fA-F]{8,16}[ \t]+0x[0-9a-fA-F]+[ \t]+_OBJC_CLASS_)/m);
 const block=tail.slice(0,stop<0?undefined:stop);
 const parts=block.split(/^[ \t]+Meta Class$/m);need(parts.length===2,'Missing/ambiguous metaclass');
 const lines=parts[0].split('\n').map(l=>indentation(l)).filter(Boolean);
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
 const implementation=methodList(parts[1].split('\n').map(l=>indentation(l)).filter(Boolean),'baseMethods',true)
  .filter(e=>e.name==='uiCadenceSnapshot');
 need(implementation.length===1&&implementation[0].types==='@16@0:8'&&implementation[0].imp==='+[KineSyncUICadenceCollector uiCadenceSnapshot]','Missing/ambiguous typed class implementation');
 const imp=implementation[0];
 need(typeof finalSymbols==='string','Missing final-image symbol evidence');
 const definitions=[...finalSymbols.matchAll(/^([0-9a-fA-F]{16})[ \t]+[tT] (.+)$/gm)].filter(m=>m[2]===imp.imp);
 need(definitions.length===1&&BigInt('0x'+definitions[0][1]).toString(16)===imp.impAddress,'Final implementation address mismatch');

}

// Apple decodes Mach-O and ARM64. This module only joins decoded records and
// recognizes the explicit adjacent reference-load / MOV / direct-call sequence.
function register(s){const m=/^([wx])([0-9]|[12][0-9]|30)$/.exec(s||'');return m?{id:Number(m[2]),width:m[1]==='w'?32:64}:null;}
function immediate(s){return /^#?(?:0x[0-9a-f]+|[0-9]+)$/i.test(s||'')?BigInt(s.replace(/^#/,'')):undefined;}
function validateToolHelp(help){
 asciiIdentity(help);
 need(typeof help==='string'&&help.length>0,'Missing decoder help');
 for(const option of ['--macho','--reloc','--full-contents'])
  need(help.split(/[ \t\r\n]+/).some(token=>token===option||token===option+','),'Unsupported Apple tool option '+option);
}
function checkedOutput(record,input){
 need(record&&record.inputSha256===hash(input),'Tool/input hash mismatch');
 need(/^[a-f0-9]{64}$/.test(record.toolSha256||'')&&record.toolPath?.startsWith('/')&&typeof record.version==='string'&&record.version.length>0,'Missing tool identity');
 need(record.status===0&&record.stderr===''&&Buffer.isBuffer(record.stdoutBytes)&&typeof record.stdout==='string'&&record.stdoutSha256===hash(record.stdoutBytes),'Failed/ambiguous tool output');
 const decoded=strictUtf8(record.stdoutBytes);
 need(decoded===record.stdout,'Raw/output text mismatch');
 return asciiIdentity(decoded);
}
function sectionsFrom(text,bytes){
 const sections=[];const parts=text.split(/^[ \t]*Section$/m);
 need(/^[ \t\n]*$/.test(parts[0])||/^\/[^\n]+:\nLoad command [0-9]+\n/.test(parts[0]),'Unsupported section output header');
 const chunks=parts.slice(1).map(c=>c.split(/^Load command /m)[0]);
 need(chunks.length>0,'No decoded sections');
 for(const chunk of chunks){
  const field=(key,pattern)=>one([...chunk.matchAll(new RegExp('^[ \\t]*'+key+'[ \\t]+('+pattern+')$','gm'))].map(m=>m[1]),'section '+key);
  const name=field('sectname','__[A-Za-z0-9_]+'),segment=field('segname','__[A-Za-z0-9_]+');
  const address=BigInt(field('addr','0x[0-9a-fA-F]+')),size=BigInt(field('size','0x[0-9a-fA-F]+')),offset=BigInt(field('offset','[0-9]+'));
  const flags=BigInt(field('flags','0x[0-9a-fA-F]+'));
  // No guessing the file layout of zero-fill sections. They cannot hold proof.
  const zeroFill=[1n,12n,18n].includes(flags&255n);
  need(size<=BigInt(Number.MAX_SAFE_INTEGER)&&address+size<=1n<<64n,'Invalid section bounds');
  if(!zeroFill)need(offset+size<=BigInt(bytes.length),'Section exceeds retained object');
  const key=segment+','+name;
  need(!sections.some(s=>s.key===key),'Duplicate section identity');
  sections.push({key,name,segment,address,size,offset,zeroFill});
 }
 return sections;
}
function symbolsFrom(text,sections){
 const symbols=[];
 for(const line of text.split('\n').filter(Boolean)){
  let m=/^([0-9a-fA-F]{16}) \((__[A-Za-z0-9_]+),(__[A-Za-z0-9_]+)\) (?:non-external|external|private external)(?: \[[^\]]+\])? (.+)$/.exec(line);
  if(m){const section=one(sections.filter(s=>s.key===m[2]+','+m[3]),'symbol section');const address=BigInt('0x'+m[1]);need(address>=section.address&&address<section.address+section.size,'Symbol outside section');symbols.push({name:m[4],section,address});continue;}
  // Undefined symbols are supporting references, never addresses.
  if(/^[ \t]*\(undefined\) external .+$/.test(line))continue;
  throw Error('Unsupported nm -nm record '+line);
 }
 need(symbols.length>0,'Missing defined symbols');return symbols;
}
function relocationsFrom(text,sections){
 const result=[];let section,expected=0,count=0;
 const finish=()=>{if(section)need(count===expected,'Relocation row count mismatch');};
 for(const raw of text.split('\n')){
  const line=indentation(raw);if(line==='')continue;
  const h=/^Relocation information \((__[A-Za-z0-9_]+),(__[A-Za-z0-9_]+)\) ([0-9]+) entries$/.exec(line);
  if(h){finish();section=one(sections.filter(s=>s.key===h[1]+','+h[2]),'relocation section');expected=Number(h[3]);count=0;continue;}
  if(/^address[ \t]+pcrel[ \t]+length[ \t]+extern[ \t]+type[ \t]+scattered[ \t]+symbolnum\/value$/.test(line))continue;
  if(/^\/[^\n]+:$/.test(line)&&!section)continue;
  const m=/^([0-9a-fA-F]{8,16})[ \t]+(True|False)[ \t]+(long|\?\([ \t]*3\))[ \t]+(True|False)[ \t]+([A-Z0-9_]+)[ \t]+(True|False)[ \t]+(\S+)$/.exec(line);
  need(m&&section,'Unsupported relocation output '+line);
  const offset=BigInt('0x'+m[1]),width=m[3]==='long'?4n:8n;
  need(offset+width<=section.size,'Relocation outside section');
  need(!result.some(r=>r.section.key===section.key&&r.offset===offset),'Duplicate relocation site');
  const type={PAGE21:'ARM64_RELOC_PAGE21',PAGOF12:'ARM64_RELOC_PAGEOFF12',UNSIGND:'ARM64_RELOC_UNSIGNED',BR26:'ARM64_RELOC_BRANCH26'}[m[5]]||m[5];
  result.push({section,offset,type,target:m[7],width,pcrel:m[2]==='True',external:m[4]==='True',scattered:m[6]==='True'});count++;
 }
 finish();need(result.length>0,'Missing relocations');return result;
}
function methods(text,sections){
 const records=[];let current,section;
 for(const line of text.split('\n')){
  if(/^[ \t]*$/.test(line))continue;
  const h=/^Contents of \((__[A-Za-z0-9_]+),(__[A-Za-z0-9_]+)\) section$/.exec(line);
  if(h){section=one(sections.filter(s=>s.key===h[1]+','+h[2]),'disassembly section');current=undefined;continue;}
  if(/^\/[^\n]+:$/.test(line)&&!current)continue;
  if(/^[-+]\[.+\]:$/.test(line)||/^_[_A-Za-z0-9.$]+:$/.test(line)){
   need(section,'Code label without section');
   const name=line.slice(0,-1);need(!records.some(r=>r.name===name),'Duplicate method');
   current={name,section,instructions:[]};records.push(current);continue;
  }
  const m=/^[ \t]*([0-9a-fA-F]{8,16})[ \t]+([a-z][a-z0-9.]*)(?:[ \t](.*))?$/.exec(line);
  need(m&&current,'Unsupported disassembly record');
  const address=BigInt('0x'+m[1]),previous=current.instructions.at(-1);
  need(address%4n===0n&&address>=section.address&&address+4n<=section.address+section.size&&(!previous||address===previous.address+4n),'Instruction outside section/noncontiguous');
  // One explicit ASCII space separates an optional comment from operands.
  // Never trim operands: additional suffix bytes remain identity and fail.
  const operands=m[3]===undefined?'':m[3];
  const comment=/^(.*?) (?:;|\/\/|##)/.exec(operands);
  const code=comment?comment[1]:operands;
  current.instructions.push({address,op:m[2],code,section});
 }
 need(records.length>0,'No disassembled methods');return records;
}
function parseObject(evidence){
 need(evidence&&Buffer.isBuffer(evidence.bytes),'Exact retained object required');
 const bytes=evidence.bytes,sha256=hash(bytes);
 need(evidence.sha256===sha256,'Object hash mismatch');
 const outputs=evidence.outputs;
 need(outputs&&Object.keys(outputs).sort().join(',')==='disassembly,relocations,sections,symbols','Incomplete object tool evidence');
 const raw=Object.fromEntries(Object.entries(outputs).map(([k,v])=>[k,checkedOutput(v,bytes)]));
 const sections=sectionsFrom(raw.sections,bytes),symbols=symbolsFrom(raw.symbols,sections);
 const relocations=relocationsFrom(raw.relocations,sections),records=methods(raw.disassembly,sections);
 for(const r of records){
  const symbol=one(symbols.filter(s=>s.name===r.name&&s.section.key===r.section.key),'method symbol');
  need(r.instructions.length>0&&symbol.address===r.instructions[0].address,'Method symbol/address mismatch');
  const next=symbols.filter(s=>s.section.key===r.section.key&&s.address>symbol.address).sort((a,b)=>a.address<b.address?-1:1)[0];
  need(!next||r.instructions.at(-1).address<next.address,'Method extends across next symbol');
 }
 const relocation=(section,address,type)=>{
  const r=one(relocations.filter(r=>r.section.key===section.key&&section.address+r.offset===address),'relocation site');
  need(r.type===type&&r.external&&!r.scattered,'Wrong/unsupported relocation type or reference');
  need(r.width===(type==='ARM64_RELOC_UNSIGNED'?8n:4n)&&r.pcrel===(type==='ARM64_RELOC_PAGE21'||type==='ARM64_RELOC_BRANCH26'),'Wrong relocation width/PC-relative mode');return r;
 };
 const symbol=name=>one(symbols.filter(s=>s.name===name),'reference symbol');
 const data=(s,address,count)=>{
  need(!s.zeroFill&&address>=s.address&&address+BigInt(count)<=s.address+s.size,'Reference data outside section');
  const offset=s.offset+address-s.address;return bytes.subarray(Number(offset),Number(offset)+count);
 };
 return {sha256,records,relocation,symbol,data,sections};
}
function loadedReference(object,first,second){
 need(first.op==='adrp'&&second?.op==='ldr'&&second.address===first.address+4n,'Unsupported reference sequence');
 const a=/^(x(?:[0-9]|[12][0-9]|30)), #?(?:0x0|0)$/.exec(first.code);
 const b=/^(x(?:[0-9]|[12][0-9]|30)), \[(x(?:[0-9]|[12][0-9]|30))(?:, #(?:0x0|0))?\]$/.exec(second.code);
 need(a&&b&&a[1]===b[2],'Unsupported reference operands/addend');
 const page=object.relocation(first.section,first.address,'ARM64_RELOC_PAGE21');
 const load=object.relocation(second.section,second.address,'ARM64_RELOC_PAGEOFF12');
 need(page.target===load.target,'Mismatched page/slot relocation');
 const slot=object.symbol(page.target);
 need(['__objc_classrefs','__objc_selrefs'].includes(slot.section.name)&&slot.address%8n===0n,'Wrong reference slot section/alignment');
 need(object.data(slot.section,slot.address,8).every(b=>b===0),'Unsupported pointer addend');
 const pointer=object.relocation(slot.section,slot.address,'ARM64_RELOC_UNSIGNED');
 let value;
 if(slot.section.name==='__objc_classrefs'){
  need(pointer.target==='_OBJC_CLASS_$_KineSyncUICadenceCollector','Wrong collector pointer relocation');value={kind:'class',value:'collector'};
 }else{
  const str=object.symbol(pointer.target);
  need(str.section.name==='__objc_methname','Wrong selector string section');
  const available=Number(str.section.address+str.section.size-str.address),max=Math.min(available,128);
  const data=object.data(str.section,str.address,max),end=data.indexOf(0);
  need(end>0&&end<128,'Unsupported/unterminated selector bytes');
  const selectorBytes=data.subarray(0,end+1);
  const supported=['registerOwner:debug:ndebug:optimized:','token:','begin:token:','end:token:reason:','tick:token:link:monitor:'];
  const selector=one(supported.filter(name=>selectorBytes.equals(Buffer.from(name+'\0','ascii'))),'Exact raw selector bytes');
  value={kind:'selector',value:selector};
 }
 return {destination:register(b[1]).id,value:{...value,object:object.sha256,section:slot.section.key,slot:slot.address.toString(16),load:second.address.toString(16)}};
}
function canonicalPrefix(object,record){
 const state=new Map(),calls=[];
 const instructions=record.instructions;
 need(instructions.length<=256,'Unsupported method size');
 for(let i=0;i<Math.min(instructions.length,64);i++){
  const ins=instructions[i],{op,code}=ins;
  // These exact frame-only prologue forms cannot write an argument register.
  if((op==='stp'&&/^x29, x30, \[sp, #-(?:0x10|16)\]!$/.test(code))||
     (op==='mov'&&code==='x29, sp')||
     (op==='sub'&&/^sp, sp, #(?:0x[0-9a-f]+|[0-9]+)$/.test(code))||
     (['nop','paciasp','pacibsp'].includes(op)&&code==='')){need(state.size===0&&calls.length===0&&i<4,'Non-entry prologue');continue;}
  if(op==='ret'&&code==='')break;
  if(op==='adrp'){
   const loaded=loadedReference(object,ins,instructions[i+1]);
   state.delete(register(code.split(',')[0]).id);
   state.set(loaded.destination,loaded.value);i++;continue;
  }
  if(op==='mov'){
   const a=/^([wx](?:[0-9]|[12][0-9]|30)), (.+)$/.exec(code);
   need(a,'Unsupported MOV');const dest=register(a[1]),source=register(a[2]);let value;
   if(source){
    need(source.width===dest.width,'Unsupported mixed-width move');
    value=state.get(source.id);
    need(value&&((value.kind==='constant')||dest.width===64),'Unknown/wrong-width copy');
   }else{
    const n=immediate(a[2]);need(n!==undefined&&n<(1n<<BigInt(dest.width)),'Unsupported immediate');
    value={kind:'constant',value:n};
   }
   state.set(dest.id,value);continue;
  }
  if(op==='bl'){
   need(code==='_objc_msgSend','Unsupported exact call operand');
   const relocation=object.relocation(ins.section,ins.address,'ARM64_RELOC_BRANCH26');
   need(relocation.target==='_objc_msgSend','Wrong call relocation target');
   need(state.get(0)?.kind==='class'&&state.get(1)?.kind==='selector','Unproven call arguments');
   calls.push({selector:state.get(1).value,arguments:new Map(state),method:record.name,
    address:ins.address.toString(16),section:ins.section.key,object:object.sha256});
   // No guessed call-clobber propagation or later path after the first call.
   break;
  }
  throw Error('Unsupported canonical-prefix instruction '+op);
 }
 return calls;
}
function validateOwner(evidence,id){
 need(id===1||id===2,'Unknown owner');
 const object=parseObject(evidence),name=id===1?'RCTLoomDisplayLink':'RCTScheduler';
 const method=one(object.records.filter(r=>r.name==='+['+name+' load]'),'owner load');
 const call=one(canonicalPrefix(object,method),'registration call');
 need(call.selector==='registerOwner:debug:ndebug:optimized:','Wrong registration selector');
 const values=[2,3,4,5].map(n=>call.arguments.get(n));
 need(values.every(v=>v?.kind==='constant')&&values[0].value===BigInt(id)&&values.slice(1).every(v=>v.value===0n||v.value===1n),'Wrong/unknown owner ABI constants');
 return {owner:id,debug:!!values[1].value,ndebug:!!values[2].value,optimized:!!values[3].value};
}
function validateBindings(evidence,id){
 need(id===1||id===2,'Unknown binding owner');const object=parseObject(evidence);
 const found=Object.fromEntries(['token:','begin:token:','end:token:reason:','tick:token:link:monitor:'].map(s=>[s,[]]));
 for(const record of object.records){
  // Only exact first canonical calls count. Unsupported methods provide no proof.
  let calls;try{calls=canonicalPrefix(object,record);}catch{continue;}
  for(const call of calls)if(Object.hasOwn(found,call.selector)){
   need(call.arguments.get(2)?.kind==='constant'&&call.arguments.get(2).value===BigInt(id),'Wrong lifecycle owner');
   const {arguments:unused,...binding}=call;found[call.selector].push(binding);
  }
 }
 for(const [selector,calls] of Object.entries(found))need(calls.length>0,'Missing supported binding '+selector);
 return found;
}
module.exports={validateLoomRef,validateMetadata,validateOwner,validateBindings,validateSwift,parseLinkMap,validateCompilation,validateIdentity,parseObject,checkedOutput,validateToolHelp,strictUtf8,asciiIdentity,oneLine};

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
const objectNames=['RCTLoomDisplayLink','RCTScheduler','KineSyncUICadenceDiagnosticsModule','ExpoModulesProvider'];
const ownerCommands={
 sections:['otool',['-l']],
 symbols:['nm',['-nm']],
 relocations:['llvm-objdump',['--macho','--reloc']],
 disassembly:['otool',['-tvV']]
};
function captureAndParse({derived,out,state,save,tool,linkPath,packaged,find=walk,readBytes=fs.readFileSync}){
 const build=path.join(derived,'Build'),intermediates=path.join(build,'Intermediates.noindex');
 const receipt={purpose:'CAPTURE_ONLY_NOT_PROOF',sha:state.sha,run_id:state.run_id,attempt:state.attempt,inputs:[]};
 const targets=[...objectNames.map(name=>name+'.o'),'libReact-RCTFabric.a','libKineSyncRustLyrics.a'];
 for(const target of targets){
  const object=target.endsWith('.o'),record={target,status:'NOT_AVAILABLE',candidates:[]};
  receipt.inputs.push(record);
  try{
   record.candidates=find(object?intermediates:build,file=>path.basename(file)===target&&(!object||file.includes('/Objects-normal/arm64/')));
   if(record.candidates.length!==1)continue;
   record.source=record.candidates[0];
   const bytes=readBytes(record.source),file='capture-'+target;
   record.source_sha256=hash(bytes);
   save(file,bytes);
   record.retained=path.join(out,file);
   record.retained_sha256=hash(readBytes(record.retained));
   need(record.retained_sha256===record.source_sha256&&hash(readBytes(record.source))===record.source_sha256,'Capture bytes changed');
   record.status='RETAINED';
  }catch(error){record.error=String(error.message);}
 }
 save('capture-inputs.json',JSON.stringify(receipt,null,2));
 for(const record of receipt.inputs){
  if(record.status!=='RETAINED'||!record.target.endsWith('.o'))continue;
  const name=record.target.slice(0,-2),prefix='capture-'+name+'.',binary=record.retained;
  const inspect=(kind,command,args,input)=>{
   const file=prefix+kind+'.txt';
   try{
    const bytes=readBytes(binary);
    need(hash(bytes)===record.source_sha256,'Changed captured object');
    const result=tool(command,args,file,input,input===undefined?bytes:undefined);
    need(hash(readBytes(binary))===record.source_sha256,'Changed captured object');
    record.tools[kind]={status:'RETAINED',file};return result;
   }catch(error){record.tools[kind]={status:'NOT_AVAILABLE',error:String(error.message)};}
  };
  record.tools={};
  const nm=inspect('nm','nm',['-a',binary]);
  if(nm!==undefined)inspect('demangled','swift-demangle',[],nm);
  else record.tools.demangled={status:'NOT_AVAILABLE',error:'Missing nm output'};
  if(objectNames.slice(0,2).includes(name)){
   for(const [kind,[command,args]] of Object.entries(ownerCommands))inspect(kind,command,[...args,binary]);
   inspect('section-bytes','llvm-objdump',['--full-contents',binary]);
  }
 }
 save('capture-tools.json',JSON.stringify(receipt,null,2));
 const link=readBytes(linkPath);save('LinkMap.txt',link);
 return parseLinkMap(link,packaged);
}
module.exports.captureAndParse=captureAndParse;
function toolLimit(name,file){
 const large=name==='nm'&&file==='final.nm.txt'||name==='swift-demangle'&&file==='final.demangled.txt';
 return (large?512:128)*1024*1024;
}
function recordToolResult({result,identity,args,file,save,maxBuffer,inputSha256}){
 const {toolPath,toolSha256,version}=identity;
 const {status,signal,error,stdout,stderr}=result;
 const stdoutBytes=stdout??Buffer.alloc(0),stderrBytes=stderr??Buffer.alloc(0);
 save(file,stdoutBytes);save(file+'.stderr.txt',stderrBytes);
 const metadata={toolPath,toolSha256,version,argv:[toolPath,...args],inputSha256,maxBuffer,
  status:status??null,signal:signal??null,errorCode:error?.code??null,errorMessage:error?.message??null,
  stdoutLength:stdoutBytes.length,stderrLength:stderrBytes.length,stdoutSha256:hash(stdoutBytes),stderrSha256:hash(stderrBytes)};
 save(file+'.record.json',JSON.stringify(metadata,null,2));
 need(hash(fs.readFileSync(toolPath))===toolSha256,'Tool bytes changed');
 need(error==null&&signal===null&&status===0&&Buffer.isBuffer(stdout)&&Buffer.isBuffer(stderr)&&
  stdout.length<=maxBuffer&&stderr.length===0,'Apple inspection failed '+file);
 return {...metadata,stdoutBytes,stdout:strictUtf8(stdoutBytes),stderr:strictUtf8(stderrBytes)};
}
module.exports.toolLimit=toolLimit;
module.exports.recordToolResult=recordToolResult;
function artifact(env=process.env){
 need(process.platform==='darwin','Requires Apple artifact tooling');
 need(env.UI_CADENCE_STATIC_PROOF_FORMAT==='apple-slot-relocations-v1','Unexpected static proof workflow format');
 const root=env.GITHUB_WORKSPACE,evidence=env.CI_EVIDENCE_DIR;
 need(root&&evidence&&path.isAbsolute(root)&&path.isAbsolute(evidence),'Missing CI roots');
 const out=path.join(evidence,'ui-cadence');
 fs.mkdirSync(out); // Existing proof directories are never replaced.
 const save=(name,data)=>fs.writeFileSync(path.join(out,name),data,{flag:'wx'});
 const run=(cmd,args,options={})=>strictUtf8(execFileSync(cmd,args,{encoding:null,maxBuffer:128*1024*1024,...options}));
 const toolRecords={},toolIdentities={};
 let xcodeVersion='',decoderVersion='';
 const tool=(name,args,file,input,inputBytes)=>{
  const resolved=fs.realpathSync(oneLine(run('xcrun',['--find',name])));
  const toolSha256=hash(fs.readFileSync(resolved));
  const identity={toolPath:resolved,toolSha256,version:xcodeVersion+(name==='llvm-objdump'?decoderVersion:'')};
  if(toolIdentities[name])need(toolIdentities[name].toolSha256===toolSha256&&toolIdentities[name].toolPath===resolved,'Tool changed during inspection');
  toolIdentities[name]=identity;
  const command=[resolved,...args];save(file+'.command.json',JSON.stringify(command));
  const maxBuffer=toolLimit(name,file);
  const result=spawnSync(resolved,args,{encoding:null,maxBuffer,...(input===undefined?{}:{input}),stdio:['pipe','pipe','pipe']});
  const inputSha256=inputBytes===undefined?(input===undefined?null:hash(input)):hash(inputBytes);
  const record=recordToolResult({result,identity,args,file,save,maxBuffer,inputSha256});
  toolRecords[file]=record;
  return record.stdout;
 };
 try{
  const setup=(name,args,file)=>{
   const resolved=fs.realpathSync(oneLine(run('xcrun',['--find',name]))),toolSha256=hash(fs.readFileSync(resolved));
   const maxBuffer=toolLimit(name,file);
   const result=spawnSync(resolved,args,{encoding:null,maxBuffer});
   const identity={toolPath:resolved,toolSha256,version:'Raw version/help probes retained'};
   const record=recordToolResult({result,identity,args,file,save,maxBuffer,inputSha256:null});
   if(toolIdentities[name])need(toolIdentities[name].toolSha256===toolSha256&&toolIdentities[name].toolPath===resolved,'Setup tool identity mismatch');
   toolIdentities[name]=identity;
   return record.stdout;
  };
  xcodeVersion=setup('xcodebuild',['-version'],'xcode-version.txt');
  decoderVersion=setup('llvm-objdump',['--version'],'llvm-objdump-version.txt');
  const help=setup('llvm-objdump',['--help'],'llvm-objdump-help.txt');validateToolHelp(help);
  save('sdk-path.txt',run('xcrun',['--show-sdk-path']));
  const state=JSON.parse(read(path.join(evidence,'state.json')));
  const built=JSON.parse(read(path.join(evidence,'built-app.json')));
  validateLoomRef(state.ref);
  need(state.sha===env.GITHUB_SHA&&String(state.run_id)===env.GITHUB_RUN_ID&&String(state.attempt)===env.GITHUB_RUN_ATTEMPT,'Stale run identity');
  const derived=fs.realpathSync(state.paths.derived),app=fs.realpathSync(built.app);
  need(app.startsWith(derived+path.sep),'App outside DerivedData');
  const plist=JSON.parse(run('plutil',['-convert','json','-o','-',path.join(app,'Info.plist')]));
  need(typeof plist.CFBundleExecutable==='string'&&!/[\\/]/.test(plist.CFBundleExecutable),'Invalid executable');
  const builtBinary=path.join(app,plist.CFBundleExecutable),ipa=state.paths.ipa;
  save('built-executable',fs.readFileSync(builtBinary));const binary=path.join(out,'built-executable');
  const arch=oneLine(tool('lipo',['-archs',binary],'architecture.txt',undefined,fs.readFileSync(binary)));
  const uuid=tool('dwarfdump',['--uuid',binary],'uuid.txt',undefined,fs.readFileSync(binary));
  need(/^UUID: [A-Fa-f0-9-]{36} \(arm64\) .+/m.test(uuid),'Missing executable UUID');
  const entries=run('unzip',['-Z1',ipa]).replace(/\n$/,'').split('\n');
  const entry=one(entries.filter(n=>/^Payload\/[^/]+\.app\/[^/]+$/.test(n)&&n.endsWith('/'+plist.CFBundleExecutable)),'packaged executable');
  const packaged=execFileSync('unzip',['-p',ipa,entry],{maxBuffer:512*1024*1024});
  save('packaged-executable',packaged);
  const identity={event:env.GITHUB_SHA,checkout:oneLine(run('git',['rev-parse','HEAD'],{cwd:root})),
   diagnostics:env.EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA,configuration:built.configuration,platform:built.platform,
   arch,built:hash(fs.readFileSync(binary)),packaged:hash(packaged)};
  save('identity.json',JSON.stringify(identity,null,2));validateIdentity(identity);
  validateCompilation(read(path.join(evidence,'native-build.log')));
  const linkPath=path.join(evidence,'app-rust-LinkMap.txt');
  const map=captureAndParse({derived,out,state,save,tool,linkPath,packaged}),names=objectNames,objects={};
  for(const name of names){
   const member=map.live(name+'.o',names.indexOf(name)<2?'+['+name+' load]':undefined);
   const object=one(walk(path.join(derived,'Build/Intermediates.noindex'),f=>path.basename(f)===name+'.o'&&f.includes('/Objects-normal/arm64/')),name+' object');
   const bytes=fs.readFileSync(object);
   if(member.member.endsWith('('+name+'.o)')){
    const archive=member.member.slice(0,-('('+name+'.o)').length);
    const members=run('ar',['-t',archive]).replace(/\n$/,'').split('\n');
    need(members.filter(m=>m===name+'.o').length===1,'Ambiguous archive member');
    need(hash(execFileSync('ar',['-p',archive,name+'.o'],{maxBuffer:128*1024*1024}))===hash(bytes),'Archive/object mismatch');
   }else need(fs.realpathSync(member.member)===fs.realpathSync(object),'Linked object path mismatch');
   save(name+'.o',bytes);
   const retained=path.join(out,name+'.o');
   const nm=tool('nm',['-a',retained],name+'.nm.txt',undefined,bytes);
   const demangled=tool('swift-demangle',[],name+'.demangled.txt',nm);
   objects[name]={object:retained,member,sha256:hash(bytes),demangled};
  }
  const provider=one(walk(path.join(root,'ExpoLyrics/ios/Pods/Target Support Files'),f=>path.basename(f)==='ExpoModulesProvider.swift'&&/\bKineSyncUICadenceDiagnosticsModule\.self\b/.test(read(f))),'generated provider');
  save('ExpoModulesProvider.swift',read(provider));
  const final=tool('nm',['-a',binary],'final.nm.txt',undefined,packaged);
  validateSwift(tool('swift-demangle',[],'final.demangled.txt',final),objects.ExpoModulesProvider.demangled);
  validateMetadata(tool('otool',['-ov',binary],'final.objc-metadata.txt',undefined,packaged),final);
  const owners=[];
  for(const [index,name] of names.slice(0,2).entries()){
   const retained=objects[name].object,bytes=fs.readFileSync(retained);
   const outputs={};
   for(const [kind,[decoder,args]] of Object.entries(ownerCommands)){
    const file=name+'.'+kind+'.txt';
    tool(decoder,[...args,retained],file,undefined,bytes);outputs[kind]=toolRecords[file];
   }
   tool('llvm-objdump',['--full-contents',retained],name+'.section-bytes.txt',undefined,bytes);
   need(hash(fs.readFileSync(retained))===objects[name].sha256,'Retained object changed during inspection');
   const evidence={bytes,sha256:objects[name].sha256,outputs};
   const bindings=validateBindings(evidence,index+1);
   for(const calls of Object.values(bindings))for(const call of calls){
    const live=map.live(name+'.o',call.method);
    const definition=one(live.definitions,'live caller definition');
    const finalDefinitions=[...final.matchAll(/^([0-9a-fA-F]{16})[ \t]+[tT] (.+)$/gm)].filter(m=>m[2]===call.method);
    need(finalDefinitions.length===1&&BigInt('0x'+finalDefinitions[0][1])===definition.address,'Bound caller final/LinkMap address mismatch');
   }
   owners.push({...validateOwner(evidence,index+1),bindings});
   const loadName='+['+name+' load]',loadDefinition=one(map.live(name+'.o',loadName).definitions,'owner load LinkMap definition');
   const loadSymbols=[...final.matchAll(/^([0-9a-fA-F]{16})[ \t]+[tT] (.+)$/gm)].filter(m=>m[2]===loadName);
   need(loadSymbols.length===1&&BigInt('0x'+loadSymbols[0][1])===loadDefinition.address,'Owner load final/LinkMap address mismatch');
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
  need(hash(fs.readFileSync(binary))===identity.built&&hash(fs.readFileSync(path.join(out,'packaged-executable')))===identity.packaged,'Retained executable changed');
  for(const o of Object.values(objects)){need(hash(fs.readFileSync(o.object))===o.sha256,'Retained object changed');delete o.demangled;}
  const report={status:'STATIC_ARTIFACT_PROOF_PASS',identity,run_id:state.run_id,attempt:state.attempt,
   ipa_sha256:hash(fs.readFileSync(ipa)),vendor_sha256:hash(fs.readFileSync(vendor)),source,objects,owners,proof_format:'apple-slot-relocations-v1',
   tools:toolIdentities,tool_evidence_files:Object.keys(toolRecords),provider_sha256:hash(fs.readFileSync(provider)),swift_sha256:hash(fs.readFileSync(swift)),
   linkmap_scope:'Required live identities only',dead_metadata:map.dead_metadata,
   runtime_module_lookup:'NOT_RUN',runtime_protocol_cast:'NOT_RUN',runtime_export:'NOT_RUN',
   packaged_runtime_js_proven:false,device_artifact_verified:false,
   control_flow_scope:'Validated contiguous method-entry straight-line prefixes only; no CFG reconstruction or runtime reachability claim',
   note:'Bounded static structural evidence only. Unsupported encodings and control flow fail closed. New IPA requires real schema 2 export and both owner identities. Old IPA fallback is not new-artifact acceptance.'};
  save('result.json',JSON.stringify(report,null,2));return report;
 }catch(error){
  save('tools.json',JSON.stringify(toolIdentities,null,2));
  save('failure.json',JSON.stringify({status:'FAIL',message:String(error.message),runtime:'NOT_RUN',device_artifact_verified:false},null,2));
  throw error;
 }
}


module.exports.artifact=artifact;
if(require.main===module){
 need(process.argv.length===3&&process.argv[2]==='artifact','Expected artifact inspection');
 artifact();
}
