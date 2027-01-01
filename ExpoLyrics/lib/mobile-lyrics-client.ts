import {
  createLyricsService,
  fetchFromSpicyLyrics,
  fetchLrcRedExportLyrics,
  isLikelySameTrack,
} from "@/lib/mobile-lyrics-service";
import { recordingResolver } from "./track-identity-resolver";
import { lookupMobileVaultLyrics, startMobileVaultRefresh, refreshMobileVault } from "@/lib/mobile-lyrics-vault";
import { AppState } from 'react-native';
import {
  getCachedMobileLyricsSettings,
  getMobileLyricsSettings,
} from "@/lib/mobile-lyrics-settings";
import { usePlaybackStore } from '@/store/playback-store';
import spicyLyricsConfig from '../../DesktopBridge/src/spicyLyricsConfig.json';
import type { LyricsPacket, Track } from "@/types/bridge";
import type { LyricsSourcePreference } from "@/lib/lyrics-sync";
import { resolveSpotifyTrackMetadata } from "@/lib/spotify-player-actions";
import {
  refreshMobileMusixmatchToken,
  invalidateMobileMusixmatchToken,
  resolveMobileMusixmatchToken,
} from "@/lib/mobile-musixmatch-token";

const env = (typeof process !== "undefined" ? process.env : {}) as Record<string, string | undefined>;

function readEnv(...keys: string[]) {
  for (const key of keys) {
    const value = String(env[key] || "").trim();
    if (value) {
      return value;
    }
  }
  return "";
}

void getMobileLyricsSettings();

// A Spotify web token only lives an hour. Treating an expired one as present
// makes every id-based source fail silently instead of falling back.
function storedSpotifyToken() {
  const settings = getCachedMobileLyricsSettings();
  if (!settings.spotifyWebToken) {
    return "";
  }
  if (
    settings.spotifyWebTokenExpiresAt &&
    settings.spotifyWebTokenExpiresAt - 30_000 < Date.now()
  ) {
    return "";
  }
  return settings.spotifyWebToken;
}

const mobileLyricsService = createLyricsService({
  getMusixmatchUserToken: () =>
    resolveMobileMusixmatchToken(
      readEnv("EXPO_PUBLIC_MUSIXMATCH_USER_TOKEN", "MUSIXMATCH_USER_TOKEN"),
    ),
  refreshMusixmatchUserToken: (rejectedToken = "") =>
    refreshMobileMusixmatchToken(
      readEnv("EXPO_PUBLIC_MUSIXMATCH_USER_TOKEN", "MUSIXMATCH_USER_TOKEN"),
      rejectedToken,
    ),
  invalidateMusixmatchUserToken: invalidateMobileMusixmatchToken,
  getSpotifyWebToken: () =>
    storedSpotifyToken() ||
    readEnv("EXPO_PUBLIC_SPOTIFY_WEB_TOKEN", "SPOTIFY_WEB_TOKEN"),
  getSpotifyAccessToken: () =>
    storedSpotifyToken() ||
    readEnv("EXPO_PUBLIC_SPOTIFY_ACCESS_TOKEN", "SPOTIFY_ACCESS_TOKEN"),
  getGeminiApiKey: () =>
    getCachedMobileLyricsSettings().geminiApiKey ||
    readEnv(
      "EXPO_PUBLIC_GEMINI_API_KEY",
      "EXPO_PUBLIC_OPENROUTER_API_KEY",
      "GEMINI_API_KEY",
      "OPENROUTER_API_KEY",
    ),
  getSpicyLyricsPublishableKey: () =>
    getCachedMobileLyricsSettings().spicyLyricsPublishableKey ||
    process.env.EXPO_PUBLIC_SPICY_LYRICS_PUBLISHABLE_KEY ||
    spicyLyricsConfig.publishableKey || "",
});

startMobileVaultRefresh(async track => {
  await getMobileLyricsSettings();
  try {
    return await fetchFromSpicyLyrics(toMobileTrack(track), {
      spicyLyricsPublishableKey: getCachedMobileLyricsSettings().spicyLyricsPublishableKey ||
        process.env.EXPO_PUBLIC_SPICY_LYRICS_PUBLISHABLE_KEY || spicyLyricsConfig.publishableKey || '',
    });
  } catch (error) {
    if ((error as { sourceFailureReason?: string }).sourceFailureReason?.endsWith('-no-match')) return null;
    throw error;
  }
});
AppState.addEventListener('change', state => {
  if (state === 'active') void refreshMobileVault().catch(() => {});
});

function cleanTrackMetadata(value: unknown) {
  const text = String(value || "")
    .replace(/[\u200B-\u200D\uFEFF]/g, "")
    .replace(/\u00a0/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!text) {
    return "";
  }
  if (text.length % 2 === 0) {
    const half = text.length / 2;
    const left = text.slice(0, half).trim();
    const right = text.slice(half).trim();
    if (left && left.toLowerCase() === right.toLowerCase()) {
      return left;
    }
  }
  const words = text.split(" ").filter(Boolean);
  if (words.length > 1 && words.length % 2 === 0) {
    const half = words.length / 2;
    const left = words.slice(0, half).join(" ");
    const right = words.slice(half).join(" ");
    if (left && left.toLowerCase() === right.toLowerCase()) {
      return left;
    }
  }
  const byMatch = text.match(/^(.+?)\s+by\s+.+$/i);
  if (byMatch?.[1]) {
    return byMatch[1].trim();
  }
  const lines = text
    .split(/[\r\n]+/)
    .map((part) => part.trim())
    .filter(Boolean);
  if (
    lines.length > 1 &&
    lines.every((part) => part.toLowerCase() === lines[0].toLowerCase())
  ) {
    return lines[0];
  }
  return text;
}

function buildMobileTrackCacheKey({
  title,
  artist,
  album,
  durationMs,
  spotifyTrackId,
}: {
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  spotifyTrackId: string;
}) {
  return [
    "mobile-active",
    spotifyTrackId || title.toLowerCase(),
    artist.toLowerCase(),
    album.toLowerCase(),
    Math.max(0, Math.round(durationMs || 0)),
  ].join(":");
}

function toMobileTrack(track: Track) {
  const clean = track.nativeTrackId ? (value?: string) => value?.trim() ?? "" : cleanTrackMetadata;
  const title = clean(track.title);
  const artist = clean(track.artist);
  const album = clean(track.album);
  const durationMs = Number(track.durationMs || 0);
  const supplied = String(track.spotifyTrackId || "").trim();
  const spotifyTrackId = /^[a-zA-Z0-9]{22}$/.test(supplied) ? supplied : "";
  return {
    trackId: track.nativeTrackId ? JSON.stringify([track.sourceKind, track.playerKey, track.nativeTrackId,
      track.appleStoreId, track.title, track.artist, track.album, durationMs, spotifyTrackId, track.isrc,
      Boolean(storedSpotifyToken() || readEnv("EXPO_PUBLIC_SPOTIFY_ACCESS_TOKEN", "SPOTIFY_ACCESS_TOKEN"))]) :
      buildMobileTrackCacheKey({ title, artist, album, durationMs, spotifyTrackId }),
    title,
    artist,
    album,
    durationMs,
    spotifyTrackId,
    isrc: track.isrc,
    ...(spotifyTrackId
      ? { resolveTrackMetadata: (requestedSpotifyId: string) =>
          requestedSpotifyId === spotifyTrackId ? resolveSpotifyTrackMetadata(spotifyTrackId) : undefined }
      : {}),
  };
}

function toActiveLyricsPacket(track: Track, packet: Omit<LyricsPacket, "type">): LyricsPacket {
  return {
    type: "lyrics",
    ...packet,
    trackId: track.id,
  };
}

export function fetchLrcRedExportLyricsForTrack(track: Track, isrc?: string) {
  return fetchLrcRedExportLyrics({
    ...toMobileTrack(track),
    isrc: String(isrc || "").trim(),
  });
}

export async function fetchMobileLyricsForTrack(
  track: Track,
  {
    preferredSource = "auto",
    force = false,
    immediateTranslation = false,
    onSyncedLyrics,
  }: {
    preferredSource?: LyricsSourcePreference;
    force?: boolean;
    immediateTranslation?: boolean;
    onSyncedLyrics?: (packet: LyricsPacket) => void;
  } = {},
): Promise<LyricsPacket> {
  const translationLanguage = usePlaybackStore.getState().translationLanguage;
  const current = usePlaybackStore.getState();
  if (immediateTranslation && current.currentTrack?.id === track.id && current.lyrics.length) {
    const mobileTrack = toMobileTrack(track);
    mobileLyricsService.rememberPublishedLyrics(mobileTrack.trackId, {
      trackId: mobileTrack.trackId,
      lyrics: current.lyrics,
      source: current.lyricsSource,
      metadata: current.lyricsMetadata,
    });
    const translated = await mobileLyricsService.translatePublishedLyrics(mobileTrack, {
      translationLanguage,
      onSyncedLyrics: packet => onSyncedLyrics?.(toActiveLyricsPacket(track, packet)),
    });
    return toActiveLyricsPacket(track, translated);
  }
  const vaultPacket = await lookupMobileVaultLyrics(track);
  const active = usePlaybackStore.getState();
  if (track.trackGeneration !== undefined && (active.modeGeneration !== current.modeGeneration ||
      active.currentTrack?.trackGeneration !== track.trackGeneration || active.currentTrack.id !== track.id)) {
    return { type: "lyrics", trackId: track.id, lyrics: [], source: "stale-lyrics-request" };
  }
  if (vaultPacket && (preferredSource === "auto" || preferredSource === "local-vault")) {
    const packet = { type: "lyrics" as const, ...vaultPacket };
    onSyncedLyrics?.(packet);
    return packet;
  }
  if (preferredSource === "local-vault") {
    return {
      type: "lyrics",
      trackId: track.id,
      lyrics: [],
      source: "local-vault:no-match",
      statusMessage: "No saved lyrics found in the mobile local vault.",
    };
  }

  const mobileTrack = toMobileTrack(track);
  if (!mobileTrack.spotifyTrackId && track.title && track.artist) {
    const resolver = recordingResolver(track, storedSpotifyToken() ||
      readEnv("EXPO_PUBLIC_SPOTIFY_ACCESS_TOKEN", "SPOTIFY_ACCESS_TOKEN"));
    const generation = current.modeGeneration;
    const resolveRecording = async () => {
      const result = await resolver.resolveRecording();
      const latest = usePlaybackStore.getState();
      if (latest.modeGeneration !== generation || latest.currentTrack?.id !== track.id ||
          latest.currentTrack?.trackGeneration !== track.trackGeneration) return {};
      usePlaybackStore.setState({ recordingMatch: result });
      return result;
    };
    Object.assign(mobileTrack, { resolveRecording, searchDeezer: resolver.searchDeezer });
    void resolveRecording();
  }
  const result = await mobileLyricsService.fetchSyncedLyrics(mobileTrack, {
    force,
    preferredSource,
    immediateTranslation,
    translationLanguage,
    onSyncedLyrics: onSyncedLyrics
      ? (packet) => onSyncedLyrics(toActiveLyricsPacket(track, packet))
      : undefined,
  });
  if (!result.lyrics?.length) {
    return toActiveLyricsPacket(track, {
      ...result,
      statusMessage:
        result.statusMessage ||
        `No synced lyrics found for "${mobileTrack.title}" by "${mobileTrack.artist}" (${result.source || "mobile-app"}).`,
    });
  }
  return toActiveLyricsPacket(track, result);
}

export type SpotifyCatalogMatch = {
  spotifyTrackId: string;
  artist: string;
  album: string;
  durationMs: number;
};

/**
 * Same catalog enrichment the Desktop Bridge uses for id-less playback: resolve
 * the canonical Spotify catalog row from clean title/artist/duration via the
 * Partner API before any id-based lyrics source sees the track.
 */
export async function resolveSpotifyCatalogMatch(track: {
  title: string;
  artist: string;
  album?: string;
  durationMs?: number;
  spotifyTrackId?: string;
}): Promise<SpotifyCatalogMatch | null> {
  const accessToken =
    storedSpotifyToken() ||
    readEnv("EXPO_PUBLIC_SPOTIFY_ACCESS_TOKEN", "SPOTIFY_ACCESS_TOKEN");
  if (!accessToken) {
    return null;
  }

  const durationMs = Number(track.durationMs || 0);
  const searchTrack = {
    title: cleanTrackMetadata(track.title),
    artist: cleanTrackMetadata(track.artist),
    album: cleanTrackMetadata(track.album),
    durationMs,
  };
  const supplied = String(track.spotifyTrackId || "").trim();
  const spotifyTrackId = /^[a-zA-Z0-9]{22}$/.test(supplied) ? supplied : "";
  let match = spotifyTrackId
    ? await mobileLyricsService.resolveSpotifyCatalogTrackById(
        spotifyTrackId,
        accessToken,
      )
    : null;

  // A now-playing DOM link can lag by one render. Resolve it, but only keep it
  // when the catalog row agrees with Media Session metadata; otherwise use the
  // same partner-search path as id-less Windows native-media playback.
  if (
    match?.id &&
    !isLikelySameTrack(searchTrack, match.title, match.artist, match.durationMs)
  ) {
    match = null;
  }

  if (!match?.id && searchTrack.title) {
    match = await mobileLyricsService.resolveSpotifyCatalogTrackViaPartnerSearch(
      searchTrack,
      accessToken,
    );
  }
  if (!match?.id) {
    return null;
  }
  return {
    spotifyTrackId: match.id,
    artist: mobileLyricsService.mergeNativePlaybackArtist(
      searchTrack.artist || track.artist,
      match.artist,
    ),
    album: searchTrack.album || match.album || "",
    durationMs: Number(match.durationMs || 0) > 0 ? Number(match.durationMs) : durationMs,
  };
}

/** Import lookup never calls the traditional Web API or trusts lyric-end duration. */
export async function resolveSpotifyImportMatch(track: Pick<Track, 'title' | 'artist' | 'album'>) {
  await getMobileLyricsSettings();
  const accessToken = storedSpotifyToken() || readEnv("EXPO_PUBLIC_SPOTIFY_ACCESS_TOKEN", "SPOTIFY_ACCESS_TOKEN");
  if (!accessToken || !track.title || !track.artist) return null;
  return mobileLyricsService.resolveSpotifyCatalogTrackViaPartnerSearch(
    { title: cleanTrackMetadata(track.title), artist: cleanTrackMetadata(track.artist), album: cleanTrackMetadata(track.album), durationMs: 0 },
    accessToken, { enrichFromWebApi: false, strictImportMatch: true },
  );
}

export function clearMobileLyricsCache() {
  mobileLyricsService.clearCache();
}
