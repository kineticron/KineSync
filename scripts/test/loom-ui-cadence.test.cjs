const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const crypto = require('node:crypto');
const root = path.resolve(__dirname, '../..');
const name = 'react-native-loom-355e53b9e36129fbee6d6bc1257156755965c720';
const archive = path.join(root, 'vendor', name + '.tgz');
const baseline = '66c3f2a197f29c96f6dd2cb864119a4429aebb92';
const members = ['src/React/Fabric/RCTLoomDisplayLink.mm', 'src/React/Fabric/RCTScheduler.mm'];
const source = member => execFileSync('tar', ['xOf', archive, 'package/' + member], { encoding: 'utf8' });
const scratch = prefix => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
// Scratch/evidence intentionally retained. Do not delete other worker data.
test('exact production aggregate bounds ownership, lifecycle, quota, anomalies and snapshots', () => {
  const production = source(members[0]).match(/\/\/ KINESYNC_UI_CADENCE_HOST_BEGIN([\s\S]*?)\/\/ KINESYNC_UI_CADENCE_HOST_END/);
  assert.ok(production, 'production aggregate must exist');
  const dir = scratch('ui-cadence-host-');
  const body = String.raw`
#include <cassert>
#include <cstring>
#include <initializer_list>
#include <limits>
using namespace KineSyncUICadence;
static Aggregate fresh() { Aggregate a; a.identity(1,true,false,false); a.identity(2,true,false,false); return a; }
static Metadata meta() { Metadata m; m.high=120; return m; }
int main() {
#if defined(DEBUG) && DEBUG
  static_assert(collecting);
#else
  static_assert(!collecting);
#endif
  static_assert(ndebug == EXPECT_NDEBUG);
#if defined(__OPTIMIZE__)
  static_assert(optimized);
#else
  static_assert(!optimized);
#endif
  Aggregate a=fresh();
  auto t=a.token(1); a.begin(1,t); a.begin(1,t);
  assert(a.owners[0].used==0); a.end(1,t,1); assert(!a.owners[0].used);
  a.begin(1,t); a.tick(1,t,10,1.0/120,meta());
  assert(a.owners[0].used==1 && a.owners[0].windows[0].callbacks==1);
  assert(a.owners[0].windows[0].intervals==0);
  a.tick(1,t,10.01,1.0/120,meta()); a.end(1,t,1);
  auto w=a.owners[0].windows[0]; assert(w.state==2 && w.reason==1 && w.callbacks==2 && w.intervals==1);
  assert(std::abs(w.sum-.01)<1e-10);
  a.begin(1,t); a.tick(1,t,100,0,meta()); assert(a.owners[0].used==2);
  assert(a.owners[0].windows[1].intervals==0);
  Aggregate copy=a; double snapshot[164], again[164];
  a.snapshot(snapshot); a.snapshot(again);
  assert(std::memcmp(snapshot,again,sizeof(snapshot))==0 && std::memcmp(&copy,&a,sizeof(a))==0);
  assert(snapshot[0]==2 && snapshot[1]==0 && snapshot[2]==1 && snapshot[83]==2);
  for (double n:snapshot) assert(std::isfinite(n) && n>=0);
  a.end(1,t,1); a.end(1,t,1); assert(a.owners[0].used==2);
  for (unsigned i=0;i<10;++i) { a.begin(1,t); a.tick(1,t,200+i,0,meta()); a.end(1,t,7); }
  assert(a.owners[0].used==4);
  auto recreated=a.token(1); a.begin(1,recreated); a.tick(1,recreated,300,0,meta());
  assert(a.owners[0].used==4);
  auto b=fresh(); auto x=b.token(1), y=b.token(1), z=b.token(2);
  b.begin(1,x); b.tick(1,x,1,0,meta()); b.begin(1,y);
  assert(b.owners[0].conflict && b.owners[0].windows[0].state==4);
  b.end(1,y,1); assert(b.owners[0].active); b.end(1,x,1);
  b.begin(1,y); assert(b.owners[0].conflict && !b.owners[0].active);
  b.begin(2,z); b.tick(2,z,1,0,meta()); assert(b.owners[1].used==1 && !b.owners[1].conflict);
  auto c=fresh(); x=c.token(1); y=c.token(1);
  c.begin(1,x); c.tick(1,x,1,0,meta()); c.end(1,x,1);
  c.begin(1,y); c.tick(1,y,20,0,meta()); c.end(1,x,7);
  assert(c.owners[0].active && c.owners[0].windows[1].state==1);
  c.background(); c.tick(1,y,100,0,meta()); c.foreground=true; c.tick(1,y,101,0,meta());
  assert(c.owners[0].windows[1].callbacks==1 && c.owners[0].windows[1].reason==4);
  c.end(1,y,1); c.begin(1,y); c.tick(1,y,200,0,meta()); assert(c.owners[0].used==3);
  auto d=fresh(); x=d.token(1); d.begin(1,x);
  for (unsigned i=0;i<600;++i) d.tick(1,x,1+i/1024.0,1.0/120,meta());
  assert(d.owners[0].windows[0].callbacks==257 && d.owners[0].windows[0].intervals==256);
  assert(d.owners[0].windows[0].reason==3 && d.owners[0].used==1);
  auto e=fresh(); x=e.token(1); e.begin(1,x);
  for (unsigned i=0;i<100;++i) e.tick(1,x,1+i*.125,0,meta());
  assert(e.owners[0].used==1 && e.owners[0].windows[0].span==2 && e.owners[0].windows[0].reason==2);
  for (double bad : {0.0, -1.0, std::numeric_limits<double>::infinity(),
                     std::numeric_limits<double>::quiet_NaN(), 2.0}) {
    auto f=fresh(); auto v=f.token(1); f.begin(1,v); f.tick(1,v,1,0,meta()); f.tick(1,v,bad,0,meta());
    assert(f.owners[0].used==1 && f.owners[0].windows[0].state==3);
    assert(f.owners[0].windows[0].callbacks==1 && f.owners[0].windows[0].intervals==0);
    f.tick(1,v,1.01,0,meta()); assert(f.owners[0].used==1);
  }
  auto f=fresh(); x=f.token(1); f.begin(1,x); f.tick(1,x,NAN,0,meta());
  f.tick(1,x,1,0,meta()); assert(!f.owners[0].used);
  auto g=fresh(); x=g.token(1); g.begin(1,x); g.tick(1,x,1,NAN,meta());
  auto changed=meta(); changed.high=60; g.tick(1,x,1.01,-1,changed);
  assert(g.owners[0].windows[0].mixed && !g.owners[0].windows[0].nominalCount);
  auto crossing=fresh(); x=crossing.token(1); crossing.begin(1,x);
  for (unsigned i=0;i<30;++i) crossing.tick(1,x,1+i*.13,0,meta());
  assert(crossing.owners[0].used==1 && crossing.owners[0].windows[0].span<2);
  assert(crossing.owners[0].windows[0].state==2 && crossing.owners[0].windows[0].reason==2);
  auto invalidMeta=fresh(); x=invalidMeta.token(1); invalidMeta.begin(1,x);
  auto badMeta=meta(); badMeta.high=INFINITY; invalidMeta.tick(1,x,1,0,badMeta);
  invalidMeta.tick(1,x,2,0,meta()); assert(!invalidMeta.owners[0].used);
  auto saturated=fresh(); x=saturated.token(1); saturated.owners[0].generation=maxGeneration;
  saturated.begin(1,x); assert(!saturated.owners[0].active);
  auto mixed=fresh(); mixed.owners[0].debug=false; x=mixed.token(2); mixed.begin(2,x);
  mixed.tick(2,x,1,0,meta()); assert(mixed.owners[1].used==1 && mixed.owners[0].used==0);
  auto h=fresh(); h.owners[0].nextToken=maxGeneration; assert(h.token(1)==0);
  h.identity(1,false,false,false); assert(h.owners[0].conflict && !h.owners[0].debug);
  auto raw=fresh(); x=raw.token(1); raw.begin(1,x);
  auto rawMeta=meta();rawMeta.legacy=60;rawMeta.preferred=0;raw.tick(1,x,1,0,rawMeta);
  double rawOut[164];raw.snapshot(rawOut);assert(rawOut[27]==60 && rawOut[23]==0);
  rawMeta.legacy=0;rawMeta.preferred=120;raw.tick(1,x,1.01,0,rawMeta);
  assert(raw.owners[0].windows[0].mixed);
  raw.end(1,x,1);raw.begin(1,x);raw.tick(1,x,2,0,rawMeta);raw.snapshot(rawOut);
  assert(rawOut[45]==0 && rawOut[41]==120);
  auto badRaw=fresh();x=badRaw.token(1);badRaw.begin(1,x);rawMeta.legacy=INFINITY;
  badRaw.tick(1,x,1,0,rawMeta);assert(!badRaw.owners[0].used);
  auto disabled=fresh(); disabled.owners[1].debug=false;
  assert(disabled.token(2)==0); disabled.begin(2,1); assert(!disabled.owners[1].active);
}
`;
  const macroMatrix = [[], ['-DDEBUG=0'], ['-DDEBUG=1']].flatMap(debug =>
    [[], ['-DNDEBUG']].flatMap(ndebug => [[], ['-O2']].map(opt => [...debug, ...ndebug, ...opt])));
  assert.equal(macroMatrix.length, 12);
  for (const flags of macroMatrix) {
    // Retain NDEBUG identity in production but keep test assertions enabled.
    const input=path.join(dir,'check.cpp');
    const actual = body.replace('EXPECT_NDEBUG', flags.includes('-DNDEBUG') ? 'true' : 'false').replace('#include <cassert>', '#undef NDEBUG\n#include <cassert>');
    fs.writeFileSync(input,production[1]+actual);
    execFileSync(process.env.CXX || 'c++',['-std=c++17','-Wall','-Wextra','-Werror',...flags,input,'-o',path.join(dir,'check')]);
    execFileSync(path.join(dir,'check'));
  }
});
test('canonical patch reconstructs exactly two full override members with unchanged manifest', () => {
  const dir=scratch('ui-cadence-provenance-');
  const old=execFileSync('git',['show',baseline+':vendor/'+name+'.tgz'],{cwd:root,maxBuffer:16*1024*1024});
  const before=path.join(dir,'before'),after=path.join(dir,'after'); fs.mkdirSync(before);fs.mkdirSync(after);
  execFileSync('tar',['xz','-C',before],{input:old}); execFileSync('tar',['xzf',archive,'-C',after]);
  const walk=base=>{
    const map=new Map();
    function visit(dir,relative='') {
      for(const entry of fs.readdirSync(dir,{withFileTypes:true})) {
        const next=path.join(relative,entry.name),full=path.join(dir,entry.name);
        if(entry.isDirectory()) visit(full,next);
        else map.set(next,crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'));
      }
    }
    visit(base);return map;
  };
  const bm=walk(before),am=walk(after);
  assert.deepEqual([...am.keys()].sort(),[...bm.keys()].sort());
  assert.deepEqual([...am].filter(([k,v])=>bm.get(k)!==v).map(([k])=>k).sort(),members.map(m=>'package/'+m).sort());
  execFileSync('patch',['-p1','--batch','-i',path.join(root,'vendor',name+'-ui-cadence.patch')],{cwd:path.join(before,'package')});
  execFileSync('patch',['-p1','--batch','-i',path.join(root,'vendor',name+'-promotion.patch')],{cwd:path.join(before,'package')});
  for(const member of members) assert.equal(fs.readFileSync(path.join(before,'package',member),'utf8'),source(member));
  const manifest=JSON.parse(source('overrides.json'));
  assert.equal(manifest.overrides.find(o=>o.file==='React/Fabric/RCTScheduler.mm').baseHash,'0d1ede5f7e414798c83eef3b0a0f235a26eb60c023787e68397e067d9795814f');
  const bytes=fs.readFileSync(archive);
  assert(fs.readFileSync(path.join(root,'scripts/loom-benchmark/build.sh'),'utf8').includes(crypto.createHash('sha256').update(bytes).digest('hex')));
  assert(fs.readFileSync(path.join(root,'ExpoLyrics/package-lock.json'),'utf8').includes('sha512-'+crypto.createHash('sha512').update(bytes).digest('base64')));
});

const { createLoader } = require('../../ExpoLyrics/scripts/test-support/behavior/module.cjs');
function harness(module, platform='ios') {
  let calls=0;
  const load=createLoader({
    'react-native': {Platform:{OS:platform}},
    'expo-modules-core': {requireOptionalNativeModule:name=>{calls++;assert.equal(name,'KineSyncUICadenceDiagnostics');return module;}},
  },{process:{env:{}}});
  const api=load('lib/device-diagnostics.ts').exports;
  const runtime={id:'b'.repeat(16),build:'a'.repeat(40),claims:1,captures:0,witnesses:[],exporting:false,nativePending:false};
  const recorder=api.createDeviceDiagnostics(runtime.build,runtime);runtime.owner=recorder;
  let text;
  const boundary={available:async()=>true,write:bytes=>{text=bytes;},share:async()=>{},cleanup:()=>{}};
  return {api,recorder,boundary,calls:()=>calls,text:()=>JSON.parse(text)};
}
const flush=()=>new Promise(resolve=>setImmediate(resolve));
function deferred(){let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b;});return {promise,resolve,reject};}
function payload(){
  const out=[2,0];
  for(let id=1;id<=2;id++){
    out.push(id,1,1,0,0,0,1,1);
    out.push(1,0,1,2,1,.01,.01,.01,.01,1/60,2,0,120,0,0,0,0,60);
    for(let i=1;i<4;i++)out.push(...Array(18).fill(0));
    out.push(0);
  }
  return out;
}
test('production decoder accepts bounded numeric data and never invents visible FPS',async()=>{
  const h=harness({uiCadenceSnapshot:async()=>payload()});
  assert.equal(await h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary),'finished');
  const r=h.text().uiCadence;
  assert.equal(r.state,'observed');
  assert.equal(r.owners[0].windows[0].callbackCount,2);
  assert.equal(r.owners[0].windows[0].meanIntervalSeconds,.01);
  assert.equal(r.owners[0].attribution,'unknown');
  assert.equal(r.version,2);
  assert.equal(r.owners[0].windows[0].rawPreferredFramesPerSecondHz,60);
  assert.equal(r.owners[0].windows[0].requestedRangeHz.preferred,0);
  assert.equal(r.owners[0].windows[0].requestedRangeHz.maximum,120);
  assert.equal(r.owners[0].windows[0].sampleStatus,'sampled');
  assert.equal(JSON.stringify(r).includes('FPS'),false);
});
test('optional module fallback, disabled, malformed, oversized and rejection stay bounded',async()=>{
  for(const [mod,platform,expected] of [
    [null,'ios','unavailable'],[{},'ios','unavailable'],
    [{uiCadenceSnapshot:async()=>[2,1]},'ios','unavailable'],
    [{uiCadenceSnapshot:async()=>[1,0]},'ios','invalid'],
    [{uiCadenceSnapshot:async()=>Array(10000).fill(1)},'ios','invalid'],
    [{uiCadenceSnapshot:async()=>['private-token']},'ios','invalid'],
    [{uiCadenceSnapshot:async()=>{throw Error('private-token');}},'ios','unavailable'],
    [{uiCadenceSnapshot:async()=>payload()},'android','unavailable'],
    [{uiCadenceSnapshot:async()=>{const p=payload();p[10]=NaN;return p;}},'ios','invalid'],
    [{uiCadenceSnapshot:async()=>{const p=payload();for(const offset of [2,83]){p[offset+2]=0;p[offset+6]=0;p[offset+7]=0;p.fill(0,offset+8,offset+80);}return p;}},'ios','disabled'],
  ]){
    const h=harness(mod,platform);
    assert.equal(await h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary),'finished');
    assert.equal(h.text().uiCadence.state,expected);
    assert(!JSON.stringify(h.text()).includes('private-token'));
  }
});
test('shared deadline freezes export but holds guard until BOTH native requests settle',async()=>{
  const a=deferred(),b=deferred();const h=harness({uiCadenceSnapshot:()=>b.promise});
  h.boundary.probe=()=>a.promise;
  const pending=h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary,5);
  await flush();
  assert.equal(await h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary),'busy');
  await pending;
  const frozen=JSON.stringify(h.text());
  assert.equal(h.text().native.state,'deadline');assert.equal(h.text().uiCadence.state,'deadline');
  a.resolve(undefined);await flush();
  assert.equal(await h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary),'busy');
  b.resolve(payload());await flush();
  assert.equal(JSON.stringify(h.text()),frozen);
  assert.equal(h.recorder.owner.nativePending,false);
  assert.equal(await h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary),'finished');
});
test('fast first settlement cannot clear slow second guard and conflict capture never probes',async()=>{
  const slow=deferred();const h=harness({uiCadenceSnapshot:()=>slow.promise});
  h.boundary.probe=async()=>undefined;
  await h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary,5);
  assert.equal(h.text().native.state,'unavailable');assert.equal(h.text().uiCadence.state,'deadline');
  assert.equal(h.recorder.owner.nativePending,true);
  slow.reject(Error('private'));await flush();assert.equal(h.recorder.owner.nativePending,false);
  const conflict=h.api.createDeviceDiagnostics('a'.repeat(40),h.recorder.owner,undefined,true);
  const count=h.calls();let probed=false;
  await h.api.exportDeviceDiagnostics(conflict,'root',undefined,{...h.boundary,probe:()=>{probed=true;return Promise.resolve();}});
  assert.equal(probed,false);assert.equal(h.calls(),count);
});
test('registration, static class dependency and passive attribution source contracts',()=>{
  const config=JSON.parse(fs.readFileSync(path.join(root,'ExpoLyrics/modules/kinesync-rust-lyrics/expo-module.config.json'),'utf8'));
  assert.deepEqual(config.apple.modules,['KineSyncRustLyricsModule','KineSyncUICadenceDiagnosticsModule']);
  assert.equal(config.apple.swiftModuleName,'KineSyncRustLyrics');
  assert.deepEqual(config.android.modules,['dev.kineticron.rustlyrics.KineSyncRustLyricsModule']);
  const s=source(members[1]),d=source(members[0]);
  assert.match(s,/\[KineSyncUICadenceCollector registerOwner:2/);
  assert.match(d,/@interface KineSyncUICadenceCollector : NSObject <KineSyncUICadenceSnapshot>/);
  assert.match(d,/LoomFrameMonitor::active\(\)/);
  assert.doesNotMatch(d,/setListener|addSubscriber|LoomPerformance/);
  assert.doesNotMatch(s+d,/setPreferredFrameRateRange|setPreferredFramesPerSecond/);
  const swift=fs.readFileSync(path.join(root,'ExpoLyrics/modules/kinesync-rust-lyrics/ios/KineSyncUICadenceDiagnosticsModule.swift'),'utf8');
  assert.match(swift,/as\? KineSyncUICadenceSnapshot.Type/);
  assert.doesNotMatch(swift,/unsafeBitCast|methodForSelector|unsafeDowncast/);
  assert.match(fs.readFileSync(path.join(root,'.github/workflows/ci.yml'),'utf8'),/node --test scripts\/test\/\*\.test\.cjs/);
});

test('field-specific limits, sparse input, nullability and conflict suppression use actual decoder',async()=>{
  const mutations=[
    p=>{delete p[16];}, p=>{p[0]=99;}, p=>{p[2]=2;}, p=>{p[3]=2;},
    p=>{p[8]=5;},p=>{p[12]=1000001;},p=>{p[13]=258;},p=>{p[14]=257;},
    p=>{p[15]=2.01;},p=>{p[16]=0;},p=>{p[17]=.02;},p=>{p[18]=.001;},
    p=>{p[19]=1;},p=>{p[20]=3;},p=>{p[21]=1001;},p=>{p[25]=3;},
    p=>{p[26]=2;},p=>{p[28]=1;},p=>{p[27]=1001;},p=>{p[82]=2;},p=>{p[10]=1.5;},p=>{p[10]=-1;},
    p=>{p[14]=Infinity;},p=>{p[10]={private:'token'};},p=>{p.push(0);},
  ];
  for(const mutate of mutations){
    const p=payload();mutate(p);
    const h=harness({uiCadenceSnapshot:async()=>p});
    await h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary);
    assert.equal(h.text().uiCadence.state,'invalid',String(mutate));
  }
  const single=payload();single.splice(10,18,1,0,1,1,0,0,0,0,0,0,0,0,0,0,0,0,0,0);
  const h=harness({uiCadenceSnapshot:async()=>single});
  await h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary);
  const window=h.text().uiCadence.owners[0].windows[0];
  assert.equal(window.sampleStatus,'insufficient-samples');
  assert.equal(window.rawPreferredFramesPerSecondHz,0);
  assert.equal(window.requestedRangeHz.preferred,0);
  assert.equal(window.meanIntervalSeconds,null);
  assert.equal(window.minimumIntervalSeconds,null);
  assert.equal(window.meanNominalIntervalSeconds,null);
  assert.equal(window.associatedScreenMaximumHz,null);
  const conflict=payload();conflict[7]=1;conflict[10]=4;conflict[11]=6;
  const c=harness({uiCadenceSnapshot:async()=>conflict});
  await c.api.exportDeviceDiagnostics(c.recorder,'root',undefined,c.boundary);
  const cw=c.text().uiCadence.owners[0].windows[0];
  assert.equal(cw.state,'conflict');assert.equal(cw.cadenceUsable,false);assert.equal(cw.meanIntervalSeconds,null);
  const partial=payload();partial[83+1]=0;partial.fill(0,83+2);
  const m=harness({uiCadenceSnapshot:async()=>partial});
  await m.api.exportDeviceDiagnostics(m.recorder,'root',undefined,m.boundary);
  assert.equal(m.text().uiCadence.owners[1].state,'not-registered');
});
test('actual production off-main end cannot bridge a short paused gap on same-token resume',()=>{
  const d=source(members[0]);
  const core=d.match(/\/\/ KINESYNC_UI_CADENCE_HOST_BEGIN([\s\S]*?)\/\/ KINESYNC_UI_CADENCE_HOST_END/)[1];
  const start=d.indexOf('+ (void)end:(NSUInteger)owner token:(NSUInteger)token reason:(NSUInteger)reason\n{');
  assert(start>=0); const open=d.indexOf('{',start);let depth=1,end=open+1;
  for(;depth;end++){if(d[end]==='{')depth++;if(d[end]==='}')depth--;}
  const body=d.slice(open+1,end-1).replaceAll('[NSThread isMainThread]','onMain');
  const decl=d.match(/static KineSyncUICadence::(?:Aggregate|Access) KineSyncUICadenceStorage;/)[0];
  const count=Number(d.match(/double scalars\[(\d+)\]/)[1]);
  const dir=scratch('ui-cadence-offmain-redgreen-');
  const code=core+'\n#undef NDEBUG\n#include <cassert>\n#include <thread>\n'+decl+'\nstatic void actualEnd(bool onMain,unsigned owner,unsigned token,unsigned reason) {'+body+'\n}\n'+
    'int main(){auto &a=KineSyncUICadenceStorage; a.identity(1,true,false,false);a.identity(2,true,false,false);auto t=a.token(1);a.begin(1,t);KineSyncUICadence::Metadata m;a.tick(1,t,1,0,m);std::thread pause([&]{actualEnd(false,1,t,1);});pause.join();a.begin(1,t);a.tick(1,t,1.1,0,m);double out['+count+'];a.snapshot(out);assert(out[14]==0 && "short pause must never become a counted interval");}';
  const actualBegin=d.slice(d.indexOf('+ (void)begin:(NSUInteger)owner token:(NSUInteger)token\n{')).match(/\{([^}]+)\}/)[1].replaceAll('[NSThread isMainThread]','onMain');
  const extra='\nstatic void actualBegin(bool onMain,unsigned owner,unsigned token){'+actualBegin+'\n}\n'+
    'static void additional(){ using namespace KineSyncUICadence; auto &a=KineSyncUICadenceStorage; Metadata m; auto z=a.token(2); a.begin(2,z);a.tick(2,z,1,0,m);a.tick(2,z,1.01,0,m); a.end(2,z,1);a.begin(2,z);a.tick(2,z,2,0,m);std::thread missed([&]{actualBegin(false,2,z);});missed.join(); a.begin(2,z);a.tick(2,z,2.1,0,m);double out[164];a.snapshot(out);assert(out[163]==1);assert(out[91]==3 && out[92]==8);assert(out[109]==3 && out[110]==8);assert(out[95]==1 && out[113]==0);assert(out[90]==0);assert(a.aggregate.owners[1].registered && a.aggregate.owners[1].debug);assert(a.aggregate.owners[1].windows[1].previous==0);std::thread flood([&]{for(unsigned n=0;n<10000;++n){actualEnd(false,1,z,1);actualBegin(false,2,z);}});for(unsigned n=0;n<10000;++n){a.tick(2,z,2.11,0,m);a.snapshot(out);assert(out[113]==0);}flood.join();}\n';
  const program=code.slice(0,-1).replace('int main(){',extra+'int main(){')+'additional();}';
  fs.writeFileSync(path.join(dir,'check.cpp'),program);
  execFileSync(process.env.CXX||'c++',['-std=c++17','-pthread','-DDEBUG=1','-Wall','-Wextra','-Werror',path.join(dir,'check.cpp'),'-o',path.join(dir,'check')]);
  execFileSync(path.join(dir,'check'));
});
test('actual native collection preserves distinct raw legacy rate and range preferred',()=>{
  const d=source(members[0]);const assignment=d.match(/metadata\.(\w+) = link\.preferredFramesPerSecond;/);
  assert(assignment,'raw legacy getter retained');
  assert.doesNotMatch(d,new RegExp('metadata\\.'+assignment[1]+' = range\\.preferred;'),'range cannot overwrite legacy');
});
test('thread invalidation suppresses retained samples and independent raw defaults decode explicitly',async()=>{
  const p=payload();p[9]=0;p[10]=3;p[11]=8;p[82]=1;
  const h=harness({uiCadenceSnapshot:async()=>p});
  await h.api.exportDeviceDiagnostics(h.recorder,'root',undefined,h.boundary);
  const o=h.text().uiCadence.owners[0], w=o.windows[0];
  assert.equal(o.state,'thread-invalidated');assert.equal(o.threadViolation,true);
  assert.equal(w.closeReason,'off-main-access');assert.equal(w.cadenceUsable,false);
  assert.equal(w.sampleStatus,'unavailable');assert.equal(w.meanIntervalSeconds,null);
  assert.equal(w.minimumIntervalSeconds,null);assert.equal(w.meanNominalIntervalSeconds,null);
  const malformed=payload();malformed[82]=1;
  const m=harness({uiCadenceSnapshot:async()=>malformed});
  await m.api.exportDeviceDiagnostics(m.recorder,'root',undefined,m.boundary);
  assert.equal(m.text().uiCadence.state,'invalid');
  for(const [legacy,preferred] of [[60,0],[0,120],[0,0],[59.94,119.88]]){
    const p=payload();p[27]=legacy;p[23]=preferred;
    const c=harness({uiCadenceSnapshot:async()=>p});
    await c.api.exportDeviceDiagnostics(c.recorder,'root',undefined,c.boundary);
    const w=c.text().uiCadence.owners[0].windows[0];
    assert.equal(w.rawPreferredFramesPerSecondHz,legacy);
    assert.equal(w.requestedRangeHz.preferred,preferred);
  }
  const noCallbacks=payload();
  for(const offset of [2,83]){noCallbacks[offset+6]=0;noCallbacks[offset+7]=0;noCallbacks.fill(0,offset+8,offset+80);}
  const n=harness({uiCadenceSnapshot:async()=>noCallbacks});
  await n.api.exportDeviceDiagnostics(n.recorder,'root',undefined,n.boundary);
  assert.equal(n.text().uiCadence.owners[0].sampleStatus,'no-callbacks');
});
