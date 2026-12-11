export type ConnectionStatus = "connected" | "disconnected" | "connecting";

export type BridgeTimingDiagnostics = {
  measuredPipelineMs?: number;
  estimatedForwardBiasMs?: number;
  recommendedPhoneCompensationMs?: number;
  projectedPositionMs?: number;
  biasFreePositionMs?: number;
  lastRawGsmtcPositionMs?: number;
  nativeExtrapolationEnabled?: boolean;
  anchorPositionMs?: number;
  isPlaying?: boolean;
};

export type PlaybackPacket = {
  type: "playback";
  trackId: string;
  spotifyTrackId?: string;
  isrc?: string;
  title: string;
  artist: string;
  album?: string;
  artworkUrl?: string;
  durationMs: number;
  positionMs: number;
  isPlaying: boolean;
  timestamp: number;
  capturedAtMs?: number;
  /** Original Spotify anchor, separate from the locally normalized position. */
  positionTimestampMs?: number;
  sourcePositionMs?: number;
  trackUri?: string;
  uri?: string;
  sourceServerTimestampMs?: number;
  activeDeviceId?: string;
  /** Classification of the active Spotify Connect device, not the observer. */
  spotifyConnectDeviceType?: "web-player" | "other";
  playbackSessionId?: string;
  playbackSource?: string;
  /** False marks a projection of the last observation. */
  controlSnapshot?: boolean;
  /** False means this source needs an update to execute scoped commands. */
  scopedPlayback?: boolean;
  guardedSeek?: boolean;
  /** Relay join replay for display. */
  playbackCached?: boolean;
  /** Detector instance/auth/route scope; contains no credentials. */
  sourceClockScope?: string;
  timing?: BridgeTimingDiagnostics;
};

export type LyricsPacket = {
  type: "lyrics";
  trackId: string;
  lyrics: LyricLine[];
  source: string;
  statusMessage?: string;
  metadata?: LyricsMetadata;
};

export type ShareGifFrameLine = {
  lineStartTime: number;
  lineEndTime: number;
  text: string;
  translatedText?: string;
  syllables?: Array<{
    text: string;
    startTime: number;
    endTime: number;
  }>;
};

export type ShareGifRequestPacket = {
  type: "share:gif:request";
  requestId: string;
  trackId: string;
  title: string;
  artist: string;
  artworkUrl?: string;
  includeTranslations: boolean;
  lines: ShareGifFrameLine[];
};

export type ShareGifResultPacket = {
  type: "share:gif:result";
  requestId: string;
  ok: boolean;
  mimeType?: string;
  fileName?: string;
  base64?: string;
  error?: string;
};

export type VaultSaveResultPacket = {
  type: "vault:save:result";
  ok: boolean;
  vaultId?: string;
  sourceLabel?: string;
  lineCount?: number;
  translatedLineCount?: number;
  vaultEntryCount?: number;
  error?: string;
};

export type Track = {
  id: string;
  title: string;
  artist: string;
  album?: string;
  artworkUrl?: string;
  durationMs: number;
  spotifyTrackId?: string;
  isrc?: string;
};

export type LyricsTranslationMetadata = {
  /** Target of AI fallback text; source tracks retain their own language tags. */
  targetLanguage?: string;
  isLoading?: boolean;
  model?: string;
  provider?: string;
  apiRequestMs?: number;
  bridgeProcessingMs?: number;
  frontendProcessingMs?: number;
  translatedLineCount?: number;
  requestedAt?: number;
  completedAt?: number;
};

export type LyricsCreditsMetadata = {
  songwriters?: string[];
};

export type DesktopVaultSummary = {
  vaultId: string;
  title: string;
  artist: string;
  lineCount: number;
  translatedLineCount: number;
};

export type DesktopVaultEntry = {
  vaultId: string;
  track: Track;
  lyrics: LyricLine[];
  originalSource?: string;
  metadata?: LyricsMetadata;
};

export type VaultBrowseResultPacket = {
  type: 'vault:list:result';
  requestId: string;
  ok: boolean;
  entries?: DesktopVaultSummary[];
  nextOffset?: number | null;
  total?: number;
  error?: string;
};

export type VaultGetResultPacket = {
  type: 'vault:get:result';
  requestId: string;
  ok: boolean;
  entry?: DesktopVaultEntry;
  error?: string;
};

export type LyricsAttributionProfile = {
  url?: string;
  id?: string;
  username?: string;
  avatar?: string;
};

export type LyricsAttributionMetadata = {
  url?: string;
  source: string;
  provider: string;
  community?: boolean;
  maker?: LyricsAttributionProfile;
  uploader?: LyricsAttributionProfile;
};

export type LyricsMetadata = {
  spicyApi?: { fetchedAt: number; expiresAt: number; [key: string]: unknown };
  /** Network boundary provenance stamped only for responses fetched from api.spicylyrics.org. */
  fetchOrigin?: {
    provider?: string;
    source?: string;
    host?: string;
    url?: string;
    spotifyTrackId?: string;
    isrc?: string;
    [key: string]: unknown;
  };
  /** Original imported XML, retained for lossless TTML export. */
  ttml?: {
    content: string;
    /** Source subtitles keyed by paragraph lrc:key, including alternate languages. */
    translationTracks?: Array<{
      language: string;
      type: string;
      automaticallyCreated?: boolean;
      lines: Array<{ key: string; text: string }>;
    }>;
    selectedTranslationTrack?: number;
    /** Only text displayed from these tracks; preserved inline choices win over them. */
    appliedTranslations?: Array<{ key: string; text: string }>;
    // Existing inline choices belong to this unchanged lyric array, not a source track.
    preservedTranslations?: Array<{ index: number; text?: string; backgroundText?: string }>;
  };
  instrumental?: boolean;
  /** Plain provider text with no timing. It must never reach a timed renderer. */
  untimed?: boolean;
  credits?: LyricsCreditsMetadata;
  attribution?: LyricsAttributionMetadata;
  translation?: LyricsTranslationMetadata;
};

export type LyricSyllable = {
  text: string;
  startTime: number;
  endTime: number;
  isPartOfWord?: boolean;
  /** Precomputed grapheme clusters for Intl-aware karaoke rendering. */
  graphemes?: string[];
};

export type SpicyBackgroundSyllableBlock = {
  /** Exact upstream Background.StartTime converted from seconds to milliseconds. */
  lineStartTime: number;
  /** Exact upstream Background.EndTime converted from seconds to milliseconds. */
  lineEndTime: number;
  /** Exact upstream Background.Syllables entries, in their original block. */
  syllables: LyricSyllable[];
};

export type LyricLine = {
  lineStartTime: number;
  lineEndTime: number;
  syllables: LyricSyllable[];
  backgroundSyllables?: LyricSyllable[];
  /** Exact Spicy Background[] blocks with independent vocal timing. */
  spicyBackgrounds?: SpicyBackgroundSyllableBlock[];
  /** Exact Spicy payload StartTime converted from seconds to milliseconds. */
  spicyLyricsStartTime?: number;
  /** Stable source paragraph key used only for TTML metadata joins. */
  ttmlKey?: string;
  translatedText?: string;
  backgroundTranslatedText?: string;
  oppositeAligned?: boolean;
};
