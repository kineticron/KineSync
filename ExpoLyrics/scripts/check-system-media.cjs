'use strict';
const assert = require('node:assert/strict');
const { createLoader } = require('./test-support/behavior/module.cjs');
const { projectPosition, anchorChanged } = require('../lib/rust-lyrics-protocol.js');

let now = 1700000000000, saved = 'mobile', responses = [], calls = [];
const load = createLoader({
  'react-native': { Platform: { OS: 'web' }, AppState: { currentState: 'background' } },
  '@react-native-async-storage/async-storage': { getItem: async key =>
    key === 'kinesync_bridge_settings' ? JSON.stringify({ playbackMode: saved }) : null },
  'expo-secure-store': {},
}, {
  AbortController, URL, Date: class extends Date { static now() { return now; } },
  performance: { now: () => now },
  fetch: async url => {
    calls.push(url);
    const body = responses.shift();
    if (!body) throw Error('offline');
    return { ok: !body.status, json: async () => body };
  },
});
const { selectPlayer, systemPacket } = load('lib/system-media.ts').exports;
const { recordingResolver } = load('lib/track-identity-resolver.ts').exports;
const { getBridgeSettings } = load('lib/bridge-settings.ts').exports;
const { usePlaybackStore: store, getLivePlaybackPosition } = load('store/playback-store.ts').exports;
const id = '0123456789abcdefghijkl', isrc = 'USABC2400001';
const p = { player: 'com.spotify.music', session: 'one', name: 'Spotify', title: 'Song', artist: '박',
  album: '', durationMs: 450000, positionMs: 5000, ageMs: 2000, playing: true, speed: 1.5,
  actions: ['pause','seek'], id: 'spotify:track:' + id };
const paused = { ...p, session: 'two', player: 'local', playing: false };
const packet = systemPacket(p);
assert.equal(selectPlayer([paused,p]), p);
assert.equal(selectPlayer([p,paused], 'one', 'two'), paused);
assert.equal(selectPlayer([paused], 'one'), undefined);
assert.equal(selectPlayer([{...p, playing:false},paused], 'two'), paused);
assert.equal(packet.positionMs, 8000);
assert.equal(packet.spotifyTrackId, id);
assert.equal(systemPacket(paused).spotifyTrackId, undefined);
assert.equal(systemPacket({...p,id:'prefix:' + p.id}).spotifyTrackId, undefined);
assert.equal(systemPacket({...p,uri:'spotify:track:'+'z'.repeat(22)}).spotifyTrackId, undefined);
assert.equal(systemPacket({...p, session:'apple-music', storeId:'123'}).appleStoreId, '123');
assert.equal(systemPacket({...p, session:'apple-music', storeId:'123'}).spotifyTrackId, undefined);
assert.equal(systemPacket({...p, durationMs:0}).capabilities.canSeek, false);
assert.equal(systemPacket({...p, actions:[]}).capabilities.canSeek, false);
assert.equal(systemPacket(paused).positionMs, 5000);
assert.equal(systemPacket({...p,positionMs:-1}).timingQuality, 'unknown');
assert.equal(systemPacket({...p,ageMs:-1}).isPlaying, false);
assert.equal(systemPacket({...p,ageMs:300001}).timingQuality, 'stale');
assert.equal(systemPacket({...p,ageMs:300001}).positionMs, systemPacket({...p,ageMs:300000}).positionMs);
assert.equal(systemPacket({...p,durationMs:6000}).positionMs,6000);

async function run() {
  for (saved of ['mobile','desktop','system-media']) assert.equal((await getBridgeSettings()).playbackMode,saved);
  const state = store.getState;
  state().setPlaybackMode('system-media');
  assert.equal(state().ingestPacket(packet,'mobile').accepted,false);
  assert.equal(state().ingestPacket(packet,'system-media').accepted,true);
  const first = state();
  now += 2000;
  assert.equal(getLivePlaybackPosition(),11000);
  assert.equal(projectPosition(first, now),11000);
  assert.ok(anchorChanged({...first,playbackRate:1},first));
  state().setPlaybackMode('desktop');
  assert.equal(state().currentTrack,null);
  assert.equal(state().ingestPacket(packet,'system-media').accepted,false);
  state().setPlaybackMode('system-media');
  state().ingestPacket(systemPacket(p),'system-media');
  assert.ok(state().currentTrack.trackGeneration > first.currentTrack.trackGeneration);
  assert.ok(state().modeGeneration > first.modeGeneration);

  const { resolveMobileArtworkUrl } = load('lib/mobile-artwork-resolver.ts').exports;
  const region = new Intl.Locale(Intl.DateTimeFormat().resolvedOptions().locale).region?.toLowerCase();
  if (region) {
    responses.push({results:[{kind:'song',trackId:123,trackViewUrl:'https://music.apple.com/'+region+'/song/123',
      trackName:p.title,artistName:p.artist,trackTimeMillis:p.durationMs,artworkUrl100:'https://is1.mzstatic.com/100x100bb.jpg'}]});
    assert.equal(await resolveMobileArtworkUrl({...p,sourceKind:'apple-music',appleStoreId:'123'}),
      'https://is1.mzstatic.com/600x600bb.jpg');
    assert.match(calls.pop(),/itunes.apple.com\/lookup/);
  }
  const track = { id:'local', title:p.title, artist:p.artist, durationMs:100000, isrc };
  const row = { id, name:p.title, artists:[{name:p.artist}], duration_ms:102000, external_ids:{isrc} };
  const lookup = (key, items) => {
    responses.push({ tracks:{items} });
    return recordingResolver({...track,id:key},'token').resolveRecording();
  };
  const request = lookup('a',[row]);
  assert.equal(request,recordingResolver({...track,id:'a'},'token').resolveRecording());
  assert.equal((await request).spotifyTrackId,id);
  assert.match(calls[0],/isrc%3AUSABC2400001/);
  now += 29 * 86400000;
  assert.equal((await recordingResolver({...track,id:'a'},'token').resolveRecording()).spotifyTrackId,id);
  assert.equal(calls.length,1);
  now += 86400000;
  assert.equal((await lookup('a',[])).spotifyTrackId,undefined);
  now += 599999;
  await recordingResolver({...track,id:'a'},'token').resolveRecording();
  assert.equal(calls.length,2);
  now++;
  assert.equal((await lookup('a',[row])).spotifyTrackId,id);
  for (const [i,bad] of [{duration_ms:102001},{name:'Song (Live)'},{name:'Song (Remix)'},
    {artists:[{name:'Other'}]}, {linked_from:{id}}, {external_ids:{isrc:'USABC2400002'}}].entries()) {
    assert.equal((await lookup('bad'+i,[{...row,...bad}])).spotifyTrackId,undefined);
  }
  assert.equal((await lookup('ambiguous',[row,{...row,id:'x'.repeat(22)}])).spotifyTrackId,undefined);
  assert.equal((await recordingResolver({...track,durationMs:0},'token').resolveRecording()).spotifyTrackId,undefined);
  for (const status of [401,429,0]) {
    responses.push(status ? {status} : null);
    await recordingResolver({...track,id:String(status)},'token').resolveRecording();
    assert.equal((await lookup(String(status),[row])).spotifyTrackId,id);
  }
  const dz = { id:123, title:p.title, artist:{name:p.artist}, duration:98 };
  responses.push({data:[dz]}, {...dz,isrc});
  const details = await recordingResolver({...track,isrc:undefined},'').resolveRecording();
  assert.equal(details.isrc,isrc);
  assert.equal(details.spotifyTrackId,undefined);
  assert.equal(details.identityProvenance.isrc.source,'deezer');
  assert.match(calls.at(-1),/deezer.com\/track\/123$/);
  responses.push({data:[]},{recordings:[{title:p.title,length:100000,'artist-credit':[{name:p.artist}],isrcs:[isrc,'USABC2400002']}]});
  const conflict = await recordingResolver({...track,id:'mb',isrc:undefined},'token').resolveRecording();
  assert.equal(conflict.isrc,undefined);
  assert.equal(conflict.spotifyTrackId,undefined);
  assert.equal(responses.length,0);
  console.log('System media PASS. Real packet, store, clock, settings and resolver with injected player, storage, time and catalog responses.');
}
run().catch(error=>{console.error(error);process.exitCode=1;});
