import type { PlaybackPacket } from '../types/bridge';

export type Player = {
  session: string; player: string; name: string; revision: string;
  id: string; uri?: string; storeId?: string; title: string; artist: string; album: string;
  durationMs: number; artworkUrl: string; playing: boolean; speed: number;
  positionMs: number; ageMs: number; actions: string[];
};
export type Snapshot = { status: 'ready' | 'connecting' | 'denied' | 'unavailable'; players: Player[] };

export function selectPlayer(players: Player[], last?: string, pinned?: string) {
  const previous = players.find(p => p.session === last);
  return players.find(p => p.session === pinned) ?? (previous?.playing ? previous :
    players.find(p => p.playing) ?? previous ?? (last ? undefined : players[0]));
}

export function systemPacket(p: Player, now = Date.now()): PlaybackPacket {
  const apple = p.session === 'apple-music';
  const sourceKind = apple ? 'apple-music' : 'android-media-session';
  const ids = new Set([p.id, p.uri].map(value => /^spotify:track:([a-zA-Z0-9]{22})$/.exec(value ?? '')?.[1]).filter(Boolean));
  const spotifyTrackId = !apple && p.player === 'com.spotify.music' && ids.size === 1 ? [...ids][0] : undefined;
  const appleStoreId = apple && /^[1-9]\d*$/.test(p.storeId ?? '') ? p.storeId : undefined;
  const known = Number.isFinite(p.positionMs) && p.positionMs >= 0;
  const durationMs = Number.isFinite(p.durationMs) && p.durationMs > 0 ? p.durationMs : 0;
  const projecting = known && p.playing && p.ageMs >= 0 && p.ageMs <= 300_000 &&
    Number.isFinite(p.speed) && p.speed > 0;
  const elapsed = p.playing && Number.isFinite(p.speed) && p.speed > 0 && p.ageMs >= 0
    ? Math.min(300_000, p.ageMs) * p.speed : 0;
  const position = known ? p.positionMs + elapsed : 0;
  const nativeTrackId = JSON.stringify([sourceKind, p.player, p.id]);
  const native = { source: sourceKind, confidence: 'native' as const };
  return {
    type: 'playback', sourceKind, playerKey: p.player, playerName: p.name, mediaSessionId: p.session,
    trackId: JSON.stringify([p.session, nativeTrackId, p.title, p.artist, p.album, durationMs, appleStoreId, spotifyTrackId]),
    nativeTrackId, appleStoreId, spotifyTrackId,
    identityProvenance: { ...(spotifyTrackId && { spotifyTrackId: native }), ...(appleStoreId && { appleStoreId: native }) },
    title: p.title, artist: p.artist, album: p.album, artworkUrl: p.artworkUrl || '', durationMs,
    positionMs: Math.min(position, durationMs || Infinity), timestamp: now, capturedAtMs: now,
    isPlaying: projecting, playbackRate: projecting ? p.speed : 1,
    timingQuality: !known ? 'unknown' : !p.playing ? 'frozen' : !projecting ? 'stale' : apple ? 'exact' : 'projected',
    capabilities: {
      canPlay: p.actions.includes('play'), canPause: p.actions.includes('pause'),
      canNext: p.actions.includes('next'), canPrevious: p.actions.includes('previous'),
      canSeek: !!durationMs && p.actions.includes('seek'), hasDuration: !!durationMs, hasArtwork: !!p.artworkUrl,
    },
  };
}
