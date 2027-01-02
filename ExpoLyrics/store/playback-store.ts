import { arrivalHandle, linkArrival, publishArrival, arrivalEvent, arrivalSpan } from '@/lib/lyrics-arrival-trace';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { create } from 'zustand';
import { normalizeTranslationLanguage, type TranslationLanguage } from '@/lib/translation-settings';
import { AppState, Platform } from 'react-native';

import { enrichLyrics } from '@/lib/lyrics-enrich';
import { extractHost, isPrivateIpv4 } from '@/lib/network';
import { getBridgeSettings } from '@/lib/bridge-settings';
import { resolvePacketArtworkUrl } from '@/lib/artwork';
import { numericEvidence, packetTimingAnchor, recordTiming } from '@/lib/spotify-detector/timing-diagnostics';
import {
  shouldAcceptPlaybackPacket,
  type PlaybackMode,
} from '@/lib/playback-source';
import type {
  BridgeTimingDiagnostics,
  ConnectionStatus,
  LyricLine,
  LyricsMetadata,
  PlaybackCapabilities,
  PlaybackPacket,
  PlaybackSourceKind,
  TimingQuality,
  Track,
} from '@/types/bridge';

const SEEK_RESET_THRESHOLD_MS = 1800;
const PREVIOUS_RESTART_THRESHOLD_MS = 3000;
const DEFAULT_HANDSHAKE_KEY = '';
const PLAYBACK_PACKET_METADATA_EPSILON_MS = 32;

type SourceAnchorProof = {
  key: string;
  anchorPositionMs: number;
  anchorMonotonicMs: number;
  compensationMs: number;
};

function sourceAnchorKey(packet: PlaybackPacket, source: PlaybackMode): string | null {
  const id = /^spotify:track:([a-zA-Z0-9]{22})$/.exec(packet.uri ?? '')?.[1];
  const timestamp = packet.positionTimestampMs, server = packet.sourceServerTimestampMs;
  // Only the paired source path proves an unchanged raw anchor. Legacy/local
  // timestamps and incomplete identities must retain ordinary correction rules.
  if (source !== 'mobile' || !packet.isPlaying || !id ||
    packet.trackId !== `spotify-connect:${id}` ||
    (packet.spotifyTrackId !== undefined && packet.spotifyTrackId !== id) ||
    !Number.isSafeInteger(timestamp) || timestamp! <= 1_000_000_000_000 ||
    !Number.isSafeInteger(server) || server! < timestamp! ||
    !Number.isFinite(packet.sourcePositionMs) || packet.sourcePositionMs! < 0 ||
    ![packet.activeDeviceId, packet.playbackSessionId, packet.sourceClockScope]
      .every(value => typeof value === 'string' && value.length > 0)) return null;
  return JSON.stringify([packet.uri, packet.activeDeviceId, packet.playbackSessionId,
    packet.sourceClockScope, timestamp, packet.sourcePositionMs]);
}

export type LyricsStyle = 'spicy' | 'amll';

// Cached persisted defaults (fetched once at startup)
let _cachedBridgeUrl: string | null = null;
let _cachedHandshakeKey: string | null = null;

export async function initPlaybackStoreDefaults(): Promise<{ serverUrl: string; handshakeKey: string }> {
  if (_cachedBridgeUrl !== null && _cachedHandshakeKey !== null) {
    return { serverUrl: _cachedBridgeUrl, handshakeKey: _cachedHandshakeKey };
  }
  const settings = await getBridgeSettings();
  _cachedBridgeUrl = settings.serverUrl;
  _cachedHandshakeKey = settings.handshakeKey;
  usePlaybackStore.setState({ playbackMode: settings.playbackMode });
  // Push persisted values into the store — the store initializes synchronously before AsyncStorage resolves.
  // A completed setup with no server URL means phone-only mode, so do not infer the Expo host as a bridge.
  if (settings.serverUrl || settings.onboardingCompleted) {
    usePlaybackStore.setState({ serverUrl: settings.serverUrl });
  }
  if (settings.handshakeKey || settings.onboardingCompleted) {
    usePlaybackStore.setState({ handshakeKey: settings.handshakeKey });
  }
  return { serverUrl: _cachedBridgeUrl, handshakeKey: _cachedHandshakeKey };
}

function getMonotonicNow() {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}


function inferDefaultBridgeUrl() {
  if (Platform.OS === 'web') {
    const hostname =
      typeof window !== 'undefined' && window.location?.hostname
        ? window.location.hostname
        : 'localhost';
    const host =
      hostname === '0.0.0.0' || hostname === '::' ? 'localhost' : hostname;
    return `ws://${host}:3001`;
  }

  const Constants = require('expo-constants').default;
  const constantsAny = Constants as unknown as Record<string, unknown>;
  const expoGoConfig = (constantsAny.expoGoConfig || {}) as Record<
    string,
    unknown
  >;
  const manifest = (constantsAny.manifest || {}) as Record<string, unknown>;

  const candidates = [
    extractHost(expoGoConfig.debuggerHost),
    extractHost(manifest.debuggerHost),
    extractHost(Constants.expoConfig?.hostUri),
    extractHost(constantsAny?.linkingUri),
  ].filter(Boolean);

  const preferredPrivateHost = candidates.find((host) => isPrivateIpv4(host));
  const host =
    preferredPrivateHost ||
    candidates.find(
      (candidate) => candidate === 'localhost' || candidate === '127.0.0.1',
    ) ||
    '';
  if (!host) {
    return '';
  }
  return `ws://${host}:3001`;
}

type PlaybackState = {
  playbackMode: PlaybackMode;
  recordingMatch: Pick<Track, 'spotifyTrackId' | 'isrc' | 'identityProvenance'> | null;
  modeGeneration: number;
  trackGeneration: number;
  playbackRate: number;
  playbackSourceKind: PlaybackSourceKind | null;
  playerKey: string;
  playerName: string;
  playbackCapabilities: PlaybackCapabilities | null;
  timingQuality: TimingQuality | null;
  connectionStatus: ConnectionStatus;
  serverUrl: string;
  handshakeKey: string;
  currentTrack: Track | null;
  anchorPositionMs: number;
  anchorTimestampMs: number;
  anchorMonotonicMs: number;
  // Latest packet position or previous-track cutoff notification. Use the
  // anchor for live presentation and imperative position reads.
  playbackPosition: number;
  isPlaying: boolean;
  driftOffset: number;
  lyrics: LyricLine[];
  lyricsMetadata: LyricsMetadata;
  lyricsSource: string;
  lyricsStatusMessage: string;
  errorMessage: string;
  simulatedLatencyMs: number;
  packetDropRate: number;
  playbackCompensationMs: number;
  showSpotifyStatusBar: boolean;
  /** Limits lyrics to 60 frames a second on faster screens. Off unless the user turns it on. */
  batterySaver: boolean;
  setBatterySaver: (value: boolean) => void;
  holdToShare: boolean;
  setHoldToShare: (value: boolean) => void;
  showRustDebugOverlay: boolean;
  setShowRustDebugOverlay: (value: boolean) => void;
  setShowSpotifyStatusBar: (value: boolean) => void;
  showTranslatedText: boolean;
  translationLanguage: TranslationLanguage;
  setShowTranslatedText: (value: boolean) => void;
  setTranslationLanguage: (value: TranslationLanguage) => void;
  autoHidePlaybackControls: boolean;
  lyricsStyle: LyricsStyle;
  bridgeTiming: BridgeTimingDiagnostics;
  clockSkewBaselineMs: number;
  lastSourceClockMs: number;
  sourceAnchorProof: SourceAnchorProof | null;
  setConnectionStatus: (status: ConnectionStatus) => void;
  setPlaybackMode: (mode: PlaybackMode) => void;
  setServerUrl: (url: string) => void;
  setHandshakeKey: (key: string) => void;
  setErrorMessage: (message: string) => void;
  ingestPacket: (
    packet: PlaybackPacket,
    source: PlaybackMode,
  ) => { trackChanged: boolean; seekDetected: boolean; accepted: boolean };
  setLyrics: (lyrics: LyricLine[], source?: string, packet?: { metadata: LyricsMetadata; statusMessage: string }) => void;
  setLyricsMetadata: (metadata: LyricsMetadata) => void;
  beginTranslationRequest: () => void;
  clearLyrics: () => void;
  setLyricsStatusMessage: (message: string) => void;
  setCurrentTrackArtwork: (trackId: string, artworkUrl: string) => void;
  setSimulatedLatencyMs: (ms: number) => void;
  setPacketDropRate: (rate: number) => void;
  setPlaybackCompensationMs: (ms: number) => void;
  setAutoHidePlaybackControls: (value: boolean) => void;
  setLyricsStyle: (mode: LyricsStyle) => void;
};

let lyricsStyleChanged = false;
let translationSettingsChanged = false;
let spotifyStatusBarSettingChanged = false;
let batterySaverSettingChanged = false;
let holdToShareSettingChanged = false;
let rustDebugOverlaySettingChanged = false;
function persistTranslationSettings(showTranslatedText: boolean, translationLanguage: TranslationLanguage) {
  translationSettingsChanged = true;
  void AsyncStorage.setItem('kinesync_translation_settings', JSON.stringify({ showTranslatedText, translationLanguage })).catch(() => {});
}
let playbackClockTimer: ReturnType<typeof setTimeout> | null = null;
let playbackClockEnabled = AppState.currentState === 'active';

function clearPlaybackClockHandle() {
  if (playbackClockTimer !== null) clearTimeout(playbackClockTimer);
  playbackClockTimer = null;
}

// The player only subscribes to position crossing the previous-track cutoff.
// Continuous display clocks and interaction handlers project the live anchor.
function schedulePlaybackClockTick() {
  clearPlaybackClockHandle();
  if (!playbackClockEnabled) return;

  const state = usePlaybackStore.getState();
  const position = computePlaybackPosition(state);
  const beyondThreshold = position > PREVIOUS_RESTART_THRESHOLD_MS;
  if (beyondThreshold !== (state.playbackPosition > PREVIOUS_RESTART_THRESHOLD_MS)) {
    usePlaybackStore.setState({ playbackPosition: position });
  }

  const durationMs = state.currentTrack?.durationMs ?? 0;
  if (!state.isPlaying || beyondThreshold ||
      (durationMs > 0 && durationMs <= PREVIOUS_RESTART_THRESHOLD_MS)) return;
  playbackClockTimer = setTimeout(
    schedulePlaybackClockTick,
    Math.floor(PREVIOUS_RESTART_THRESHOLD_MS - position) + 1,
  );
}

function computePlaybackPosition(state: PlaybackState) {
  const nowMono = getMonotonicNow();
  const elapsed = state.isPlaying ? Math.max(0, nowMono - state.anchorMonotonicMs) : 0;
  const rawPosition = state.anchorPositionMs + elapsed * state.playbackRate;
  const durationMs = state.currentTrack?.durationMs ?? 0;
  if (durationMs > 0) {
    return Math.max(0, Math.min(rawPosition, durationMs));
  }
  return Math.max(0, rawPosition);
}

export const usePlaybackStore = create<PlaybackState>((set, get) => ({
  playbackMode: 'desktop',
  recordingMatch: null,
  modeGeneration: 0,
  trackGeneration: 0,
  playbackRate: 1,
  playbackSourceKind: null,
  playerKey: '',
  playerName: '',
  playbackCapabilities: null,
  timingQuality: null,
  connectionStatus: 'disconnected',
  serverUrl: _cachedBridgeUrl || inferDefaultBridgeUrl(),
  handshakeKey: _cachedHandshakeKey || DEFAULT_HANDSHAKE_KEY,
  currentTrack: null,
  anchorPositionMs: 0,
  anchorTimestampMs: 0,
  anchorMonotonicMs: 0,
  playbackPosition: 0,
  isPlaying: false,
  driftOffset: 0,
  lyrics: [],
  lyricsMetadata: {},
  lyricsSource: '',
  lyricsStatusMessage: '',
  errorMessage: '',
  simulatedLatencyMs: 0,
  packetDropRate: 0,
  playbackCompensationMs: 0,
  showSpotifyStatusBar: false,
  batterySaver: false,
  holdToShare: true,
  showRustDebugOverlay: __DEV__,
  showTranslatedText: true,
  translationLanguage: 'English',
  autoHidePlaybackControls: true,
  lyricsStyle: 'spicy',
  bridgeTiming: {},
  clockSkewBaselineMs: Number.NaN,
  lastSourceClockMs: 0,
  sourceAnchorProof: null,
  setConnectionStatus: (status) =>
    set((state) =>
      status === 'connected'
        ? { connectionStatus: status }
        : { connectionStatus: status, clockSkewBaselineMs: Number.NaN, lastSourceClockMs: 0 },
    ),
  setPlaybackMode: (playbackMode) => {
    if (get().playbackMode === playbackMode) return;
    clearPlaybackClockHandle();
    set((state) => {
      return {
        playbackMode,
        playbackRate: 1,
        recordingMatch: null,
        errorMessage: '',
        modeGeneration: state.modeGeneration + 1,
        playbackSourceKind: null,
        playerKey: '',
        playerName: '',
        playbackCapabilities: null,
        timingQuality: null,
        currentTrack: null,
        anchorPositionMs: 0,
        anchorTimestampMs: 0,
        anchorMonotonicMs: 0,
        playbackPosition: 0,
        isPlaying: false,
        driftOffset: 0,
        lyrics: [],
        lyricsMetadata: {},
        lyricsSource: '',
        lyricsStatusMessage: '',
        bridgeTiming: {},
        clockSkewBaselineMs: Number.NaN,
        lastSourceClockMs: 0,
        sourceAnchorProof: null,
      };
    });
  },
  setServerUrl: (url) => {
    set({ serverUrl: url.trim() });
  },
  setHandshakeKey: (key) => {
    set({ handshakeKey: key.trim() || DEFAULT_HANDSHAKE_KEY });
  },
  setErrorMessage: (message) => set({ errorMessage: message }),
  ingestPacket: (packet, source) => {
    const nowWall = Date.now();
    const nowMono = getMonotonicNow();
    const prev = get();
    if (!shouldAcceptPlaybackPacket(prev.playbackMode, source)) {
      recordTiming('store-rejected', packetTimingAnchor(packet), { rejection: 'mode' });
      return { trackChanged: false, seekDetected: false, accepted: false };
    }
    const sourceClockRaw = Number(packet.capturedAtMs ?? packet.timestamp ?? nowWall);
    const sourceClock = Number.isFinite(sourceClockRaw) ? sourceClockRaw : nowWall;
    if (sourceClock + 250 < prev.lastSourceClockMs) {
      recordTiming('store-rejected', packetTimingAnchor(packet), { rejection: 'older-local-packet', storeSourceClockMs: numericEvidence(sourceClock) });
      return { trackChanged: false, seekDetected: false, accepted: false };
    }
    const observedDelta = Math.max(-60_000, Math.min(60_000, nowWall - sourceClock));
    const baseline = Number.isFinite(prev.clockSkewBaselineMs)
      ? Math.min(prev.clockSkewBaselineMs, observedDelta)
      : observedDelta;
    const latency = Math.min(1_500, Math.max(0, observedDelta - baseline));
    const correctedPosition = Math.max(
      0,
      source === 'system-media' ? packet.positionMs :
        packet.positionMs + (packet.isPlaying ? latency : 0) + prev.playbackCompensationMs,
    );
    const previousArtwork = prev.currentTrack?.artworkUrl;

    const incomingTrack: Track = {
      id: packet.trackId,
      title: packet.title,
      artist: packet.artist,
      album: packet.album,
      // Keep the last cover visible while the bridge resolves art for a new track.
      // Explicit empty artwork clears stale covers for mobile-only browser playback.
      artworkUrl: resolvePacketArtworkUrl(previousArtwork, packet),
      durationMs: packet.durationMs,
      spotifyTrackId: packet.spotifyTrackId,
      isrc: packet.isrc,
      nativeTrackId: packet.nativeTrackId,
      appleStoreId: packet.appleStoreId,
      sourceKind: packet.sourceKind ?? (source === 'desktop' ? 'desktop' : 'spotify-connect'),
      mediaSessionId: packet.mediaSessionId ?? packet.playbackSessionId,
      trackGeneration: prev.trackGeneration + Number(prev.currentTrack?.id !== packet.trackId),
      playerKey: packet.playerKey,
      playerName: packet.playerName,
      identityProvenance: packet.identityProvenance,
    };

    const trackChanged = prev.currentTrack?.id !== incomingTrack.id;
    const projected =
      prev.anchorPositionMs + (prev.isPlaying ? (nowMono - prev.anchorMonotonicMs) * prev.playbackRate : 0);
    const sourceKey = sourceAnchorKey(packet, source);
    const proof = prev.sourceAnchorProof;
    // Reuse the proof only while it still describes the current source anchor.
    const sameSourceAnchor = !trackChanged && prev.isPlaying && sourceKey !== null &&
      proof?.key === sourceKey && proof.anchorPositionMs === prev.anchorPositionMs &&
      proof.anchorMonotonicMs === prev.anchorMonotonicMs &&
      proof.compensationMs === prev.playbackCompensationMs;
    const seekDetected =
      !trackChanged && !sameSourceAnchor && Math.abs(projected - correctedPosition) >= SEEK_RESET_THRESHOLD_MS;
    const playStateChanged = prev.isPlaying !== packet.isPlaying;
    // Keep a stable render anchor through ordinary source/transport jitter.
    // Restarting every token's UI animation for a few milliseconds of noise
    // produces visible bumps, even when the source is otherwise in sync.
    const preserveAnchor = prev.playbackRate === (packet.playbackRate ?? 1) && !trackChanged && !playStateChanged && packet.isPlaying &&
      (Math.abs(projected - correctedPosition) <= 80 || (sameSourceAnchor && correctedPosition < projected));
    recordTiming('store', packetTimingAnchor(packet), { positionMs: numericEvidence(correctedPosition),
      projectedBeforeMs: numericEvidence(projected), latencyMs: numericEvidence(latency),
      storeSourceClockMs: numericEvidence(sourceClock), playing: packet.isPlaying, preserveAnchor, seekDetected,
      sourceIdentityComplete: sourceKey !== null, sameSourceAnchor });
    const metadataChanged =
      trackChanged ||
      prev.currentTrack?.title !== incomingTrack.title ||
      prev.currentTrack?.artist !== incomingTrack.artist ||
      prev.currentTrack?.album !== incomingTrack.album ||
      prev.currentTrack?.artworkUrl !== incomingTrack.artworkUrl ||
      prev.currentTrack?.durationMs !== incomingTrack.durationMs ||
      prev.currentTrack?.spotifyTrackId !== incomingTrack.spotifyTrackId ||
      prev.currentTrack?.isrc !== incomingTrack.isrc ||
      prev.currentTrack?.nativeTrackId !== incomingTrack.nativeTrackId ||
      prev.currentTrack?.appleStoreId !== incomingTrack.appleStoreId ||
      prev.currentTrack?.sourceKind !== incomingTrack.sourceKind ||
      prev.currentTrack?.mediaSessionId !== incomingTrack.mediaSessionId ||
      prev.currentTrack?.playerKey !== incomingTrack.playerKey ||
      prev.currentTrack?.playerName !== incomingTrack.playerName;
    const stationaryDuplicate = source !== 'system-media' &&
      !metadataChanged &&
      !playStateChanged &&
      !seekDetected &&
      !packet.isPlaying &&
      Math.abs(prev.playbackPosition - correctedPosition) < PLAYBACK_PACKET_METADATA_EPSILON_MS &&
      Math.abs(prev.anchorPositionMs - correctedPosition) < PLAYBACK_PACKET_METADATA_EPSILON_MS;
    if (stationaryDuplicate) {
      // Duplicate presentation still carries fresh ordering evidence. Otherwise
      // a delayed playing packet can undo a more recently observed pause.
      if (prev.sourceAnchorProof || packet.timing || baseline !== prev.clockSkewBaselineMs || sourceClock > prev.lastSourceClockMs) {
        set({ sourceAnchorProof: null, clockSkewBaselineMs: baseline,
          lastSourceClockMs: Math.max(prev.lastSourceClockMs, sourceClock),
          ...(packet.timing ? { bridgeTiming: packet.timing } : {}) });
      }
      return { trackChanged: false, seekDetected: false, accepted: true };
    }

    set({
      trackGeneration: incomingTrack.trackGeneration!,
      playbackRate: packet.playbackRate ?? 1,
      currentTrack: metadataChanged ? incomingTrack : prev.currentTrack,
      playbackSourceKind: incomingTrack.sourceKind!,
      ...(packet.playerKey !== undefined ? { playerKey: packet.playerKey } : {}),
      ...(packet.playerName !== undefined ? { playerName: packet.playerName } : {}),
      ...(packet.capabilities !== undefined ? { playbackCapabilities: packet.capabilities } : {}),
      ...(packet.timingQuality !== undefined ? { timingQuality: packet.timingQuality } : {}),
      // A new song must never publish the previous song's lyrics to ActivityKit
      // (or render them while its own lyrics request is still pending).
      ...(trackChanged ? { recordingMatch: null, lyrics: [], lyricsMetadata: {}, lyricsSource: '', lyricsStatusMessage: '' } : {}),
      anchorPositionMs: preserveAnchor ? prev.anchorPositionMs : correctedPosition,
      anchorTimestampMs: preserveAnchor ? prev.anchorTimestampMs : nowWall,
      anchorMonotonicMs: preserveAnchor ? prev.anchorMonotonicMs : nowMono,
      playbackPosition: preserveAnchor ? projected : correctedPosition,
      isPlaying: packet.isPlaying,
      driftOffset: Math.round(latency),
      bridgeTiming:
        packet.timing && typeof packet.timing === 'object'
          ? packet.timing
          : prev.bridgeTiming,
      clockSkewBaselineMs: baseline,
      lastSourceClockMs: Math.max(prev.lastSourceClockMs, sourceClock),
      // Replace atomically: never combine old identity fields with a partial packet.
      sourceAnchorProof: sourceKey === null ? null : {
        key: sourceKey,
        anchorPositionMs: preserveAnchor ? prev.anchorPositionMs : correctedPosition,
        anchorMonotonicMs: preserveAnchor ? prev.anchorMonotonicMs : nowMono,
        compensationMs: prev.playbackCompensationMs,
      },
    });
    if (packet.isPlaying) {
      schedulePlaybackClockTick();
    } else {
      clearPlaybackClockHandle();
    }

    return { trackChanged, seekDetected, accepted: true };
  },
  setLyrics: (lyrics, source = 'qq-music', packet) => {
    const parent = __DEV__ ? arrivalHandle(lyrics) : undefined;
    const handle = __DEV__ ? publishArrival({}, source, parent) : undefined;
    if (__DEV__ && handle) {
      arrivalEvent(handle, 0, 'store-input-received', undefined, undefined, lyrics.length);
      arrivalEvent(handle, 0, 'payload-voices', undefined, undefined, lyrics.reduce((n, line) => n + 1 +
        (line.spicyBackgrounds?.length ?? (line.backgroundSyllables?.length ? 1 : 0)), 0));
    }
    const enriched = __DEV__ ? arrivalSpan(handle, 0, 'store-enrichment', () => enrichLyrics(lyrics)) : enrichLyrics(lyrics);
    if (__DEV__) linkArrival(enriched, handle);
    set({ lyrics: enriched, lyricsSource: source, ...(packet ? { lyricsMetadata: packet.metadata, lyricsStatusMessage: packet.statusMessage } : {}) });
  },
  setLyricsMetadata: (metadata) => set({ lyricsMetadata: metadata || {} }),
  beginTranslationRequest: () =>
    set((state) => ({
      lyricsMetadata: {
        ...state.lyricsMetadata,
        translation: {
          ...(state.lyricsMetadata.translation || {}),
          isLoading: true,
          requestedAt: Date.now(),
        },
      },
    })),
  clearLyrics: () => set({ lyrics: [], lyricsMetadata: {}, lyricsSource: '', lyricsStatusMessage: '' }),
  setLyricsStatusMessage: (message) => set({ lyricsStatusMessage: message }),
  setCurrentTrackArtwork: (trackId, artworkUrl) =>
    set((state) => {
      const currentTrack = state.currentTrack;
      const nextArtworkUrl = String(artworkUrl || '').trim();
      if (!currentTrack || currentTrack.id !== trackId || !nextArtworkUrl) {
        return state;
      }
      if (currentTrack.artworkUrl === nextArtworkUrl) {
        return state;
      }
      return { currentTrack: { ...currentTrack, artworkUrl: nextArtworkUrl } };
    }),
  setSimulatedLatencyMs: (ms) => {
    if (!__DEV__) return;
    const safe = Number.isFinite(ms) ? ms : 0;
    set({ simulatedLatencyMs: Math.max(0, Math.min(3000, Math.floor(safe))) });
  },
  setPacketDropRate: (rate) => {
    if (!__DEV__) return;
    const safe = Number.isFinite(rate) ? rate : 0;
    set({ packetDropRate: Math.max(0, Math.min(0.9, safe)) });
  },
  setPlaybackCompensationMs: (ms) => {
    const safe = Number.isFinite(ms) ? ms : 0;
    set({ playbackCompensationMs: Math.max(-2000, Math.min(4000, Math.floor(safe))) });
  },
  setShowSpotifyStatusBar: (value) => {
    spotifyStatusBarSettingChanged = true;
    const showSpotifyStatusBar = Boolean(value);
    set({ showSpotifyStatusBar });
    void AsyncStorage.setItem('kinesync_spotify_status_bar', String(showSpotifyStatusBar)).catch(() => {});
  },
  setBatterySaver: (value) => {
    batterySaverSettingChanged = true;
    const batterySaver = Boolean(value);
    set({ batterySaver });
    void AsyncStorage.setItem('kinesync_battery_saver', String(batterySaver)).catch(() => {});
  },
  setHoldToShare: (value) => {
    holdToShareSettingChanged = true;
    const holdToShare = Boolean(value);
    set({ holdToShare });
    void AsyncStorage.setItem('kinesync_hold_to_share', String(holdToShare)).catch(() => {});
  },
  setShowRustDebugOverlay: (value) => {
    if (!__DEV__) return;
    rustDebugOverlaySettingChanged = true;
    const showRustDebugOverlay = Boolean(value);
    set({ showRustDebugOverlay });
    void AsyncStorage.setItem('kinesync_rust_debug_overlay', String(showRustDebugOverlay)).catch(error => console.error('Could not save Rust debug overlay setting', error));
  },
  setShowTranslatedText: (value) => {
    const showTranslatedText = Boolean(value);
    set({ showTranslatedText });
    persistTranslationSettings(showTranslatedText, usePlaybackStore.getState().translationLanguage);
  },
  setTranslationLanguage: (value) => {
    const translationLanguage = normalizeTranslationLanguage(value);
    set({ translationLanguage });
    persistTranslationSettings(usePlaybackStore.getState().showTranslatedText, translationLanguage);
  },
  setAutoHidePlaybackControls: (value) => set({ autoHidePlaybackControls: Boolean(value) }),
  setLyricsStyle: (mode) => {
    lyricsStyleChanged = true;
    const lyricsStyle = mode === 'amll' ? 'amll' : 'spicy';
    set({ lyricsStyle });
    void AsyncStorage.setItem('kinesync_lyrics_style', lyricsStyle).catch(() => {});
  },
}));

export function getLivePlaybackPosition() {
  return computePlaybackPosition(usePlaybackStore.getState());
}

export function startPlaybackClock() {
  playbackClockEnabled = true;
  schedulePlaybackClockTick();
}

export function stopPlaybackClock() {
  playbackClockEnabled = false;
  clearPlaybackClockHandle();
}

void AsyncStorage.getItem('kinesync_lyrics_style').then(style => {
  if (lyricsStyleChanged) return;
  if (style === 'amll' || style === 'spicy') usePlaybackStore.setState({ lyricsStyle: style });
  else if (style === 'native' || style === 'webview') usePlaybackStore.getState().setLyricsStyle(style === 'native' ? 'amll' : 'spicy');
}).catch(() => {});

void AsyncStorage.getItem('kinesync_spotify_status_bar').then(value => {
  if (value === null || spotifyStatusBarSettingChanged) return;
  usePlaybackStore.setState({ showSpotifyStatusBar: value === 'true' });
}).catch(() => {});

void AsyncStorage.getItem('kinesync_battery_saver').then(value => {
  if (value === null || batterySaverSettingChanged) return;
  usePlaybackStore.setState({ batterySaver: value === 'true' });
}).catch(() => {});

void AsyncStorage.getItem('kinesync_hold_to_share').then(value => {
  if (value === null || holdToShareSettingChanged) return;
  usePlaybackStore.setState({ holdToShare: value === 'true' });
}).catch(() => {});

if (__DEV__) {
  void AsyncStorage.getItem('kinesync_rust_debug_overlay').then(value => {
    if (rustDebugOverlaySettingChanged || (value !== 'true' && value !== 'false')) return;
    usePlaybackStore.setState({ showRustDebugOverlay: value === 'true' });
  }).catch(error => console.error('Could not load Rust debug overlay setting', error));
}

void AsyncStorage.getItem('kinesync_translation_settings').then(raw => {
  if (!raw || translationSettingsChanged) return;
  const saved = JSON.parse(raw);
  usePlaybackStore.setState({
    showTranslatedText: typeof saved?.showTranslatedText === 'boolean' ? saved.showTranslatedText : true,
    translationLanguage: normalizeTranslationLanguage(saved?.translationLanguage),
  });
}).catch(() => {});
