/* global __dirname */
'use strict';
require('./check-spicy-progressive-blur.cjs');
const assert=require('node:assert/strict'),path=require('node:path'),vm=require('node:vm'),{execFileSync}=require('node:child_process'),{buildSync}=require('esbuild');
const {bundle,createVoiceHarness,currentCode}=require('./check-native-translation-toggle.cjs');
function load(file,modules,dev=true){const module={exports:{}};const code=buildSync({entryPoints:[path.join(__dirname,'..',file)],bundle:true,external:['*'],platform:'node',format:'cjs',write:false}).outputFiles[0].text;vm.runInNewContext(code,{__DEV__:dev,module,exports:module.exports,require:name=>{if(name==='./native-progressive-blur'&&progModule)return progModule;assert(name in modules,name);return modules[name];}});return module.exports;}
const progModule=load('components/lyrics/native/native-progressive-blur.ts',{
 react:{createContext:value=>({value}),useMemo:fn=>fn()},'react-native-reanimated':{useSharedValue:x=>({value:x}),useAnimatedReaction:()=>{},withTiming:x=>x},
 './native-shared-blur':{},
});
function fastHost(enabled=true,dev=true){
 const slots=[];let cursor=0;const queue=[];
 const memo=(fn,deps)=>{const i=cursor++;if(!slots[i]||deps.some((x,n)=>x!==slots[i].deps[n]))slots[i]={deps,value:fn()};return slots[i].value;};
 const react={useMemo:memo,useCallback:(fn,deps)=>memo(()=>fn,deps),useRef:value=>memo(()=>({current:value}),[]),useState:initial=>{const cell=memo(()=>({value:typeof initial==='function'?initial():initial}),[]);return [cell.value,value=>{cell.value=value;}];},createElement:(type,props)=>({type,props})};
 const api=load('components/lyrics/native/native-fast-voice.tsx',{react,'./native-skia-voice':{NativeSkiaVoice:'exact'},'./native-lazy-skia-voice':{NativeLazySkiaVoice:'lazy'},'@/lib/fast-lyric-loading':{useFastLyricLoading:()=>enabled},'react-native-worklets':{scheduleOnRN:fn=>queue.push(fn)},'react-native-reanimated':{useAnimatedReaction(prepare,react){const cell=memo(()=>({previous:null}),[]);cell.tick=()=>{const value=prepare();react(value,cell.previous);cell.previous=value;};}},'react/jsx-runtime':{jsx:(type,props)=>({type,props})}},dev);
 return {...api,render(props){cursor=0;return api.NativeFastVoice(props);},tick(){slots.forEach(cell=>cell?.value?.tick?.());},flush(){queue.splice(0).forEach(fn=>fn());}};
}
const fs=require('node:fs');
// Adapt the export name expected by the existing exact-voice harness after
// compiling the complete lazy voice module.
const lazyCode = bundle(fs.readFileSync(path.join(__dirname, '../components/lyrics/native/native-lazy-skia-voice.tsx'), 'utf8'))
  + '\nmodule.exports = { NativeSkiaVoice: module.exports.NativeLazySkiaVoice };';
const baseline=bundle(execFileSync('git',['show','b8342083c617a56cebe18822ce589ce12a34d515:ExpoLyrics/components/lyrics/native/native-skia-voice.tsx'],{encoding:'utf8'}));
const trace={arrivalCounter(){},arrivalNow(){},arrivalEvent(){},arrivalProduced:(_h,_g,value)=>value,arrivalSpan:(_h,_g,_name,fn)=>fn()};
const voice={start:100000,end:101000,words:[{text:'क्‍ष ffi 👩‍🚀',starts:[100000],ends:[101000],weights:[3]}],paintText:'क्‍ष ffi 👩‍🚀',paintWords:[{text:'क्‍ष ffi 👩‍🚀',offset:0,start:100000,end:101000,letters:['क्‍ष',' ','ffi',' ','👩‍🚀'],emphasized:true,joined:false}],translation:'translation'};
function find(node,type){if(!node||typeof node!=='object')return null;if(node.type===type)return node;for(const child of [node.props?.children].flat()){const found=find(child,type);if(found)return found;}return null;}
const plain=x=>JSON.parse(JSON.stringify(x));
function mount(code,spicy,props,dev=false){const h=createVoiceHarness(code,spicy,{dev,arrivalTrace:trace});let tree=h.render(voice,props);tree.props.onLayout({nativeEvent:{layout:{width:320.125}}});tree=h.render(voice,props);return {h,tree};}
for(const spicy of [false,true]){
 const before=mount(baseline,spicy,{}),off=mount(currentCode,spicy,{});
 const output=({h,tree})=>plain({height:tree.props.style[0].height,glyphs:find(tree,h.NativeGlyphPicture)?.props});
 assert.deepEqual(output(off),output(before),'OFF output equals original source');assert.deepEqual(off.h.counters,before.h.counters,'OFF work counts equal original');
 assert.deepEqual(output(mount(currentCode,spicy,{prepareGlyphs:false})),output(off),'release baseline ignores experiment');
 const {h,tree}=mount(lazyCode,spicy,{prepareGlyphs:false},true);assert.equal(h.counters.glyphShapePasses,0);assert.equal(find(tree,h.NativeGlyphPicture),null);
 const layouts=h.counters.mainParagraphLayouts,upgraded=h.render(voice,{prepareGlyphs:true});assert.equal(h.counters.glyphShapePasses,1);assert.equal(h.counters.mainParagraphLayouts,layouts,'promotion reuses paragraph');
 assert.deepEqual(plain(find(upgraded,h.NativeGlyphPicture).props.words),plain(find(off.tree,off.h.NativeGlyphPicture).props.words),'exact upgraded Unicode inputs');
 const words=find(upgraded,h.NativeGlyphPicture).props.words,hidden=h.render(voice,{prepareGlyphs:true,showTranslation:false});assert.equal(find(hidden,h.NativeGlyphPicture).props.words,words);
 hidden.props.onLayout({nativeEvent:{layout:{width:640.25}}});h.render(voice,{prepareGlyphs:true});assert.equal(h.counters.glyphShapePasses,2,'rotation shapes new geometry');
 let shapes=0;for(let i=0;i<30;i++)shapes+=mount(lazyCode,spicy,{prepareGlyphs:false},true).h.counters.glyphShapePasses;assert.equal(shapes,0);
}
{
 const gate=fastHost(true,true),node=gate.NativeDevelopmentVoice({voice,batched:true,staticLyrics:false,rowIndex:20,presentationWindow:{value:{}},position:{value:0}});
 assert.notEqual(node.type,'exact','fast loading always active when eligible');
}
const gate=fastHost();assert.equal(gate.NativeDevelopmentVoice({voice,batched:false,presentationWindow:{value:{}}}).type,'exact','tree retains original');assert.equal(gate.NativeDevelopmentVoice({voice,staticLyrics:true,presentationWindow:{value:{}}}).type,'exact','static retains original');
function paragraphAlpha(node){if(!node||typeof node!=='object')return undefined;if(node.type==='Group'&&node.props.layer?.props?.opacity)return node.props.layer.props.opacity.value;if(node.type==='Group'&&node.props.opacity)return node.props.opacity.value;for(const child of [node.props?.children].flat()){const alpha=paragraphAlpha(child);if(alpha!==undefined)return alpha;}}
for(const background of [false,true])for(const sung of [false,true]){
 const {tree}=mount(lazyCode,true,{prepareGlyphs:false,background,position:{value:sung?200000:0}},true);
 assert.equal(paragraphAlpha(tree),sung?background?0.6:0.85:background?0.3:0.5,'paragraph preserves Spicy lead/background sung/unsung paint alpha');
}
// Production Fast Spicy has no shared provider: cold and promoted glyphs
// both carry the real Gaussian layer; cold RN Text cannot represent this blur.
{
 const {h,tree}=mount(lazyCode,true,{prepareGlyphs:false,blur:{value:4},lineActive:{value:false}},true);
 function gaussian(node){if(!node||typeof node!=='object')return null;const blur=find(node.props?.layer,'Blur');if(blur)return blur;for(const child of [node.props?.children].flat()){const result=gaussian(child);if(result)return result;}return null;}
 assert.equal(find(tree,'Text'),null);assert(find(tree,'Glyphs'));
 assert.equal(gaussian(tree).props.blur.value,2);
 const promoted=h.render(voice,{prepareGlyphs:true,blur:{value:4},lineActive:{value:false}});
 assert(find(promoted,h.NativeGlyphPicture));assert.equal(gaussian(promoted).props.blur.value,2);
}
const host=fastHost(),window={visualActiveLineStartIndex:5,visualActiveLineEndIndex:9,focusLineIndex:5};
for(let i=0;i<15;i++)assert.equal(host.needsExactGlyphs(i,100000,101000,0,window),i>=5&&i<=11);
assert.equal(host.needsExactGlyphs(20,1000,9000,2000,window),true,'independent overlapping background');
assert.equal(host.needsExactGlyphs(20,10000,11000,8499,window),false);assert.equal(host.needsExactGlyphs(20,10000,11000,8500,window),true);
const props={voice,rowIndex:20,position:{value:0},presentationWindow:{value:window}};
assert.equal(host.render(props).props.prepareGlyphs,false);host.tick();host.flush();props.position.value=99000;host.tick();host.flush();assert.equal(host.render(props).props.prepareGlyphs,true,'approach promotion');
props.position.value=200000;host.tick();host.flush();assert.equal(host.render(props).props.prepareGlyphs,true,'settling/outgoing owner retained');
const fresh={...props,voice:{...voice,paintWords:[...voice.paintWords]}};assert.equal(host.render(fresh).props.prepareGlyphs,false,'recycling resets demand');fresh.position.value=100000;host.tick();
const replacement={...fresh,position:{value:0},voice:{...voice,paintWords:[...voice.paintWords]}};host.render(replacement);host.flush();assert.equal(host.render(replacement).props.prepareGlyphs,false,'stale callback rejected');
replacement.position.value=99000;host.tick();replacement.position.value=0;host.flush();assert.equal(host.render(replacement).props.prepareGlyphs,false,'seek supersedes queued approach');
replacement.presentationWindow.value={...window,visualActiveLineStartIndex:20,visualActiveLineEndIndex:20};host.tick();host.flush();assert.equal(host.render(replacement).props.prepareGlyphs,true,'seek promotes target');
(async()=>{
 const modules={'@react-native-async-storage/async-storage':{},react:{}},setting=()=>load('lib/fast-lyric-loading.ts',modules);
 const first=setting();assert.equal(first.getFastLyricLoading(),true);await first.loadFastLyricLoading();assert.equal(first.getFastLyricLoading(),true);
 console.log('Fast lyric loading PASS: persistence/release gate, actual OFF differential, active+next2/overlap/background/approach, 60 cold distant mounts = 0 word/letter shaping (whole-run extraction used), upgrade/seek/rotation/translation/Indic/recycling/stale callbacks/settling retention. Native mocks; phone raster acceptance pending.');
})().catch(error=>{console.error(error);process.exitCode=1;});

// Dormant prototype coverage: execute the RN cold branch with the same prepared paragraph and fixed outer height.
{
 const h=createVoiceHarness(lazyCode,true,{dev:true,sharedBlur:true,arrivalTrace:trace});
 const latin={...voice,paintText:'hello\nworld',paintWords:[],translation:''};
 let cold=h.render(latin,{prepareGlyphs:false,showTranslation:false});
 cold.props.onLayout({nativeEvent:{layout:{width:320}}});
 cold=h.render(latin,{prepareGlyphs:false,showTranslation:false});
 assert.equal(find(cold,'Canvas'),null); assert.equal(find(cold,h.NativeGlyphPicture),null);
 assert.equal(find(cold,'Text').props.children,'hello\nworld');
 assert.equal(h.counters.coldRunExtractions,0);
 find(cold,'Text').props.onTextLayout({nativeEvent:{lines:[{text:'hello',width:40,x:0,y:-1,height:21,ascender:17},{text:'world',width:40,x:0,y:20,height:21,ascender:17}]}});
 const height=cold.props.style[0].height;
 const promoted=h.render(latin,{prepareGlyphs:true,showTranslation:false});
 assert.equal(promoted.props.style[0].height,height);assert(find(promoted,'Canvas'));
 assert.equal(find(h.render(latin,{prepareGlyphs:false,showTranslation:false,right:true}),'Text'),null);
 assert.equal(find(h.render(latin,{prepareGlyphs:false,showTranslation:false,hasDuet:true,right:false}),'Text'),null,'left duet retains Skia');
 assert.equal(find(h.render({...latin,translation:'translation'},{prepareGlyphs:false}),'Text'),null);
 const rotated=h.render(latin,{prepareGlyphs:false,showTranslation:false});
 rotated.props.onLayout({nativeEvent:{layout:{width:640}}});
 const resized=h.render(latin,{prepareGlyphs:false,showTranslation:false});
 assert.equal(resized.props.style[0].height,height);
 find(resized,'Text').props.onTextLayout({nativeEvent:{lines:[{text:'hel'},{text:'lo world'}]}});
 assert.equal(find(h.render(latin,{prepareGlyphs:false,showTranslation:false}),'Text'),null,'incompatible native breaks retain Skia');
 const fallback=h.render(latin,{prepareGlyphs:false,showTranslation:false});
 fallback.props.onLayout({nativeEvent:{layout:{width:960}}});
 const newLayout=h.render(latin,{prepareGlyphs:false,showTranslation:false});
 find(newLayout,'Text').props.onTextLayout({nativeEvent:{lines:[{text:'hello'},{text:'wor'},{text:'ld'}]}});
 const extraWrap=h.render(latin,{prepareGlyphs:false,showTranslation:false});
 assert.equal(find(extraWrap,'Text'),null,'extra RN wrap retains Skia');
 assert.equal(extraWrap.props.style[0].height,height,'fallback keeps reserved geometry');
}
{
 const progModule=load('components/lyrics/native/native-progressive-blur.ts',{
  react:{createContext:value=>({value}),useMemo:fn=>fn()},'react-native-reanimated':{useSharedValue:x=>({value:x}),useAnimatedReaction:()=>{},withTiming:x=>x},
  './native-shared-blur':{},
 });
 const {sharedBlurRegion}=load('components/lyrics/native/native-shared-blur.tsx',{
  react:{createContext:value=>({value})},'react-native':{StyleSheet:{},View:'View'},'expo-blur':{},
  '@react-native-masked-view/masked-view':{},'expo-linear-gradient':{},'react-native-reanimated':{},'react/jsx-runtime':{},
  './native-progressive-blur':progModule,
 });
 const rows=Array.from({length:12},(_,i)=>({y:i*100,height:100,start:100000,end:101000}));
 const w={visualActiveLineStartIndex:3,visualActiveLineEndIndex:3,focusLineIndex:3};
 const a=sharedBlurRegion(rows,w,0,0),b=sharedBlurRegion(rows,w,0,137);
 assert.equal(a.top-b.top,137);assert.equal(a.bottom-b.bottom,137);
 assert.equal(a.bottom,500); // next whole row 4 (y=400, h=100) protected strictly to 500 without constant offset
 assert.equal(a.top,300); // active row 3 top strictly at 300 without constant offset
 assert.equal(sharedBlurRegion([],w,0,0).top,-Infinity);
 assert(sharedBlurRegion(rows,w,0,2000).bottom<0,'offscreen content stays offscreen');
 assert.equal(sharedBlurRegion(rows,{...w,visualActiveLineStartIndex:7,visualActiveLineEndIndex:7},0,0).top,700);
 const rotated=rows.map(r=>({...r,y:r.y*2,height:200}));
 assert.equal(sharedBlurRegion(rotated,w,0,0).top,600);
 console.log('Shared blur prototype PASS: cold RN no Canvas/Picture/run extraction, fixed promotion/rotation height, RTL/translation fallback, actual-offset mask/seek/offscreen/rotation geometry.');
}
// Run the actual overlay hooks: scroll frames must never rescan song geometry.
{
 const progModule=load('components/lyrics/native/native-progressive-blur.ts',{
  react:{createContext:value=>({value}),useMemo:fn=>fn()},'react-native-reanimated':{useSharedValue:x=>({value:x}),useAnimatedReaction:()=>{},withTiming:x=>x},
  './native-shared-blur':{},
 });
 const styles=[], timings=[], shared=[];let prepare,react;
 const advance=fraction=>shared.forEach(v=>{if(v.animation)v.current=v.animation.from+(v.animation.to-v.animation.from)*fraction;});
 const modules={react:{createContext:value=>({value})},'react-native':{StyleSheet:{absoluteFill:{}},View:'View'},'expo-blur':{BlurView:'BlurView'},
 '@react-native-masked-view/masked-view':'MaskedView','expo-linear-gradient':{LinearGradient:'LinearGradient'},'react/jsx-runtime':{jsx:(type,props)=>({type,props}),jsxs:(type,props)=>({type,props})},
 './native-progressive-blur':progModule,
 'react-native-reanimated':{default:{View:'Animated.View'},__esModule:true,withTiming:(value,config)=>{assert(Number.isFinite(value));timings.push({value,config});return {timing:value};},useSharedValue:value=>{const v={current:value,animation:null,get value(){return this.current;},set value(next){if(next && typeof next==='object' && 'timing' in next)this.animation={from:this.current,to:next.timing};else {this.current=next;this.animation=null;}}};shared.push(v);return v;},useAnimatedStyle:fn=>{styles.push(fn);return {};},useAnimatedReaction:(p,r)=>{prepare=p;react=r;}}};
 const api=load('components/lyrics/native/native-shared-blur.tsx',modules);
 let scans=0;
 const geometry=Array.from({length:1000},(_,i)=>({y:i*100,height:100,start:100000,end:101000}));
 geometry.forEach=function(fn){scans++;Array.prototype.forEach.call(this,fn);};
 const rows={value:geometry},offset={value:0},position={value:0},window={value:{visualActiveLineStartIndex:3,visualActiveLineEndIndex:3,focusLineIndex:3}};
 const seekVersion={value:0};
 api.NativeSharedBlur({target:{current:null},rows,window,position,offset,height:800,seekVersion,deadlines:[98500,100000,101000.001]});
 let previous=prepare();react(previous,null);assert.equal(scans,1);
 for(let frame=0;frame<120;frame++){offset.value=frame*20;position.value=frame;const next=prepare();react(next,previous);previous=next;styles.forEach(fn=>fn());}
 assert.equal(timings.length,0,'initial geometry and direct scroll never animate');
 assert.equal(scans,1,'no song scan in scroll or ordinary playback frames');
 offset.value=0;
 position.value=98500;let next=prepare();react(next,previous);previous=next;assert.equal(scans,2);
 assert.equal(timings.length,0,'unchanged destination does not restart timing');
 window.value={...window.value,visualActiveLineStartIndex:4,visualActiveLineEndIndex:4};next=prepare();react(next,previous);previous=next;
 assert.equal(styles[1]().transform[0].translateY,600,'forward cue protects row 5 immediately via max(animated, target)');
 advance(.5);assert.equal(styles[1]().transform[0].translateY,600);assert.equal(styles[0]().transform[0].translateY,350);
 rows.value=geometry.map(r=>({...r}));next=prepare();react(next,previous);previous=next;
 assert.equal(styles[1]().transform[0].translateY,600,'identical geometry preserves intermediate motion');assert.equal(timings.length,2);
 advance(1.0);
 window.value={...window.value,visualActiveLineStartIndex:3,visualActiveLineEndIndex:3};next=prepare();react(next,previous);previous=next;
 assert.equal(styles[1]().transform[0].translateY,600,'rapid reverse retarget starts at previous position');advance(.5);assert.equal(styles[1]().transform[0].translateY,550);
 offset.value=37;assert.equal(styles[1]().transform[0].translateY,513,'scroll subtracts actual offset during animation');offset.value=0;
 seekVersion.value++;next=prepare();react(next,previous);previous=next;assert.equal(styles[1]().transform[0].translateY,500,'explicit seek initializes immediately');
 position.value=100000;next=prepare();react(next,previous);previous=next;assert.equal(styles[1]().transform[0].translateY,960,'background actual onset retargets and protects, clamped safely');
 position.value=0;seekVersion.value++;next=prepare();react(next,previous);previous=next;
 const missing=geometry.map((r,i)=>i===3?{...r,height:0}:r);
 rows.value=missing;next=prepare();react(next,previous);previous=next;
 const bounded=api.sharedBlurRegion(missing,window.value,0,0);assert.equal(bounded.top,-Infinity,'unknown active bounded opens top safe zone');assert.equal(bounded.bottom,500,'known safe lookahead retained');
 const open=api.sharedBlurRegion([],window.value,0,0);
 assert.deepEqual(plain(api.sharedBlurViewport(open,1e7,800)),{top:-960,bottom:960},'unknown geometry stays open for any offset');
 rows.value=[];next=prepare();react(next,previous);previous=next;
 assert.equal(styles[0]().transform[0].translateY,-960,'track invalidation clears previous mask');
 rows.value=geometry.map(r=>({...r,y:r.y*2,height:200}));position.value=0;next=prepare();react(next,previous);
 offset.value=0;assert.equal(styles[0]().transform[0].translateY,600,'fresh rotation/reuse snapshot replaces stale bounds');
 const exact=createVoiceHarness(currentCode,true,{dev:true,sharedBlur:true,arrivalTrace:trace});
 let tree=exact.render(voice);tree.props.onLayout({nativeEvent:{layout:{width:320}}});tree=exact.render(voice);
 function outerBlur(node){if(!node||typeof node!=='object')return false;const layer=node.props?.layer;if(layer?.props?.children?.type==='Blur')return true;return [node.props?.children].flat().some(outerBlur);}
 assert.equal(outerBlur(tree),false,'experimental exact Skia owner omits outer blur');
 console.log('Dormant shared blur prototype hook checks PASS: 1000 rows/120 frames one scan; approach/geometry updates; missing geometry/track reset/rotation; exact Skia outer blur disabled.');
}
const { mountNativeLyrics, lyric } = require('./test-support/behavior/native-lyrics.cjs');
const overlay = tree => tree.find(node => node.props.deadlines && node.props.rows);
{
 const line = { ...lyric(2000, 4000), backgroundSyllables: [lyric(2500, 4500).syllables[0]] };
 const view = mountNativeLyrics({ lyrics: [line], dev: true, fast: true });
 view.viewport();
 view.content();
 const initial = overlay(view.draw());
 assert.ok(initial);
 assert.deepEqual(Array.from(initial.props.deadlines), [500, 1000, 2000, 2500, 4000.001, 4500.001]);
 const rows = initial.props.rows;
 assert.equal(rows.value[0].end, 4500);
 for (const [geometry, origin, height] of [
  [undefined, 150, 0],
  [{ y: 300, height: 80 }, 150, 80],
  [{ y: 600, height: 160 }, 150, 160],
  [{ y: 600, height: 160, isHeightMeasured: false }, 150, 0],
  [{ y: 600, height: 160, isHeightMeasured: true }, 150, 160],
  [{ y: 600, height: 160 }, undefined, 0],
 ]) {
  view.surface.getLayout = () => geometry;
  view.surface.getFirstItemOffset = () => origin;
  view.content();
  assert.equal(rows.value[0].height, height);
  assert.equal(rows.value[0].y, (geometry?.y ?? 0) + (origin ?? 0));
  assert.equal(Boolean(overlay(view.draw())), height > 0, 'Only measured geometry enables the overlay');
 }
 view.state.lyrics = [lyric(40000, 41000, 'replacement')];
 assert.equal(overlay(view.draw()), undefined);
 assert.equal(rows.value.length, 0, 'Replacing row identity clears the old snapshot');
 const release = mountNativeLyrics({ lyrics: [line], dev: false, fast: true });
 release.viewport();
 release.content();
 assert.equal(overlay(release.draw()), undefined, 'Release keeps the shared blur prototype dormant');
}
// Execute onTextLayout with matching strings and independently altered native
// measurements. These mock coordinates exercise rejection, not phone parity.
{
 const latin={...voice,paintText:'hello\nworld',paintWords:[],translation:''};
 const matching=()=>[{text:'hello',width:40,x:0,y:-1,height:21,ascender:17},{text:'world',width:40,x:0,y:20,height:21,ascender:17}];
 for(const field of ['width','x','y','height','ascender','baseline','missing','skia-width','skia-baseline','within-tolerance']){
  let metricReads=0;
  const h=createVoiceHarness(lazyCode,true,{dev:true,sharedBlur:true,arrivalTrace:trace,lineMetrics:()=>{
   metricReads++;return [0,1].map(i=>({left:0,width:field==='skia-width'?45:40,height:21,baseline:17+i*21+(field==='skia-baseline'?4:0),ascent:17}));
  }});
  let tree=h.render(latin,{prepareGlyphs:false,showTranslation:false});tree.props.onLayout({nativeEvent:{layout:{width:320}}});
  tree=h.render(latin,{prepareGlyphs:false,showTranslation:false});const height=tree.props.style[0].height;
  const lines=matching();
  if(field==='baseline')lines[0].baseline=20;
  else if(field==='missing')delete lines[0].width;
  else if(field==='within-tolerance')lines[0].width+=0.75;
  else if(!field.startsWith('skia-'))lines[0][field]+=4;
  find(tree,'Text').props.onTextLayout({nativeEvent:{lines}});
  const result=h.render(latin,{prepareGlyphs:false,showTranslation:false});
  assert.equal(metricReads,1,'uses paragraph.getLineMetrics from the actual prepared layout');
  assert.equal(!!find(result,'Text'),field==='within-tolerance',field+' metric validation');
  assert.equal(result.props.style[0].height,height,'metric rejection preserves outer geometry');
 }
 const api=load('components/lyrics/native/native-shared-blur.tsx',{
 react:{createContext:value=>({value})},'react-native':{StyleSheet:{},View:'View'},'expo-blur':{},
 '@react-native-masked-view/masked-view':{},'expo-linear-gradient':{},'react-native-reanimated':{},'react/jsx-runtime':{}});
 const rows=Array.from({length:8},(_,i)=>({y:i*100,height:100,start:100000,end:101000}));
 const w={visualActiveLineStartIndex:3,visualActiveLineEndIndex:3,focusLineIndex:3};
 rows[5]={...rows[5],y:0,height:0};
 let region=api.sharedBlurRegion(rows,w,0,0);
 assert.equal(region.top,300);assert.equal(region.bottom,500,'unknown lookahead protected up to real following anchor');
 rows[6]={...rows[6],height:0};rows[7]={...rows[7],height:0};
 region=api.sharedBlurRegion(rows,w,0,0);assert.equal(region.top,300);assert.equal(region.bottom,500);
 assert.equal(api.sharedBlurViewport(region,0,800).top,300,'top distant text still blurred when lower extent unknown');
 rows[3]={...rows[3],y:0,height:0};region=api.sharedBlurRegion(rows,w,0,0);
 assert.equal(region.top,-Infinity,'unknown active never uses guessed zero origin');
 assert.equal(api.hasBlurGeometry([]),false);assert.equal(api.hasBlurGeometry(rows.map(r=>({...r,height:0}))),false);
 assert.equal(api.hasBlurGeometry(rows),false,'partial geometry never enables shared context');
 assert.equal(api.hasBlurGeometry(rows.map((r,i)=>({...r,y:i*100,height:100}))),true);
 console.log('Review regressions PASS: actual metric callback rejects width/x/y/height/baseline differences; tolerance; fixed fallback height; partial missing-lookahead preserves safe blur; no geometry restores fallback; left duet excluded.');
}

// Drive measurement, track replacement, rotation and cue readiness through the list.
{
 const lyrics = [lyric(0, 1900), lyric(1000, 1950), lyric(2000, 2950)];
 const view = mountNativeLyrics({ lyrics, dev: true, fast: true });
 view.viewport();
 view.cue(1100);
 view.content();
 const rows = overlay(view.draw()).props.rows;
 const measured = view.surface.getLayout;
 view.surface.getLayout = index => index === 1 ? measured(index) : undefined;
 view.content();
 assert.equal(overlay(view.draw()), undefined);
 const window = { visualActiveLineStartIndex: 1, visualActiveLineEndIndex: 1, focusLineIndex: 1 };
 const region = view.blur.sharedBlurRegion(rows.value, window, 1100, 0);
 assert.equal(region.top, -Infinity);
 assert.equal(region.bottom, Infinity);
 for (const [time, seek] of [[100, false], [1100, true], [2100, false], [1100, true]]) {
  view.cue(time, { seek });
  assert.equal(overlay(view.draw()), undefined, 'Cue and seek cannot bypass missing geometry');
 }
 view.surface.getLayout = measured;
 view.content();
 for (const index of [0, 1, 2]) {
  view.cue(index * 1000 + 100);
  const layer = overlay(view.draw());
  const bounds = view.blur.sharedBlurRegion(rows.value, layer.props.window.value, index * 1000 + 100, 0);
  assert.ok(Number.isFinite(bounds.top) && Number.isFinite(bounds.bottom));
 }
 view.draw({ landscapeMode: true });
 view.viewport(800);
 assert.equal(overlay(view.draw()), undefined);
 assert.equal(rows.value.length, 0, 'Rotation invalidates the old snapshot');
 view.surface.getLayout = index => ({ y: index * 200, height: 200 });
 view.content();
 assert.ok(overlay(view.draw()));
 view.surface.getLayout = () => ({ y: NaN, height: 200 });
 view.content();
 assert.equal(overlay(view.draw()), undefined, 'Nonfinite geometry cannot enable the overlay');
}

for (const seek of [false, true]) {
 const songs = count => Array.from({ length: count }, (_, index) => lyric(index * 3000, index * 3000 + 2900));
 const view = mountNativeLyrics({ lyrics: songs(50), dev: true, fast: true });
 view.draw({ style: 'spicy' });
 view.viewport();
 const measured = view.surface.getLayout;
 view.surface.getLayout = index => index >= 40 && index <= 44 ? measured(index) : undefined;
 view.cue(126100);
 view.content();
 const rows = overlay(view.draw()).props.rows;
 assert.equal(view.commands.at(-1)?.index, 42, 'Old track is following line 42');
 const commandsBeforeReplacement = view.commands.length;
 view.state.currentTrack = { id: 'replacement', durationMs: 60000 };
 view.state.lyrics = songs(20);
 view.surface.getLayout = index => index <= 2 ? measured(index) : undefined;
 view.draw();
 assert.equal(rows.value.length, 0);
 assert.equal(overlay(view.draw()), undefined, 'Replacement does not inherit old readiness');
 view.content();
 assert.equal(view.commands.at(-1)?.index, 0, 'Replacement content must scroll to line zero without a new cue');
 assert.ok(view.commands.length > commandsBeforeReplacement, 'Replacement must publish a new scroll command');
 assert.ok(overlay(view.draw()), 'New line zero becomes ready without a new cue');
 view.cue(45100, { seek: true });
 view.content();
 assert.equal(overlay(view.draw()), undefined, 'Distant unmeasured seek falls back');
 const window = { visualActiveLineStartIndex: 15, visualActiveLineEndIndex: 15, focusLineIndex: 15 };
 const safe = progModule.measuredProtection(rows.value, window, 45100);
 assert.equal(safe.top, -Infinity);
 assert.equal(safe.bottom, Infinity);
 view.surface.getLayout = index => index >= 16 && index <= 17 ? measured(index) : undefined;
 view.content();
 assert.equal(overlay(view.draw()), undefined);
 view.cue(48100, { seek });
 assert.ok(overlay(view.draw()), 'Cue or seek recovers readiness from the already published snapshot');
}
console.log('Shared blur layout, track replacement, seek and cue recovery passed through the live list.');
