// Measurement correctness and release parity. Mock hosts are not device evidence.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const expected = require('./fixtures/test-contracts/arrival-release.json');
const { buildSync } = require('esbuild');
const root = path.resolve(__dirname, '..');
const directory = path.join(root, 'components/lyrics/native');
function build(file, dev, original, extra = '') {
  return buildSync({ stdin: { contents: (original ?? fs.readFileSync(file, 'utf8')) + extra, resolveDir: path.dirname(file), loader: 'tsx' },
    bundle: true, platform: 'node', format: 'cjs', write: false, minifySyntax: true, define: { __DEV__: String(dev) },
    external: ['react', 'react/jsx-runtime', 'react-native-reanimated', 'react-native-worklets', '@shopify/react-native-skia'] }).outputFiles[0].text;
}
function evaluate(code, modules, globals = {}) {
  const module = { exports: {} };
  vm.runInNewContext(code, { module, exports: module.exports, setTimeout, clearTimeout, performance, console, ...globals,
    require: name => { assert.ok(name in modules, `unmocked ${name}`); return modules[name]; } });
  return module.exports;
}
function hooks() {
  const slots = [], effects = [], calls = []; let cursor = 0;
  const memo = (factory, deps) => {
    const index = cursor++, old = slots[index];
    if (!old || !deps || deps.some((value, i) => !Object.is(value, old.deps[i]))) slots[index] = { deps, value: factory() };
    return slots[index].value;
  };
  const react = { memo: fn => fn, createContext: value => ({ value }), useContext: context => { calls.push('context'); return context.value; },
    useMemo: (fn, deps) => { calls.push('memo'); return memo(fn, deps); },
    useCallback: (fn, deps) => { calls.push('callback'); return memo(() => fn, deps); },
    useEffect(fn, deps) { calls.push('effect'); memo(() => { effects.push(() => { const cleanup = fn(); return cleanup; }); return 0; }, deps); },
    createElement: (type, props, children) => ({ type, props: { ...props, children } }),
  };
  // Effects own cleanup cells independent of memo; run old cleanup before setup.
  react.useEffect = (fn, deps) => {
    calls.push('effect'); const index = cursor++, old = slots[index];
    if (!old || deps.some((value, i) => !Object.is(value, old.deps[i]))) {
      const cell = { deps }; slots[index] = cell;
      effects.push(() => { old?.cleanup?.(); cell.cleanup = fn(); });
    }
  };
  return { react, calls, memo, begin() { cursor = 0; }, commit() { while (effects.length) effects.shift()(); },
    unmount() { for (const cell of slots) cell?.cleanup?.(); } };
}
function pictureDriver(dev) {
  const h = hooks(), queue = [], frames = [], rnCalls = [], commandFrames = [];
  const measurementCells=[];
  let mutables = 0, shared = 0, pictures = 0, paintCreates = 0, filters = 0, shaders = 0;
  const mutable = value => ({ value, modify(fn) { this.value = fn(this.value); } });
  const paintState = new WeakMap();
  const paint = () => {
    paintCreates++;
    const state = {};
    const setters = {};
    for (const property of ['AntiAlias', 'BlendMode', 'Color', 'Alphaf', 'Shader', 'ImageFilter']) {
      setters['set' + property] = value => { state[property] = value; };
    }
    paintState.set(setters, state);
    return setters;
  };
  const skia = { XYWHRect: (x,y,width,height) => ({x,y,width,height}), Paint: paint, Color: value => value,
    ImageFilter: { MakeBlur: (...args) => { filters++; return { blur: args }; } },
    Shader: { MakeLinearGradient: (...args) => { shaders++; return { gradient: args }; } } };
  const createPicture = (draw, bounds) => {
    pictures++;
    const commands = [];
    // Snapshot paint arguments when Skia would consume them, before a later
    // draw mutates the reusable paint. Round subpixel values to six decimals.
    draw(new Proxy({}, { get: (_, name) => (...args) => {
      commands.push(JSON.parse(JSON.stringify([name, ...args], (_, value) =>
        paintState.get(value) ?? (typeof value === 'number' && Number.isFinite(value) ? Number(value.toFixed(6)) : value))));
    } }));
    commandFrames.push({ bounds: { ...bounds }, commands });
    return { picture: pictures };
  };
  const modules = { react: h.react, 'react/jsx-runtime': { jsx: (type, props) => ({type,props}) },
    '@shopify/react-native-skia': { Skia: skia, createPicture, Picture:'Picture', BlendMode:{SrcIn:5,SrcOver:3}, ClipOp:{Intersect:0}, TileMode:{Clamp:0,Decal:1} },
    'react-native-reanimated': {
      makeMutable(value) { mutables++; const cell=mutable(value);measurementCells.push(cell);return cell; },
      useSharedValue(value) { h.calls.push('shared'); return h.memo(() => { shared++; return mutable(value); }, []); },
      useFrameCallback(fn) { h.calls.push('frame'); const frame = h.memo(() => { const frame = { active:false }; frames.push(frame); return frame; }, []); frame.fn = fn;
        return h.memo(() => ({ setActive(value) { frame.active = value; } }), []); },
    },
    'react-native-worklets': { scheduleOnUI: (fn,...args) => queue.push(() => fn(...args)), scheduleOnRN: (fn,...args) => { rnCalls.push(fn.name); fn(...args); } },
  };
  const extra = '\nexport { startArrivalCapture, stopArrivalCapture, beginArrival, flushArrivalUiCounts, snapshotArrivalCapture, registerArrivalUiReader, requestArrivalUiSample, receiveArrivalUiSample } from "@/lib/lyrics-arrival-trace";';
  const api = evaluate(build(path.join(directory, 'native-glyph-picture.tsx'), dev, undefined, extra), modules, dev ? {} : {
    performance: { now() { throw new Error('release picture read the measurement clock'); } },
  });
  const rect = {x:0,y:0,width:20,height:24};
  const words = [{ word:{text:'sing',start:0,end:1000,offset:0,letters:['s','i','n','g'],emphasized:false,joined:false},
    rects:[rect],letters:[],revealRects:[rect],width:20,before:0,clips:[{}],pictures:[{}],emojiMask:[false],
    runs:[[{glyphs:[1],positions:[{x:0,y:20}],font:{}}]] }];
  const props = { words,width:100,height:24,position:{value:0},active:{value:true},spicy:true,background:false,fontSize:36,lineEnd:1000,
    lineMotion:{value:{dark:.2,bright:.8}} };
  return { api, props, h, rnCalls, commandFrames, measurementCells, queue,
    render(next={}) { Object.assign(props,next); h.begin(); const tree=api.NativeGlyphPicture(props); h.commit(); return tree; },
    tick(time) { props.position.value=time; props.lineMotion.value={...props.lineMotion.value,dark:.2+time/10000};
      for(const frame of frames) if(frame.active) frame.fn({timeSincePreviousFrame:16}); },
    drain() { while(queue.length) queue.shift()(); },
    async flush() { const pending=api.flushArrivalUiCounts(); this.drain(); return pending; },
    stats:()=>({mutables,shared,frames:frames.length,pictures,paintCreates,filters,shaders}),
  };
}
function releaseWords() {
  return [
    { text: 'sing', start: 100, end: 500, x: 12, y: 3, width: 24, glyph: 21 },
    { text: 'again', start: 550, end: 1000, x: 43, y: 5, width: 37, glyph: 34 },
  ].map(({ text, start, end, x, y, width, glyph }, index) => {
    const rect = { x, y, width, height: 24 };
    return {
      word: { text, start, end, offset: index, letters: [...text], emphasized: false, joined: false },
      rects: [rect], letters: [], revealRects: [rect], width, before: index ? 31 : 0,
      clips: [{ rect }], pictures: [{ glyphPicture: glyph }], emojiMask: [false],
      runs: [[{ glyphs: [glyph, glyph + 1], positions: [{ x, y: y + 19 }, { x: x + 8, y: y + 19 }], font: { fixture: 'lead' } }]],
    };
  });
}
function releasePaint(style) {
  const release = pictureDriver(false);
  release.api.startArrivalCapture();
  const owner = release.api.beginArrival({}, 'release');
  release.render({ words: releaseWords(), spicy: style === 'spicy', arrivalOwner: owner, arrivalGeneration: 1 });
  const phases = { mount: release.commandFrames.slice() };
  for (const [phase, time, active] of [['before', 0, true], ['first-word', 300, true],
    ['second-word', 800, true], ['after', 1200, true], ['inactive', 1250, false]]) {
    const start = release.commandFrames.length;
    release.props.active.value = active;
    release.tick(time);
    phases[phase] = release.commandFrames.slice(start);
  }
  return { release, phases };
}
// Decorate the host Skia boundary before the bundled voice imports it.
function observeParagraphs(load) {
  return name => {
    const dependency = load(name);
    if (name !== '@shopify/react-native-skia') return dependency;
    const skia = dependency.Skia;
    return { ...dependency, Skia: { ...skia, ParagraphBuilder: { Make(style, fonts) {
      const builder = skia.ParagraphBuilder.Make(style, fonts);
      const buildParagraph = builder.build.bind(builder);
      builder.build = () => {
        const paragraph = buildParagraph();
        const layout = paragraph.layout.bind(paragraph);
        paragraph.layout = width => {
          layout(width);
          paragraph.metrics = { width, height: paragraph.getHeight() };
        };
        paragraph.textStyle = style;
        return paragraph;
      };
      return builder;
    } } } };
  };
}
function translationDrawing(tree, text, ancestors = []) {
  if (!tree || typeof tree !== 'object') return undefined;
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const result = translationDrawing(child, text, ancestors);
      if (result) return result;
    }
    return undefined;
  }
  const { children, ...props } = tree.props ?? {};
  if (tree.type === 'Paragraph' && props.paragraph?.text === text) {
    const { x, y, width, paragraph } = props;
    // The translation is a declarative Skia paragraph. Capture its placement,
    // style, and any enclosing clip, mask, transform, or paint layer.
    return JSON.parse(JSON.stringify({ text, x, y, width, metrics: paragraph.metrics,
      textStyle: paragraph.textStyle, ancestors }));
  }
  const { style, clip, mask, transform, origin, layer, invertClip, opacity } = props;
  return translationDrawing(children, text, [...ancestors,
    { type: tree.type, style, clip, mask, transform, origin, layer, invertClip, opacity }]);
}
function releaseTranslation(createVoiceHarness, code, spicy, arrivalContextModule) {
  const observedCode = `require = (${observeParagraphs.toString()})(require);
    performance = { now() { throw new Error('release voice read the measurement clock'); } };
    ${code}`;
  const harness = createVoiceHarness(observedCode, spicy, { arrivalContextModule });
  const word = releaseWords()[0].word;
  const voice = {
    words: [{ text: word.text, starts: [word.start], ends: [word.end], weights: [word.text.length] }],
    paintWords: [word], paintText: word.text, start: word.start, end: word.end,
    translation: 'translation: cantamos',
  };
  const position = { value: 0 }, lineActive = { value: true }, blur = { value: 4 };
  const render = () => harness.render(voice, { position, lineActive, blur });
  render().props.onLayout({ nativeEvent: { layout: { width: 240 } } });
  const phases = {};
  for (const [phase, time, active] of [['before', 0, true], ['singing', 300, true],
    ['after', 800, true], ['inactive', 850, false]]) {
    position.value = time;
    lineActive.value = active;
    phases[phase] = translationDrawing(render(), voice.translation);
    assert.ok(phases[phase], `populated translation is drawn in ${phase}`);
  }
  harness.unmount();
  return phases;
}
(async () => {
  for (const style of ['amll', 'spicy']) {
    const { release, phases } = releasePaint(style);
    for (const [phase, drawings] of Object.entries(phases)) {
      assert.deepEqual(drawings, expected.picture[style][phase], `release ${style} ${phase} canvas geometry and paint`);
    }
    assert.equal(release.stats().mutables, 0, 'release allocates no measurement cells');
    assert.equal(release.rnCalls.length, 0, 'release schedules no measurement JS traffic');
    assert.equal(release.queue.length, 0, 'release schedules no measurement UI traffic');
    assert.equal(await release.flush(), undefined, 'release exposes no capture');
    assert.equal(release.measurementCells.length, 0);
  }

  const d=pictureDriver(true); d.api.startArrivalCapture();
  const a=d.api.beginArrival({},'a'), b=d.api.beginArrival({},'b');
  d.render({arrivalOwner:a,arrivalGeneration:1});d.tick(100);d.tick(200);
  assert.equal(d.api.snapshotArrivalCapture().counters.firstPicturePublications,1);
  const aCounts=(await d.flush()).uiCounts;
  assert.equal(aCounts.totals.pictureBuilds,2);assert.equal(aCounts.complete,true);
  // Recycle and draw before the old owner's asynchronous retirement sample.
  d.render({arrivalOwner:b}); d.tick(300);d.drain();
  assert.equal(d.api.snapshotArrivalCapture().counters.firstPicturePublications,2);
  d.render({arrivalGeneration:2});d.tick(400);
  d.render({width:120});d.tick(500);
  d.render({words:[...d.props.words]});d.tick(600);
  let snapshot=await d.flush();
  assert.equal(snapshot.counters.firstPicturePublications,5,'owner, generation, geometry and words each reset first-record scope');
  assert.equal(snapshot.uiCounts.totals.pictureBuilds,6,'all dynamic builds, not just five first reports');
  assert.equal(snapshot.uiCounts.owners.length,5);
  const pictureEpochs=snapshot.records.filter(r=>r.pictureEpoch!==undefined).map(r=>r.pictureEpoch);
  assert.equal(new Set(pictureEpochs).size,5,'first-record events join distinct geometry epochs to scoped UI samples');
  assert.equal(snapshot.uiCounts.owners[0].packet,a.packet);
  assert.equal(snapshot.uiCounts.owners[0].totals.pictureBuilds,2,'retirement reads old cell after new owner draws');
  assert.equal(snapshot.uiCounts.totals.paintConstructors,d.stats().paintCreates);
  assert.equal(snapshot.uiCounts.totals.blurFilterConstructors,d.stats().filters);
  assert.equal(snapshot.uiCounts.totals.shaderConstructors,d.stats().shaders);
  const same=await d.flush();assert.equal(same.uiCounts.totals.pictureBuilds,6,'repeated flush never double counts');
  const jsBefore=d.rnCalls.length;for(let i=0;i<20;i++)d.tick(650+i);
  assert.equal(d.rnCalls.length,jsBefore,'no per-frame measurement JS traffic');
  assert.equal((await d.flush()).uiCounts.totals.pictureBuilds,26);
  d.api.startArrivalCapture();d.drain();assert.equal(d.api.snapshotArrivalCapture().uiCounts.totals.pictureBuilds,0);
  const c=d.api.beginArrival({},'c');d.render({arrivalOwner:c});d.tick(800);d.drain();
  snapshot=await d.flush();assert.equal(snapshot.counters.firstPicturePublications,1);
  assert.equal(snapshot.uiCounts.totals.pictureBuilds,1,'old captures never enter new totals');
  d.h.unmount();d.drain();assert.equal((await d.flush()).uiCounts.liveReaders,0);

  const idle=pictureDriver(true);idle.api.startArrivalCapture();
  const idleA=idle.api.beginArrival({},'idle-a'),idleB=idle.api.beginArrival({},'idle-b');
  idle.render({arrivalOwner:idleA,arrivalGeneration:1,active:{value:false}});
  for(let i=0;i<100;i++)idle.tick(0);
  const idleBuilds=idle.stats().pictures, idleFirst=idle.api.snapshotArrivalCapture().counters.firstPicturePublications;
  idle.render({arrivalOwner:idleB});idle.tick(0);
  assert.equal(idle.stats().pictures,idleBuilds,'ownership observation must not force an idle picture rebuild');
  assert.equal(idle.api.snapshotArrivalCapture().counters.firstPicturePublications,idleFirst);
  idle.props.active.value=true;idle.tick(200);
  assert.equal(idle.api.snapshotArrivalCapture().counters.firstPicturePublications,idleFirst+1,'new owner reports its next actual record');
  await idle.flush();idle.api.stopArrivalCapture();idle.drain();
  const stoppedBuilds=idle.measurementCells.at(-1).value.pictureBuilds, drawings=idle.stats().pictures;
  idle.tick(400);idle.tick(500);
  assert.ok(idle.stats().pictures>drawings,'capture stop does not stop original drawing');
  assert.equal(idle.measurementCells.at(-1).value.pictureBuilds,stoppedBuilds,'capture stop disables UI measurement accumulation');
  idle.h.unmount();idle.drain();

  // Release adapters must not invoke any React hook or native scheduler.
  const contextFile=path.join(root,'lib/lyrics-arrival-context.ts');
  const fail=()=>{throw Error('production measurement hook or scheduler');};
  const releaseAdapters=evaluate(build(contextFile,false),{react:new Proxy({},{get:()=>fail})});
  releaseAdapters.useArrivalVoice();releaseAdapters.useArrivalIdentity();releaseAdapters.useArrivalGeometry();
  const normalize=node=>typeof node==='function'?'function':Array.isArray(node)?Array.from(node,normalize):node&&typeof node==='object'?Object.fromEntries(Object.entries(node).map(([key,value])=>[key,normalize(value)])):node;
  const {createVoiceHarness,bundle}=require('./check-native-translation-toggle.cjs');
  const voiceFile=path.join(directory,'native-skia-voice.tsx');
  for(const spicy of [false,true]) {
    const after=createVoiceHarness(bundle(fs.readFileSync(voiceFile,'utf8')),spicy,{arrivalContextModule:releaseAdapters});
    const voice={words:[],paintWords:[],paintText:'',start:0,end:100,translation:''};
    after.render(voice).props.onLayout({nativeEvent:{layout:{width:240}}});
    assert.deepEqual(normalize(after.render(voice)),expected.voice[spicy], 'release voice layout and paint properties');
    const style = spicy ? 'spicy' : 'amll';
    const phases = releaseTranslation(createVoiceHarness, bundle(fs.readFileSync(voiceFile, 'utf8')), spicy, releaseAdapters);
    for (const [phase, drawing] of Object.entries(phases)) {
      assert.deepEqual(drawing, expected.translation[style][phase], `release ${style} ${phase} translation placement and paint`);
    }
  }
  const {harness}=require('./check-native-translation-scroll.cjs');
  const viewFile=path.join(directory,'native-lyrics-view.tsx');
  const compileView=source=>buildSync({jsx:'automatic',stdin:{contents:source,resolveDir:directory,loader:'tsx'},bundle:true,platform:'node',format:'cjs',write:false,external:['*'],define:{__DEV__:'false'},minifySyntax:true}).outputFiles[0].text;
  function releaseListLayout(tree) {
    const types = [];
    while (tree && tree.props) {
      types.push(tree.type);
      const props = tree.props;
      if (tree.type === 'FlashList' || tree.type === 'FlatList') {
        return normalize({ types, padding: props.contentContainerStyle,
          rows: props.data.map(row => [row.index, row.lead.paintText, row.lead.start, row.lead.end]) });
      }
      tree = props.children;
    }
    throw new Error('release list is missing');
  }
  for(const style of ['amll','spicy'])for(const list of ['flash','flat']) {
    const after=harness(style,list,{code:compileView(fs.readFileSync(viewFile,'utf8')),arrivalContextModule:releaseAdapters});
    assert.deepEqual(releaseListLayout(after.treeSnapshot()),expected.view[style+':'+list],'release native tree has no trace wrapper');
  }
  let contextApi, fontProvider = {};
  const contextExtra = '\nexport { startArrivalCapture, stopArrivalCapture, beginArrival, arrivalSpan, arrivalEvent, snapshotArrivalCapture, arrivalCounter, arrivalNow, arrivalProduced } from "./lyrics-arrival-trace";';
  const devView=buildSync({jsx:'automatic',stdin:{contents:fs.readFileSync(viewFile,'utf8'),resolveDir:directory,loader:'tsx'},bundle:true,platform:'node',format:'cjs',write:false,external:['*'],define:{__DEV__:'true'}}).outputFiles[0].text;
  const devHost=harness('spicy','flash',{code:devView,dev:true,fontProvider:()=>fontProvider,arrivalContextFactory(react,state){
    contextApi=evaluate(build(contextFile,true,undefined,contextExtra),{react});
    contextApi.startArrivalCapture();contextApi.beginArrival(state.lyrics,'fixture');return contextApi;
  }});
  const initial=contextApi.snapshotArrivalCapture();
  const initialOrigin=initial.records.filter(r=>r.stage==='stage-producer-attribution').at(-1);
  const modelCalls=initial.counters.modelCalls, cueCalls=initial.counters.cueBuilds;
  devHost.viewport(650);
  const resized=contextApi.snapshotArrivalCapture();
  const resizedOrigin=resized.records.filter(r=>r.stage==='stage-producer-attribution').at(-1);
  assert.notEqual(resizedOrigin.generation,initialOrigin.generation,'geometry gets a distinct observation generation');
  assert.equal(resizedOrigin.producers.model,initialOrigin.producers.model);
  assert.equal(resizedOrigin.producers.cues,initialOrigin.producers.cues);
  assert.equal(resized.counters.modelCalls,modelCalls);assert.equal(resized.counters.cueBuilds,cueCalls);
  fontProvider = {};devHost.render({fontScale:1.1});
  const fontChanged=contextApi.snapshotArrivalCapture();
  const fontOrigin=fontChanged.records.filter(r=>r.stage==='stage-producer-attribution').at(-1);
  assert.notEqual(fontOrigin.generation,resizedOrigin.generation);
  assert.equal(fontOrigin.producers.model,initialOrigin.producers.model);
  assert.equal(fontChanged.counters.modelCalls,modelCalls);assert.equal(fontChanged.counters.cueBuilds,cueCalls);
  devHost.state.lyrics=JSON.parse(JSON.stringify(devHost.state.lyrics));
  contextApi.beginArrival(devHost.state.lyrics,'fixture');devHost.render();
  const replaced=contextApi.snapshotArrivalCapture();
  assert.equal(replaced.counters.modelCalls,modelCalls+1);assert.equal(replaced.counters.cueBuilds,cueCalls+1);
  // Bounded live registry: saturation makes exports incomplete, never a zero baseline.
  d.api.startArrivalCapture();const bounded=d.api.beginArrival({},'bounded');
  for(let i=0;i<513;i++)d.api.registerArrivalUiReader(bounded,10000+i,()=>Promise.resolve());
  const saturated=await d.flush();assert.equal(saturated.uiCounts.complete,false);
  assert.equal(saturated.uiCounts.droppedOwners,1);assert.equal(saturated.uiCounts.liveReaders,512);
  const {compare}=require('./compare-lyrics-arrival-counts.cjs');
  const meta={schema:1,counterSchema:1,buildMode:'development',runId:'review-unit',sourceSha:'a'.repeat(40),fixtureSha:'b'.repeat(40),instrumentationSha:'c'.repeat(40),configuration:'spicy',scenario:'cold',counters:snapshot.counters,uiCounts:snapshot.uiCounts};
  const paired=compare({...meta,variant:'baseline'},{...meta,variant:'candidate'});
  assert.equal(paired.uiMetrics.pictureBuilds.delta,0);
  assert.equal(compare({...meta,variant:'baseline'},{...meta,variant:'candidate',uiCounts:saturated.uiCounts}).uiMetrics,undefined);
  const timers=new Map();let timerSequence=0;
  const timeoutTrace=evaluate(build(path.join(root,'lib/lyrics-arrival-trace.ts'),true),{}, {
    setTimeout(fn){const id=++timerSequence;timers.set(id,fn);return id;}, clearTimeout(id){timers.delete(id);}
  });
  timeoutTrace.startArrivalCapture();const timeoutOwner=timeoutTrace.beginArrival({},'timeout');
  timeoutTrace.registerArrivalUiReader(timeoutOwner,1,()=>timeoutTrace.requestArrivalUiSample(()=>{}));
  const timeoutFlush=timeoutTrace.flushArrivalUiCounts();for(const fn of [...timers.values()])fn();
  const timeoutResult=await timeoutFlush;
  assert.equal(timeoutResult.uiCounts.complete,false);assert.equal(timeoutResult.uiCounts.timeouts,1);
  timeoutTrace.receiveArrivalUiSample(timeoutOwner,1,1,{pictureBuilds:99,paintConstructors:0,blurFilterConstructors:0,shaderConstructors:0},1);
  assert.equal(timeoutTrace.snapshotArrivalUiCounts().totals.pictureBuilds,0,'timed-out replies cannot resurrect counts');
  timeoutTrace.startArrivalCapture();const historyOwner=timeoutTrace.beginArrival({},'history');
  for(let i=0;i<2049;i++) await timeoutTrace.requestArrivalUiSample(request=>timeoutTrace.receiveArrivalUiSample(historyOwner,i,1,{pictureBuilds:1,paintConstructors:0,blurFilterConstructors:0,shaderConstructors:0},request));
  assert.equal(timeoutTrace.snapshotArrivalUiCounts().owners.length,2048);
  assert.equal(timeoutTrace.snapshotArrivalUiCounts().droppedOwners,1);
  assert.equal((await timeoutTrace.flushArrivalUiCounts()).uiCounts.complete,false);
  let voiceApi, clockReads = 0;
  const voiceExtra = '\nexport * from "./lyrics-arrival-trace";';
  const voiceHarness=createVoiceHarness(bundle(fs.readFileSync(voiceFile,'utf8')),true,{dev:true,arrivalContextFactory(react){
    voiceApi=evaluate(build(contextFile,true,undefined,voiceExtra),{react},{performance:{now(){clockReads++;return clockReads;}}});
    return voiceApi;
  }});
  voiceApi.startArrivalCapture();const voiceA=voiceApi.beginArrival({},'voice-a'),voiceB=voiceApi.beginArrival({},'voice-b');
  voiceApi.LyricsArrivalContext.value={handle:voiceA,generation:1};
  const retainedVoice={words:[],paintWords:[],paintText:'',start:0,end:100,translation:'translation'};
  voiceHarness.render(retainedVoice).props.onLayout({nativeEvent:{layout:{width:240}}});voiceHarness.render(retainedVoice);
  const initialShapes=voiceHarness.counters.glyphShapePasses;
  voiceApi.LyricsArrivalContext.value={handle:voiceA,generation:2};voiceHarness.render(retainedVoice);
  voiceApi.LyricsArrivalContext.value={handle:voiceB,generation:3};voiceHarness.render(retainedVoice);
  const voiceRecords=voiceApi.snapshotArrivalCapture().records;
  assert.equal(voiceRecords.filter(r=>r.stage==='voice-component-mounted').length,1);
  assert.equal(voiceRecords.filter(r=>r.stage==='voice-component-unmounted').length,0);
  assert.equal(voiceHarness.counters.glyphShapePasses,initialShapes,'new observation owner does not force shaping');
  const reused=voiceRecords.filter(r=>r.stage==='voice-stage-attribution'&&r.packet===voiceB.packet&&r.reuse.stage==='main-shape').at(-1);
  assert.equal(reused.reuse.producerPacket,voiceA.packet);assert.equal(reused.reuse.producerGeneration,1);assert.equal(reused.reuse.reused,true);
  voiceHarness.unmount();
  assert.equal(voiceApi.snapshotArrivalCapture().records.filter(r=>r.stage==='voice-component-unmounted').length,1);
  voiceApi.stopArrivalCapture();clockReads=0;
  voiceApi.arrivalEvent(voiceA,1,'disabled');voiceApi.arrivalNow(voiceA);
  voiceHarness.render(retainedVoice,{fontSize:40});assert.equal(clockReads,0,'disabled instrumentation does not read clocks even on fresh layout/shaping');
  contextApi.stopArrivalCapture();devHost.render();
  const disabledContext=devHost.treeSnapshot().props.children.props.value;
  devHost.viewport(700);fontProvider={};devHost.render({fontScale:1.4});
  assert.equal(devHost.treeSnapshot().props.children.props.value,disabledContext,'inactive geometry changes preserve context value identity');
  console.log('review regressions passed: recycled UI epochs, complete dynamic counts, retirement/flush/capture isolation, no per-frame JS and release layout/paint and measurement isolation; mocked hosts only');
})().catch(error=>{console.error(error);process.exitCode=1;});
