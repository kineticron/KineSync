import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
const baseline = process.env.SPOTIFY_RECOVERY_BASELINE;
const plugins = baseline ? [{ name: 'review-baseline', setup(b) { b.onLoad({ filter: /spotify-detector\/client\.ts$/ }, args => ({ contents: execFileSync('git', ['show', `${baseline}:ExpoLyrics/lib/spotify-detector/client.ts`], { encoding: 'utf8' }), loader: 'ts', resolveDir: args.path.slice(0, args.path.lastIndexOf('/')) })); } }] : [];
const bundle = await build({ stdin: { contents: `export * from './lib/spotify-detector/client'; export {bootstrap} from './lib/spotify-detector/bootstrap'; export * from './lib/spotify-detector/health';`, resolveDir: process.cwd() }, plugins, bundle: true, platform: 'node', format: 'esm', write: false });
const { SpotifyDetector, bootstrap, spotifyHealthMessage } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString('base64')}`);
const flush = async () => { for (let n = 0; n < 60; n++) await Promise.resolve(); };
const deferred = () => { let resolve, reject; const promise = new Promise((a,b) => { resolve=a; reject=b; }); return { promise, resolve, reject }; };
const uri = 'spotify:track:4uLU6hMCjMI75M1A2tKUQC';
const state = (device = 'phone', track = uri, timestamp = 1900000000000) => ({ active_device_id: device, player_state: { timestamp, position_as_of_timestamp: 1000, duration: 100000, is_playing: true, track: { uri: track } } });
class Clock {
  mono = 0; wall = 1900000000000; next = 0; timers = new Map();
  set = (fn, ms, interval = false) => { const id = ++this.next; this.timers.set(id, { fn, at: this.mono + ms, interval: interval ? ms : 0 }); return id; };
  clear = id => this.timers.delete(id);
  async advance(ms) {
    const end = this.mono + ms;
    for (;;) {
      const entry = [...this.timers].filter(([,t]) => t.at <= end).sort((a,b) => a[1].at-b[1].at || a[0]-b[0])[0];
      if (!entry) break;
      const [id,t] = entry; const elapsed=t.at-this.mono; this.mono=t.at; this.wall+=elapsed;
      if (t.interval) t.at+=t.interval; else this.timers.delete(id);
      t.fn(); await flush();
    }
    this.wall+=end-this.mono; this.mono=end; await flush();
  }
}
function seeded(seed) { let value = seed >>> 0; return () => { value = (Math.imul(value, 1664525) + 1013904223) >>> 0; return value / 2 ** 32; }; }
function setup(random = () => 0.5, httpSession = false) {
  const clock=new Clock(), sockets=[], requests=[], health=[], samples=[];
  let needed=0, captureId, response = { status: 200, body: state() };
  class Socket {
    readyState=0; sent=[]; pongs=true;
    constructor(url){this.url=url;sockets.push(this);}
    send(value){this.sent.push(value);if(this.pongs && JSON.parse(value).type==='ping')this.event({type:'pong'});}
    close(){this.readyState=3;} // intentionally never emits native close
    open(){this.readyState=1;this.onopen?.();}
    event(value){this.onmessage?.({data:JSON.stringify(value)});}
  }
  const runtime={wall:()=>clock.wall,mono:()=>clock.mono,random,
    socket:url=>new Socket(url), setTimeout:(fn,ms)=>clock.set(fn,ms),clearTimeout:clock.clear,
    setInterval:(fn,ms)=>clock.set(fn,ms,true),clearInterval:clock.clear,
    fetch:async (url,options)=>{
      requests.push({url,...options});
      const r=typeof response==='function'?await response(url,options):response;
      return { status:r.status, ok:r.status>=200&&r.status<300, headers:new Headers(r.headers),
        arrayBuffer:async()=> r.bodyPromise ? await r.bodyPromise : new TextEncoder().encode(JSON.stringify(r.body??{})).buffer };
    }};
  const d=new SpotifyDetector({httpSession,sample:s=>samples.push(s),status(){},sessionNeeded:id=>{captureId=id;needed++;},authenticated(){},ready(){},health:h=>health.push(h)},runtime);
  const capture=(e,id=captureId)=>d.capture(JSON.stringify(e),'https://open.spotify.com/',id);
  const credentials=(token='valid',clientToken)=>capture({type:'credentials',authenticated:true,token,clientToken,expiresAt:clock.wall+3600000});
  const recapture=(token='renewed',clientToken)=> {
    capture({type:'observerEndpoint',url:'https://spclient.spotify.com/connect-state/v1/devices/observer'});
    capture({type:'socket',url:'wss://dealer.spotify.com/'});
    credentials(token,clientToken);
  };
  const start=(token='valid',clientToken)=>{d.setEnabled(true);recapture(token,clientToken);};
  const identify=async(id=`id-${sockets.length}`)=>{const ws=sockets.at(-1);ws.open();ws.event({headers:{'Spotify-Connection-Id':id}});await flush();return ws;};
  const posts=()=>requests.filter(r=>r.method==='POST');
  return {d,clock,sockets,requests,health,samples,capture,credentials,recapture,start,identify,posts,set response(r){response=r;},get needed(){return needed;},get captureId(){return captureId;}};
}
let cases=0, baselineFailures=0;
async function check(name,fn){
 if(baseline && !name.startsWith('review:')) return;
 if(process.env.SPOTIFY_RECOVERY_FILTER && !name.includes(process.env.SPOTIFY_RECOVERY_FILTER)) return;
 try { await fn();cases++;console.log(`PASS ${name}`); }
 catch(error) { if(!baseline)throw error;baselineFailures++;console.log(`FAIL ${name}: ${error.message}`); }
}
async function allDisabled(h){const n=h.posts().length;for(const type of ['toggle','next','previous','seek'])await assert.rejects(h.d.control({type,positionMs:20}));assert.equal(h.posts().length,n);}
for (const stage of ['headers', 'body']) await check(`native HTTP transport command deadline stays fixed after reconnects (${stage})`, async () => {
 const h = setup(undefined, true);
 const pending = deferred();
 try {
  h.start();
  h.sockets[0].onerror();
  h.recapture();
  assert.equal(h.d.health.attempt, 1);
  await h.clock.advance(5001);
  assert.equal(h.d.socket, h.sockets[1], 'native observation can outlive the original five seconds');
  await h.identify();
  h.response = (_url, options) => options.method === 'POST'
   ? stage === 'headers' ? pending.promise : { status: 200, bodyPromise: pending.promise }
   : { status: 200, body: state() };
  const rejected = assert.rejects(h.d.control({ type: 'next' }), /outcome unknown/);
  await h.clock.advance(4999);
  assert.equal(h.posts().length, 1);
  assert.equal(h.posts()[0].signal.aborted, false);
  await h.clock.advance(1);
  await rejected;
  assert.equal(h.posts()[0].signal.aborted, true);
  assert.equal(h.posts().length, 1, 'uncertain commands are never retransmitted');
 } finally { h.d.clear(); }
});

await check('native HTTP acquisition honors Retry-After and rejects obsolete session completion', async () => {
 const h = setup(undefined, true);
 try {
  h.d.setEnabled(true);
  const retired = h.captureId;
  h.d.failHttpSession(retired, { headers: new Headers({ 'retry-after': '17' }) });
  assert.equal(h.d.health.phase, 'rateLimited');
  assert.equal(h.d.health.retryNotBeforeWall - h.clock.wall, 17_000);
  const session = { token: 'fixture', expiresAt: h.clock.wall + 3600_000,
   dealer: 'wss://edge-dealer.g2.spotify.com/', spclient: 'https://edge-spclient.spotify.com' };
  h.d.completeHttpSession(retired, session);
  await h.clock.advance(16_999);
  assert.equal(h.sockets.length, 0);
  assert.equal(h.captureId, retired);
  await h.clock.advance(1);
  assert.notEqual(h.captureId, retired);
  h.d.completeHttpSession(retired, null);
  assert.equal(h.d.health.phase, 'renewingSession');
  h.d.completeHttpSession(h.captureId, session);
  await h.identify();
  assert(h.d.health.controlsEnabled);
 } finally { h.d.clear(); }
});

await check('native persisted bearer registration 403 retires it and tries one fresh acquisition', async () => {
 const h = setup(undefined, true);
 const bearer = { token: 'persisted-fixture', expiresAt: h.clock.wall + 3600_000,
  dealer: 'wss://edge-dealer.g2.spotify.com/', spclient: 'https://edge-spclient.spotify.com', fromCache: true };
 let retired = 0;
 h.d.callbacks.bearerRejected = () => { retired++; };
 try {
  h.d.setEnabled(true);
  h.d.completeHttpSession(h.captureId, bearer);
  h.response = { status: 403 };
  const old = await h.identify();
  assert.equal(old.readyState, 3);
  assert.equal(retired, 1);
  assert.equal(h.needed, 2);
  h.d.completeHttpSession(h.captureId, { ...bearer, token: 'fresh-fixture', fromCache: false });
  await h.identify();
  assert.equal(h.d.health.phase, 'denied');
  assert.equal(retired, 2);
  await h.clock.advance(120_000);
  assert.equal(h.needed, 2, 'fresh rejection terminates the credential retry');
  assert.equal(h.sockets.length, 2);
 } finally { h.d.clear(); }
});

for (const cachedStatus of [401, 403]) await check(`native fresh observer 401 preserves verified web session after cached ${cachedStatus}`, async () => {
 const h = setup(undefined, true);
 const bearer = { token: 'persisted-fixture', expiresAt: h.clock.wall + 3600_000,
  dealer: 'wss://edge-dealer.g2.spotify.com/', spclient: 'https://edge-spclient.spotify.com' };
 try {
  h.d.setEnabled(true);
  h.d.completeHttpSession(h.captureId, { ...bearer, fromCache: true });
  h.response = { status: cachedStatus };
  await h.identify();
  assert.equal(h.needed, 2);
  h.d.completeHttpSession(h.captureId, { ...bearer, token: 'fresh-verified-fixture', fromCache: false });
  h.response = { status: 401 };
  await h.identify();
  assert.equal(h.d.health.phase, 'denied');
  assert.equal(h.d.health.lastError.httpStatus, 401);
  assert(!h.health.some(health => health.phase === 'signInRequired'));
  await h.clock.advance(120_000);
  assert.equal(h.needed, 2, 'the verified fresh rejection does not loop');
 } finally { h.d.clear(); }
});

for (const phase of ['pending', 'backoff', 'rateLimited']) await check(`validated login replaces old native acquisition (${phase})`, async () => {
 const h = setup(undefined, true);
 try {
  h.d.setEnabled(true);
  if (phase === 'backoff') {
   h.d.failHttpSession(h.captureId);
   h.d.failHttpSession(h.captureId);
   assert.equal(h.d.health.phase, 'retryWait');
  } else if (phase === 'rateLimited') {
   h.d.failHttpSession(h.captureId, { headers: new Headers({ 'retry-after': '3' }) });
  }
  const needed = h.needed;
  h.d.restartAfterLogin();
  if (phase === 'rateLimited') {
   assert.equal(h.needed, needed);
   await h.clock.advance(3000);
  }
  assert.equal(h.needed, needed + 1);
  assert.equal(h.d.health.phase, 'renewingSession');
 } finally { h.d.clear(); }
});

await check('retired Dealer cannot publish playback after a successful reconnect', async () => {
 const h = setup();
 try {
  h.start();
  const retired = await h.identify();
  h.d.refresh(true);
  h.recapture('replacement');
  const current = await h.identify();
  const before = h.samples.length;
  retired.event({payloads:[state('retired-phone', 'spotify:track:0000000000000000000001', 1900000010000)]});
  await flush();
  assert.equal(h.samples.length, before, 'retired socket must not emit a user-visible sample');
  current.event({payloads:[state('current-phone', uri, 1900000011000)]});
  await flush();
  assert(h.samples.length > before, 'replacement Dealer must deliver actual playback');
  assert(h.health.at(-1).controlsEnabled, 'replacement remains usable');
 } finally { h.d.clear(); }
});

for (const boundary of ['retryWait', 'renewingSession', 'sessionNeeded']) await check(`lifetime: ${boundary} callback can dispose without leaving timers`, async () => {
 const h = setup();
 try {
  if (boundary === 'sessionNeeded') h.d.callbacks.sessionNeeded = () => h.d.clear();
  else { let disposed = false; h.d.callbacks.health = health => { if (health.phase === boundary && !disposed) { disposed = true; h.d.clear(); } }; }
  if (boundary === 'retryWait') { h.start(); h.sockets[0].onerror(); h.recapture(); h.sockets[1].onerror(); }
  else h.d.setEnabled(true);
  await flush();
  assert.equal(h.d.health.phase, 'idle');
  assert.equal(h.clock.timers.size, 0, 'disposed connection owns no retry/renewal timers');
  await h.clock.advance(120000);
  assert.equal(h.d.health.phase, 'idle');
 } finally { h.d.clear(); }
});
for (const stage of ['sending', 'awaitingConfirmation']) await check(`lifetime: auth replacement during ${stage} never replays a command`, async () => {
 const h = setup();
 try {
  h.start(); await h.identify(); const pending = deferred();
  if (stage === 'sending') h.response = () => pending.promise;
  const command = h.d.control({type:'next'});
  const settled = stage === 'sending' ? assert.rejects(command, /unknown/) : command;
  await flush();
  if (stage === 'awaitingConfirmation') await command;
  h.d.refresh(true); h.recapture('replacement');
  pending.resolve({status:204}); await settled;
  h.response = {status:200,body:state('replacement-phone')}; await h.identify();
  await h.clock.advance(5001);
  assert.equal(h.posts().length, 1); assert(h.d.health.controlsEnabled);
  assert.equal(h.d.currentTarget, 'replacement-phone');
 } finally { h.d.clear(); }
});
for(const type of ['next','previous','toggle','seek'])for(const advance of ['result','supersession'])await check(`review: ${type} Dealer ${advance} before HTTP response preserves healthy authority`,async()=>{
 const h=setup();try {
 h.start();const ws=await h.identify();const pending=deferred();h.response=()=>pending.promise;
 const command=h.d.control({type,positionMs:9000});const settled=assert.doesNotReject(command);await flush();assert.equal(h.posts().length,1);
 const observed=state('phone',advance==='supersession'||['next','previous'].includes(type)?'spotify:track:0000000000000000000001':uri,1900000001000);
 if(advance==='supersession') observed.player_state.session_id='new-session';
 if(type==='toggle') observed.player_state.is_paused=true;
 if(type==='seek') observed.player_state.position_as_of_timestamp=9000;
 ws.event({payloads:[observed]});await flush();assert.equal(h.d.health.command,'sending');await allDisabled(h);
 pending.resolve({status:204});await settled;assert.equal(h.d.health.command,'idle');assert(h.d.health.controlsEnabled);
 await h.clock.advance(5001);assert.equal(h.d.socket,ws);assert.equal(h.sockets.length,1);assert.equal(h.posts().length,1);assert.equal(h.requests.filter(r=>r.method==='PUT').length,1);assert.equal(h.d.health.attempt,0);
 } finally {h.d.clear();}
});
for(const type of ['next','seek'])await check(`review: ${type} observation during HTTP response body is retained without reconnect`,async()=>{
 const h=setup();try {h.start();const ws=await h.identify();const body=deferred();h.response={status:204,bodyPromise:body.promise};const pending=h.d.control({type,positionMs:9000});await flush();const observed=state('phone',type==='next'?'spotify:track:0000000000000000000001':uri,1900000001000);observed.player_state.position_as_of_timestamp=9000;ws.event({payloads:[observed]});body.resolve(new ArrayBuffer(0));await pending;await h.clock.advance(5001);assert.equal(h.d.health.command,'idle');assert.equal(h.d.socket,ws);assert.equal(h.sockets.length,1);assert.equal(h.posts().length,1);assert.equal(h.requests.filter(r=>r.method==='PUT').length,1);}finally{h.d.clear();}
});
await check('review: synchronous observation from awaiting-confirmation health cancels its already-owned deadline',async()=>{
 const h=setup();try{h.start();const ws=await h.identify();let entered=false;h.d.callbacks.health=health=>{if(health.command==='awaitingConfirmation'&&!entered){entered=true;const observed=state('phone',uri,1900000001000);observed.player_state.is_paused=true;ws.event({payloads:[observed]});}};await h.d.control({type:'toggle'});assert(entered);assert.equal(h.d.health.command,'idle');await h.clock.advance(5001);assert.equal(h.d.socket,ws);assert.equal(h.sockets.length,1);assert.equal(h.requests.filter(r=>r.method==='PUT').length,1);assert.equal(h.posts().length,1);}finally{h.d.clear();}
});
await check('review: fresh observation supersedes ambiguous POST outcome without reconnect or replay',async()=>{
 const h=setup();try {h.start();const ws=await h.identify();h.response=()=>new Promise(()=>{});const pending=h.d.control({type:'next'});const rejected=assert.rejects(pending,/unknown/);await flush();ws.event({payloads:[state('phone','spotify:track:0000000000000000000001',1900000001000)]});await h.clock.advance(5000);await rejected;assert.equal(h.d.health.command,'idle');assert.equal(h.d.socket,ws);assert.equal(h.sockets.length,1);assert.equal(h.posts().length,1);assert.equal(h.requests.filter(r=>r.method==='PUT').length,1);assert.equal(h.d.health.attempt,0);}finally{h.d.clear();}
});
await check('review: unrelated unchanged state is not positive toggle confirmation, but no-op reconciliation preserves transport',async()=>{
 const h=setup();try {h.start();const ws=await h.identify();const pending=deferred();h.response=()=>pending.promise;const command=h.d.control({type:'toggle'});await flush();ws.event({payloads:[state()]});pending.resolve({status:204});await command;assert.equal(h.d.health.command,'awaitingConfirmation');ws.event({payloads:[state()]});assert.equal(h.d.health.command,'awaitingConfirmation');h.response={status:200,body:state()};await h.clock.advance(5000);assert.equal(h.d.health.command,'idle');assert.equal(h.d.socket,ws);assert.equal(h.sockets.length,1);assert.equal(h.requests.filter(r=>r.method==='PUT').length,2);assert.equal(h.posts().length,1);assert.equal(h.d.health.attempt,0);}finally{h.d.clear();}
});
for (const catchesUp of [true, false]) {
 await check(`review: stale observation keeps command recovery bounded (fresh retry: ${catchesUp})`, async () => {
  const h = setup();
  try {
   h.start();
   const ws = await h.identify();
   const pending = deferred();
   h.response = () => pending.promise;
   const command = h.d.control({ type: 'toggle' });
   await flush();
   const stale = state('phone', uri, 1899999999000);
   ws.event({ payloads: [stale] });
   pending.resolve({ status: 204 });
   await command;
   assert.equal(h.d.health.command, 'awaitingConfirmation');
   h.response = { status: 200, body: stale };
   await h.clock.advance(5000);
   assert.equal(h.d.health.phase, 'registering');
   assert.equal(h.d.health.command, 'outcomeUnknown');
   assert.equal(h.d.health.controlsEnabled, false);
   assert.equal(h.d.socket, ws);
   assert.equal(h.requests.filter(r => r.method === 'PUT').length, 2);

   if (catchesUp) h.response = { status: 200, body: state('phone', uri, h.clock.wall) };
   await h.clock.advance(500);
   assert.equal(h.requests.filter(r => r.method === 'PUT').length, 3);
   if (catchesUp) {
    assert.equal(h.d.health.command, 'idle');
    assert.equal(h.d.health.controlsEnabled, true);
    assert.equal(h.d.socket, ws);
    assert.equal(h.d.health.attempt, 0);
   } else {
    await h.clock.advance(4500);
    assert.equal(h.d.health.phase, 'renewingSession', 'a second stale response cannot cancel the original deadline');
    assert.equal(h.d.socket, null);
   }
   assert.equal(h.posts().length, 1);
  } finally { h.d.clear(); }
 });
}
await check('review: no-op confirmation timeout reconciles observation once without transport penalty',async()=>{
 const h=setup();try {h.start();const ws=await h.identify();const attempt=h.d.health.attempt;await h.d.control({type:'next'});await h.clock.advance(4999);assert.equal(h.requests.filter(r=>r.method==='PUT').length,1);await h.clock.advance(1);assert.equal(h.d.health.command,'idle');assert.equal(h.d.socket,ws);assert.equal(h.sockets.length,1);assert.equal(h.posts().length,1);assert.equal(h.requests.filter(r=>r.method==='PUT').length,2);assert.equal(h.d.health.attempt,attempt);assert.equal(h.d.health.lastError,undefined);await h.clock.advance(5001);assert.equal(h.requests.filter(r=>r.method==='PUT').length,2);}finally{h.d.clear();}
});
await check('review: only failed reconciliation spends transport retry budget',async()=>{
 const h=setup();try{h.start();await h.identify();await h.d.control({type:'previous'});h.response={status:503};await h.clock.advance(5000);assert.equal(h.d.health.phase,'renewingSession');assert.equal(h.d.health.attempt,1);assert.equal(h.sockets.length,1);assert.equal(h.requests.filter(r=>r.method==='PUT').length,2);assert.equal(h.posts().length,1);h.recapture();assert.equal(h.sockets.length,2);assert.equal(h.posts().length,1);}finally{h.d.clear();}
});
for(const cancel of [false,true])await check(`review: synchronous connecting health reentry ${cancel?'cancels':'coalesces'} the whole owned attempt`,async()=>{
 const h=setup();let entered=false;try {
 h.d.callbacks.health=health=>{h.health.push(health);if(health.phase==='connecting'&&!entered){entered=true;if(cancel)h.d.clear();else {h.d.setEnabled(true);h.d.refresh(true);}}};
 h.start();await flush();assert(entered);assert.equal(h.sockets.length,1);if(cancel){assert.equal(h.d.socket,null);assert.equal(h.clock.timers.size,0);assert.equal(h.sockets[0].readyState,3);}else {assert.equal(h.d.socket,h.sockets[0]);await h.identify();assert(h.d.health.controlsEnabled);}
 }finally{h.d.clear();}assert(h.sockets.every(ws=>ws.readyState===3),'no orphan socket survives teardown');
});
await check('review: socket factory reentry cannot create an orphan attempt',async()=>{
 const h=setup();try{const factory=h.d.runtime.socket;let entered=false;h.d.runtime.socket=url=>{if(!entered){entered=true;h.d.setEnabled(true);}return factory(url);};h.start();await h.identify();assert.equal(h.sockets.length,1);assert.equal(h.d.socket,h.sockets[0]);}finally{h.d.clear();}
});
await check('review: Dealer access_token-only rotations do not change observer authority',async()=>{
 const h=setup();try{h.start();const ws=await h.identify();const generation=h.d.health.generation;const scope=h.d.lastSample.sourceClockScope;
 for(const token of ['browser-a','browser-b'])h.capture({type:'socket',url:`wss://dealer.spotify.com/?access_token=${token}#ignored`});
 assert.equal(h.d.socket,ws);assert.equal(h.sockets.length,1);assert.equal(h.d.health.generation,generation);assert.equal(h.d.lastSample.sourceClockScope,scope);assert(h.d.health.controlsEnabled);assert.equal(h.requests.filter(r=>r.method==='PUT').length,1);assert.equal(h.posts().length,0);assert.equal(new URL(ws.url).searchParams.get('access_token'),'valid');
 assert.equal(h.credentials('unsolicited-token'),false,'completed capture cannot supersede live authority');
 h.d.refresh(true);
 assert(h.credentials('actually-new-verified-token'));
 assert.equal(h.d.socket,ws);assert(h.d.health.controlsEnabled);
 assert(h.capture({type:'observerEndpoint',url:'https://new-spclient.spotify.com/connect-state/v1/devices/observer'}));
 assert.equal(h.d.socket,ws);assert(h.d.health.controlsEnabled);
 assert(h.capture({type:'socket',url:'wss://new-dealer.spotify.com/'}));
 assert.equal(h.sockets.length,2); assert.equal(ws.readyState,3); await allDisabled(h);
 assert.equal(new URL(h.sockets[1].url).searchParams.get('access_token'),'actually-new-verified-token');
 await h.identify();assert(h.d.health.controlsEnabled);
 assert.equal(h.requests.at(-1).headers.authorization,'Bearer actually-new-verified-token');
 }finally{h.d.clear();}
});
for(const body of [{},[],{player_state:{}},{player_state:[]},{player_state:{is_playing:true}},{player_state:{is_paused:true,track:{uri:'malformed'}}},{arbitrary:{player_state:{is_paused:true}}}])await check(`review: malformed/unproven registration body never establishes readiness ${JSON.stringify(body)}`,async()=>{
 const h=setup();try{h.response={status:200,body};h.start();await h.identify();assert.equal(h.d.health.observerConfirmed,false);await allDisabled(h);await h.clock.advance(5000);assert.equal(h.d.health.phase,'renewingSession');assert.equal(h.posts().length,0);}finally{h.d.clear();}
});
await check('background detaches silent socket; old callbacks and cached replay cannot enable controls',async()=>{
 const h=setup();h.start();const ws=await h.identify();const late=ws.onmessage;assert(h.d.health.controlsEnabled);
 h.d.setEnabled(false);assert.equal(h.clock.timers.size,0);h.d.setEnabled(true);assert.equal(h.d.health.phase,'connecting');assert.equal(h.sockets.length,2);await allDisabled(h);
 late({data:JSON.stringify({payloads:[state()]})});assert.equal(h.d.health.observerConfirmed,false);await h.identify();assert(h.d.health.controlsEnabled);h.d.clear();
});
for (const elapsed of [0, 1000, 30000]) await check(`review: inactive-only resume revalidates the same OPEN socket (${elapsed}ms)`,async()=>{
 const h=setup();try {
  h.start();const ws=await h.identify();const needed=h.needed;
  ws.event({payloads:[state()]});
  const contact=h.d.health.lastContactMono;
  h.d.setActivity('inactive');await h.clock.advance(elapsed);
  ws.event({type:'pong'});ws.event({payloads:[state('inactive-update')]});
  assert.equal(h.d.health.lastContactMono,contact);
  await allDisabled(h);
  const pending=deferred();h.response=()=>pending.promise;
  h.d.setActivity('active');
  assert.equal(h.d.health.phase,'registering');assert.equal(h.d.socket,ws);
  assert.equal(h.requests.length,2);assert.equal(h.needed,needed);
  ws.event({type:'pong'});await allDisabled(h);
  const next='spotify:track:0000000000000000000001';
  pending.resolve({status:200,body:state('resumed',next,h.clock.wall)});
  await flush();assert.equal(h.samples.at(-1).uri,next);assert(h.d.health.controlsEnabled);
  h.d.setActivity('active');assert.equal(h.requests.length,2,'duplicate active is a no-op');
  assert.equal(h.d.health.attempt,0);assert.equal(h.posts().length,0);
 }finally{h.d.clear();}
});
for (const stage of ['connecting','headers','body','ready']) await check(`review: explicit Retry cancels ${stage} and reconnects without waiting for timeout`,async()=>{
 const h=setup();try {
  const pending=deferred();h.start();
  const old=h.sockets.at(-1);
  if(stage==='headers')h.response=()=>pending.promise;
  if(stage==='body')h.response={status:200,bodyPromise:pending.promise};
  if(stage!=='connecting')await h.identify();
  const request=h.requests.at(-1);
  h.clock.wall+=2001;h.clock.mono+=2001;
  const before=h.clock.mono;
  h.d.refresh(true);
  assert.equal(h.clock.mono,before);
  assert.equal(old.readyState,stage==='ready'?1:3);
  assert.equal(h.sockets.length,1);assert.equal(h.d.health.observerConfirmed,stage==='ready');
  if(stage==='headers'||stage==='body')assert.equal(request.signal.aborted,true);
  const needed=h.needed;h.d.refresh(true);assert.equal(h.needed,needed,'rapid Retry remains debounced');
  h.recapture();assert.equal(h.sockets.length,2);
  const next='spotify:track:0000000000000000000002';
  h.response={status:200,body:state('fresh',next,h.clock.wall)};
  await h.identify();assert.equal(h.samples.at(-1).uri,next);assert(h.d.health.controlsEnabled);
  pending.resolve(stage==='body'?new TextEncoder().encode(JSON.stringify(state('obsolete'))).buffer:{status:200,body:state('obsolete')});
  await flush();assert.equal(h.samples.at(-1).uri,next);assert.equal(h.sockets.length,2);
  assert.equal(h.posts().length,0);
 }finally{h.d.clear();}
});
await check('review: repeated explicit Retry coalesces with the bounded session acquisition',async()=>{
 const h=setup();try {
  h.d.setEnabled(true);assert.equal(h.d.health.phase,'renewingSession');
  h.clock.wall+=2001;h.clock.mono+=2001;const needed=h.needed;
  h.d.refresh(true);assert.equal(h.needed,needed);
  assert.equal(h.clock.timers.size,1,'only the original renewal deadline remains');
  h.capture({type:'observerEndpoint',url:'https://spclient.spotify.com/connect-state/v1/devices/observer'});
  h.capture({type:'socket',url:'wss://dealer.spotify.com/'});
  h.credentials();await h.identify();assert(h.d.health.controlsEnabled);
 }finally{h.d.clear();}
});
await check('review: path changes during renewing health start a replacement capture', async () => {
 const h = setup();
 try {
  h.d.setReachability('online', 'WIFI');
  const publish = h.d.callbacks.health;
  let changed = false;
  h.d.callbacks.health = health => {
   publish(health);
   if (health.phase === 'renewingSession' && !changed) {
    changed = true;
    h.d.setReachability('online', 'CELLULAR');
   }
  };
  h.d.setEnabled(true);
  await flush();
  assert(changed);
  assert.equal(h.needed, 1, 'only the replacement capture reaches the browser');
  h.recapture();
  await h.identify();
  assert(h.d.health.controlsEnabled);
 } finally { h.d.clear(); }
});
await check('review: inactive-active reentry during renewing health restarts the capture', async () => {
 const h = setup();
 try {
  const finished = [];
  h.d.callbacks.sessionFinished = id => finished.push(id);
  const publish = h.d.callbacks.health;
  let resumed = false;
  h.d.callbacks.health = health => {
   publish(health);
   if (health.phase === 'renewingSession' && !resumed) {
    resumed = true;
    h.d.setActivity('inactive');
    h.d.setActivity('active');
   }
  };
  h.d.setEnabled(true);
  await flush();
  assert(resumed);
  assert.equal(h.needed, 1, 'only the replacement capture reaches the browser');
  assert.equal(h.clock.timers.size, 1, 'only the replacement capture owns a deadline');
  assert.equal(finished.length, 1);
  assert.notEqual(h.captureId, finished[0]);
  assert.equal(h.capture({ type: 'session', state: 'anonymous' }, finished[0]), false);
  h.recapture();
  await h.identify();
  assert(h.d.health.controlsEnabled);
 } finally { h.d.clear(); }
});
await check('review: clear completes before sessionFinished can start a replacement connection', async () => {
 const h = setup();
 try {
  h.d.setEnabled(true);
  const retiredCapture = h.captureId;
  let retiredNotifications = 0;
  h.d.callbacks.sessionFinished = id => {
   if (id !== retiredCapture) return;
   retiredNotifications++;
   assert.equal(h.d.health.phase, 'idle');
   assert.equal(h.clock.timers.size, 0);
   h.d.setEnabled(true);
   h.recapture('after-clear');
  };
  h.d.clear();
  assert.equal(retiredNotifications, 1);
  assert.equal(h.needed, 2);
  assert.notEqual(h.captureId, retiredCapture);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.d.health.phase, 'connecting', 'clear cannot overwrite the replacement phase');
  assert.equal(h.d.health.observerConfirmed, false);
  await h.identify();
  assert(h.d.health.controlsEnabled);
 } finally { h.d.clear(); }
});
await check('review: sessionFinished reentry cannot install credentials over a newer capture', async () => {
 const h = setup();
 try {
  let authentications = 0;
  h.d.callbacks.authenticated = () => { authentications++; };
  h.d.setEnabled(true);
  const firstCapture = h.captureId;
  h.d.callbacks.sessionFinished = id => {
   if (id === firstCapture) h.d.setEnabled(true);
  };
  h.recapture();
  assert.equal(h.needed, 2);
  assert.equal(authentications, 0);
  assert.equal(h.sockets.length, 0);
  h.recapture('replacement');
  await h.identify();
  assert.equal(authentications, 1);
  assert(h.d.health.controlsEnabled);
 } finally { h.d.clear(); }
});
for (const cause of ['Retry', 'socket error', 'socket close', 'registration error']) {
 await check(`review: ${cause} waits for a fresh Spotify credential and route capture`, async () => {
  const h = setup();
  try {
   h.d.setReachability('online', 'WIFI');
   h.start('dead-token', 'dead-client');
   if (cause === 'registration error') h.response = { status: 410 };
   const needed = h.needed, retiredCapture = h.captureId;
   const old = await h.identify();
   const requests = h.requests.length;
   if (cause === 'Retry') {
    old.onerror();
    assert.equal(h.d.health.phase, 'renewingSession');
    h.d.refresh(true);
   }
   if (cause === 'socket error') old.onerror();
   if (cause === 'socket close') old.onclose();
   assert.equal(h.capture({type:'credentials',authenticated:true,token:'dead-token'}, retiredCapture), false, 'late capture cannot seed the next attempt');
   assert.equal(old.readyState, 3);
   assert.equal(h.needed, needed + 1);
   assert.equal(h.d.health.phase, 'renewingSession');
   h.d.refresh();
   h.d.setEnabled(true);
   assert.equal(h.needed, needed + 1, 'automatic recovery nudges coalesce');
   h.credentials('fresh-token', cause === 'Retry' ? 'fresh-client' : undefined);
   assert.equal(h.d.health.phase, 'renewingSession');
   assert.equal(h.sockets.length, 1, 'fresh bearer cannot reuse the old routes');
   h.capture({ type: 'socket', url: 'wss://fresh-dealer.spotify.com/' });
   assert.equal(h.sockets.length, 1, 'observer endpoint must also be rediscovered');
   assert.equal(h.requests.length, requests);
   h.capture({ type: 'observerEndpoint', url: 'https://fresh-spclient.spotify.com/connect-state/v1/devices/observer' });
   assert.equal(h.sockets.length, 2);
   const url = new URL(h.sockets.at(-1).url);
   assert.equal(url.hostname, 'fresh-dealer.spotify.com');
   assert.equal(url.searchParams.get('access_token'), 'fresh-token');
   h.response = { status: 200, body: state('recovered') };
   await h.identify();
   const registration = h.requests.at(-1);
   assert.equal(new URL(registration.url).hostname, 'fresh-spclient.spotify.com');
   assert.equal(registration.headers.authorization, 'Bearer fresh-token');
   assert.equal(registration.headers['client-token'], cause === 'Retry' ? 'fresh-client' : undefined);
   assert(h.d.health.controlsEnabled);
  } finally { h.d.clear(); }
 });
}
for (const cause of ['path change', 'offline recovery', 'resume of closed socket']) {
 await check(`review: cached reconnect on ${cause} skips session capture and gates commands`, async () => {
  const h = setup();
  try {
   h.d.setReachability('online', 'WIFI');
   h.start('cached-bearer', 'cached-client');
   const old = await h.identify();
   const previousScope = h.samples.at(-1).sourceClockScope;
   const needed = h.needed;
   if (cause === 'path change') h.d.setReachability('online', 'CELLULAR');
   if (cause === 'offline recovery') {
    h.d.setReachability('offline', 'WIFI');
    h.d.refresh(true);
    await h.clock.advance(30000);
    h.d.setReachability('online', 'CELLULAR');
    await h.clock.advance(499);
    assert.equal(h.sockets.length, 1, 'offline recovery retains its debounce');
    await h.clock.advance(1);
   }
   if (cause === 'resume of closed socket') {
    h.d.setActivity('inactive');
    old.readyState = 3;
    h.d.setActivity('active');
   }
   assert.equal(old.readyState, 3);
   assert.equal(h.needed, needed);
   assert.equal(h.sockets.length, 2);
   assert.equal(h.d.health.phase, 'connecting');
   assert.equal(h.d.health.observerConfirmed, false);
   assert.equal(h.requests.length, 1);
   await allDisabled(h);
   const replacement = await h.identify();
   assert.equal(h.needed, needed);
   assert(replacement.url === old.url, 'reuses the captured Dealer route and bearer');
   assert(h.requests[1].url === h.requests[0].url, 'reuses the validated observer route');
   assert(h.requests[1].headers.authorization === h.requests[0].headers.authorization);
   assert(h.requests[1].headers['client-token'] === h.requests[0].headers['client-token']);
   assert(h.d.health.controlsEnabled);
   assert.notEqual(h.samples.at(-1).sourceClockScope, previousScope);
  } finally { h.d.clear(); }
 });
}
for (const remaining of [30001, 30000, -1]) {
 await check(`review: reconnect cache expiry with ${remaining}ms remaining`, async () => {
  const h = setup();
  try {
   h.start();
   await h.identify();
   h.d.setEnabled(false);
   await h.clock.advance(3600000 - remaining);
   h.d.setEnabled(true);
   if (remaining > 30000) {
    assert.equal(h.needed, 1);
    assert.equal(h.sockets.length, 2);
    const cached = h.sockets.at(-1);
    await h.clock.advance(1);
    assert.equal(cached.readyState, 3, 'expiry cutoff retires the cached socket before Dealer identification');
    assert.equal(h.d.health.phase, 'renewingSession');
    assert.equal(h.needed, 2);
    h.response = { status: 401 };
    h.recapture('replacement');
    await h.identify();
    assert.equal(h.d.health.phase, 'signInRequired');
    assert.equal(h.d.health.reason, 'freshTokenRejected');
    await h.clock.advance(120000);
    assert.equal(h.needed, 2, 'fresh rejection cannot start another capture');
    assert.equal(h.sockets.length, 3);
    return;
   }
   assert.equal(h.needed, 2);
   assert.equal(h.sockets.length, 1);
   assert.equal(h.d.health.phase, 'renewingSession');
   h.recapture('replacement');
   await h.identify();
   assert(h.d.health.controlsEnabled);
  } finally { h.d.clear(); }
 });
}
for (const [cachedStatus, freshStatus] of [[401, 200], [403, 200], [401, 401], [403, 401], [403, 403]]) {
 await check(`review: cached HTTP ${cachedStatus} permits one capture with fresh HTTP ${freshStatus}`, async () => {
  const h = setup();
  try {
   h.start();
   await h.identify();
   h.d.setActivity('background');
   h.d.setActivity('active');
   h.d.setEnabled(true);
   h.response = { status: cachedStatus };
   const cached = await h.identify();
   assert.equal(cached.readyState, 3);
   assert.equal(h.d.health.phase, 'renewingSession');
   assert.equal(h.d.health.lastError?.httpStatus, cachedStatus);
   assert.equal(h.needed, 2);
   await allDisabled(h);
   h.response = { status: freshStatus, body: state('replacement') };
   h.recapture('new-bearer');
   await h.identify();
   assert(h.requests.at(-1).headers.authorization !== h.requests.at(-2).headers.authorization);
   const phase = freshStatus === 200 ? 'ready' : freshStatus === 401 ? 'signInRequired' : 'denied';
   assert.equal(h.d.health.phase, phase);
   if (freshStatus === 200) {
    assert(h.d.health.controlsEnabled);
   } else {
    h.d.setEnabled(false);
    h.d.setEnabled(true);
    h.d.refresh();
    await h.clock.advance(120000);
    assert.equal(h.d.health.phase, phase);
    assert.equal(h.d.health.reason, freshStatus === 401 ? 'freshTokenRejected' : 'denied');
    await allDisabled(h);
   }
   assert.equal(h.needed, 2);
   assert.equal(h.sockets.length, 3);
  } finally { h.d.clear(); }
 });
}
await check('review: stale cached registration leaves controls gated until current restrictions arrive', async () => {
 const h = setup();
 try {
  const current = state('phone', uri, h.clock.wall + 1000);
  current.player_state.restrictions = { disallow_skipping_next_reasons: ['restricted'] };
  h.response = { status: 200, body: current };
  h.start();
  await h.identify();
  assert(h.d.health.controlsEnabled);
  assert.equal(h.d.health.allowed.next, false);
  h.d.setEnabled(false);
  h.d.setEnabled(true);
  h.response = { status: 200, body: state() };
  const cached = await h.identify();
  assert.equal(h.d.health.phase, 'registering');
  assert.equal(h.d.health.observerConfirmed, false);
  assert.equal(h.d.health.target, 'unknown');
  await allDisabled(h);
  cached.event({ payloads: [current] });
  assert(h.d.health.observerConfirmed);
  assert(h.d.health.controlsEnabled);
  assert.equal(h.d.health.allowed.next, false);
  await assert.rejects(h.d.control({ type: 'next' }), /restricted/);
  assert.equal(h.posts().length, 0);
  assert.equal(h.needed, 1);
 } finally { h.d.clear(); }
});
for (const confirmWith of ['idle', 'deadline']) {
 await check(`review: stale cached Dealer state and empty registration wait for ${confirmWith}`, async () => {
  const h = setup();
  try {
   h.response = { status: 200, body: state('phone', uri, h.clock.wall + 1000) };
   h.start();
   await h.identify();
   h.d.setEnabled(false);
   h.d.setEnabled(true);
   const body = deferred();
   h.response = { status: 200, bodyPromise: body.promise };
   const cached = await h.identify();
   cached.event({ payloads: [state()] });
   body.resolve(new ArrayBuffer(0));
   await flush();
   assert.equal(h.d.health.phase, 'registering');
   assert.equal(h.d.health.observerConfirmed, false);
   await allDisabled(h);
   if (confirmWith === 'idle') {
    cached.event({ payloads: [{ player_state: { is_paused: true } }] });
    assert.equal(h.d.health.phase, 'ready');
    assert(h.d.health.observerConfirmed);
    assert.equal(h.d.health.target, 'absent');
    await allDisabled(h);
    await h.clock.advance(5000);
    assert.equal(h.needed, 1);
   } else {
    await h.clock.advance(4999);
    assert.equal(h.needed, 1);
    await h.clock.advance(1);
    assert.equal(cached.readyState, 3);
    assert.equal(h.d.health.phase, 'renewingSession');
    assert.equal(h.needed, 2);
    h.recapture('fallback');
    h.response = { status: 200, body: state() };
    const sampleCount = h.samples.length;
    const fresh = await h.identify();
    assert.equal(h.d.health.observerConfirmed, false, 'fresh capture still needs current state after cache failure');
    assert.equal(h.samples.length, sampleCount, 'stale fallback registration cannot publish playback');
    await allDisabled(h);
    fresh.event({ payloads: [state('phone', uri, h.clock.wall)] });
    assert(h.d.health.controlsEnabled);
    assert.equal(h.samples.at(-1).positionTimestampMs, h.clock.wall);
   }
  } finally { h.d.clear(); }
 });
}
for (const failure of ['error', 'close', 'open timeout', 'ID timeout']) {
 await check(`review: cached socket ${failure} falls back to fresh capture`, async () => {
  const h = setup();
  try {
   h.start();
   await h.identify();
   h.d.setEnabled(false);
   h.d.setEnabled(true);
   assert.equal(h.sockets.length, 2);
   assert.equal(h.needed, 1);
   const cached = h.sockets.at(-1);
   if (failure === 'error') cached.onerror();
   else if (failure === 'close') cached.onclose();
   else {
    if (failure === 'ID timeout') { await h.clock.advance(1000); cached.open(); }
    await h.clock.advance(1499 - h.clock.mono);
    assert.equal(h.d.socket, cached);
    assert.equal(h.needed, 1);
    await h.clock.advance(1);
   }
   assert.equal(cached.readyState, 3);
   assert.equal(h.needed, 2);
   assert.equal(h.d.health.phase, 'renewingSession');
   assert.equal(h.d.health.lastError?.category, failure.endsWith('timeout') ? 'timeout' : 'transport');
   if (failure === 'ID timeout') h.response = { status: 401 };
   h.recapture('replacement');
   await h.identify();
   if (failure === 'ID timeout') {
    assert.equal(h.d.health.phase, 'signInRequired');
    await h.clock.advance(120000);
    assert.equal(h.d.health.reason, 'freshTokenRejected');
   } else assert(h.d.health.controlsEnabled);
   assert.equal(h.sockets.length, 3);
   assert.equal(h.needed, 2);
  } finally { h.d.clear(); }
 });
}
for (const previous401 of [false, true]) {
 await check(`review: successful cache fallback preserves live 401 budget (previous 401: ${previous401})`, async () => {
  const h = setup();
  try {
   if (previous401) h.response = { status: 401 };
   h.start();
   await h.identify();
   if (previous401) {
    assert.equal(h.d.health.phase, 'renewingSession');
    h.recapture('after-initial-401');
    h.response = { status: 200, body: state() };
    await h.identify();
   }
   assert(h.d.health.controlsEnabled);
   h.d.setEnabled(false);
   h.d.setEnabled(true);
   const cached = h.sockets.at(-1);
   await h.clock.advance(1500);
   assert.equal(cached.readyState, 3);
   assert.equal(h.d.health.phase, 'renewingSession');
   assert.equal(h.needed, previous401 ? 3 : 2);
   h.recapture('fallback');
   await h.identify();
   assert(h.d.health.controlsEnabled);
   const needed = h.needed;
   h.response = { status: 401 };
   await h.clock.advance(15000);
   if (previous401) {
    assert.equal(h.needed, needed, 'successful cache fallback retains the earlier live 401 bound');
   } else {
    assert.equal(h.needed, needed + 1, 'first live 401 after successful fallback gets one refresh');
    assert.equal(h.d.health.phase, 'renewingSession');
    h.recapture('after-live-401');
    await h.identify();
    assert.equal(h.needed, needed + 1);
   }
   assert.equal(h.d.health.phase, 'signInRequired');
   assert.equal(h.d.health.reason, 'freshTokenRejected');
  } finally { h.d.clear(); }
 });
}
await check('review: a verified fresh observer still stops on a periodic registration 403', async () => {
 const h = setup();
 try {
  h.start();
  const ws = await h.identify();
  assert(h.d.health.controlsEnabled);
  h.response = { status: 403 };
  await h.clock.advance(15000);
  assert.equal(ws.readyState, 3);
  assert.equal(h.d.health.phase, 'denied');
  assert.equal(h.d.health.lastError?.httpStatus, 403);
  h.d.setEnabled(false);
  h.d.setEnabled(true);
  await h.clock.advance(120000);
  assert.equal(h.d.health.phase, 'denied');
  assert.equal(h.needed, 1);
  assert.equal(h.sockets.length, 1);
 } finally { h.d.clear(); }
});
for (const failure of ['unavailable', 'timeout']) {
 await check(`review: ${failure} during cached reconnect fallback surfaces health error and preserves backoff`, async () => {
  const h = setup();
  try {
   h.start();
   await h.identify();
   h.d.setEnabled(false);
   h.d.setEnabled(true);
   h.response = { status: 401 };
   await h.identify();
   const failedCapture = h.captureId;
   h.d.callbacks.sessionFinished = id => {
    if (id === failedCapture) h.d.setEnabled(true);
   };
   if (failure === 'unavailable') assert(h.capture({ type: 'session', state: failure }));
   else await h.clock.advance(20000);
   assert.equal(h.d.health.lastError?.category, failure === 'timeout' ? 'timeout' : 'transport');
   assert.equal(h.d.health.lastError?.occurredAtWall, h.clock.wall);
   assert.equal(h.d.health.phase, 'retryWait');
   assert.equal(h.needed, 2, 'capture completion cannot bypass backoff');
   assert.equal(h.sockets.length, 2);
   assert.equal(h.d.health.observerConfirmed, false);
   h.d.setEnabled(false);
   h.d.setEnabled(true);
   await h.clock.advance(1999);
   assert.equal(h.needed, 2);
   await h.clock.advance(1);
   assert.equal(h.needed, 3);
   assert.equal(h.sockets.length, 2, 'capture retry cannot reuse the rejected cache');
   assert.equal(h.capture({ type: 'session', state: 'anonymous' }, failedCapture), false);
   assert.equal(h.d.health.phase, 'renewingSession');
  } finally { h.d.clear(); }
 });
}
await check('review: retired cached socket callbacks and registration cannot override a fresh observer', async () => {
 const h = setup();
 try {
  h.d.setReachability('online', 'WIFI');
  h.start();
  await h.identify();
  h.d.setEnabled(false);
  h.d.setEnabled(true);
  assert.equal(h.sockets.length, 2);
  const late = deferred();
  h.response = () => late.promise;
  const cached = await h.identify();
  const { onopen, onmessage, onerror, onclose } = cached;
  onerror();
  const retiredRequest = h.requests.at(-1);
  assert.equal(retiredRequest.signal.aborted, true);
  assert.equal(h.d.health.phase, 'renewingSession');
  const emitLate = () => {
   onopen();
   onmessage({ data: JSON.stringify({ headers: { 'Spotify-Connection-Id': 'obsolete' }, payloads: [state('obsolete')] }) });
   onerror();
   onclose();
  };
  emitLate();
  assert.equal(h.d.health.phase, 'renewingSession');
  h.response = { status: 200, body: state('fresh') };
  h.recapture('fresh-bearer');
  const fresh = await h.identify();
  const generation = h.d.health.generation;
  late.resolve({ status: 403 });
  emitLate();
  await flush();
  assert.equal(h.d.health.generation, generation);
  assert.equal(h.d.socket, fresh);
  assert.equal(h.samples.at(-1).activeDeviceId, 'fresh');
  assert(h.d.health.controlsEnabled);
  assert.equal(h.needed, 2);
  assert.equal(h.requests.length, 3);
  h.d.setReachability('online', 'CELLULAR');
  assert.equal(h.sockets.length, 4);
  await h.identify();
  assert.equal(h.needed, 2);
  assert(h.requests.at(-1).headers.authorization === h.requests.at(-2).headers.authorization);
 } finally { h.d.clear(); }
});
await check('review: network change during cached socket creation keeps only the latest attempt', async () => {
 const h = setup();
 try {
  h.d.setReachability('online', 'WIFI');
  h.start();
  await h.identify();
  const socket = h.d.runtime.socket;
  h.d.runtime.socket = url => {
   const superseded = socket(url);
   h.d.runtime.socket = socket;
   h.d.setReachability('online', 'CELLULAR');
   return superseded;
  };
  h.d.setEnabled(false);
  h.d.setEnabled(true);
  await flush();
  assert.equal(h.needed, 1);
  assert.equal(h.sockets.length, 3);
  assert.equal(h.sockets[1].readyState, 3);
  assert.equal(h.d.health.observerConfirmed, false);
  await h.identify();
  assert(h.d.health.controlsEnabled);
 } finally { h.d.clear(); }
});
await check('review: explicit signout clears reconnect cache and retires pending callbacks', async () => {
 const h = setup();
 try {
  h.start();
  await h.identify();
  h.d.setEnabled(false);
  h.d.setEnabled(true);
  assert.equal(h.sockets.length, 2);
  const late = deferred();
  h.response = () => late.promise;
  const cached = await h.identify();
  const staleMessage = cached.onmessage;
  h.d.clear();
  assert.equal(h.d.health.session, 'unknown');
  h.d.setEnabled(true);
  assert.equal(h.needed, 2);
  assert.equal(h.sockets.length, 2);
  staleMessage({ data: JSON.stringify({ payloads: [state('signed-out')] }) });
  late.resolve({ status: 200, body: state('signed-out') });
  await flush();
  assert.equal(h.d.health.phase, 'renewingSession');
  assert.equal(h.d.health.observerConfirmed, false);
  await allDisabled(h);
 } finally { h.d.clear(); }
});
for (const trigger of ['resume', 'path change']) {
 await check(`review: SIMULATED reconnect latency for ${trigger}`, async () => {
  const h = setup();
  try {
   h.d.setReachability('online', 'WIFI');
   h.start();
   const initialSocket = await h.identify();
   assert(h.d.health.controlsEnabled);
   const sessionNeeded = h.d.callbacks.sessionNeeded;
   h.d.callbacks.sessionNeeded = id => {
    sessionNeeded(id);
    h.clock.set(() => h.recapture('simulated-fresh'), 1200);
   };
   const socket = h.d.runtime.socket;
   h.d.runtime.socket = url => {
    const ws = socket(url);
    h.clock.set(() => {
     ws.open();
     ws.event({ headers: { 'Spotify-Connection-Id': 'simulated-reconnect' } });
    }, 10);
    return ws;
   };
   h.response = () => new Promise(resolve => {
    h.clock.set(() => resolve({ status: 200, body: state() }), 30);
   });
   const initialGeneration = h.d.health.generation;
   const publish = h.d.callbacks.health;
   let readyAt;
   h.d.callbacks.health = health => {
    publish(health);
    // A path change can publish the old socket's health before retiring it.
    if (health.generation > initialGeneration && health.controlsEnabled) readyAt ??= h.clock.mono;
   };
   const started = h.clock.mono;
   if (trigger === 'resume') {
    h.d.setActivity('background');
    h.d.setActivity('active');
    h.d.setEnabled(true);
   } else h.d.setReachability('online', 'CELLULAR');
   assert.equal(initialSocket.readyState, 3, 'the lifecycle event retires the original socket');
   assert.equal(h.d.health.controlsEnabled, false);
   await h.clock.advance(1240);
   assert.notEqual(readyAt, undefined, 'a replacement confirmed playback observation');
   const replacement = h.d.health;
   assert(replacement.generation > initialGeneration);
   assert(replacement.observerConfirmed);
   assert.equal(replacement.lastStateGeneration, replacement.generation);
   const latency = readyAt - started;
   const probes = h.needed - 1;
   console.log(`SIMULATED ${baseline ? 'baseline' : 'current'} ${trigger} reconnect: ${latency}ms (session captures: ${probes})`);
   assert.equal(latency, baseline ? 1240 : 40);
   assert.equal(probes, baseline ? 1 : 0);
   assert.equal(h.sockets.length, 2);
   assert.equal(h.requests.filter(r => r.method === 'PUT').length, 2);
  } finally { h.d.clear(); }
 });
}
await check('review: network changes and suspension retain transport backoff before renewing', async () => {
 const h = setup();
 try {
  h.d.setReachability('online', 'WIFI');
  h.start();
  h.sockets[0].onerror();h.recapture();h.sockets[1].onerror();
  const needed = h.needed;
  h.d.setReachability('online', 'CELLULAR');
  h.d.setReachability('offline', 'CELLULAR');
  h.d.setActivity('background');
  h.d.setActivity('active');
  h.d.setEnabled(true);
  h.d.setReachability('online', 'WIFI');
  await h.clock.advance(1999);
  assert.equal(h.needed, needed);
  assert.equal(h.sockets.length, 2);
  await h.clock.advance(1);
  assert.equal(h.needed, needed + 1);
  assert.equal(h.d.health.phase, 'renewingSession');
 } finally { h.d.clear(); }
});
await check('expiry across suspended timers renews once; repeated fresh-token 401 stops at sign-in',async()=>{
 const h=setup();h.start();await h.identify();h.d.setEnabled(false);h.clock.wall+=4000000;h.clock.mono+=4000000;h.d.setEnabled(true);
 assert.equal(h.d.health.phase,'renewingSession');const needed=h.needed;h.d.setEnabled(true);assert.equal(h.needed,needed);await allDisabled(h);
 h.recapture('fresh');h.response={status:401};await h.identify();assert.equal(h.d.health.phase,'renewingSession');
 h.recapture('fresh2');await h.identify();assert.equal(h.d.health.phase,'signInRequired');await h.clock.advance(120000);assert.equal(h.d.health.phase,'signInRequired');h.d.clear();
});
await check('expiry stages fresh capture while the verified socket still accepts commands',async()=>{
 const h=setup();
 try {
  h.d.setEnabled(true);
  h.capture({type:'credentials',authenticated:true,token:'expiring',expiresAt:h.clock.wall+90000});
  h.capture({type:'observerEndpoint',url:'https://spclient.spotify.com/connect-state/v1/devices/browser'});
  h.capture({type:'socket',url:'wss://dealer.spotify.com/'});
  const ws=await h.identify();await h.clock.advance(29999);assert.equal(h.needed,1);
  await h.clock.advance(1);assert.equal(h.needed,2);assert.equal(h.d.socket,ws);
  await h.d.control({type:'next'});
  assert.equal(h.posts()[0].headers.authorization,'Bearer expiring');
  h.recapture('replacement');await allDisabled(h);
  await h.identify();
  assert.equal(h.requests.at(-1).headers.authorization,'Bearer replacement');
  assert(h.d.health.controlsEnabled);assert.equal(h.posts().length,1);
 }finally{h.d.clear();}
});
await check('regular credential renewal retries a stale registration without waiting for Dealer', async () => {
 const h = setup();
 try {
  h.d.setEnabled(true);
  h.capture({ type: 'credentials', authenticated: true, token: 'expiring', expiresAt: h.clock.wall + 90000 });
  h.capture({ type: 'observerEndpoint', url: 'https://spclient.spotify.com/connect-state/v1/devices/browser' });
  h.capture({ type: 'socket', url: 'wss://dealer.spotify.com/' });
  await h.identify();
  await h.clock.advance(30000);
  assert.equal(h.needed, 2, 'the scheduled soft renewal opened a capture');
  const previousRevision = h.d.playbackCommandState.observation.revision;
  h.recapture('replacement');
  const previousPuts = h.requests.filter(request => request.method === 'PUT').length;
  h.response = { status: 200, body: state('phone', uri, 1899999999000) };
  const replacement = await h.identify();
  assert.equal(h.d.health.phase, 'registering');
  assert.equal(h.d.playbackCommandState.ready, false);
  await allDisabled(h);

  h.response = { status: 200, body: state('phone', uri, h.clock.wall) };
  await h.clock.advance(500);
  assert.equal(h.requests.filter(request => request.method === 'PUT').length, previousPuts + 2);
  assert.equal(h.d.socket, replacement);
  assert.equal(h.d.playbackCommandState.ready, true);
  assert(h.d.playbackCommandState.observation.revision > previousRevision);
  assert.equal(h.posts().length, 0);
 } finally { h.d.clear(); }
});
for (const result of ['unavailable','timeout','anonymous','401','offline','background','signout']) await check(`staged acquisition handles ${result} without accepting late credentials`, async()=>{
 const h=setup();
 try {
  h.start();const ws=await h.identify();
  h.d.refresh(true);const retired=h.captureId;
  assert.equal(h.needed,2);assert(h.d.health.controlsEnabled);
  h.credentials('staged-token');
  if(result==='unavailable') h.capture({type:'session',state:'unavailable'});
  if(result==='timeout') await h.clock.advance(20000);
  if(result==='anonymous') h.capture({type:'session',state:'anonymous'});
  if(result==='401') {
   h.response={status:401};await assert.rejects(h.d.metadata(uri),/HTTP 401/);
   assert.equal(h.d.health.phase,'renewingSession');assert.equal(h.needed,3);
  }
  if(result==='offline') h.d.setReachability('offline');
  if(result==='background') h.d.setActivity('background');
  if(result==='signout') h.d.clear();
  assert.equal(h.capture({type:'observerEndpoint',url:'https://spclient.spotify.com/connect-state/v1/devices/browser'},retired),false);
  assert.equal(h.capture({type:'socket',url:'wss://dealer.spotify.com/'},retired),false);
  assert.equal(h.sockets.length,1);
  if(result==='unavailable'||result==='timeout') {
   assert.equal(h.d.socket,ws);assert(h.d.health.controlsEnabled);
   assert.equal(h.needed,2);assert.equal(h.d.health.attempt,0);
  } else {
   assert.equal(ws.readyState,3);await allDisabled(h);
  }
  if(result==='anonymous') assert.equal(h.d.health.phase,'signInRequired');
 }finally{h.d.clear();}
});
await check('renewal episode has hard deadline and backoff for network stalls; explicit anonymous needs sign-in',async()=>{
 const h=setup();h.d.setEnabled(true);await h.clock.advance(20000);assert.equal(h.d.health.phase,'renewingSession');await h.clock.advance(20000);assert.equal(h.d.health.phase,'retryWait');assert.equal(h.d.health.attempt,2);h.d.clear();
 const a=setup();a.d.setEnabled(true);a.capture({type:'session',state:'anonymous'});assert.equal(a.d.health.phase,'signInRequired');assert.equal(a.clock.timers.size,0);
 a.d.setEnabled(false);a.d.setEnabled(true);assert.equal(a.d.health.reason,'sessionChallenge');assert.equal(a.needed,1);a.d.clear();
});
await check('403 denied has no automatic loop across lifecycle/renderer/credentials; explicit retry is debounced',async()=>{
 const h=setup();h.response={status:403,bodyPromise:new Promise(()=>{})};h.start();await h.identify();assert.equal(h.d.health.phase,'denied');
 h.d.setEnabled(false);h.d.setEnabled(true);h.d.refresh();h.credentials('different');await h.clock.advance(120000);assert.equal(h.sockets.length,1);assert.equal(h.d.health.phase,'denied');
 h.response={status:200,body:state()};h.d.refresh(true);h.d.refresh(true);h.recapture();assert.equal(h.sockets.length,2);await h.identify();assert(h.d.health.controlsEnabled);h.d.clear();
});
for(const [label,value,duration] of [['seconds','9',9000],['date',new Date(1900000012000).toUTCString(),12000],['invalid','nope',33000],['missing',undefined,33000],['large','900',900000]]){
 await check(`429 ${label}: exact shared not-before, monotonic clock jump guard, one retry`,async()=>{
  const h=setup();h.response={status:429,headers:value?{'retry-after':value}:undefined};h.start();await h.identify();assert.equal(h.d.health.phase,'rateLimited');
  assert.equal(h.d.health.retryNotBeforeWall,1900000000000+duration);
  const needed=h.needed;
  h.d.setEnabled(false);h.d.setEnabled(true);h.d.refresh(true);assert.equal(h.credentials('replacement'),false);h.d.refresh();
  h.d.setReachability('offline');h.d.setReachability('online');await h.clock.advance(500);assert.equal(h.sockets.length,1);
  h.clock.wall+=1000000;await h.clock.advance(duration-501);assert.equal(h.sockets.length,1);assert.equal(h.needed,needed);
  await h.clock.advance(1);assert.equal(h.needed,needed+1);assert.equal(h.sockets.length,1);
  h.recapture();assert.equal(h.sockets.length,2);h.response={status:200,body:state()};await h.identify();assert(h.d.health.controlsEnabled);h.d.clear();
 });
}
for(const method of ['POST','GET'])await check(`429 ${method} cancels concurrent work; cooldown survives all recovery intents`,async()=>{
 const h=setup();h.start();await h.identify();h.response={status:429,headers:{'retry-after':'2'}};
 if(method==='POST')await assert.rejects(h.d.control({type:'next'}));else await assert.rejects(h.d.metadata(uri));
 assert.equal(h.d.health.phase,'rateLimited');h.d.refresh(true);h.d.refresh();await allDisabled(h);await h.clock.advance(1999);assert.equal(h.sockets.length,1);await h.clock.advance(1);h.recapture();assert.equal(h.sockets.length,2);assert.equal(h.posts().length,method==='POST'?1:0);h.d.clear();
});
await check('fallback cooldown doubles to capped five minutes, never caps server value',async()=>{
 const h=setup();h.start();h.response={status:429};
 for(const duration of [33000,66000,132000,264000,300000,300000]){await h.identify();assert.equal(h.d.health.retryNotBeforeWall-h.clock.wall,duration);await h.clock.advance(duration);h.recapture();}
 h.d.clear();
});
await check('5xx/reset errors recover immediately once, then use 2/4/8/16/30/60-second backoff; no parallel sockets',async()=>{
 const h=setup();h.start();h.response={status:503};
 await h.identify();assert.equal(h.d.health.phase,'renewingSession');assert.equal(h.needed,2);
 h.recapture();
 for(const delay of [2000,4000,8000,16000,30000,60000,60000]){
  await h.identify(); assert.equal(h.d.health.phase,'retryWait');
  assert.equal(h.d.health.nextRetryAtWall-h.clock.wall,delay);
  const n=h.sockets.length, needed=h.needed; h.d.refresh(); h.d.refresh(true);
  await h.clock.advance(delay-1); assert.equal(h.sockets.length,n);assert.equal(h.needed,needed);
  await h.clock.advance(1);assert.equal(h.needed,needed+1);h.recapture();assert.equal(h.sockets.length,n+1);
 }
 h.d.clear();assert.equal(h.clock.timers.size,0);
});
for (const mode of ['headers', 'body', 'unusable']) for (const resumed of [false, true]) await check(`review: registering ID churn cannot renew observation deadline (${mode}, ${resumed ? 'resume' : 'install'})`, async () => {
 const h = setup(); const late = deferred();
 try {
  h.start();
  if (resumed) {
   await h.identify(); const before = h.samples.length;
   h.d.setActivity('background'); h.d.setActivity('active'); h.d.setEnabled(true);
   assert.equal(h.samples.length, before + 1, 'resume replays display cache');
   assert.equal(h.d.health.observerConfirmed, false, 'display cache cannot confirm replacement registration');
  }
  h.response = mode === 'headers' ? () => late.promise : mode === 'body'
   ? { status: 200, bodyPromise: late.promise } : { status: 200, body: {} };
  const ws = await h.identify('rotating-0');
  const started = h.clock.mono;
  for (let id = 1; id <= 4; id++) {
   await h.clock.advance(1000);
   ws.event({ type: 'pong' });
   ws.event({ headers: { 'spotify-connection-id': `rotating-${id}` } });
   await flush();
   assert.equal(h.d.health.phase, 'registering');
   await allDisabled(h);
  }
  await h.clock.advance(999); assert.equal(h.d.health.phase, 'registering');
  await h.clock.advance(1);
  assert.equal(h.clock.mono - started, 5000);
  assert.equal(h.d.health.phase, 'renewingSession', 'ID churn cannot keep the restoring banner alive past the original deadline');
  assert.equal(ws.readyState, 3); assert.equal(h.d.socket, null);
  // Even a fetch/body that ignores abort cannot resurrect the retired attempt.
  late.resolve(mode === 'headers' ? { status: 200, body: state('obsolete') }
   : new TextEncoder().encode(JSON.stringify(state('obsolete'))).buffer);
  await flush(); assert.equal(h.d.health.observerConfirmed, false);
  h.response = { status: 200, body: state('recovered', uri, h.clock.wall) };
  h.recapture(); await h.identify('stable');
  assert(h.d.health.controlsEnabled); assert.equal(h.d.currentTarget, 'recovered');
  assert.equal(h.posts().length, 0, 'recovery never replays a transport command');
 } finally { h.d.clear(); }
});
await check('review: late unusable registration success does not restart the first-state deadline', async () => {
 const h = setup(), pending = deferred();
 try {
  h.response = () => pending.promise; h.start(); await h.identify();
  await h.clock.advance(4000); pending.resolve({ status: 200, body: {} }); await flush();
  assert.equal(h.d.health.phase, 'registering');
  await h.clock.advance(1000); assert.equal(h.d.health.phase, 'renewingSession');
  assert.equal(h.posts().length, 0);
 } finally { h.d.clear(); }
});
await check('review: registration churn recovery preserves latest 429 cooldown across resume and Retry', async () => {
 const h = setup();
 try {
  h.response = () => new Promise(() => {}); h.start(); const ws = await h.identify('first');
  await h.clock.advance(4000); h.response = { status: 429, headers: { 'retry-after': '30' } };
  ws.event({ headers: { 'spotify-connection-id': 'rate-limited' } }); await flush();
  assert.equal(h.d.health.phase, 'rateLimited'); const count = h.sockets.length;
  h.d.setActivity('background'); h.d.setActivity('active'); h.d.setEnabled(true);
  h.credentials('replacement'); h.d.refresh(true);
  await h.clock.advance(29999); assert.equal(h.sockets.length, count);
  await h.clock.advance(1); h.recapture(); assert.equal(h.sockets.length, count + 1);
  h.response = { status: 200, body: state() }; await h.identify('stable');
  assert(h.d.health.controlsEnabled); assert.equal(h.posts().length, 0);
 } finally { h.d.clear(); }
});
for(const phase of ['open','id','register','body','state'])await check(`bounded ${phase} phase; progress independent of close and fetch abort`,async()=>{
 const h=setup();if(phase==='register')h.response=()=>new Promise(()=>{});if(phase==='body')h.response={status:200,bodyPromise:new Promise(()=>{})};if(phase==='state')h.response={status:200,body:{}};
 h.start();const ws=h.sockets[0];if(phase!=='open')ws.open();if(!['open','id'].includes(phase))ws.event({headers:{'spotify-connection-id':'id'}});await flush();
 if(phase==='id')for(let i=0;i<4;i++){await h.clock.advance(1000);ws.event({type:'pong'});}
 await h.clock.advance(phase==='id'?1000:5000);assert.equal(h.d.health.phase,'renewingSession');assert.equal(h.d.socket,null);h.recapture();assert.equal(h.sockets.length,2);h.d.clear();
});
await check('valid idle/empty state confirms observer with absent target; cached active device never reused',async()=>{
 const h=setup();h.start();await h.identify();h.response={status:200,body:{player_state:{is_paused:true}}};h.d.refresh();h.recapture();await h.identify();assert.equal(h.d.health.phase,'ready');assert.equal(h.d.health.target,'absent');await allDisabled(h);h.d.clear();
});
await check('new ID revokes readiness; stale registration headers/body cannot mutate replacement',async()=>{
 const h=setup();h.start();const ws=await h.identify();const late=deferred();h.response={status:200,bodyPromise:late.promise};ws.event({headers:{'spotify-connection-id':'old'}});await flush();await allDisabled(h);
 h.response={status:200,body:state('new-phone')};ws.event({headers:{'spotify-connection-id':'new'}});await flush();assert(h.d.health.controlsEnabled);late.resolve(new TextEncoder().encode(JSON.stringify(state('old-phone'))).buffer);await flush();assert.equal(h.d.currentTarget,'new-phone');h.d.clear();
});
await check('stale-target 404 invalidates target, one observation recovery, zero playback replay',async()=>{
 const h=setup();h.start();await h.identify();h.response={status:404};await assert.rejects(h.d.control({type:'next'}));await allDisabled(h);h.recapture();h.response={status:200,body:state('new')};await h.identify();assert.equal(h.posts().length,1);assert.equal(h.d.currentTarget,'new');h.d.clear();
});
for(const type of ['toggle','next','previous','seek'])await check(`${type} response loss/ignored abort settles once with unknown outcome and exact one POST`,async()=>{
 const h=setup();h.start();await h.identify();h.response=()=>new Promise(()=>{});const result=h.d.control({type,positionMs:100});const rejected=assert.rejects(result,/unknown/);await allDisabled(h);await h.clock.advance(5000);await rejected;assert.equal(h.d.health.command,'outcomeUnknown');assert.equal(h.d.commandPending,null);h.recapture();h.response={status:200,body:state()};await h.identify();assert.equal(h.posts().length,1);h.d.clear();
});
await check('accepted command awaits authoritative state, five-second reconciliation never replays',async()=>{
 const h=setup();h.start();await h.identify();await h.d.control({type:'toggle'});assert.equal(h.d.health.command,'awaitingConfirmation');await allDisabled(h);await h.clock.advance(4999);assert.equal(h.sockets.length,1);await h.clock.advance(1);assert.equal(h.d.health.phase,'ready');assert.equal(h.sockets.length,1);assert.equal(h.d.health.attempt,0);assert.equal(h.requests.filter(r=>r.method==='PUT').length,2);assert.equal(h.posts().length,1);assert.equal(h.d.health.command,'idle');h.d.clear();
});
await check('track/target change invalidates seek confirmation; current observation wins without seek replay',async()=>{
 const h=setup();h.start();const ws=await h.identify();await h.d.control({type:'seek',positionMs:500});ws.event({payloads:[state('other','spotify:track:0000000000000000000001',1900000001000)]});await flush();assert.equal(h.d.health.command,'idle');await h.clock.advance(5000);assert.equal(h.sockets.length,1);assert.equal(h.posts().length,1);h.d.clear();
});
await check('late old command finally cannot clear or recover newer command gate',async()=>{
 const h=setup();h.start();await h.identify();const old=deferred();h.response=()=>old.promise;const first=h.d.control({type:'next'});const rejected=assert.rejects(first);h.d.setEnabled(false);h.d.setEnabled(true);h.response={status:200,body:state()};await h.identify();const newer=deferred();h.response=()=>newer.promise;const second=h.d.control({type:'previous'});const id=h.d.commandPending;old.resolve({status:200,body:{}});await rejected;assert.equal(h.d.commandPending,id);newer.resolve({status:200,body:{}});await second;assert.equal(h.posts().length,2);h.d.clear();
});
await check('offline suppresses periodic work; unknown attempts; online/active/renderer/manual events coalesce',async()=>{
 const h=setup();h.d.setReachability('offline');h.start();await h.clock.advance(120000);assert.equal(h.sockets.length,0);h.d.setReachability('online');h.d.setEnabled(true);h.d.refresh();h.d.refresh(true);await h.clock.advance(500);h.recapture();assert.equal(h.sockets.length,1);await h.identify();h.d.setActivity('inactive');await allDisabled(h);h.d.setActivity('active');assert.equal(h.d.health.phase,'registering');await flush();assert(h.d.health.controlsEnabled);assert.equal(h.sockets.length,1);h.d.clear();
 const u=setup();u.start();assert.equal(u.sockets.length,1);u.d.clear();
});
await check('unrecognized traffic cannot prevent consecutive heartbeat failures',async()=>{
 const h=setup();
 try {
  h.start();const ws=await h.identify();ws.pongs=false;
  for(let i=0;i<24;i++){await h.clock.advance(1000);ws.event({unrecognized:true});}
  assert.equal(h.d.socket,ws);
  await h.clock.advance(1000);assert.equal(h.d.health.phase,'renewingSession');
  assert.equal(ws.readyState,3);assert.equal(h.needed,2);
  h.recapture();const next=await h.identify();next.onerror();
  assert.equal(h.d.health.phase,'retryWait');assert.equal(h.needed,2);
 } finally {h.d.clear();}
});
for(const phase of ['connecting','registering','body','command','renewal'])await check(`logout/unmount/source-switch cancellation during ${phase}: settle and release all owned work`,async()=>{
 const h=setup();h.start();if(phase==='registering')h.response=()=>new Promise(()=>{});if(phase==='body')h.response={status:200,bodyPromise:new Promise(()=>{})};if(['registering','body','command'].includes(phase))await h.identify();let rejected;
 if(phase==='command'){h.response=()=>new Promise(()=>{});rejected=assert.rejects(h.d.control({type:'next'}));}
 if(phase==='renewal'){h.d.needSession('renew');}h.d.clear();await flush();if(rejected)await rejected;assert.equal(h.clock.timers.size,0);assert.equal(h.d.socket,null);assert.equal(h.d.health.phase,'idle');assert.equal(h.capture({type:'credentials',authenticated:true,token:'late'}),false);await h.clock.advance(120000);assert.equal(h.d.health.phase,'idle');
});
await check('only sixty seconds of uninterrupted healthy contact resets transient budget',async()=>{
 const h=setup();h.start();h.sockets[0].onerror();h.recapture();let ws=await h.identify();assert.equal(h.d.health.attempt,1);await h.clock.advance(14000);ws.event({type:'pong'});ws.onerror();await h.clock.advance(2000);h.recapture();ws=await h.identify();assert.equal(h.d.health.attempt,2);for(let i=0;i<4;i++){await h.clock.advance(15000);ws.event({type:'pong'});}assert.equal(h.d.health.attempt,0);h.d.clear();
});
await check('HTTP body hanging after command acceptance and late body settlement never replays or overwrites current generation',async()=>{
 const h=setup();h.start();await h.identify();const body=deferred();h.response={status:204,bodyPromise:body.promise};const command=h.d.control({type:'seek',positionMs:800});const rejected=assert.rejects(command,/unknown/);await flush();await h.clock.advance(5000);await rejected;h.recapture();h.response={status:200,body:state('replacement')};await h.identify();body.resolve(new ArrayBuffer(0));await flush();assert.equal(h.d.currentTarget,'replacement');assert.equal(h.d.health.command,'idle');assert.equal(h.posts().length,1);h.d.clear();
});
await check('abort-respecting fetch and rejected DNS/TLS both settle commands as unknown without replay',async()=>{
 for(const mode of ['abort','network']) {
  const h=setup();h.start();await h.identify();h.response=(_url,options)=>mode==='network'?Promise.reject(Error('DNS/TLS')):new Promise((_,reject)=>options.signal.addEventListener('abort',()=>reject(Error('AbortError'))));
  const pending=h.d.control({type:'toggle'});const rejected=assert.rejects(pending,/unknown/);await flush();if(mode==='abort')await h.clock.advance(5000);await rejected;assert.equal(h.d.health.phase,'renewingSession');assert.equal(h.posts().length,1);h.d.clear();
 }
});
await check('metadata 404 stays nonblocking; POST 403 scopes next until fresh accepted state',async()=>{
 const h=setup();
 try {
  h.start();const ws=await h.identify();
  h.response={status:404};
  await assert.rejects(h.d.metadata(uri),/metadata HTTP 404/);
  assert(h.d.health.controlsEnabled);
  assert.equal(h.sockets.length,1);
  const puts=h.requests.filter(r=>r.method==='PUT').length;
  h.response={status:403};
  await assert.rejects(h.d.control({type:'next'}),/control HTTP 403/);
  assert.equal(h.posts().length,1);
  assert.equal(h.d.health.phase,'ready');
  assert.equal(h.d.health.target,'available');
  assert.equal(h.d.health.command,'idle');
  assert(h.d.health.controlsEnabled);
  assert.equal(h.d.health.allowed.next,false);
  for(const key of ['resume','pause','previous','seek']) assert.equal(h.d.health.allowed[key],true,key);
  await assert.rejects(h.d.control({type:'next'}),/restricted/);
  assert.equal(h.posts().length,1,'blocked next is not dispatched or replayed');
  ws.event({payloads:[state()]});
  assert.equal(h.d.health.allowed.next,false,'exact replay must not clear denied operation');
  ws.event({payloads:[state('phone',uri,1899999999000)]});
  assert.equal(h.d.health.allowed.next,false,'older state cannot clear denied operation');
  ws.event({payloads:[state('phone',uri,1900000001000)]});
  assert.equal(h.d.health.allowed.next,true,'fresh accepted state clears operation denial');
  assert.equal(h.d.health.target,'available');
  assert(h.d.health.controlsEnabled);
  assert.equal(h.posts().length,1,'state recovery cannot replay playback');
  assert.equal(h.sockets.length,1);
  assert.equal(h.requests.filter(r=>r.method==='PUT').length,puts);
 } finally {h.d.clear();}
});

await check('seek-only restriction preserves other operations and blocks seek before POST',async()=>{
 const h=setup();
 try {
  h.start();const ws=await h.identify();
  const fresh=state('phone',uri,1900000001000);
  fresh.player_state.restrictions={disallow_seeking_reasons:['restricted']};
  ws.event({payloads:[fresh]});
  assert.equal(h.d.health.target,'available');
  assert(h.d.health.controlsEnabled);
  assert.equal(h.d.health.allowed.seek,false);
  for(const key of ['resume','pause','next','previous']) assert.equal(h.d.health.allowed[key],true,key);
  await assert.rejects(h.d.control({type:'seek',positionMs:9000}),/restricted/);
  assert.equal(h.posts().length,0);
  h.response={status:204};
  await h.d.control({type:'toggle'});
  assert.equal(h.posts().length,1);
  assert.equal(h.d.health.command,'awaitingConfirmation','204 is not device confirmation');
  await allDisabled(h);
  assert.equal(h.posts().length,1);
  const paused=state('phone',uri,1900000002000);
  paused.player_state.is_paused=true;
  paused.player_state.restrictions={disallow_seeking_reasons:['restricted']};
  ws.event({payloads:[paused]});
  assert.equal(h.d.health.command,'idle');
  assert.equal(h.d.health.allowed.seek,false);
  assert.equal(h.d.health.allowed.resume,true);
  assert.equal(h.sockets.length,1);
 } finally {h.d.clear();}
});


// POST denial is scoped to the authority at dispatch, not transient idle visibility.
for(const [event,settleAtIdle,expectDenied] of [
 ['exact',false,true],['older',false,true],['newer',false,false],
 ['permission',false,false],['handoff',false,false],
 ['idle-replay',false,true],['idle-replay',true,true],
 ['idle-newer',false,false],
])await check('review: scoped POST403 '+event+' settleAtIdle='+settleAtIdle,async()=>{
 const h=setup();try{
  h.start();const ws=await h.identify();const gate=deferred();
  h.response=()=>gate.promise;
  const rejected=assert.rejects(h.d.control({type:'next'}),error=>error?.httpStatus===403 && /control HTTP 403/.test(error.message));
  await flush();assert.equal(h.posts().length,1);
  const puts=h.requests.filter(r=>r.method==='PUT').length;
  const send=o=>ws.event({payloads:[o]});
  const idle=()=>send({active_device_id:'',player_state:{timestamp:1900000000100,is_playing:false}});
  if(event.startsWith('idle-')){
   idle();await allDisabled(h);assert.equal(h.posts().length,1);
   if(settleAtIdle){gate.resolve({status:403});await rejected;await allDisabled(h);}
   send(state('phone',uri,event==='idle-newer'?1900000000200:1900000000000));
  }else{
   const value=state(event==='handoff'?'speaker':'phone',uri,event==='older'?1899999999000:event==='newer'?1900000000100:1900000000000);
   if(event==='permission')value.player_state.restrictions={disallow_seeking_reasons:['new-authority']};
   send(value);
  }
  if(!settleAtIdle){gate.resolve({status:403});await rejected;}
  await flush();
  assert.equal(h.d.health.allowed.next,!expectDenied);
  assert.equal(h.d.health.allowed.pause,true);
  assert.equal(h.d.health.allowed.seek,event!=='permission');
  assert.equal(h.d.health.command,'idle');assert.equal(h.d.health.phase,'ready');
  assert.equal(h.d.health.target,'available');
  if(expectDenied)await assert.rejects(h.d.control({type:'next'}),/restricted/);
  assert.equal(h.posts().length,1,'no replay or extra POST');
  assert.equal(h.sockets.length,1);assert.equal(h.requests.filter(r=>r.method==='PUT').length,puts);
 }finally{h.d.clear();}
});
await check('review: existing POST403 survives idle and exact replay',async()=>{
 const h=setup();try{
  h.start();const ws=await h.identify();h.response={status:403};
  await assert.rejects(h.d.control({type:'next'}),e=>e?.httpStatus===403);
  ws.event({payloads:[{active_device_id:'',player_state:{is_playing:false}}]});
  await allDisabled(h);
  ws.event({payloads:[state()]});
  assert.equal(h.d.health.allowed.next,false);assert.equal(h.d.health.allowed.pause,true);
  await assert.rejects(h.d.control({type:'next'}),/restricted/);
  assert.equal(h.posts().length,1);assert.equal(h.sockets.length,1);
 }finally{h.d.clear();}
});

// Independent same-socket rotation regression coverage

const rotationTS=1900000000000;
async function rotationFresh(){const h=setup();h.start();const ws=await h.identify();return {h,ws};}
async function rotationDenied(h,type='next'){h.response={status:403};await assert.rejects(h.d.control({type}),e=>e?.httpStatus===403);await flush();}
async function rotationCan(h,type){h.response={status:204};const n=h.posts().length;try{await h.d.control({type,positionMs:50});}catch{}await flush();return h.posts().length>n;}
function rotationS({ts=rotationTS,position=1000}={}){const v=state('phone',uri,ts);v.player_state.position_as_of_timestamp=position;return {payloads:[v]};}
async function rotateWithSnapshot(h,ws,snapshot){
 h.response={status:200,body:snapshot};
 ws.event({headers:{'spotify-connection-id':'rotated-race-connection'}});
 await flush();
}
await check('same-socket connection rotation invalidates prior403 even with older same-device registration',async()=>{
 const {h,ws}=await rotationFresh();try{
 await rotationDenied(h,'next');
 await rotateWithSnapshot(h,ws,state('phone',uri,rotationTS-100));
 assert.equal(h.sockets.length,1);
 await allDisabled(h);
 h.response={status:200,body:state('phone',uri,rotationTS+1000)};
 await h.clock.advance(500);
 assert.equal(h.d.health.allowed.next,true,'new connection cannot inherit prior connection HTTP denial');
 assert.equal(await rotationCan(h,'next'),true);
 assert.equal(h.posts().length,2);
 }finally{h.d.clear();}
});
await check('same-socket late old403 cannot deny rotated connection after stale same-device registration',async()=>{
 const {h,ws}=await rotationFresh();try{
 const gate=deferred();h.response=()=>gate.promise;
 const pending=h.d.control({type:'next'}).catch(e=>e);await flush();
 await rotateWithSnapshot(h,ws,state('phone',uri,rotationTS-100));
 gate.resolve({status:403});await pending;await flush();
 assert.equal(h.sockets.length,1);
 await allDisabled(h);
 h.response={status:200,body:state('phone',uri,rotationTS+1000)};
 await h.clock.advance(500);
 assert.equal(h.d.health.allowed.next,true);
 assert.equal(await rotationCan(h,'next'),true);
 assert.equal(h.posts().length,2);
 }finally{h.d.clear();}
});
for(const identity of ['omitted','empty'])await check('rotated registration '+identity+' identity cannot restore retained target',async()=>{
 const {h,ws}=await rotationFresh();try{
 const snapshot=state('phone',uri,rotationTS-100);
 if(identity==='omitted')delete snapshot.active_device_id;else snapshot.active_device_id='';
 await rotateWithSnapshot(h,ws,snapshot);
 assert.equal(h.d.health.target,'unknown');
 assert.equal(await rotationCan(h,'next'),false);assert.equal(h.posts().length,0);
 }finally{h.d.clear();}
});
await check('pending Dealer idle before rotated stale registration prevents target resurrection',async()=>{
 const {h,ws}=await rotationFresh();try{
 const registration=deferred();h.response=()=>registration.promise;
 ws.event({headers:{'spotify-connection-id':'rotated-idle-connection'}});
 await flush();
 ws.event({payloads:[{active_device_id:'',player_state:{is_playing:false}}]});
 registration.resolve({status:200,body:state('phone',uri,rotationTS-100)});await flush();
 assert.equal(h.d.health.target,'unknown');
 await allDisabled(h);
 h.response={status:200,body:{active_device_id:'',player_state:{is_playing:false}}};
 await h.clock.advance(500);
 assert.equal(h.d.health.target,'absent');
 assert.equal(await rotationCan(h,'next'),false);assert.equal(h.posts().length,0);
 assert.equal(h.sockets.length,1);
 }finally{h.d.clear();}
});
await check('rotated stale registration retains the watermark and recovers only with a current observation',async()=>{
 const {h,ws}=await rotationFresh();try{
 ws.event(rotationS({ts:rotationTS+100,position:8000}));await flush();
 const accepted=h.samples.at(-1),count=h.samples.length;
 await rotateWithSnapshot(h,ws,state('phone',uri,rotationTS-100));
 assert.equal(h.d.health.target,'unknown');
 assert.equal(h.samples.length,count);assert.equal(h.samples.at(-1),accepted);
 ws.event(rotationS({ts:rotationTS,position:2000}));await flush();
 assert.equal(h.samples.length,count,'recovery must not regress accepted watermark');
 await allDisabled(h);
 h.response={status:200,body:state('phone',uri,rotationTS+1000)};
 await h.clock.advance(500);
 assert.equal(await rotationCan(h,'next'),true);assert.equal(decodeURIComponent(new URL(h.posts().at(-1).url).pathname.split('/').at(-1)),'phone');
 }finally{h.d.clear();}
});

await check('registration 410 and socket constructor failure recover through observation only',async()=>{
 const h=setup();h.response={status:410};h.start();await h.identify();assert.equal(h.d.health.phase,'renewingSession');h.recapture();h.response={status:200,body:state()};await h.identify();assert.equal(h.posts().length,0);h.d.clear();
 const e=setup();e.d.runtime.socket=()=>{throw Error('TLS');};e.start();await flush();assert.equal(e.d.health.phase,'renewingSession');assert.equal(e.needed,2);assert.equal(e.posts().length,0);e.d.clear();
});
await check('ID rotation cancels an old command immediately and old completion cannot affect current observation',async()=>{
 const h=setup();h.start();const ws=await h.identify();const late=deferred();h.response=()=>late.promise;const pending=h.d.control({type:'previous'});const rejected=assert.rejects(pending,/unknown/);await flush();
 h.response={status:200,body:state('new')};ws.event({headers:{'spotify-connection-id':'rotated'}});await rejected;await flush();assert(h.d.health.controlsEnabled);late.resolve({status:429,headers:{'retry-after':'900'}});await flush();assert.equal(h.d.health.phase,'ready');assert.equal(h.posts().length,1);h.d.clear();
});
await check('expired captured credentials cannot create rapid auth loops; retry budget is retained',async()=>{
 const h=setup();h.d.setEnabled(true);
 const expired={type:'credentials',authenticated:true,token:'expired',expiresAt:h.clock.wall-1};
 h.capture(expired);assert.equal(h.needed,2);assert.equal(h.sockets.length,0);
 h.capture(expired);assert.equal(h.d.health.phase,'retryWait');h.d.refresh(true);
 await h.clock.advance(1999);assert.equal(h.needed,2);assert.equal(h.sockets.length,0);
 await h.clock.advance(1);assert.equal(h.needed,3);assert.equal(h.d.health.phase,'renewingSession');h.d.clear();
});
await check('backward wall jump conservatively extends cooldown; offline flaps never multiply retry timers',async()=>{
 const h=setup();h.start();h.response={status:429,headers:{'retry-after':'10'}};await h.identify();h.clock.wall-=20000;
 for(let i=0;i<4;i++){h.d.setReachability('offline');h.d.setReachability('online');await h.clock.advance(100);}assert.equal(h.sockets.length,1);
 await h.clock.advance(29599);assert.equal(h.sockets.length,1);await h.clock.advance(1);h.recapture();assert.equal(h.sockets.length,2);h.d.clear();
});
await check('explicit account review starts one auth epoch without forbidden observer loop; cooldown cannot be bypassed by sign-in',async()=>{
 const h=setup();h.start();h.response={status:403};await h.identify();h.d.beginSignIn();assert.equal(h.d.health.phase,'renewingSession');assert.equal(h.sockets.length,1);h.response={status:200,body:state()};h.recapture('new-account');await h.identify();assert(h.d.health.controlsEnabled);h.d.clear();
 const r=setup();r.start();r.response={status:429,headers:{'retry-after':'10'}};await r.identify();const needs=r.needed;r.d.beginSignIn();assert.equal(r.needed,needs);assert.equal(r.d.health.phase,'rateLimited');r.d.clear();
});
await check('inactive-to-active revalidates expiry without waiting for suspended JS expiry timer',async()=>{
 const h=setup();h.start();await h.identify();h.d.setActivity('inactive');h.clock.wall+=4000000;h.clock.mono+=4000000;await allDisabled(h);h.d.setActivity('active');assert.equal(h.d.health.phase,'renewingSession');assert.equal(h.d.socket,null);h.d.clear();
});
await check('Retry-After HTTP-date uses server Date when local wall clock is skewed',async()=>{
 const h=setup();h.start();h.response={status:429,headers:{date:new Date(h.clock.wall-60000).toUTCString(),'retry-after':new Date(h.clock.wall-45000).toUTCString()}};await h.identify();assert.equal(h.d.health.retryNotBeforeWall-h.clock.wall,15000);await h.clock.advance(14999);assert.equal(h.sockets.length,1);await h.clock.advance(1);h.recapture();assert.equal(h.sockets.length,2);h.d.clear();
});
await check('sign-in requirement survives background, renderer, reachability and late auth until explicit user sign-in',async()=>{
 const h=setup();h.start();h.response={status:401};await h.identify();h.recapture('fresh');
 h.sockets.at(-1).onerror();h.recapture('fresh-after-transport-error');await h.identify();
 assert.equal(h.d.health.phase,'signInRequired');assert.equal(h.d.health.reason,'freshTokenRejected');const n=h.sockets.length, needs=h.needed;
 h.d.setEnabled(false);h.d.setEnabled(true);h.d.refresh();h.credentials('late');h.d.setReachability('offline');h.d.setReachability('online');await h.clock.advance(120000);assert.equal(h.d.health.phase,'signInRequired');assert.equal(h.sockets.length,n);assert.equal(h.needed,needs);h.d.beginSignIn();assert.equal(h.d.health.phase,'renewingSession');h.d.clear();
});
await check('resume gives a connecting socket one bounded active establishment window',async()=>{
 const h=setup();try {
  h.start();const old=h.sockets[0];h.d.setActivity('inactive');await h.clock.advance(50000);
  h.d.setActivity('active');assert.equal(h.d.socket,old);await allDisabled(h);
  await h.clock.advance(4999);assert.equal(h.d.socket,old);
  await h.clock.advance(1);assert.equal(h.d.health.phase,'renewingSession');assert.equal(old.readyState,3);
  h.recapture();await h.identify();assert(h.d.health.controlsEnabled);
 }finally{h.d.clear();}
});
await check('native send throwing without an error/close event still detaches and retries locally',async()=>{
 const h=setup();h.start();const ws=await h.identify();ws.send=()=>{throw Error('native transport disconnected');};await h.clock.advance(10000);assert.equal(h.d.health.phase,'renewingSession');assert.equal(h.d.socket,null);h.recapture();assert.equal(h.sockets.length,2);assert.equal(h.posts().length,0);h.d.clear();
});
await check('seeded jitter has exact deterministic backoff and positive-only rate-limit fallback',async()=>{
 const expected=seeded(123);for(let i=0;i<40;i++)expected();const h=setup(seeded(123));h.start();h.response={status:503};await h.identify();h.recapture();await h.identify();assert.equal(h.d.health.nextRetryAtWall,h.clock.wall+2000*(0.8+expected()*0.4));h.d.clear();
 const rateExpected=seeded(456);for(let i=0;i<40;i++)rateExpected();const r=setup(seeded(456));r.start();r.response={status:429};await r.identify();const wait=30000*(1+rateExpected()*0.2);assert.equal(r.d.health.retryNotBeforeWall,r.clock.wall+wait);assert(wait>=30000);r.d.clear();
});
for(const method of ['POST','GET'])await check(`${method} 401 renews once and fresh-token rejection stops even after successful observer registration`,async()=>{
 const h=setup();h.start();await h.identify();h.response={status:401};
 const send=()=>method==='POST'?h.d.control({type:'next'}):h.d.metadata(uri);
 await assert.rejects(send(),/HTTP 401/);assert.equal(h.d.health.phase,'renewingSession');
 h.recapture('fresh');h.response={status:200,body:state()};await h.identify();assert(h.d.health.controlsEnabled);h.response={status:401};await assert.rejects(send(),/HTTP 401/);assert.equal(h.d.health.phase,'signInRequired');assert.equal(h.posts().length,method==='POST'?2:0);await h.clock.advance(120000);assert.equal(h.d.health.phase,'signInRequired');h.d.clear();
});
// Execute the actual injected browser script with independently controlled fetch/body and lifecycle.
function browser(response) {
 const clock=new Clock(), events={}, messages=[], requests=[];
 class Xhr {open(){}setRequestHeader(){}send(){}}
 const window={fetch:(...args)=>{requests.push(args);return response(...args);},WebSocket:class{},ReactNativeWebView:{postMessage:raw=>messages.push(JSON.parse(raw))},addEventListener:(name,fn)=>{(events[name]??=[]).push(fn);}};
 const context={window,XMLHttpRequest:Xhr,URL,Headers,AbortController,location:{origin:'https://open.spotify.com',href:'https://open.spotify.com/'},setTimeout:(fn,ms)=>clock.set(fn,ms),clearTimeout:clock.clear};
 const install=()=>runInNewContext(bootstrap,context);install();return {clock,events,messages,requests,install,window};
}
await check('warm browser capture fetches an authenticated token and discards superseded probe results',async()=>{
 const old=deferred();let reads=0;
 const response=(token)=>({status:200,json:async()=>({accessToken:token,isAnonymous:false})});
 const b=browser(async input=>{
  if(!String(input).startsWith('/api/token')) return {status:204};
  switch(++reads) {
   case 1:return response('cold-token');
   case 2:return old.promise;
   default:return response('fresh-token');
  }
 });
 await flush();
 await b.window.fetch('https://spclient.spotify.com/connect-state/v1/devices/browser',{method:'PUT'});
 new b.window.WebSocket('wss://dealer.spotify.com/?access_token=obsolete-bearer');
 b.window.__startDetectorCapture(7);await flush();
 assert.equal(reads,2);
 const oldRequest=b.requests.at(-1)[1];
 assert.equal(oldRequest.credentials,'include');assert.equal(oldRequest.cache,'no-store');
 b.window.__cancelDetectorCapture(7);
 assert(oldRequest.signal.aborted);
 b.window.__startDetectorCapture(8);await flush();
 old.resolve(response('obsolete-result'));await flush();
 const captured=b.messages.filter(m=>m.captureId===8);
 assert.equal(reads,3);
 assert.equal(captured.find(m=>m.type==='credentials').token,'fresh-token');
 assert.equal(captured.find(m=>m.type==='socket').url,'wss://dealer.spotify.com/');
 assert.equal(captured.find(m=>m.type==='observerEndpoint').url,'https://spclient.spotify.com/connect-state/v1/devices/browser');
 assert(!b.messages.some(m=>m.captureId===7&&m.type==='credentials'));
 b.window.__cancelDetectorCapture(8);
 assert.equal(b.clock.timers.size,0);
});
await check('bootstrap failure then success; at most one in-flight probe; bounded two attempts',async()=>{
 let count=0;const b=browser(async()=>{if(++count===1)throw Error('network');return {status:200,json:async()=>({accessToken:'fresh',isAnonymous:false})};});await flush();await b.clock.advance(1999);assert.equal(count,1);await b.clock.advance(1);assert.equal(count,2);assert(b.messages.some(m=>m.type==='credentials'));await b.clock.advance(60000);assert.equal(count,2);assert.equal(b.clock.timers.size,0);
});
for(const mode of ['fetch','body'])await check(`bootstrap hanging ${mode}: 5s independent deadlines, no overlap, finite episode`,async()=>{
 const b=browser(()=>mode==='fetch'?new Promise(()=>{}):Promise.resolve({status:200,json:()=>new Promise(()=>{})}));await flush();await b.clock.advance(4999);assert.equal(b.requests.length,1);await b.clock.advance(1+2000);assert.equal(b.requests.length,2);await b.clock.advance(5000);assert(b.messages.some(m=>m.type==='session'&&m.state==='unavailable'));await b.clock.advance(45000);assert.equal(b.requests.length,2);b.events.pagehide.forEach(fn=>fn());assert.equal(b.clock.timers.size,0);
});
await check('bootstrap pagehide/pageshow/reinjection restarts once; obsolete body credentials ignored',async()=>{
 const late=deferred();let count=0;const b=browser(async()=>({status:200,json:()=>++count===1?late.promise:Promise.resolve({accessToken:'new',isAnonymous:false})}));await flush();b.events.pagehide.forEach(fn=>fn());b.install();b.events.pageshow.forEach(fn=>fn());b.events.pageshow.forEach(fn=>fn());await flush();assert.equal(b.requests.length,2);late.resolve({accessToken:'obsolete',isAnonymous:false});await flush();assert.deepEqual(b.messages.filter(m=>m.type==='credentials').map(m=>m.token),['new']);assert.equal(b.clock.timers.size,0);
});
await check('late verified observer body from obsolete same-document epoch cannot restore credentials',async()=>{
 const text=deferred();const b=browser(async input=>String(input).startsWith('/api/token')?{status:200,json:()=>new Promise(()=>{})}:{status:200,headers:new Headers(),clone:()=>({text:()=>text.promise})});
 await b.window.fetch('https://spclient.spotify.com/connect-state/v1/devices/observer',{method:'PUT',headers:{authorization:'Bearer obsolete'}});await flush();b.events.pagehide.forEach(fn=>fn());text.resolve(JSON.stringify({player_state:{is_paused:true}}));await flush();assert.equal(b.messages.filter(m=>m.type==='credentials'&&m.authenticated===true).length,0);assert.equal(b.clock.timers.size,0);
});
await check('review: successful bootstrap does not restart probes through reinjection or __probeToken; a new host document does',async()=>{
 let count=0;const response=async()=>{count++;return {status:200,json:async()=>({accessToken:'token-'+count,isAnonymous:false})};};
 const b=browser(response);await flush();b.window.__probeToken();b.install();b.events.pageshow.forEach(fn=>fn());await b.clock.advance(60000);assert.equal(count,1);assert.equal(b.clock.timers.size,0);
 const next=browser(response);await flush();assert.equal(count,2);assert(next.messages.some(m=>m.type==='credentials'&&m.token==='token-2'));assert.equal(next.clock.timers.size,0);
});
await check('review: exhausted probe retains passive verified capture but cannot start an unbounded new probe',async()=>{
 const b=browser(async input=>String(input).startsWith('/api/token')?Promise.reject(Error('offline')):{status:200,headers:new Headers(),clone:()=>({text:async()=>JSON.stringify({player_state:{is_paused:true}})})});await flush();await b.clock.advance(12000);const count=b.requests.length;assert.equal(count,2);b.window.__probeToken();b.install();await flush();assert.equal(b.requests.length,count);
 await b.window.fetch('https://spclient.spotify.com/connect-state/v1/devices/observer',{method:'PUT',headers:{authorization:'Bearer passive-verified'}});await flush();assert(b.messages.some(m=>m.type==='credentials'&&m.authenticated===true&&m.token==='passive-verified'));assert.equal(b.clock.timers.size,0);
});
await check('review: whole-episode deadline parks passive capture until intended pageshow or host remount',async()=>{
 let available=false;const response=async input=>String(input).startsWith('/api/token')?(available?{status:200,json:async()=>({accessToken:'new-episode',isAnonymous:false})}:new Promise(()=>{})):{status:200,headers:new Headers(),clone:()=>({text:async()=>JSON.stringify({player_state:{is_paused:true}})})};
 const b=browser(response);await flush();const [id,deadline]=[...b.clock.timers].find(([,t])=>t.at===20000);b.clock.timers.delete(id);b.clock.mono=20000;b.clock.wall+=20000;deadline.fn();await flush();assert(b.messages.some(m=>m.type==='session'&&m.state==='unavailable'));
 const count=b.requests.length;b.window.__probeToken();b.install();await flush();assert.equal(b.requests.length,count);await b.window.fetch('https://spclient.spotify.com/connect-state/v1/devices/observer',{method:'PUT',headers:{authorization:'Bearer obsolete'}});await flush();assert(!b.messages.some(m=>m.type==='credentials'&&m.authenticated===true));assert.equal(b.clock.timers.size,0);
 available=true;b.events.pageshow.forEach(fn=>fn());await flush();assert(b.messages.some(m=>m.type==='credentials'&&m.token==='new-episode'));assert.equal(b.clock.timers.size,0);
 const remounted=browser(response);await flush();assert(remounted.messages.some(m=>m.type==='credentials'&&m.token==='new-episode'));assert.equal(remounted.clock.timers.size,0);
});
await check('health presentation distinguishes no device, offline, denial and sign-in without routing mutation',async()=>{
 const h=setup();h.start();h.response={status:200,body:{player_state:{is_paused:true}}};await h.identify();assert.match(spotifyHealthMessage(h.d.health),/no active/);h.d.setReachability('offline');assert.match(spotifyHealthMessage(h.d.health),/Offline/);assert.equal(h.d.health.source,'nativeSpotify');h.d.clear();
 const source=readFileSync('components/lyrics/spotify-connection-strip.tsx','utf8');assert(source.includes("s.playbackMode === 'mobile' && s.connectionStatus !== 'connected'"));assert(!source.includes('setState'));
 const controls=readFileSync('components/lyrics/playback-controls.tsx','utf8');
 assert(controls.includes('.enabled(!controlsDisabled)'));
 assert(controls.includes('accessibilityState={{ disabled, busy: pending }}'));
 assert.match(controls, /if \(!controlsDisabled\) \{[^}]*onSeek\(seekPositionMs, gesture\.seekEpoch, gesture\.token\)[^}]*\}\s*cancelScrub\(sequence\);/);
 for(const operation of ['previousDisabled','nextDisabled','playPauseDisabled']) assert(controls.includes('disabled={controlsDisabled || '+operation+'}'));
 assert(controls.includes('controlsDisabled={controlsDisabled || seekDisabled}'));
 for(const command of ['previous','next','play','seek']) assert(controls.includes('pending={pendingCommands?.'+command+'Pending}'));
});

for (const stage of ['connect','id','headers','body']) await check('review: lossy five-second deadline for '+stage, async()=>{
 const h=setup();try{
  const pending=deferred();if(stage==='headers')h.response=()=>pending.promise;
  if(stage==='body')h.response={status:200,bodyPromise:pending.promise};
  h.start();const ws=h.sockets[0];
  if(stage==='id')ws.open();
  if(stage==='headers'||stage==='body')await h.identify();
  await h.clock.advance(4999);assert.equal(h.d.socket,ws);
  await h.clock.advance(1);assert.equal(h.d.socket,null);assert.equal(h.d.health.phase,'renewingSession');
  assert.equal(h.d.health.attempt,1);assert.equal(h.posts().length,0);
  h.response={status:200,body:state('fresh')};h.recapture();await h.identify();
  pending.resolve(stage==='body'?new TextEncoder().encode(JSON.stringify(state('obsolete'))).buffer:{status:200,body:state('obsolete')});
  await flush();assert.equal(h.d.currentTarget,'fresh');assert(h.d.health.controlsEnabled);
 }finally{h.d.clear();assert.equal(h.clock.timers.size,0);}
});
for (const recovery of ['late pong', 'valid Dealer state', 'stalled timer']) await check(`review: heartbeat tolerates ${recovery} between misses`,async()=>{
 const h=setup();try{
  h.start();const ws=await h.identify();ws.pongs=false;
  await h.clock.advance(15000);
  assert.equal(h.d.socket,ws);assert(h.d.health.controlsEnabled);
  if(recovery==='late pong') ws.event({type:'pong'});
  if(recovery==='valid Dealer state') ws.event({payloads:[state()]});
  if(recovery==='stalled timer') {
   await h.clock.advance(5000);
   const deadline=h.d.pongDeadline, timer=h.clock.timers.get(deadline);
   h.clock.timers.delete(deadline);h.clock.mono+=7500;h.clock.wall+=7500;
   timer.fn();await flush();assert.equal(h.d.socket,ws);
   await h.clock.advance(7500);
  } else await h.clock.advance(10000);
  assert.equal(h.d.socket,ws);assert(h.d.health.controlsEnabled);
  await h.clock.advance(10000);
  assert.equal(ws.readyState,3);assert.equal(h.needed,2);
  assert.equal(h.d.health.phase,'renewingSession');
 }finally{h.d.clear();}
});
for(const change of ['pause','seek','track','handoff','idle'])await check('review: lossy pongs without playback events reconcile missed '+change,async()=>{
 const h=setup();try{h.start();const ws=await h.identify();
 // Establish Dealer authority first, including the old handoff identity.
 ws.event({payloads:[state()]});
 const fresh=change==='idle'?{player_state:{is_paused:true}}:state(change==='handoff'?'other-phone':'phone',change==='track'?'spotify:track:0000000000000000000001':uri,h.clock.wall+1000);
 if(change==='pause'){fresh.player_state.is_playing=false;fresh.player_state.is_paused=true;}
 if(change==='seek')fresh.player_state.position_as_of_timestamp=42000;
 if(change==='handoff')fresh.player_state.session_id='new-session';
 h.response={status:200,body:fresh};await h.clock.advance(14999);
 assert.equal(h.requests.filter(r=>r.method==='PUT').length,1);
 await h.clock.advance(1);assert.equal(h.requests.filter(r=>r.method==='PUT').length,2);
 assert.equal(h.d.socket,ws);assert.equal(h.posts().length,0);assert.equal(h.d.health.attempt,0);
 if(change==='idle')assert.equal(h.d.health.target,'absent');
 if(change==='pause')assert.equal(h.samples.at(-1).playing,false);
 if(change==='seek')assert.equal(h.samples.at(-1).positionMs,42000);
 if(change==='track')assert.equal(h.samples.at(-1).uri,fresh.player_state.track.uri);
 if(change==='handoff')assert.equal(h.d.currentTarget,'other-phone');
 }finally{h.d.clear();}
});
for(const mode of ['paused','idle'])await check('review: lossy '+mode+' snapshot cadence discovers remote playback',async()=>{
 const h=setup();try{
  h.response={status:200,body:mode==='idle'?{player_state:{is_paused:true}}:{...state(),player_state:{...state().player_state,is_playing:false,is_paused:true}}};
  h.start();await h.identify();h.response={status:200,body:state('remote',uri,h.clock.wall+1000)};
  const delay=mode==='paused'?30000:60000;await h.clock.advance(delay-1);
  assert.equal(h.requests.length,1);await h.clock.advance(1);assert.equal(h.requests.length,2);assert.equal(h.d.currentTarget,'remote');assert.equal(h.samples.at(-1).playing,true);
 }finally{h.d.clear();}
});
for(const mode of ['headers','body','empty','429'])await check('review: lossy periodic '+mode+' bounded with pongs alive',async()=>{
 const h=setup();try{h.start();await h.identify();const pending=deferred();
 h.response=mode==='headers'?()=>pending.promise:mode==='body'?{status:200,bodyPromise:pending.promise}:mode==='429'?{status:429,headers:{'retry-after':'30'}}:{status:200,body:{}};
 await h.clock.advance(15000);assert.equal(h.requests.length,2);
 if(mode==='headers'||mode==='body'){assert(h.d.health.controlsEnabled,'routine snapshot does not disable controls');await h.clock.advance(4999);assert.equal(h.sockets.length,1);await h.clock.advance(1);}
 assert.equal(h.d.health.phase,mode==='429'?'rateLimited':'renewingSession');assert.equal(h.d.socket,null);
 assert.equal(h.requests.length,2);assert.equal(h.posts().length,0);
 if(mode==='429'){h.d.setReachability('online','WIFI');h.d.setReachability('online','CELLULAR');h.d.refresh(true);await h.clock.advance(29999);assert.equal(h.sockets.length,1);await h.clock.advance(1);h.recapture();assert.equal(h.sockets.length,2);}
 }finally{h.d.clear();}
});
for(const changed of ['handoff','idle'])await check('review: lossy snapshot cannot overwrite Dealer '+changed+' arriving during response',async()=>{
 const h=setup();try{h.start();const ws=await h.identify();const pending=deferred();h.response={status:200,bodyPromise:pending.promise};
 await h.clock.advance(15000);
 const fresh=changed==='idle'?{player_state:{is_paused:true}}:state('new-phone','spotify:track:0000000000000000000001',h.clock.wall);
 ws.event({payloads:[fresh]});pending.resolve(new TextEncoder().encode(JSON.stringify(state('obsolete'))).buffer);await flush();
 assert.equal(h.d.currentTarget,changed==='idle'?undefined:'new-phone');assert.equal(h.d.socket,ws);assert.equal(h.posts().length,0);
 }finally{h.d.clear();}
});
for(const stage of ['connect','snapshot','command'])await check('review: lossy WIFI to CELLULAR replaces '+stage+' immediately and ignores obsolete completions',async()=>{
 const h=setup();try{h.d.setReachability('online','WIFI');h.start();const old=h.sockets[0];const pending=deferred();let command;
 if(stage!=='connect')await h.identify();
 if(stage==='snapshot'){h.response={status:200,bodyPromise:pending.promise};await h.clock.advance(15000);}
 if(stage==='command'){h.response=()=>pending.promise;command=assert.rejects(h.d.control({type:'next'}),/unknown/);await flush();}
 const late=old.onmessage;h.d.setReachability('online','CELLULAR');
 const count = stage === 'connect' ? 1 : 2;
 assert.equal(old.readyState,3);assert.equal(h.sockets.length,count);assert.equal(h.d.health.attempt,0);assert(!h.d.health.controlsEnabled);
 h.d.setReachability('online','CELLULAR');assert.equal(h.sockets.length,count);
 if(stage==='connect')h.recapture();
 assert.equal(h.sockets.length,2);
 h.response={status:200,body:state('fresh',uri,h.clock.wall+1)};await h.identify();
 pending.resolve(stage==='snapshot'?new TextEncoder().encode(JSON.stringify(state('obsolete'))).buffer:{status:204});
 if(command)await command;late({data:JSON.stringify({payloads:[state('obsolete')]})});await flush();
 assert.equal(h.d.currentTarget,'fresh');assert(h.d.health.controlsEnabled);assert.equal(h.posts().length,stage==='command'?1:0);
 }finally{h.d.clear();}
});
await check('review: lossy path flapping coalesces without parallel sockets or bypassing offline/auth guards',async()=>{
 const h=setup();try{h.d.setReachability('online','WIFI');h.start();await h.identify();
 h.d.setReachability('online','CELLULAR');h.d.setReachability('online','WIFI');h.d.setReachability('online','CELLULAR');
 assert.equal(h.sockets.length,2);assert.equal(h.d.socket,null);await h.clock.advance(999);assert.equal(h.sockets.length,2);await h.clock.advance(1);assert.equal(h.sockets.length,3);
 h.d.setReachability('offline','WIFI');await h.clock.advance(60000);assert.equal(h.sockets.length,3);
 h.d.setReachability('online','CELLULAR');await h.clock.advance(500);await h.identify();
 h.response={status:403};h.d.refresh(true);h.recapture();await h.identify();assert.equal(h.d.health.phase,'denied');const n=h.sockets.length;
 h.d.setReachability('online','WIFI');await h.clock.advance(60000);assert.equal(h.sockets.length,n);assert.equal(h.d.health.phase,'denied');
 }finally{h.d.clear();}
});
await check('review: lossy lost command ack reconciles observed playback without replay',async()=>{
 const h=setup();try{h.start();await h.identify();h.response={status:204};await h.d.control({type:'next'});
 h.response={status:200,body:state('phone','spotify:track:0000000000000000000001',h.clock.wall+1000)};
 await h.clock.advance(5000);assert.equal(h.posts().length,1);assert.equal(h.sockets.length,1);assert.equal(h.d.health.command,'idle');assert.equal(h.samples.at(-1).uri,'spotify:track:0000000000000000000001');
 await h.clock.advance(15000);assert.equal(h.posts().length,1);
 }finally{h.d.clear();}
});

for(const mode of ['idle','paused'])await check('review: lossy '+mode+' to playing shortens snapshot without push postponement',async()=>{
 const h=setup();try{h.response={status:200,body:mode==='idle'?{player_state:{is_paused:true}}:{...state(),player_state:{...state().player_state,is_playing:false,is_paused:true}}};
 h.start();const ws=await h.identify();await h.clock.advance(1000);ws.event({payloads:[state('phone',uri,h.clock.wall)]});
 h.response={status:200,body:state('phone','spotify:track:0000000000000000000001',h.clock.wall+15000)};
 for(let i=0;i<14;i++){await h.clock.advance(1000);ws.event({payloads:[state('phone',uri,h.clock.wall)]});}
 assert.equal(h.requests.length,1);await h.clock.advance(1000);assert.equal(h.requests.length,2);assert.equal(h.samples.at(-1).uri,'spotify:track:0000000000000000000001');
 }finally{h.d.clear();}
});

for(const kind of ['metadata','command'])await check('review: lossy '+kind+' slow headers and body share five-second total budget',async()=>{
 const h=setup();try{h.start();await h.identify();const headers=deferred(),body=deferred();h.response=()=>headers.promise;
 const work=kind==='metadata'?h.d.metadata(uri):h.d.control({type:'next'});const settled=assert.rejects(work);
 await h.clock.advance(4000);headers.resolve({status:200,bodyPromise:body.promise});await flush();
 await h.clock.advance(999);assert.equal(h.requests.at(-1).signal.aborted,false);
 await h.clock.advance(1);await settled;assert.equal(h.requests.at(-1).signal.aborted,true);
 body.resolve(new ArrayBuffer(0));await flush();assert.equal(h.posts().length,kind==='command'?1:0);
 }finally{h.d.clear();assert.equal(h.clock.timers.size,0);}
});
if(!baseline)console.log(`Spotify recovery matrix passed: ${cases} deterministic cases; actual detector/bootstrap, injected clocks/fetch/socket/body/callbacks, no external playback.`);

if(baseline){console.log(`Review baseline ${baseline}: ${baselineFailures} failures, ${cases} passes`);process.exitCode=baselineFailures?1:0;}
