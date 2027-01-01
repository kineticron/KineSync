import type { IdentityFieldProvenance, IdentityProvenance, Track } from '../types/bridge';

const version = 1;
const validId = /^[a-zA-Z0-9]{22}$/;
const validCode = /^[A-Z]{2}[A-Z0-9]{3}\d{7}$/;
const normalize = (s: string) => s.normalize('NFC').trim().replace(/\s+/gu, ' ').toLowerCase();
const code = (s?: string) => validCode.test(s?.toUpperCase() ?? '') ? s!.toUpperCase() : undefined;
type Match = { spotifyTrackId?: string; isrc?: string; identityProvenance?: IdentityProvenance };
type Deezer = { id: number; title: string; artist: { name: string }; duration: number; isrc?: string };
type Recording = { title: string; length: number; isrcs?: string[]; 'artist-credit': { name: string; joinphrase?: string }[] };
type Spotify = { id: string; name: string; artists: { name: string }[]; duration_ms: number;
  external_ids?: { isrc?: string }; linked_from?: { id: string }; is_playable?: boolean; restrictions?: unknown };
const cache = new Map<string, { expires: number; value: Match }>();
const pending = new Map<string, Promise<Match>>();
let nextBrainz = 0;

function evidence(source: string, id: string, delta: number): IdentityFieldProvenance {
  return { source, confidence: 'high', resolverVersion: version,
    evidence: JSON.stringify({ id, title: 'exact', artist: 'credited', durationDeltaMs: delta }) };
}

export function recordingResolver(track: Track, token: string, market = '') {
  const { title, artist, durationMs } = track;
  const isrc = code(track.isrc);
  const key = JSON.stringify([version, track.sourceKind, track.playerKey, track.nativeTrackId ?? track.id,
    track.appleStoreId, title, artist, track.album, durationMs, isrc, market, !!token]);
  let deezer: Promise<{ data: Deezer[] }> | undefined;
  let failed = false;
  const deadline = Date.now() + 6500;
  async function get<T>(url: string, headers: Record<string, string> = {}): Promise<T> {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw Error('Catalog deadline');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(2200, remaining));
    try {
      const response = await fetch(url, { headers, signal: controller.signal });
      if (!response.ok) throw Error('Catalog unavailable');
      const json = await response.json();
      if (json?.error) throw Error('Catalog error');
      return json;
    } finally { clearTimeout(timer); }
  }
  const searchDeezer = () => deezer ??= get<{ data: Deezer[] }>(
    'https://api.deezer.com/search?q=' + encodeURIComponent((artist + ' ' + title).trim()));
  const matches = (name: string, credit: string, ms: number) =>
    !!name && !!credit && ms > 0 && Math.abs(ms - durationMs) <= 2000 &&
    normalize(name) === normalize(title) && normalize(credit) === normalize(artist);
  const accepts = (row: Deezer) => matches(row.title, row.artist?.name, row.duration * 1000);

  async function resolve(): Promise<Match> {
    if (!title.trim() || !artist.trim() || /^(unknown( track| artist)?|untitled)$/i.test(title.trim()) ||
        /^(unknown( artist)?|various artists)$/i.test(artist.trim()) || !(durationMs > 0) || !Number.isFinite(durationMs)) return {};
    let found = isrc;
    const provenance: IdentityProvenance = {};
    if (!found) {
      try {
        const rows = (await searchDeezer()).data.filter(accepts);
        if (new Set(rows.map(row => row.id)).size > 1 ||
            new Set(rows.map(row => code(row.isrc)).filter(Boolean)).size > 1) return {};
        let row = rows[0];
        if (row && !code(row.isrc) && Number.isSafeInteger(row.id)) {
          const detail = await get<Deezer>('https://api.deezer.com/track/' + row.id);
          if (detail.id !== row.id || !accepts(detail)) return {};
          row = detail;
        }
        found = code(row?.isrc);
        if (found) provenance.isrc = evidence('deezer', String(row.id), row.duration * 1000 - durationMs);
      } catch { failed = true; }
    }
    if (!found) {
      try {
        const wait = Math.max(0, nextBrainz - Date.now());
        if (Date.now() + wait >= deadline) throw Error('Rate limited');
        nextBrainz = Date.now() + wait + 1000;
        if (wait) await new Promise(resolve => setTimeout(resolve, wait));
        const quote = (text: string) => JSON.stringify(text);
        const query = 'recording:' + quote(title) + ' AND artist:' + quote(artist);
        const result = await get<{ recordings: Recording[] }>(
          'https://musicbrainz.org/ws/2/recording?fmt=json&limit=25&query=' + encodeURIComponent(query),
          { 'User-Agent': 'KineSync/1.3.2 (kineticrondev@gmail.com)' });
        const rows = result.recordings.filter(row => matches(row.title,
          row['artist-credit']?.map(c => c.name + (c.joinphrase ?? '')).join(''), row.length));
        if (rows.length > 1) return {};
        const codes = new Set(rows[0]?.isrcs?.map(code).filter(Boolean));
        if (codes.size > 1) return {};
        found = [...codes][0];
        if (found) provenance.isrc = evidence('musicbrainz', found, rows[0].length - durationMs);
      } catch { failed = true; }
    }
    const result: Match = { isrc: found, identityProvenance: provenance };
    if (!token) return result;
    try {
      const query = found ? 'isrc:' + found : 'track:' + JSON.stringify(title) + ' artist:' + JSON.stringify(artist);
      const response = await get<{ tracks: { items: Spotify[] } }>(
        'https://api.spotify.com/v1/search?type=track&limit=10&q=' + encodeURIComponent(query) +
        (market ? '&market=' + encodeURIComponent(market) : ''), { Authorization: 'Bearer ' + token });
      const rows = response.tracks.items.filter(row => matches(row.name, row.artists.map(a => a.name).join(', '), row.duration_ms));
      const row = rows[0];
      if (!row || new Set(rows.map(item => item.id)).size !== 1 || !validId.test(row.id) ||
          rows.some(item => item.is_playable === false || item.restrictions || item.linked_from ||
            code(item.external_ids?.isrc) !== code(row.external_ids?.isrc)) ||
          (found && found !== code(row.external_ids?.isrc))) return result;
      result.spotifyTrackId = row.id;
      provenance.spotifyTrackId = evidence('spotify', row.id, row.duration_ms - durationMs);
      if (!found && code(row.external_ids?.isrc)) {
        result.isrc = code(row.external_ids?.isrc);
        provenance.isrc = provenance.spotifyTrackId;
      }
    } catch { failed = true; }
    return result;
  }

  function resolveRecording() {
    const cached = cache.get(key);
    if (cached && cached.expires > Date.now()) {
      cache.delete(key);
      cache.set(key, cached);
      return Promise.resolve(cached.value);
    }
    const existing = pending.get(key);
    if (existing) return existing;
    const request = resolve().then(value => {
      if (!failed) {
        const accepted = value.spotifyTrackId || (!token && value.isrc);
        cache.set(key, { value, expires: Date.now() + (accepted ? 30 * 86400000 : 600000) });
        if (cache.size > 256) cache.delete(cache.keys().next().value!);
      }
      return value;
    }).finally(() => pending.delete(key));
    pending.set(key, request);
    return request;
  }
  return { resolveRecording, searchDeezer };
}
