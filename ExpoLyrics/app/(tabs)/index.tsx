import { controlsAppIsForeground, controlsShowEdge } from '@/lib/controls-motion';
import { RustLyricsView } from "@/components/lyrics/rust/rust-lyrics-view";
import { useSpotifyConnectionStore } from '@/store/spotify-connection-store';
import { SpotifyConnectionStrip } from '@/components/lyrics/spotify-connection-strip';
import { BlurView, BlurTargetView } from "expo-blur";
import { useAndroidBlurTarget } from "@/components/lyrics/use-android-blur-target";
import { Asset } from "expo-asset";
import { LyricsEdgeFade } from "@/components/lyrics/lyrics-edge-fade";
import { LyricsTypeIcon } from "@/components/lyrics/lyrics-type-icon";
import { NativeTouchable } from "@/components/ui/native-touchable";
import { LinearGradient } from "expo-linear-gradient";
import * as FileSystem from "expo-file-system/legacy";
import { useKeepAwake } from "expo-keep-awake";
import { useFocusEffect, useRouter } from "expo-router";
import * as Sharing from "expo-sharing";
import Ionicons from "@react-native-vector-icons/ionicons";
import {
  cloneElement,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  AccessibilityInfo,
  Alert,
  AppState,
  Platform,
  // eslint-disable-next-line @typescript-eslint/no-restricted-imports -- RN Pressable owns full-screen responder blockers and the reveal zone in this screen
  Pressable,
  Share,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import Reanimated, {
  cancelAnimation,
  useReducedMotion,
  useSharedValue,
  withTiming,
  withDelay,
  useAnimatedReaction,
  useAnimatedStyle,
  useDerivedValue,
  Easing as ReanimatedEasing,
  interpolate,
  interpolateColor,
  Extrapolation,
  FadeIn,
  FadeInUp,
  FadeOut,
  FadeOutUp,
  runOnJS,
  type SharedValue,
} from "react-native-reanimated";
import {
  SafeAreaView,
  useSafeAreaInsets,
} from "react-native-safe-area-context";

import {
  getLandscapeLayoutMetrics,
  isLandscapeLayout,
  LANDSCAPE_LEFT_PANE_PADDING,
  LANDSCAPE_LYRICS_PADDING,
  LYRICS_EDGE_FADE_HEIGHT,
  LYRICS_WRAP_MARGIN_TOP,
  TOP_BAR_ARTWORK_SIZE,
  TOP_BAR_ARTWORK_TOP,
  TOP_BAR_CONTENT_HEIGHT,
} from "@/constants/player-layout";
import { AnimatedBridgedArtwork } from "@/components/lyrics/animated-bridged-artwork";
import { resolveAnimatedArtworkForTrack } from "@/lib/animated-artwork";
import { normalizeBridgeArtworkUri, resolveTrackArtworkUrl } from "@/lib/artwork";
import { MAX_GIF_BYTES } from "@/lib/bridge-validation";
import { HorizontalPlayerPanel } from "@/components/lyrics/horizontal-player-panel";
import { LyricsAttribution } from "@/components/lyrics/lyrics-attribution";
import {
  PlaybackControls,
  type PlaybackControlsLayout,
} from "@/components/lyrics/playback-controls";
import { SettingsMenu } from "@/components/lyrics/settings-menu";
import {
  SpotifyBrowserFallback,
  type SpotifyBrowserFallbackHandle,
} from "@/components/lyrics/spotify-browser-fallback";
import { useAlbumColors, useLyricTheme } from "@/components/lyrics/use-lyric-theme";
import { TopBar } from "@/components/lyrics/top-bar";
import { SystemMediaSetup, SystemMediaTracker } from "@/components/lyrics/system-media-tracker";
import { SpotifyNativeDetector } from "@/components/lyrics/spotify-native-detector";
import { ArtworkBackground, StaticArtworkBackground } from "@/components/lyrics/artwork-background";
import { useSpotifySessionStore } from "@/store/spotify-session-store";
import { ListeningEmptyState } from "@/components/lyrics/listening-empty-state";
import { MarqueeText } from "@/components/ui/marquee-text";
import { bridgeClient } from "@/lib/bridge-client";
import { nativePlaybackBlocked, playbackCommands, playbackControlPosition, playbackTimelinePreviewSource, submitPlaybackCommand } from '@/lib/optimistic-playback';
import type { PlaybackCommandView, PlaybackOperation } from '@/lib/playback-command-queue';
import {
  refreshLyricsForCurrentTrack,
  requestImmediateTranslationForCurrentSource,
} from "@/lib/lyrics-sync";
import { getPlaybackWindowState } from "@/lib/lyrics-layout";
import { projectPosition } from "@/lib/rust-lyrics-protocol";
import { createScrubPreview, type ScrubGesture } from "@/lib/scrub-preview";
import { detectLyricsTimingMode } from "@/lib/lyrics-timing";
import { isSpicyLyricsResponse, spicyLyricsExpiresAt } from "@/lib/lyrics-policy";
import type { PlaybackMode } from "@/lib/playback-source";
import {
  animateIconButtonPressIn,
  animateIconButtonPressOut,
  ICON_BUTTON_PRESS_SCALE,
} from "@/lib/icon-button-press-animation";
import { usePlaybackStore } from "@/store/playback-store";
import type { LyricLine } from "@/types/bridge";
import { usePlayerTour } from "@/hooks/use-player-tour";
import { TOUR_DURATION_MS, TOUR_TRACK, usePlayerTourStore, type PlayerTourStep } from "@/store/player-tour-store";
import { DEMO_LYRICS } from "@/lib/onboarding-demo-lyrics";
import { PlayerTourOverlay } from "@/components/onboarding/player-tour-overlay";
import type { PreviewPlaybackSource } from "@/components/lyrics/use-playback-timeline-clock";
const LYRICS_PLAYBACK_WAKE_LOCK_TAG = "kinesync-lyrics-playback";
const CONTROLS_EASE = ReanimatedEasing.bezier(0.16, 1, 0.3, 1);
const CONTROLS_IDLE_TIMEOUT_MS = 2500;
const PLAYER_MODE_TRANSITION_MS = 420;
const FULLSCREEN_LYRICS_HIDE_PROGRESS = 0.32;
const PLAYER_MODE_EASE = ReanimatedEasing.out(ReanimatedEasing.cubic);
const PORTRAIT_LYRICS_ENTRANCE = FadeInUp.duration(PLAYER_MODE_TRANSITION_MS).easing(PLAYER_MODE_EASE);
const PORTRAIT_LYRICS_EXIT = FadeOut.duration(300).easing(PLAYER_MODE_EASE);
const TOP_BAR_ARTWORK_LEFT = 24;
const TOP_BAR_ARTWORK_RADIUS = 11;
const FULLSCREEN_ARTWORK_WIDTH_RATIO = 0.94;
const FULLSCREEN_ARTWORK_MAX_SIZE = 520;
const FULLSCREEN_ARTWORK_RADIUS = 22;
const FULLSCREEN_ALBUM_LABEL_GAP = 28;
const FULLSCREEN_ALBUM_LABEL_HEIGHT = 21;
const FULLSCREEN_ALBUM_LABEL_OFFSET = -8;
const FULLSCREEN_META_OFFSET = 30;
const FULLSCREEN_META_ESTIMATED_HEIGHT = 50;
const FULLSCREEN_ACTION_BUTTON_SIZE = 36;

function getLineKey(line: LyricLine) {
  return `${line.lineStartTime}-${line.lineEndTime}`;
}

function LyricsPlaybackWakeLock() {
  useKeepAwake(LYRICS_PLAYBACK_WAKE_LOCK_TAG);
  return null;
}

function isCensorshipBoundary(leftText: string, rightText: string) {
  const left = String(leftText || "").trim();
  const right = String(rightText || "").trim();
  if (!left || !right) {
    return false;
  }
  const censorRun = /^[*＊•·]+$/;
  return (
    (censorRun.test(left) && /^[A-Za-z0-9]/.test(right)) ||
    (/[A-Za-z0-9]$/.test(left) && censorRun.test(right))
  );
}

function getShareSyllableText(syllables: LyricLine["syllables"]) {
  if (!syllables.length) {
    return "";
  }

  let text = String(syllables[0]?.text || "");
  for (let index = 1; index < syllables.length; index += 1) {
    const prev = syllables[index - 1];
    const current = syllables[index];
    const currentText = String(current?.text || "");
    if (!currentText) {
      continue;
    }
    const hasWhitespaceBoundary = /\s$/.test(text) || /^\s/.test(currentText);
    const boundaryFromWordFlag = prev?.isPartOfWord === false;
    const prevTrim = String(prev?.text || "").trim();
    const currentTrim = currentText.trim();
    const boundaryFromCensorship = isCensorshipBoundary(prevTrim, currentTrim);
    const boundaryFromHeuristic =
      typeof prev?.isPartOfWord !== "boolean" &&
      /[A-Za-z0-9]$/.test(text) &&
      /^[A-Za-z0-9]/.test(currentText);
    if (
      !hasWhitespaceBoundary &&
      (boundaryFromWordFlag || boundaryFromCensorship || boundaryFromHeuristic)
    ) {
      text += " ";
    }
    text += currentText;
  }
  return text.trim();
}

function serializeGifLyricLine(line: LyricLine, includeTranslations: boolean) {
  const leadText = getShareSyllableText(line.syllables || []);
  const backgroundOnly = !leadText;
  const source = backgroundOnly ? line.backgroundSyllables || [] : line.syllables;
  const text = leadText || getShareSyllableText(source);
  if (!text) return null;

  const syllables = source.map((syl) => ({
    text: String(syl.text || ""),
    startTime: Number(syl.startTime ?? line.lineStartTime),
    endTime: Number(syl.endTime ?? line.lineEndTime),
  }));
  return {
    lineStartTime: backgroundOnly ? Math.min(...syllables.map(syl => syl.startTime)) : line.lineStartTime,
    lineEndTime: backgroundOnly ? Math.max(...syllables.map(syl => syl.endTime)) : line.lineEndTime,
    text,
    translatedText: includeTranslations
      ? String((backgroundOnly ? line.backgroundTranslatedText : line.translatedText) || "").trim() || undefined
      : undefined,
    syllables,
  };
}

function base64ToUint8Array(base64: string) {
  if (typeof atob !== "function") {
    throw new Error("Base64 decoding is not available in this browser.");
  }
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function safeGifPayload(base64: unknown) {
  const value = typeof base64 === 'string' ? base64 : '';
  if (!value || value.length % 4 === 1 || value.length > Math.ceil(MAX_GIF_BYTES * 4 / 3) + 16 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) return null;
  const bytes = Math.floor(value.replace(/=+$/, '').length * 3 / 4);
  return bytes > 0 && bytes <= MAX_GIF_BYTES ? value : null;
}

function makeSafeGifFileName() {
  const bytes = new Uint8Array(12);
  const cryptoApi = globalThis.crypto as { getRandomValues?: (array: Uint8Array) => Uint8Array } | undefined;
  if (cryptoApi?.getRandomValues) cryptoApi.getRandomValues(bytes);
  else bytes.set(Array.from({ length: bytes.length }, () => Math.floor(Math.random() * 256)));
  return `kinesync-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}.gif`;
}

async function shareGifOnWeb({
  base64,
  fileName,
  mimeType,
  title,
  artist,
}: {
  base64: string;
  fileName: string;
  mimeType: string;
  title: string;
  artist: string;
}) {
  if (typeof document === "undefined" || typeof URL === "undefined") {
    throw new Error("Web download is not available in this environment.");
  }

  const blob = new Blob([base64ToUint8Array(base64)], { type: mimeType });
  const file =
    typeof File !== "undefined"
      ? new File([blob], fileName, { type: mimeType })
      : null;
  const nav = navigator as Navigator & {
    canShare?: (data: { files?: File[] }) => boolean;
    share?: (data: {
      files?: File[];
      title?: string;
      text?: string;
    }) => Promise<void>;
  };

  if (file && nav.share && nav.canShare?.({ files: [file] })) {
    await nav.share({
      files: [file],
      title: "Share synced lyric GIF",
      text: `${title} - ${artist}`,
    });
    return;
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  link.rel = "noreferrer";
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1_000);
}

const tourTimelinePreviewSource: PreviewPlaybackSource = {
  getSnapshot: usePlayerTourStore.getState,
  subscribe: usePlayerTourStore.subscribe,
};

type PlaybackControlsDockProps = {
  accent?: string;
  controlsDisabled?: boolean;
  previousDisabled?: boolean;
  nextDisabled?: boolean;
  playPauseDisabled?: boolean;
  seekDisabled?: boolean;
  pendingCommands?: PlaybackCommandView;
  isPlaying: boolean;
  durationMs: number;
  shareSelectionCount?: number;
  shareSelectionMode?: boolean;
  shareBusy?: boolean;
  onScrubPreview?: (positionMs: number | null, gesture: ScrubGesture) => void;
  showResumeAutoFollow?: boolean;
  onResumeAutoFollow?: () => void;
  onOpenShareMenu?: () => void;
  onPlayPause: () => void;
  onPlayPauseResync?: () => void;
  onNext: () => void;
  onPrevious: () => void;
  onSeek: (positionMs: number, expectedSeekEpoch?: number | null, gestureToken?: string) => void;
  onRequestTranslate?: () => void;
  translationLoading?: boolean;
  autoHidePlaybackControls?: boolean;
  onToggleAutoHidePlaybackControls?: () => void;
  playbackMode?: PlaybackMode;
  onUserInteraction?: () => void;
  fullscreenAlbumMode?: boolean;
  fullscreenActions?: ReactNode;
  controlsModeTransitioning?: boolean;
  fullscreenAlbumProgress: SharedValue<number>;
  controlsProgress?: SharedValue<number>;
  controlsCoverage?: SharedValue<{ top: number; bottom: number; originY: number }>;
  timelineClockEnabled?: boolean;
  layout?: PlaybackControlsLayout;
  previewPlaybackSource?: PreviewPlaybackSource;
  tourStep?: PlayerTourStep;
  previewTranslated?: boolean;
};

const PlaybackControlsDock = memo(function PlaybackControlsDock({
  accent,
  controlsDisabled,
  previousDisabled,
  nextDisabled,
  playPauseDisabled,
  seekDisabled,
  pendingCommands,
  isPlaying,
  durationMs,
  shareSelectionCount,
  shareSelectionMode,
  shareBusy,
  onScrubPreview,
  showResumeAutoFollow,
  onResumeAutoFollow,
  onOpenShareMenu,
  onPlayPause,
  onPlayPauseResync,
  onNext,
  onPrevious,
  onSeek,
  onRequestTranslate,
  translationLoading,
  autoHidePlaybackControls,
  onToggleAutoHidePlaybackControls,
  playbackMode = "desktop",
  onUserInteraction,
  fullscreenAlbumMode,
  fullscreenActions,
  controlsModeTransitioning,
  fullscreenAlbumProgress,
  controlsProgress,
  controlsCoverage,
  timelineClockEnabled,
  layout,
  previewPlaybackSource,
  tourStep,
  previewTranslated,
}: PlaybackControlsDockProps) {
  return (
    <PlaybackControls
      accent={accent}
      controlsDisabled={controlsDisabled}
      previousDisabled={previousDisabled}
      nextDisabled={nextDisabled}
      playPauseDisabled={playPauseDisabled}
      seekDisabled={seekDisabled}
      pendingCommands={pendingCommands}
      previewPlaybackSource={previewPlaybackSource}
      tourStep={tourStep}
      previewTranslated={previewTranslated}
      isPlaying={isPlaying}
      durationMs={durationMs}
      shareSelectionCount={shareSelectionCount}
      shareSelectionMode={shareSelectionMode}
      shareBusy={shareBusy}
      onScrubPreview={onScrubPreview}
      showResumeAutoFollow={showResumeAutoFollow}
      onResumeAutoFollow={onResumeAutoFollow}
      onOpenShareMenu={onOpenShareMenu}
      onPlayPause={onPlayPause}
      onPlayPauseResync={onPlayPauseResync}
      onPrevious={onPrevious}
      onNext={onNext}
      onSeek={onSeek}
      onRequestTranslate={onRequestTranslate}
      translationLoading={translationLoading}
      autoHidePlaybackControls={autoHidePlaybackControls}
      onToggleAutoHidePlaybackControls={onToggleAutoHidePlaybackControls}
      playbackMode={playbackMode}
      onUserInteraction={onUserInteraction}
      fullscreenAlbumMode={fullscreenAlbumMode}
      fullscreenActions={fullscreenActions}
      controlsModeTransitioning={controlsModeTransitioning}
      fullscreenAlbumProgress={fullscreenAlbumProgress}
      controlsProgress={controlsProgress}
      controlsCoverage={controlsCoverage}
      timelineClockEnabled={timelineClockEnabled}
      layout={layout}
    />
  );
});

export default function HomeScreen() {
  const spotifyAuthBlocked = useSpotifyConnectionStore(s => s.health.session === 'denied' || s.health.session === 'signInRequired');
  const nativeSelected = usePlaybackStore(s => s.playbackMode === 'mobile' && s.connectionStatus !== 'connected');
  const isMobileNative = (Platform.OS === 'ios' || Platform.OS === 'android') && nativeSelected;
  const router = useRouter();
  const [albumWakeID, setAlbumWakeID] = useState<number | null>(null);
  const pendingAlbumWake = useRef<number | null>(null);
  const nextAlbumWake = useRef(0);
  const cancelAlbumWake = useCallback(() => {
    if (pendingAlbumWake.current === null) return;
    pendingAlbumWake.current = null;
    setAlbumWakeID(null);
  }, []);
  const [isScreenFocused, setIsScreenFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setIsScreenFocused(true);
      return () => {
        cancelAlbumWake();
        setIsScreenFocused(false);
        if (usePlayerTourStore.getState().active) usePlayerTourStore.getState().finish();
      };
    }, [cancelAlbumWake]),
  );
  const spotifyBrowserRef = useRef<SpotifyBrowserFallbackHandle>(null);
  const insets = useSafeAreaInsets();
  const windowDimensions = useWindowDimensions();
  const tour = usePlayerTour(isScreenFocused);
  const liveTrack = usePlaybackStore((s) => s.currentTrack);
  const currentTrack = tour.active ? TOUR_TRACK : liveTrack;
  const connectionStatus = usePlaybackStore((s) => s.connectionStatus);
  const playbackMode = usePlaybackStore((s) => s.playbackMode);
  const spotifySessionStatus = useSpotifySessionStore(s => s.status);
  const spotifySignedIn = useSpotifySessionStore((s) => s.signedIn);
  const showEmptyState = !tour.active && (!currentTrack || (playbackMode === 'mobile' && !spotifySignedIn) || (playbackMode === 'desktop' && connectionStatus !== 'connected'));
  const errorMessage = usePlaybackStore((s) => s.errorMessage);
  const liveIsPlaying = usePlaybackStore((s) => s.isPlaying);
  const isPlaying = tour.active ? tour.isPlaying : liveIsPlaying;
  const commandView = useSyncExternalStore(
    playbackCommands.subscribe, playbackCommands.getSnapshot, playbackCommands.getSnapshot,
  );
  const pendingCommands = tour.active ? undefined : commandView;
  const controlsPlaying = pendingCommands?.playing ?? pendingCommands?.observedPlaying ?? isPlaying;
  const queuedControls = playbackMode !== 'mobile' || isMobileNative;
  const timelinePreviewSource = tour.active ? tourTimelinePreviewSource : playbackTimelinePreviewSource;
  const realPositionBeyondThreeSeconds = usePlaybackStore(s => s.playbackPosition > 3000);
  const positionBeyondThreeSeconds = pendingCommands?.anchor ?
    playbackControlPosition(0, pendingCommands) > 3000 : realPositionBeyondThreeSeconds;
  const nativeUnavailable = isMobileNative && (!spotifySignedIn || spotifyAuthBlocked);
  const blocked = pendingCommands?.blocked;
  const previousRestarts = playbackMode !== "system-media" && !pendingCommands?.previousPending && positionBeyondThreeSeconds;
  const previousDisabled = !!blocked?.[previousRestarts ? 'seek' : 'previous'];
  const nextDisabled = !!blocked?.next;
  const playPauseDisabled = !tour.active && ((queuedControls && pendingCommands?.observedPlaying === undefined) ||
    !!blocked?.[controlsPlaying ? 'pause' : 'resume']);
  const seekDisabled = !tour.active && (!currentTrack || (queuedControls && pendingCommands?.seekEpoch === undefined) ||
    !!blocked?.seek);
  const liveLyricsSource = usePlaybackStore((s) => s.lyricsSource);
  const lyricsSource = tour.active ? 'demo-syllable' : liveLyricsSource;
  const liveLyrics = usePlaybackStore((s) => s.lyrics);
  const lyrics = tour.active ? DEMO_LYRICS : liveLyrics;
  const lyricsMetadata = usePlaybackStore((s) => s.lyricsMetadata);
  const spicyExpiry = spicyLyricsExpiresAt({ source: lyricsSource, metadata: lyricsMetadata });
  useEffect(() => {
    if (spicyExpiry === null || !liveLyrics.length) return;
    let timer: ReturnType<typeof setTimeout>;
    const checkExpiry = () => {
      clearTimeout(timer);
      if (spicyExpiry <= Date.now()) {
        usePlaybackStore.getState().clearLyrics();
        void refreshLyricsForCurrentTrack('auto');
      } else timer = setTimeout(checkExpiry, Math.min(60_000, spicyExpiry - Date.now()));
    };
    checkExpiry();
    const subscription = AppState.addEventListener('change', state => { if (state === 'active') checkExpiry(); });
    return () => { clearTimeout(timer); subscription.remove(); };
  }, [spicyExpiry, liveLyrics.length]);
  const [menuOpen, setMenuOpen] = useState(false);
  const [scannerCoversPlayer, setScannerCoversPlayer] = useState(false);
  const handleScannerCoverageChange = useCallback((covered: boolean) => {
    if (covered) cancelAlbumWake();
    setScannerCoversPlayer(covered);
  }, [cancelAlbumWake]);
  const [ThemeEditor, setEditor] = useState<typeof import('@/components/lyrics/theme-editor').ThemeEditor | null>(null);
  const [editorRequested, setEditorRequested] = useState(false);
  const [editorMode, setEditorMode] = useState<'tour' | 'manager'>('manager');
  const customizing = menuOpen && editorRequested && !!ThemeEditor;
  const closeMenu = () => { setEditorRequested(false); setMenuOpen(false); };
  const openThemeEditor = useCallback((mode: 'tour' | 'manager') => {
    setEditorMode(mode);
    setEditorRequested(true);
    setMenuOpen(true);
    if (!ThemeEditor) {
      void import('@/components/lyrics/theme-editor')
        .then(module => setEditor(() => module.ThemeEditor))
        .catch(() => {
          setEditorRequested(false);
          Alert.alert('Could not open the theme editor');
        });
    }
  }, [ThemeEditor]);
  const playerVisible = isScreenFocused && !scannerCoversPlayer && !customizing;
  const [fullscreenAlbumMode, setFullscreenAlbumMode] = useState(false);
  const [albumLyricsParked, setAlbumLyricsParked] = useState(false);
  const [wakeDrawSupported, setWakeDrawSupported] = useState(false);
  const [lyricsMounted, setLyricsMounted] = useState(true);
  const [topBarMounted, setTopBarMounted] = useState(true);
  const [albumArtworkMorphing, setAlbumArtworkMorphing] = useState(false);
  const hasHandledFullscreenTransitionRef = useRef(false);
  const tapToSeekEnabled = true;
  const liveAutoHidePlaybackControls = usePlaybackStore((s) => s.autoHidePlaybackControls);
  const tourAutoHideDemo = tour.active && tour.step === 'autoHide';
  const autoHidePlaybackControls = tour.active ? tourAutoHideDemo && tour.autoHideControls : liveAutoHidePlaybackControls;
  const setAutoHidePlaybackControls = usePlaybackStore((s) => s.setAutoHidePlaybackControls);
  const liveShowTranslatedText = usePlaybackStore((s) => s.showTranslatedText);
  const showTranslatedText = tour.active ? tour.translated : liveShowTranslatedText;
  const previewPlayback = useMemo(() => tour.active ? {
    anchorPositionMs: tour.anchorPositionMs,
    anchorMonotonicMs: tour.anchorMonotonicMs,
    isPlaying: tour.isPlaying,
  } : undefined, [tour.active, tour.anchorPositionMs, tour.anchorMonotonicMs, tour.isPlaying]);
  const lyricsStyle = usePlaybackStore((s) => s.lyricsStyle);
  const setLyricsStyle = usePlaybackStore((s) => s.setLyricsStyle);
  const [autoFollowEnabled, setAutoFollowEnabled] = useState(true);
  const [resumeAutoFollowSignal, setResumeAutoFollowSignal] = useState(0);
  // Manual ownership belongs to one track. A new track identity restores
  // follow in the parent so a stale false from the previous song cannot win.
  const autoFollowTrackId = useRef<string | null>(null);
  useEffect(() => {
    const id = currentTrack?.id ?? null;
    if (autoFollowTrackId.current === id) return;
    autoFollowTrackId.current = id;
    setAutoFollowEnabled(true);
  }, [currentTrack?.id]);
  const [controlsDockHeight, setControlsDockHeight] = useState(0);
  const scrubTourActive = tour.active;
  const scrubTrackId = scrubTourActive ? undefined : liveTrack?.id;
  const scrubSeekEpoch = pendingCommands?.seekEpoch;
  const isCurrentScrubScope = useCallback(() =>
    scrubTourActive === usePlayerTourStore.getState().active &&
    (scrubTourActive || (scrubTrackId === usePlaybackStore.getState().currentTrack?.id &&
      scrubSeekEpoch === playbackCommands.getSnapshot().seekEpoch)),
  [scrubSeekEpoch, scrubTourActive, scrubTrackId]);
  const scrubPreview = useMemo(() => createScrubPreview(isCurrentScrubScope, scrubTourActive ? undefined : {
    getSnapshot: () => playbackCommands.getSnapshot().seekPreviewPositionMs,
    subscribe: playbackCommands.subscribe,
  }), [isCurrentScrubScope, scrubTourActive]);
  const scrubActive = useSyncExternalStore(
    scrubPreview.subscribeToActivity, scrubPreview.isActive, scrubPreview.isActive,
  );
  const currentScrubPreview = useRef(scrubPreview);
  const controlsScrubActive = useRef(false);
  const setScrubPreviewPositionMs = useCallback((positionMs: number | null) => {
    controlsScrubActive.current = positionMs !== null;
    currentScrubPreview.current.setPosition(positionMs);
  }, []);
  const handleScrubPreview = useCallback((positionMs: number | null, gesture: ScrubGesture) => {
    if (currentScrubPreview.current !== scrubPreview || !isCurrentScrubScope() ||
        gesture.seekEpoch !== (scrubSeekEpoch ?? null) ||
        (positionMs !== null && nativePlaybackBlocked('seek'))) return;
    if (scrubPreview.fromGesture(positionMs, gesture)) controlsScrubActive.current = positionMs !== null;
  }, [isCurrentScrubScope, scrubPreview, scrubSeekEpoch]);
  useLayoutEffect(() => {
    currentScrubPreview.current = scrubPreview;
    controlsScrubActive.current = scrubPreview.isActive();
  }, [scrubPreview]);
  const [selectedLineKeys, setSelectedLineKeys] = useState<Set<string>>(
    () => new Set(),
  );
  const [shareBusy, setShareBusy] = useState(false);
  useEffect(() => {
    cancelAlbumWake();
    setFullscreenAlbumMode(false);
    setAlbumArtworkMorphing(false);
    setLyricsMounted(true);
    setTopBarMounted(true);
    setScrubPreviewPositionMs(null);
    setAutoFollowEnabled(true);
    setSelectedLineKeys(new Set());
  }, [cancelAlbumWake, tour.active, setScrubPreviewPositionMs]);
  const fullscreenAlbumProgress = useSharedValue(0);
  const topBarTrackPress = useSharedValue(0);
  const fullscreenMenuButtonScale = useSharedValue(1);
  const lyricsRestoreOpacity = useSharedValue(1);
  const controlsOpacity = useSharedValue(1);
  const controlsStageProgress = useSharedValue(1);
  const controlsTarget = useSharedValue(1);
  const controlsIntent = useRef({ shown: true, generation: 0 });
  const dockHideGeneration = useSharedValue(0);
  const reducedMotion = useReducedMotion();
  const playerBlur = useAndroidBlurTarget();
  const [liveReducedMotion, setLiveReducedMotion] = useState(reducedMotion);
  const [controlsInteractive, setControlsInteractive] = useState(true);
  const [dockClockParked, setDockClockParkedState] = useState(false);
  const dockClockParkedRef = useRef(false);
  const dockRevealPending = useRef(false);
  const [dockRevealGeneration, setDockRevealGeneration] = useState(0);
  const setDockClockParked = useCallback((parked: boolean) => {
    dockClockParkedRef.current = parked;
    setDockClockParkedState(parked);
  }, []);
  const controlsTouchActive = useRef(false);
  const dockTop = useSharedValue(windowDimensions.height);
  const dockLayout = useRef({ y: windowDimensions.height, childY: 0 });
  const [screenHeight, setScreenHeight] = useState(windowDimensions.height);
  const screenRef = useRef<View>(null);
  const screenOriginY = useRef(0);
  useEffect(() => {
    const listener = AccessibilityInfo.addEventListener('reduceMotionChanged', setLiveReducedMotion);
    return () => listener.remove();
  }, []);
  const controlsIdleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(
    null,
  );
  const controlsForeground = useRef(controlsAppIsForeground(AppState.currentState));
  const scheduleControlsHideRef = useRef<() => void>(() => {});
  const showControlsRef = useRef<() => void>(() => {});
  const autoHidePlaybackControlsRef = useRef(autoHidePlaybackControls);
  const fullscreenAlbumModeRef = useRef(fullscreenAlbumMode);
  const parkAlbumLyricsIfCovered = useCallback(() => {
    if (fullscreenAlbumModeRef.current && fullscreenAlbumProgress.get() >= FULLSCREEN_LYRICS_HIDE_PROGRESS) {
      setAlbumLyricsParked(true);
    }
  }, [fullscreenAlbumProgress]);
  useAnimatedReaction(
    () => fullscreenAlbumProgress.value >= FULLSCREEN_LYRICS_HIDE_PROGRESS,
    (covered, previous) => { if (covered && !previous) runOnJS(parkAlbumLyricsIfCovered)(); },
  );
  const parkDockClockIfClipped = useCallback((generation: number) => {
    const intent = controlsIntent.current;
    if (!intent.shown && intent.generation === generation && controlsOpacity.get() === 0) {
      setDockClockParked(true);
    }
  }, [controlsOpacity, setDockClockParked]);
  useAnimatedReaction(
    () => controlsOpacity.value === 0 ? dockHideGeneration.value : null,
    (generation, previous) => {
      if (generation !== null && generation !== previous) runOnJS(parkDockClockIfClipped)(generation);
    },
  );
  const albumArtworkMorphingRef = useRef(albumArtworkMorphing);
  const trackArtworkUrl = currentTrack?.artworkUrl ?? "";
  const trackAlbumTitle = String(currentTrack?.album || "").trim();
  const [resolvedAnimatedSquareUrl, setResolvedAnimatedSquareUrl] = useState("");
  const [controlsVisible, setControlsVisible] = useState(true);
  const [landscapeArtControlsVisible, setLandscapeArtControlsVisible] =
    useState(false);
  const landscapeArtControlsVisibleRef = useRef(landscapeArtControlsVisible);
  const isLandscape = isLandscapeLayout(
    windowDimensions.width,
    windowDimensions.height,
  );
  const isLandscapeRef = useRef(isLandscape);
  useEffect(() => {
    if (tour.active && isLandscape && tour.step === 'lyrics') usePlayerTourStore.getState().advance('lyrics');
  }, [tour.active, tour.step, isLandscape]);
  const landscapeLayout = useMemo(
    () =>
      getLandscapeLayoutMetrics({
        viewportWidth: windowDimensions.width,
        viewportHeight: windowDimensions.height,
        safeTop: insets.top,
        safeBottom: insets.bottom,
        safeLeft: insets.left,
        safeRight: insets.right,
      }),
    [
      insets.bottom,
      insets.left,
      insets.right,
      insets.top,
      windowDimensions.height,
      windowDimensions.width,
    ],
  );
  const landscapeArtworkSize = landscapeLayout.artworkSize;
  const landscapeLeftPaneWidth = landscapeLayout.leftPaneWidth;

  const resolvedArtworkUrl = useMemo(
    () => tour.active ? Asset.fromModule(require('@/assets/images/R.png')).uri : normalizeBridgeArtworkUri(trackArtworkUrl),
    [trackArtworkUrl, tour.active],
  );
  const {theme, save} = useLyricTheme(lyricsStyle);
  const resolvedTheme = useAlbumColors(theme, resolvedArtworkUrl);
  const accent = theme.accent === 'native' ? undefined : resolvedTheme.accent;
  const hasResolvedArtwork = resolvedArtworkUrl.length > 0;

  useEffect(() => {
    setResolvedAnimatedSquareUrl("");
    if (!currentTrack || tour.active) {
      return;
    }
    let cancelled = false;
    void resolveAnimatedArtworkForTrack(currentTrack).then((urls) => {
      if (cancelled) {
        return;
      }
      setResolvedAnimatedSquareUrl(urls?.squareUrl ?? "");
    });
    return () => {
      cancelled = true;
    };
  }, [currentTrack, tour.active]);

  useEffect(() => {
    if (
      tour.active || playbackMode !== "mobile" ||
      connectionStatus === "connected" ||
      !currentTrack ||
      Boolean(normalizeBridgeArtworkUri(currentTrack.artworkUrl))
    ) {
      return;
    }
    let cancelled = false;
    const trackId = currentTrack.id;
    void resolveTrackArtworkUrl(currentTrack).then((artworkUrl) => {
      if (cancelled || !artworkUrl) {
        return;
      }
      const state = usePlaybackStore.getState();
      if (
        state.playbackMode === "mobile" &&
        state.connectionStatus !== "connected"
      ) {
        state.setCurrentTrackArtwork(trackId, artworkUrl);
      }
    });
    return () => {
      cancelled = true;
    };
  }, [
    currentTrack,
    tour.active,
    connectionStatus,
    playbackMode,
    currentTrack?.id,
    currentTrack?.title,
    currentTrack?.artist,
    currentTrack?.album,
    currentTrack?.durationMs,
    currentTrack?.artworkUrl,
  ]);

  const fullscreenControlsReserve = Math.max(controlsDockHeight + 26, 210);
  const fullscreenArtworkSize = Math.min(
    windowDimensions.width * FULLSCREEN_ARTWORK_WIDTH_RATIO,
    FULLSCREEN_ARTWORK_MAX_SIZE,
  );
  const fullscreenArtworkLeft =
    (windowDimensions.width - fullscreenArtworkSize) / 2;
  const fullscreenArtworkAvailableHeight = Math.max(
    fullscreenArtworkSize,
    windowDimensions.height - insets.top - fullscreenControlsReserve,
  );
  const fullscreenAlbumLabelBlockHeight = trackAlbumTitle
    ? FULLSCREEN_ALBUM_LABEL_HEIGHT +
      FULLSCREEN_ALBUM_LABEL_GAP +
      FULLSCREEN_ALBUM_LABEL_OFFSET
    : 0;
  const fullscreenArtworkBlockHeight =
    fullscreenAlbumLabelBlockHeight +
    fullscreenArtworkSize +
    FULLSCREEN_META_OFFSET +
    FULLSCREEN_META_ESTIMATED_HEIGHT;
  const fullscreenArtworkTop =
    insets.top +
    TOP_BAR_ARTWORK_TOP +
    Math.max(
      0,
      (fullscreenArtworkAvailableHeight - fullscreenArtworkBlockHeight) / 2,
    );
  const fullscreenArtworkImageTop =
    fullscreenArtworkTop + fullscreenAlbumLabelBlockHeight;
  const translationLoading = !tour.active && Boolean(lyricsMetadata.translation?.isLoading);
  const lyricsTimingMode = useMemo(
    () => detectLyricsTimingMode(lyrics, lyricsSource),
    [lyrics, lyricsSource],
  );

  const finishLyricsModeTransition = useCallback(() => {
    albumArtworkMorphingRef.current = false;
    setAlbumArtworkMorphing(false);
  }, []);

  useEffect(() => {
    if (!hasHandledFullscreenTransitionRef.current) {
      hasHandledFullscreenTransitionRef.current = true;
      fullscreenAlbumProgress.value = fullscreenAlbumMode ? 1 : 0;
      setLyricsMounted(true);
      setTopBarMounted(!fullscreenAlbumMode);
      lyricsRestoreOpacity.value = fullscreenAlbumMode ? 0 : 1;
      return;
    }

    const targetProgress = fullscreenAlbumMode ? 1 : 0;
    if (fullscreenAlbumMode) {
      setTopBarMounted(true);
      setLyricsMounted(true);
    } else {
      setTopBarMounted(true);
      setLyricsMounted(true);
    }

    fullscreenAlbumProgress.value = withTiming(
      targetProgress,
      {
        duration: PLAYER_MODE_TRANSITION_MS,
        easing: PLAYER_MODE_EASE,
      },
      (finished) => {
        if (!finished) {
          return;
        }
        if (targetProgress === 0) {
          runOnJS(setLyricsMounted)(true);
          runOnJS(finishLyricsModeTransition)();
          return;
        }
        runOnJS(setAlbumArtworkMorphing)(false);
        runOnJS(setTopBarMounted)(false);
      },
    );
  }, [
    finishLyricsModeTransition,
    fullscreenAlbumMode,
    fullscreenAlbumProgress,
    lyricsRestoreOpacity,
  ]);

  useEffect(() => {
    setSelectedLineKeys(new Set());
  }, [currentTrack?.id]);

  useEffect(() => {
    autoHidePlaybackControlsRef.current = autoHidePlaybackControls;
  }, [autoHidePlaybackControls]);

  useEffect(() => {
    fullscreenAlbumModeRef.current = fullscreenAlbumMode;
  }, [fullscreenAlbumMode]);

  useEffect(() => {
    albumArtworkMorphingRef.current = albumArtworkMorphing;
  }, [albumArtworkMorphing]);

  useEffect(() => {
    isLandscapeRef.current = isLandscape;
  }, [isLandscape]);

  useEffect(() => {
    landscapeArtControlsVisibleRef.current = landscapeArtControlsVisible;
  }, [landscapeArtControlsVisible]);

  useEffect(() => {
    if (!isLandscape) {
      return;
    }
    if (fullscreenAlbumMode) {
      fullscreenAlbumModeRef.current = false;
      setFullscreenAlbumMode(false);
      setTopBarMounted(true);
      albumArtworkMorphingRef.current = false;
      setAlbumArtworkMorphing(false);
      fullscreenAlbumProgress.value = 0;
    }
    setLandscapeArtControlsVisible(false);
  }, [fullscreenAlbumMode, fullscreenAlbumProgress, isLandscape]);
  useLayoutEffect(() => {
    if (isLandscape || !playerVisible) cancelAlbumWake();
  }, [cancelAlbumWake, isLandscape, playerVisible]);

  const clearControlsIdleTimer = useCallback(() => {
    if (controlsIdleTimerRef.current !== null) {
      clearTimeout(controlsIdleTimerRef.current);
      controlsIdleTimerRef.current = null;
    }
  }, []);

  const resetControlsInteraction = useCallback(() => {
    controlsTouchActive.current = false;
    controlsScrubActive.current = false;
    setScrubPreviewPositionMs(null);
    clearControlsIdleTimer();
  }, [clearControlsIdleTimer, setScrubPreviewPositionMs]);

  const animateControls = useCallback((shown: boolean) => {
    // Enable visible rows immediately. UI-thread row guards keep clipped or
    // transparent descendants inert without waiting for animation completion.
    setControlsInteractive(shown);
    if (shown && (dockClockParkedRef.current || dockRevealPending.current)) {
      dockRevealPending.current = true;
      // A park and wake can batch to the same clock state in React.
      setDockRevealGeneration(controlsIntent.current.generation);
      setDockClockParked(false);
      setControlsVisible(true);
      return;
    }
    dockRevealPending.current = false;
    if (shown || controlsOpacity.get() === 0) setDockClockParked(!shown);
    cancelAnimation(controlsOpacity);
    cancelAnimation(controlsStageProgress);
    const target = shown ? 1 : 0;
    if (liveReducedMotion) {
      controlsOpacity.value = target;
      controlsStageProgress.value = target;
    } else {
      // The bounded controls clip reveals only pixels already covered by the
      // moving lyric mask. Rows retain their own independent 36px transforms.
      // Hide holds the backdrop until the reverse stagger has finished.
      if (shown) {
        // Clear the rows before their expo-out slide settles behind the clip.
        controlsOpacity.value = withTiming(1, { duration: 200, easing: controlsShowEdge });
      } else {
        const coverageHold = controlsStageProgress.get() > 0 ? 700 : 0;
        controlsOpacity.value = withDelay(coverageHold,
          withTiming(0, { duration: 400, easing: CONTROLS_EASE }));
      }
      const rowAnimation = withTiming(target, { duration: 700, easing: ReanimatedEasing.linear });
      // Let the show edge lead slightly without changing the stagger or hide.
      controlsStageProgress.value = shown ? withDelay(60, rowAnimation) : rowAnimation;
    }
    setControlsVisible(shown);
  }, [controlsOpacity, controlsStageProgress, liveReducedMotion, setDockClockParked]);
  useLayoutEffect(() => {
    const intent = controlsIntent.current;
    if (!dockRevealPending.current || dockClockParked || !intent.shown ||
        intent.generation !== dockRevealGeneration) return;
    // The child timeline commits its wake anchor before exposing the dock.
    dockRevealPending.current = false;
    animateControls(true);
  }, [animateControls, dockClockParked, dockRevealGeneration]);
  const requestControls = useCallback((shown: boolean) => {
    if (shown && controlsIntent.current.shown) return;
    const generation = controlsIntent.current.generation + 1;
    controlsIntent.current = { shown, generation };
    if (!shown) dockHideGeneration.set(generation);
    controlsTarget.set(shown ? 1 : 0);
    animateControls(shown);
  }, [animateControls, controlsTarget, dockHideGeneration]);
  const hideControls = useCallback(() => requestControls(false), [requestControls]);
  const showControls = useCallback(() => requestControls(true), [requestControls]);
  useEffect(() => {
    animateControls(controlsIntent.current.shown);
  }, [animateControls]);

  useEffect(() => () => {
    controlsTouchActive.current = false;
    controlsScrubActive.current = false;
    clearControlsIdleTimer();
    cancelAnimation(controlsOpacity);
    cancelAnimation(controlsStageProgress);
  }, [clearControlsIdleTimer, controlsOpacity, controlsStageProgress]);

  const scheduleControlsHide = useCallback(() => {
    clearControlsIdleTimer();
    if (!controlsForeground.current || controlsTouchActive.current || controlsScrubActive.current) return;

    if (isLandscapeRef.current && !tourAutoHideDemo) {
      if (!landscapeArtControlsVisibleRef.current) {
        return;
      }
      const timer = setTimeout(() => {
        if (controlsIdleTimerRef.current !== timer) return;
        controlsIdleTimerRef.current = null;
        if (controlsForeground.current && isLandscapeRef.current && !controlsTouchActive.current && !controlsScrubActive.current) {
          setLandscapeArtControlsVisible(false);
        }
      }, CONTROLS_IDLE_TIMEOUT_MS);
      controlsIdleTimerRef.current = timer;
      return;
    }

    if (
      fullscreenAlbumModeRef.current ||
      !autoHidePlaybackControlsRef.current
    ) {
      showControls();
      return;
    }

    const timer = setTimeout(() => {
      if (controlsIdleTimerRef.current !== timer) return;
      controlsIdleTimerRef.current = null;
      if (!controlsForeground.current || controlsTouchActive.current || controlsScrubActive.current) return;
      if (
        fullscreenAlbumModeRef.current ||
        !autoHidePlaybackControlsRef.current
      ) {
        showControls();
        return;
      }
      hideControls();
    }, CONTROLS_IDLE_TIMEOUT_MS);
    controlsIdleTimerRef.current = timer;
  }, [clearControlsIdleTimer, hideControls, showControls, tourAutoHideDemo]);

  scheduleControlsHideRef.current = scheduleControlsHide;
  showControlsRef.current = showControls;

  // Keep Gesture.Pan and press callbacks stable when motion policy changes.
  const handleControlsInteraction = useCallback(() => {
    if (isLandscapeRef.current && !tourAutoHideDemo) {
      scheduleControlsHideRef.current();
      return;
    }
    showControlsRef.current();
    scheduleControlsHideRef.current();
  }, [tourAutoHideDemo]);

  // Interaction ownership survives timer-policy and callback identity changes.
  // Only entering a different presentation invalidates its current gesture.
  useEffect(() => {
    resetControlsInteraction();
  }, [fullscreenAlbumMode, isLandscape, tour.active, resetControlsInteraction]);

  useEffect(() => {
    clearControlsIdleTimer();

    if (isLandscape && !tourAutoHideDemo) {
      if (landscapeArtControlsVisible) {
        scheduleControlsHide();
      }
      return clearControlsIdleTimer;
    }

    if (fullscreenAlbumMode || !autoHidePlaybackControls) {
      showControls();
      return clearControlsIdleTimer;
    }

    scheduleControlsHide();
    return clearControlsIdleTimer;
  }, [
    autoHidePlaybackControls,
    clearControlsIdleTimer,
    fullscreenAlbumMode,
    isLandscape,
    landscapeArtControlsVisible,
    scheduleControlsHide,
    showControls,
    tour.active,
    tourAutoHideDemo,
  ]);

  useEffect(() => {
    if (!scrubActive) scheduleControlsHide();
    else clearControlsIdleTimer();
  }, [clearControlsIdleTimer, scheduleControlsHide, scrubActive]);

  useEffect(() => {
    const subscription = AppState.addEventListener('change', state => {
      const foreground = controlsAppIsForeground(state);
      if (controlsForeground.current === foreground) return;
      controlsForeground.current = foreground;
      if (!foreground) cancelAlbumWake();
      resetControlsInteraction();
      if (controlsForeground.current) scheduleControlsHideRef.current();
    });
    return () => subscription.remove();
  }, [cancelAlbumWake, resetControlsInteraction]);

  const sendSeekToPlaybackSource = useCallback((positionMs: number, expectedSeekEpoch?: number | null) => {
    if (nativePlaybackBlocked('seek')) return false;
    const { playbackMode } = usePlaybackStore.getState();
    if (playbackMode === 'desktop' || Platform.OS === 'ios' || Platform.OS === 'android') {
      return submitPlaybackCommand({ type: 'seek', positionMs }, expectedSeekEpoch);
    }
    spotifyBrowserRef.current?.seekTo(positionMs);
    return !!spotifyBrowserRef.current;
  }, []);

  const handlePlaybackPlayPause = useCallback(() => {
    if (usePlayerTourStore.getState().active) { usePlayerTourStore.getState().togglePlayback(); return; }
    const state = usePlaybackStore.getState();
    const view = playbackCommands.getSnapshot();
    const playing = view.playing ?? view.observedPlaying ?? state.isPlaying;
    if (nativePlaybackBlocked(playing ? 'pause' : 'resume')) return;
    if (state.playbackMode === "desktop") {
      bridgeClient.togglePlayPause();
      return;
    }
    if (state.playbackMode === "system-media") { submitPlaybackCommand("toggle"); return; }
    spotifyBrowserRef.current?.togglePlayPause();
  }, []);

  const handlePlaybackResync = useCallback(() => {
    if (usePlayerTourStore.getState().active) return;
    if (usePlaybackStore.getState().playbackMode === "desktop") {
      bridgeClient.resyncPlayback();
      return;
    }
    if (usePlaybackStore.getState().playbackMode === "system-media") { submitPlaybackCommand({ type: "resync" }); return; }
    spotifyBrowserRef.current?.resyncPlayback();
  }, []);

  const handlePlaybackNext = useCallback(() => {
    if (usePlayerTourStore.getState().active) { usePlayerTourStore.getState().seek(0); return; }
    if (nativePlaybackBlocked('next')) return;
    if (usePlaybackStore.getState().playbackMode === "desktop") {
      bridgeClient.skipNext();
      return;
    }
    if (usePlaybackStore.getState().playbackMode === "system-media") { submitPlaybackCommand({ type: "next" }); return; }
    spotifyBrowserRef.current?.skipNext();
  }, []);

  const finishSeekInteraction = useCallback(() => {
    setScrubPreviewPositionMs(null);
    setAutoFollowEnabled(true);
    setResumeAutoFollowSignal(value => value + 1);
  }, [setScrubPreviewPositionMs]);

  const handleSeek = useCallback((positionMs: number, expectedSeekEpoch?: number | null) => {
    if (typeof expectedSeekEpoch === 'number' && expectedSeekEpoch !== playbackCommands.getSnapshot().seekEpoch) return;
    if (usePlayerTourStore.getState().active) {
      usePlayerTourStore.getState().seek(positionMs);
      usePlayerTourStore.getState().advance('seek');
    } else if (!sendSeekToPlaybackSource(positionMs, expectedSeekEpoch)) {
      return;
    }
    finishSeekInteraction();
  }, [finishSeekInteraction, sendSeekToPlaybackSource]);

  const handleScrubSeek = useCallback((positionMs: number, expectedSeekEpoch?: number | null, gestureToken?: string) => {
    if (currentScrubPreview.current === scrubPreview && isCurrentScrubScope() &&
        gestureToken !== undefined && scrubPreview.owns(gestureToken)) {
      handleSeek(positionMs, expectedSeekEpoch);
    }
  }, [handleSeek, isCurrentScrubScope, scrubPreview]);

  const handleLyricLinePress = useCallback((line: LyricLine) => {
    handleSeek(line.lineStartTime);
  }, [handleSeek]);

  const handlePlaybackPrevious = useCallback(() => {
    if (usePlayerTourStore.getState().active) { usePlayerTourStore.getState().seek(0); return; }
    const state = usePlaybackStore.getState();
    const view = playbackCommands.getSnapshot();
    const restartTrack = state.playbackMode !== "system-media" && !view.previousPending && playbackControlPosition(state.playbackPosition, view) > 3000;
    const action: PlaybackOperation = restartTrack ? 'seek' : 'previous';
    if (nativePlaybackBlocked(action)) return;
    if (restartTrack) {
      handleSeek(0);
      return;
    }
    if (state.playbackMode === "desktop") {
      bridgeClient.skipPrevious();
      return;
    }
    if (state.playbackMode === "system-media") { submitPlaybackCommand({ type: "previous" }); return; }
    spotifyBrowserRef.current?.skipPrevious();
  }, [handleSeek]);

  const handleLineLongPress = useCallback((line: LyricLine) => {
    if (usePlayerTourStore.getState().active) return;
    const key = getLineKey(line);
    setSelectedLineKeys((current) => {
      const next = new Set(current);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
  }, []);

  const ensureSelectionForShare = useCallback(() => {
    const playback = usePlaybackStore.getState();
    const { lyrics } = playback;
    const selected = lyrics.filter((line) =>
      selectedLineKeys.has(getLineKey(line)),
    );
    if (selected.length > 0) {
      return selected;
    }
    if (!lyrics.length) {
      return [];
    }
    const position = projectPosition(playback, performance.now());
    const anchorIndex = Math.max(0, getPlaybackWindowState(position, lyrics).activeLineStartIndex);
    const start = Math.max(0, Math.min(anchorIndex, lyrics.length - 1));
    const end = Math.min(lyrics.length, start + 6);
    return lyrics.slice(start, end);
  }, [selectedLineKeys]);

  const exportShareGif = useCallback(async () => {
    if (shareBusy) {
      return;
    }
    const linesToShare = ensureSelectionForShare();
    if (!currentTrack?.id || !linesToShare.length) {
      Alert.alert("Nothing to share", "Select at least one lyric line first.");
      return;
    }

    setShareBusy(true);
    try {
      const response = await bridgeClient.requestShareGif({
        trackId: currentTrack.id,
        title: currentTrack.title,
        artist: currentTrack.artist,
        artworkUrl: resolvedArtworkUrl,
        includeTranslations: showTranslatedText,
        lines: linesToShare
          .map((line) => serializeGifLyricLine(line, showTranslatedText))
          .filter((line): line is NonNullable<typeof line> => Boolean(line)),
      });

      const safeBase64 = safeGifPayload(response.base64);
      if (!response.ok || !safeBase64 || response.mimeType && response.mimeType !== 'image/gif') {
        throw new Error(
          response.error || "Desktop bridge did not return GIF data.",
        );
      }

      const fileName = makeSafeGifFileName();
      if (Platform.OS === "web") {
        await shareGifOnWeb({
          base64: safeBase64,
          fileName,
          mimeType: response.mimeType || "image/gif",
          title: currentTrack.title,
          artist: currentTrack.artist,
        });
        return;
      }

      const uri = `${FileSystem.cacheDirectory || ""}${fileName}`;
      await FileSystem.writeAsStringAsync(uri, safeBase64, {
        encoding: FileSystem.EncodingType.Base64,
      });

      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, {
          dialogTitle: "Share synced lyric GIF",
          mimeType: "image/gif",
          UTI: "com.compuserve.gif",
        });
      } else {
        await Share.share({
          message: `Lyric GIF ready: ${currentTrack.title} - ${currentTrack.artist}`,
          url: uri,
        });
      }
    } catch (error) {
      Alert.alert(
        "GIF export failed",
        error instanceof Error ? error.message : "Unable to create GIF.",
      );
    } finally {
      setShareBusy(false);
    }
  }, [
    currentTrack,
    ensureSelectionForShare,
    resolvedArtworkUrl,
    shareBusy,
    showTranslatedText,
  ]);

  const clearSelection = useCallback(() => {
    setSelectedLineKeys(new Set());
  }, []);

  const openShareMenu = useCallback(() => {
    if (usePlayerTourStore.getState().active || shareBusy) return;
    const playback = usePlaybackStore.getState();
    const lines = ensureSelectionForShare();
    const track = playback.currentTrack;
    if (!track?.id || !lines.length) {
      Alert.alert("Nothing to share", "Play a song with lyrics first.");
      return;
    }
    const stillAllowed = () => {
      const latest = usePlaybackStore.getState();
      if (latest.lyrics !== playback.lyrics || latest.currentTrack?.id !== track.id) {
        Alert.alert("Lyrics changed", "Open Share again to choose lines.");
        return false;
      }
      if (isSpicyLyricsResponse({ source: latest.lyricsSource, metadata: latest.lyricsMetadata })) {
        Alert.alert("Sharing unavailable", "Spicy lyrics cannot be exported.");
        return false;
      }
      return true;
    };
    if (!stillAllowed()) return;
    const openCard = () => {
      if (!stillAllowed()) return;
      const selected = new Set(lines);
      const indices = playback.lyrics.flatMap((line, i) => selected.has(line) ? [i] : []);
      router.push({ pathname: "./share-lyrics", params: { track: track.id, lines: indices.join(",") } });
      clearSelection();
    };
    if (playback.playbackMode !== "desktop" && Platform.OS !== "web") {
      openCard();
      return;
    }
    Alert.alert("Share lyrics", "Choose a format for your lyrics.", [
      { text: "Cancel", style: "cancel" },
      ...(Platform.OS === "web" ? [] : [{ text: "Design picture", onPress: openCard }]),
      { text: "Create GIF", onPress: () => { if (stillAllowed()) void exportShareGif(); } },
    ]);
  }, [clearSelection, ensureSelectionForShare, exportShareGif, router, shareBusy]);

  const handleResumeAutoFollow = useCallback(() => {
    setScrubPreviewPositionMs(null);
    setAutoFollowEnabled(true);
    setResumeAutoFollowSignal((value) => value + 1);
    usePlayerTourStore.getState().advance('autoScroll');
  }, [setScrubPreviewPositionMs]);

  const handleToggleAutoHidePlaybackControls = useCallback(() => {
    if (usePlayerTourStore.getState().active) { usePlayerTourStore.getState().toggleAutoHide(); return; }
    const next = !autoHidePlaybackControlsRef.current;
    autoHidePlaybackControlsRef.current = next;
    setAutoHidePlaybackControls(next);
  }, [setAutoHidePlaybackControls]);

  const handleShowFullscreenAlbum = useCallback(() => {
    cancelAlbumWake();
    usePlayerTourStore.getState().advance('artwork');
    albumArtworkMorphingRef.current = true;
    setAlbumArtworkMorphing(true);
    fullscreenAlbumModeRef.current = true;
    setAlbumLyricsParked(fullscreenAlbumProgress.get() >= FULLSCREEN_LYRICS_HIDE_PROGRESS);
    setFullscreenAlbumMode(true);
    showControls();
    setScrubPreviewPositionMs(null);
  }, [cancelAlbumWake, fullscreenAlbumProgress, showControls, setScrubPreviewPositionMs]);

  const handleLandscapeArtworkPress = useCallback(() => {
    usePlayerTourStore.getState().advance('artwork');
    usePlayerTourStore.getState().advance('lyrics');
    setLandscapeArtControlsVisible((visible) => {
      const next = !visible;
      landscapeArtControlsVisibleRef.current = next;
      if (next) {
        scheduleControlsHide();
      } else {
        clearControlsIdleTimer();
      }
      return next;
    });
    handleControlsInteraction();
  }, [clearControlsIdleTimer, handleControlsInteraction, scheduleControlsHide]);

  const revealLyrics = useCallback(() => {
    usePlayerTourStore.getState().advance('lyrics');
    albumArtworkMorphingRef.current = true;
    setAlbumArtworkMorphing(true);
    fullscreenAlbumModeRef.current = false;
    setAlbumLyricsParked(false);
    setFullscreenAlbumMode(false);
    setTopBarMounted(true);
  }, []);
  const showLyricsRenderer = lyricsMounted && !showEmptyState && !tour.onboardingVisible;
  const completeAlbumWake = useCallback((wakeID: number) => {
    if (pendingAlbumWake.current !== wakeID || !playerVisible || isLandscape || !controlsForeground.current) return;
    cancelAlbumWake();
    revealLyrics();
  }, [cancelAlbumWake, isLandscape, playerVisible, revealLyrics]);
  useLayoutEffect(() => {
    if (albumWakeID !== null && !showLyricsRenderer) completeAlbumWake(albumWakeID);
  }, [albumWakeID, completeAlbumWake, showLyricsRenderer]);
  const handleShowLyrics = useCallback(() => {
    if (pendingAlbumWake.current !== null) {
      cancelAlbumWake();
      return;
    }
    if (!wakeDrawSupported || !albumLyricsParked || !showLyricsRenderer) {
      revealLyrics();
      return;
    }
    const wakeID = ++nextAlbumWake.current;
    pendingAlbumWake.current = wakeID;
    setAlbumWakeID(wakeID);
  }, [albumLyricsParked, cancelAlbumWake, revealLyrics, showLyricsRenderer, wakeDrawSupported]);

  const handleAutoFollowChange = useCallback(
    (enabled: boolean) => {
      setAutoFollowEnabled(enabled);
      if (enabled) {
        setScrubPreviewPositionMs(null);
      }
      if (!enabled) {
        handleControlsInteraction();
      }
    },
    [handleControlsInteraction, setScrubPreviewPositionMs],
  );

  const [rustOwnsReveal, setRustOwnsReveal] = useState(false);
  const rustHandlesReveal = !isLandscape && showLyricsRenderer && rustOwnsReveal;
  const shouldRevealRustTap = useCallback((pageY: number) =>
    !isLandscapeRef.current && !fullscreenAlbumModeRef.current && controlsTarget.get() === 0 &&
    pageY >= screenOriginY.current + screenHeight * 0.6,
  [controlsTarget, screenHeight]);

  // Older clients lack the receipt. Keep their renderer warm throughout the hold.
  const lyricsOccluded = scannerCoversPlayer ||
    (wakeDrawSupported && !isLandscape && fullscreenAlbumMode && albumLyricsParked && albumWakeID === null);
  const rustLyricsView = (
    <RustLyricsView
      theme={resolvedTheme.renderer}
      active={playerVisible && !lyricsOccluded && (!tour.active || tour.foreground)}
      deferPlaybackAnchors={lyricsOccluded}
      albumWakeID={playerVisible && !isLandscape ? albumWakeID : null}
      onAlbumWakeReady={completeAlbumWake}
      onWakeDrawSupported={setWakeDrawSupported}
      demoLyrics={tour.active ? DEMO_LYRICS : undefined}
      demoPlayback={previewPlayback}
      demoDurationMs={TOUR_DURATION_MS}
      showTranslatedText={showTranslatedText}
      previewPositionSource={scrubPreview}
      tapToSeekEnabled={tapToSeekEnabled}
      autoFollowEnabled={autoFollowEnabled}
      resumeAutoFollowSignal={resumeAutoFollowSignal}
      onLinePress={handleLyricLinePress}
      onLineLongPress={handleLineLongPress}
      onAutoFollowChange={handleAutoFollowChange}
      onCreditsTimestampPress={handleSeek}
      onUserInteraction={handleControlsInteraction}
      shouldRevealTap={shouldRevealRustTap}
      onRevealOwnershipChange={setRustOwnsReveal}
      demoStyle={lyricsStyle}
      demoInteractive
    />
  );
  const lyricsRenderer = showLyricsRenderer ? rustLyricsView : null;
  const listeningEmptyState = showEmptyState ? (
    playbackMode === 'system-media' ? <View style={{ padding: 24 }}><SystemMediaSetup /></View> :
    <ListeningEmptyState mobile={playbackMode === 'mobile'} connected={connectionStatus === 'connected'} spotifySession={spotifySessionStatus} onConnect={() => router.push({ pathname: '/explore', params: { action: 'scan' } })} onSignIn={() => router.push({ pathname: '/explore', params: { action: 'login' } })} />
  ) : null;

  const lyricTop = insets.top + TOP_BAR_CONTENT_HEIGHT + LYRICS_WRAP_MARGIN_TOP;
  // The native renderer viewport stays full size. A masked band travels with
  // the dock so the last visible line fades out instead of slab-clipping.
  const lyricsEdgeMaskSolidStyle = useAnimatedStyle(() => {
    const edge = screenHeight - lyricTop -
      Math.max(0, screenHeight - dockTop.value) * controlsOpacity.value;
    const fade = Math.min(
      Math.max(0, edge),
      LYRICS_EDGE_FADE_HEIGHT * Math.max(0, Math.min(1, controlsOpacity.value)),
    );
    return { height: Math.max(0, edge - fade) };
  });
  const lyricsEdgeMaskFadeStyle = useAnimatedStyle(() => {
    const edge = screenHeight - lyricTop -
      Math.max(0, screenHeight - dockTop.value) * controlsOpacity.value;
    const fade = Math.min(
      Math.max(0, edge),
      LYRICS_EDGE_FADE_HEIGHT * Math.max(0, Math.min(1, controlsOpacity.value)),
    );
    return {
      transform: [{ translateY: Math.max(0, edge - fade) }],
      height: fade,
    };
  });
  const fillTouchStyle = useAnimatedStyle(() => ({
    top: screenHeight - Math.max(0, screenHeight - dockTop.value) * controlsOpacity.value,
  }));

  const controlsCoverage = useDerivedValue(() => ({
    originY: dockTop.value,
    top: Math.max(0, screenHeight - dockTop.value) * (1 - controlsOpacity.value),
    bottom: Math.max(0, screenHeight - dockTop.value),
  }));
  const controlsCoverageClipStyle = useAnimatedStyle(() => {
    const offset = controlsCoverage.value.top;
    return {
      top: offset,
      marginBottom: -36,
    };
  });
  const controlsCoverageContentStyle = useAnimatedStyle(() => ({
    flexShrink: 0,
    // Translate pixels only. Negative layout margins would let Yoga's minimum
    // padding height change the dock's occupied height once offset exceeds it.
    transform: [{ translateY: -controlsCoverage.value.top }],
  }));

  const fullscreenMenuButtonAnimatedStyle = useAnimatedStyle(() => ({
    transform: [{ scale: fullscreenMenuButtonScale.value }],
    opacity: interpolate(
      fullscreenMenuButtonScale.value,
      [1, ICON_BUTTON_PRESS_SCALE],
      [1, 0.86],
    ),
  }));

  const animatedAlbumArtworkStyle = useAnimatedStyle(() => {
    const progress = fullscreenAlbumProgress.value;
    const startTop = insets.top + TOP_BAR_ARTWORK_TOP;
    const startSize = TOP_BAR_ARTWORK_SIZE;
    const endSize = fullscreenArtworkSize;
    const endLeft = fullscreenArtworkLeft;
    const endTop = fullscreenArtworkImageTop;
    const morphScale = interpolate(progress, [0, 1], [startSize / endSize, 1]);
    const startCenterX = TOP_BAR_ARTWORK_LEFT + startSize / 2;
    const startCenterY = startTop + startSize / 2;
    const endCenterX = endLeft + endSize / 2;
    const endCenterY = endTop + endSize / 2;
    const translateX = interpolate(
      progress,
      [0, 1],
      [startCenterX - endCenterX, 0],
    );
    const translateY = interpolate(
      progress,
      [0, 1],
      [startCenterY - endCenterY, 0],
    );
    const borderRadius = interpolate(
      progress,
      [0, 1],
      [
        (TOP_BAR_ARTWORK_RADIUS * endSize) / startSize,
        FULLSCREEN_ARTWORK_RADIUS,
      ],
    );
    const shadowOpacity = interpolate(progress, [0, 0.88, 1], [0, 0, 0.28]);
    const backgroundColor = interpolateColor(
      progress,
      [0, 1],
      ["rgba(255,255,255,0.12)", "rgba(255,255,255,0)"],
    );

    let pressScale = 1;
    let opacity = 1;
    if (progress <= 0.02) {
      const pressed = topBarTrackPress.value;
      pressScale = interpolate(pressed, [0, 1], [1, 0.99]);
      opacity = interpolate(pressed, [0, 1], [1, 0.82]);
    }

    return {
      left: endLeft,
      top: endTop,
      width: endSize,
      height: endSize,
      borderRadius,
      backgroundColor,
      opacity,
      shadowOpacity,
      transform: [
        { translateX },
        { translateY },
        { scale: morphScale * pressScale },
      ],
    };
  }, [
    fullscreenAlbumProgress,
    fullscreenArtworkImageTop,
    fullscreenArtworkLeft,
    fullscreenArtworkSize,
    fullscreenArtworkTop,
    insets.top,
    topBarTrackPress,
  ]);

  // The fixed child retains the full renderer viewport while its parent clips.
  const lyricsViewportStyle = useMemo(
    () => ({
      position: "absolute" as const,
      left: 0,
      right: 0,
      top: insets.top + TOP_BAR_CONTENT_HEIGHT + LYRICS_WRAP_MARGIN_TOP,
      height: Math.max(0, screenHeight - insets.top - TOP_BAR_CONTENT_HEIGHT - LYRICS_WRAP_MARGIN_TOP),
      overflow: "hidden" as const,
    }),
    [insets.top, screenHeight],
  );

  const lyricsChromeOpacityStyle = useAnimatedStyle(() => {
    const modeOpacity = interpolate(
      fullscreenAlbumProgress.value,
      [0, FULLSCREEN_LYRICS_HIDE_PROGRESS],
      [1, 0],
      Extrapolation.CLAMP,
    );
    return {
      opacity: modeOpacity * lyricsRestoreOpacity.value,
    };
  });

  // A retained portrait Metal view can cover the new landscape surface.
  const renderPortraitLyrics = useCallback((content: ReactNode, hasTimedNativeSurface = false) => (
    <Reanimated.View
      entering={PORTRAIT_LYRICS_ENTRANCE}
      exiting={hasTimedNativeSurface ? undefined : PORTRAIT_LYRICS_EXIT}
      style={[
        styles.lyricsContentWrap,
        showEmptyState && { paddingBottom: Math.max(controlsDockHeight + 12, 210) },
      ]}
    >
      <Reanimated.View style={[styles.lyricsContentInner, lyricsChromeOpacityStyle]}>
        {content}
      </Reanimated.View>
    </Reanimated.View>
  ), [controlsDockHeight, lyricsChromeOpacityStyle, showEmptyState]);
  // Keep the renderer and its animated wrapper at the same React position
  // when the portrait slot switches between lyrics and player fallback.
  const portraitLyrics = Platform.OS === "ios"
    ? cloneElement(rustLyricsView, {
      renderContainer: renderPortraitLyrics,
      fallbackContent: showLyricsRenderer ? undefined : listeningEmptyState,
    })
    : renderPortraitLyrics(listeningEmptyState ?? lyricsRenderer);

  const fullscreenChromeOpacityStyle = useAnimatedStyle(() => ({
    opacity: interpolate(
      fullscreenAlbumProgress.value,
      [0, 0.68, 1],
      [0, 0, 1],
      Extrapolation.CLAMP,
    ),
  }));

  const handleControlsDockLayout = useCallback((height: number) => {
    // The portrait utility slot has constant height through the album morph.
    // Keep the intrinsic measurement current, including first layout in album
    // mode and font/safe-area changes that may not emit another layout later.
    setControlsDockHeight(height);
  }, []);

  const handleTranslate = useCallback(() => {
    if (usePlayerTourStore.getState().active) { usePlayerTourStore.getState().translate(); return; }
    void requestImmediateTranslationForCurrentSource();
  }, []);
  const handleOpenMenu = useCallback(() => {
    if (usePlayerTourStore.getState().active) {
      Alert.alert('Player menu', 'When you’re listening, this menu lets you change lyrics style, refresh lyrics, and open more player options.');
      return;
    }
    setMenuOpen(true);
  }, []);

  return (
    <View
      ref={screenRef}
      style={styles.screen}
      onLayout={event => {
        setScreenHeight(event.nativeEvent.layout.height);
        screenRef.current?.measureInWindow((_x, y) => { screenOriginY.current = y; });
      }}
      onTouchStart={() => { controlsTouchActive.current = true; clearControlsIdleTimer(); }}
      onTouchEnd={event => {
        controlsTouchActive.current = event.nativeEvent.touches.length > 0;
        if (!controlsTouchActive.current) scheduleControlsHide();
      }}
      onTouchCancel={event => {
        controlsTouchActive.current = event.nativeEvent.touches.length > 0;
        if (!controlsTouchActive.current) scheduleControlsHide();
      }}
    >
      <BlurTargetView ref={playerBlur.ref} style={styles.blurTarget}>
      {playerVisible && isPlaying && lyrics.length > 0 ? (
        <LyricsPlaybackWakeLock />
      ) : null}
      {theme.dynamic ? (
        <ArtworkBackground uri={resolvedArtworkUrl} playing={isPlaying && !showEmptyState} active={playerVisible} />
      ) : (
        <StaticArtworkBackground
          uri={resolvedArtworkUrl}
          active={playerVisible}
          fallback={resolvedTheme.tint}
          staticStyle={theme.staticStyle}
          staticBlur={theme.staticBlur}
          staticDim={theme.staticDim}
        />
      )}
      {theme.dynamic && theme.overlay !== 'native' && <View pointerEvents="none"
        style={[StyleSheet.absoluteFill, { backgroundColor: theme.overlay + '99' }]} />}

      {isLandscape ? (
        <View style={styles.landscapeRoot}>
          <View style={styles.landscapeLeftPane}>
            <SafeAreaView
              edges={_stableEdges1}
              style={_stableStyle2}
            >
              <HorizontalPlayerPanel accent={accent}
                title={currentTrack?.title || "KineSync"}
                artist={
                  currentTrack?.artist || ""
                }
                artworkUrl={resolvedArtworkUrl}
                animatedArtworkUrl={resolvedAnimatedSquareUrl}
                artworkActive={playerVisible}
                artworkSize={landscapeArtworkSize}
                lyricsTimingMode={lyricsTimingMode}
                lyricsSource={lyricsSource}
                onMenuPress={handleOpenMenu}
                onArtworkPress={handleLandscapeArtworkPress}
                controlsOverlayVisible={landscapeArtControlsVisible}
                controlsOverlay={
                  <PlaybackControlsDock accent={accent}
                    controlsDisabled={!tour.active && nativeUnavailable}
                    previousDisabled={!tour.active && previousDisabled}
                    nextDisabled={!tour.active && nextDisabled}
                    playPauseDisabled={!tour.active && playPauseDisabled}
                    seekDisabled={!tour.active && seekDisabled}
                    previewPlaybackSource={timelinePreviewSource}
                    pendingCommands={pendingCommands}
                    tourStep={tour.active ? tour.step : undefined}
                    previewTranslated={tour.active ? tour.translated : undefined}
                    layout="overlay"
                    timelineClockEnabled={playerVisible}
                    isPlaying={controlsPlaying}
                    durationMs={currentTrack?.durationMs ?? 0}
                    onScrubPreview={handleScrubPreview}
                    onPlayPause={handlePlaybackPlayPause}
                    onPlayPauseResync={handlePlaybackResync}
                    onPrevious={handlePlaybackPrevious}
                    onNext={handlePlaybackNext}
                    onSeek={handleScrubSeek}
                    onUserInteraction={handleControlsInteraction}
                    fullscreenAlbumProgress={fullscreenAlbumProgress}
                  />
                }
                utilityRow={
                  <PlaybackControlsDock accent={accent}
                    controlsDisabled={!tour.active && nativeUnavailable}
                    previousDisabled={!tour.active && previousDisabled}
                    nextDisabled={!tour.active && nextDisabled}
                    playPauseDisabled={!tour.active && playPauseDisabled}
                    seekDisabled={!tour.active && seekDisabled}
                    previewPlaybackSource={timelinePreviewSource}
                    pendingCommands={pendingCommands}
                    tourStep={tour.active ? tour.step : undefined}
                    previewTranslated={tour.active ? tour.translated : undefined}
                    layout="landscape-utilities"
                    onOpenShareMenu={openShareMenu}
                    isPlaying={controlsPlaying}
                    durationMs={currentTrack?.durationMs ?? 0}
                    onScrubPreview={handleScrubPreview}
                    showResumeAutoFollow={
                      !autoFollowEnabled && !scrubActive
                    }
                    onResumeAutoFollow={handleResumeAutoFollow}
                    onPlayPause={handlePlaybackPlayPause}
                    onPlayPauseResync={handlePlaybackResync}
                    onPrevious={handlePlaybackPrevious}
                    onNext={handlePlaybackNext}
                    onSeek={handleScrubSeek}
                    onRequestTranslate={handleTranslate}
                    translationLoading={translationLoading}
                    onUserInteraction={handleControlsInteraction}
                    fullscreenAlbumProgress={fullscreenAlbumProgress}
                  />
                }
              />
            </SafeAreaView>
          </View>

          {lyricsMounted ? (
            <SafeAreaView
              edges={_stableEdges3}
              style={_stableStyle4}
            >
              {listeningEmptyState ?? lyricsRenderer}
            </SafeAreaView>
          ) : null}
        </View>
      ) : null}

      {!isLandscape ? (
      <>
      <Reanimated.View
        collapsable={false}
        pointerEvents="none"
        style={[styles.animatedAlbumArtworkShell, animatedAlbumArtworkStyle]}
      >
        {hasResolvedArtwork ? (
          <AnimatedBridgedArtwork
            staticUri={resolvedArtworkUrl}
            animatedUri={resolvedAnimatedSquareUrl}
            // Lyrics mode shrinks this to a 56 pt thumbnail. The still cover is enough there.
            active={playerVisible && fullscreenAlbumMode && !albumArtworkMorphing}
            style={styles.animatedAlbumArtwork}
          />
        ) : null}
      </Reanimated.View>

      {fullscreenAlbumMode && !albumArtworkMorphing ? (
        <Reanimated.View>
          <Reanimated.View
            entering={FadeIn.duration(PLAYER_MODE_TRANSITION_MS).easing(
              PLAYER_MODE_EASE,
            )}
            exiting={FadeOut.duration(220).easing(PLAYER_MODE_EASE)}
          >
            <SafeAreaView
              edges={_stableEdges5}
              style={styles.fullscreenTopSafeArea}
            />
          </Reanimated.View>
        </Reanimated.View>
      ) : topBarMounted ? (
        <Reanimated.View>
          <Reanimated.View
            exiting={FadeOutUp.duration(260).easing(PLAYER_MODE_EASE)}
          >
            <SafeAreaView
              // On Android the native top inset can stay at its landscape value
              // after remount. Use the same live inset as the artwork and lyrics.
              edges={Platform.OS === 'android' ? androidHeaderEdges : _stableEdges6}
              style={Platform.OS === 'android'
                ? [styles.topSafeArea, { paddingTop: insets.top }]
                : styles.topSafeArea}
            >
              <Reanimated.View style={lyricsChromeOpacityStyle}>
                  <TopBar accent={accent}
                  tourHighlight={tour.active && tour.step === 'artwork'}
                  fitTitle={tour.active}
                  title={currentTrack?.title || "KineSync"}
                  artist={
                    currentTrack?.artist || ""
                  }
                  artworkUrl={resolvedArtworkUrl}
                  onTrackPress={currentTrack ? handleShowFullscreenAlbum : undefined}
                  onTrackPressIn={() => {
                    topBarTrackPress.value = 1;
                  }}
                  onTrackPressOut={() => {
                    topBarTrackPress.value = 0;
                  }}
                  hideArtwork={Boolean(currentTrack)}
                  lyricsTimingMode={lyricsTimingMode}
                  lyricsSource={lyricsSource}
                  onMenuPress={handleOpenMenu}
                />
              </Reanimated.View>
            </SafeAreaView>
          </Reanimated.View>
        </Reanimated.View>
      ) : null}

      {(fullscreenAlbumMode || albumArtworkMorphing) && (
        <Reanimated.View
          pointerEvents={
            fullscreenAlbumMode && !albumArtworkMorphing ? "box-none" : "none"
          }
          style={[
            styles.fullscreenAlbumWrap,
            {
              paddingTop: fullscreenArtworkTop,
              paddingBottom: fullscreenControlsReserve,
            },
            fullscreenChromeOpacityStyle,
          ]}
        >
          <Reanimated.View style={styles.fullscreenAlbumContent}>
            {trackAlbumTitle ? (
              <View
                style={[
                  styles.fullscreenAlbumLabelWrap,
                  {
                    width: fullscreenArtworkSize,
                    marginTop: FULLSCREEN_ALBUM_LABEL_OFFSET,
                    marginBottom: FULLSCREEN_ALBUM_LABEL_GAP,
                  },
                ]}
              >
                <MarqueeText style={styles.fullscreenAlbumLabel}>
                  {trackAlbumTitle}
                </MarqueeText>
              </View>
            ) : null}
            <View
              style={[
                styles.fullscreenAlbumArtSpacer,
                {
                  width: fullscreenArtworkSize,
                  height: fullscreenArtworkSize,
                },
              ]}
            />
            <Reanimated.View style={styles.fullscreenAlbumMetaOuter}>
              <Reanimated.View style={styles.fullscreenAlbumMetaRow}>
                <View style={styles.fullscreenAlbumTitleWrap}>
                  <MarqueeText style={accent ? [styles.fullscreenAlbumTitle, {color:accent}] : styles.fullscreenAlbumTitle}>
                    {currentTrack?.title || "Waiting for Spotify"}
                  </MarqueeText>
                  <MarqueeText style={accent ? [styles.fullscreenAlbumArtist, {color:accent}] : styles.fullscreenAlbumArtist}>
                    {currentTrack?.artist || "Desktop bridge not detected yet"}
                  </MarqueeText>
                </View>

                <View style={styles.fullscreenAlbumActionRow}>

                  <Reanimated.View style={fullscreenMenuButtonAnimatedStyle}>
                    <BlurView
                      intensity={34}
                      tint="light"
                      style={styles.fullscreenAlbumIconCapsule}
                    >
                      <NativeTouchable
                        accessibilityRole="button"
                        accessibilityLabel="Open player menu"
                        style={({ pressed }) => [
                          styles.fullscreenAlbumIconButton,
                          pressed && styles.fullscreenAlbumIconButtonPressed,
                        ]}
                        onPressIn={() => {
                          animateIconButtonPressIn(fullscreenMenuButtonScale);
                        }}
                        onPressOut={() => {
                          animateIconButtonPressOut(fullscreenMenuButtonScale);
                        }}
                        onPress={handleOpenMenu}
                      >
                        <Ionicons
                          name="ellipsis-horizontal"
                          size={18}
                          color={accent ?? "#F9FAFC"}
                        />
                      </NativeTouchable>
                    </BlurView>
                  </Reanimated.View>
                </View>
              </Reanimated.View>
            </Reanimated.View>
          </Reanimated.View>
        </Reanimated.View>
      )}

      {lyricsMounted && (
        <Reanimated.View
          pointerEvents={
            fullscreenAlbumMode || albumArtworkMorphing ? "none" : "auto"
          }
          collapsable={false}
          style={[styles.lyricsWrap, lyricsViewportStyle]}
        >
          <LyricsEdgeFade
            mask={
              <View
                pointerEvents="none"
                accessible={false}
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                style={StyleSheet.absoluteFill}
                collapsable={false}
              >
                <Reanimated.View
                  style={[styles.lyricsEdgeMaskSolid, lyricsEdgeMaskSolidStyle]}
                />
                <Reanimated.View
                  style={[styles.lyricsEdgeMaskFade, lyricsEdgeMaskFadeStyle]}
                >
                  <LinearGradient
                    pointerEvents="none"
                    colors={_stableMaskColors9}
                    style={StyleSheet.absoluteFill}
                  />
                </Reanimated.View>
              </View>
            }
          >
          <View style={{ position: 'absolute', left: 0, right: 0, top: 0, height: Math.max(0, screenHeight - lyricTop) }}>
            {portraitLyrics}
          </View>
          </LyricsEdgeFade>
        </Reanimated.View>
      )}

      {!fullscreenAlbumMode && (
        <Reanimated.View style={[styles.fillTouchBlocker, fillTouchStyle]}>
          <Pressable style={StyleSheet.absoluteFill} onPress={handleControlsInteraction}
            accessible={false} importantForAccessibility="no" />
        </Reanimated.View>
      )}
      {!fullscreenAlbumMode && !controlsVisible && !rustHandlesReveal && (
        <Reanimated.View pointerEvents="box-none" style={[
          styles.controlsRevealZone,
        ]}>
          <Pressable style={StyleSheet.absoluteFill}
            onPress={handleControlsInteraction} hitSlop={0}
            onResponderTerminationRequest={() => false}
            accessible={false} importantForAccessibility="no" />
        </Reanimated.View>
      )}

      <SafeAreaView
        edges={_stableEdges8}
        style={styles.bottomArea}
        onLayout={event => {
          dockLayout.current.y = event.nativeEvent.layout.y;
          dockTop.value = dockLayout.current.y + dockLayout.current.childY;
        }}
        pointerEvents={
          controlsInteractive || fullscreenAlbumMode ? "box-none" : "none"
        }
      >
        <Reanimated.View
          pointerEvents={
            controlsInteractive || fullscreenAlbumMode ? "box-none" : "none"
          }
          accessibilityElementsHidden={!controlsInteractive && !fullscreenAlbumMode}
          importantForAccessibility={!controlsInteractive && !fullscreenAlbumMode ? 'no-hide-descendants' : 'auto'}
          style={styles.controlsWrap}
          onLayout={(event) => {
            dockLayout.current.childY = event.nativeEvent.layout.y;
            dockTop.value = dockLayout.current.y + dockLayout.current.childY;
          }}
        >
          <Reanimated.View pointerEvents="box-none"
            style={[styles.controlsCoverageClip, controlsCoverageClipStyle]}>
            <Reanimated.View pointerEvents="box-none" style={controlsCoverageContentStyle}
              onLayout={event => handleControlsDockLayout(event.nativeEvent.layout.height)}>
          <PlaybackControlsDock accent={accent}
            controlsDisabled={!tour.active && nativeUnavailable}
            previousDisabled={!tour.active && previousDisabled}
            nextDisabled={!tour.active && nextDisabled}
            playPauseDisabled={!tour.active && playPauseDisabled}
            seekDisabled={seekDisabled}
            previewPlaybackSource={timelinePreviewSource}
            pendingCommands={pendingCommands}
            tourStep={tour.active ? tour.step : undefined}
            previewTranslated={tour.active ? tour.translated : undefined}
            isPlaying={controlsPlaying}
            durationMs={currentTrack?.durationMs ?? 0}
            controlsProgress={controlsStageProgress}
            controlsCoverage={controlsCoverage}
            timelineClockEnabled={playerVisible && (!dockClockParked || scrubActive)}
            shareSelectionCount={selectedLineKeys.size}
            shareSelectionMode={selectedLineKeys.size > 0}
            shareBusy={shareBusy}
            onScrubPreview={handleScrubPreview}
            showResumeAutoFollow={
              !autoFollowEnabled && !scrubActive
            }
            onResumeAutoFollow={handleResumeAutoFollow}
            onOpenShareMenu={openShareMenu}
            onPlayPause={handlePlaybackPlayPause}
            onPlayPauseResync={handlePlaybackResync}
            onPrevious={handlePlaybackPrevious}
            onNext={handlePlaybackNext}
            onSeek={handleScrubSeek}
            onRequestTranslate={handleTranslate}
            translationLoading={translationLoading}
            autoHidePlaybackControls={autoHidePlaybackControls}
            onToggleAutoHidePlaybackControls={
              handleToggleAutoHidePlaybackControls
            }
            playbackMode={playbackMode}
            onUserInteraction={handleControlsInteraction}
            fullscreenActions={
              <>
                <NativeTouchable accessibilityRole="button" accessibilityLabel="Share lyrics" disabled={tour.active || shareBusy} hitSlop={8} style={({ pressed }) => [styles.fullscreenBottomButton, pressed && styles.fullscreenBottomButtonPressed]} onPress={openShareMenu}>
                  <Ionicons name="share-outline" size={20} color="#FFFFFF" />
                </NativeTouchable>
                <NativeTouchable accessibilityRole="button" accessibilityLabel="Open local vault" disabled={tour.active} hitSlop={8} style={({ pressed }) => [styles.fullscreenBottomButton, pressed && styles.fullscreenBottomButtonPressed]} onPress={() => router.push("/(tabs)/vault")}>
                  <Ionicons name="library-outline" size={20} color={accent ?? "#FFFFFF"} />
                </NativeTouchable>
                <NativeTouchable accessibilityRole="button" accessibilityLabel={albumWakeID === null ? "Show lyrics" : "Cancel lyrics reveal"} accessibilityState={{ busy: albumWakeID !== null }} hitSlop={8} style={({ pressed }) => [styles.fullscreenBottomButton, tour.active && tour.step === 'lyrics' && styles.tourHighlight, pressed && styles.fullscreenBottomButtonPressed]} onPress={handleShowLyrics}>
                  <LyricsTypeIcon mode={lyricsTimingMode === "unknown" ? "interpolated" : lyricsTimingMode} size={17} color={accent ?? "#FFFFFF"} />
                </NativeTouchable>
                <NativeTouchable accessibilityRole="button" accessibilityLabel="Open settings" disabled={tour.active} hitSlop={8} style={({ pressed }) => [styles.fullscreenBottomButton, pressed && styles.fullscreenBottomButtonPressed]} onPress={() => router.push("/(tabs)/explore")}>
                  <Ionicons name="settings-outline" size={20} color={accent ?? "#FFFFFF"} />
                </NativeTouchable>
              </>
            }
            fullscreenAlbumMode={fullscreenAlbumMode}
            controlsModeTransitioning={
              albumArtworkMorphing
            }
            fullscreenAlbumProgress={fullscreenAlbumProgress}
          />
            </Reanimated.View>
          </Reanimated.View>
        </Reanimated.View>
      </SafeAreaView>
      </>
      ) : null}

      {!tour.active && lyrics.length > 0 && !showEmptyState && isSpicyLyricsResponse({ source: lyricsSource, metadata: lyricsMetadata }) ? (
        <Reanimated.View pointerEvents={(!isLandscape && !controlsVisible && !fullscreenAlbumMode) || (fullscreenAlbumMode && !albumArtworkMorphing) ? 'none' : 'box-none'}
          style={[styles.lyricsAttributionLayer, !isLandscape && lyricsChromeOpacityStyle]}>
          <LyricsAttribution metadata={lyricsMetadata} isSpicyResponse trackId={currentTrack?.id}
            followControlsProgress={!isLandscape} controlsProgress={controlsOpacity} controlsTarget={controlsTarget} controlsVisible={isLandscape || controlsVisible}
            controlsHeight={isLandscape ? 0 : controlsDockHeight}
            bottomInset={insets.bottom} onInteraction={handleControlsInteraction} />
        </Reanimated.View>
      ) : null}

      {(Platform.OS === 'ios' || Platform.OS === 'android') && <SpotifyConnectionStrip />}
      {!tour.active && !tour.pending && playbackMode === 'system-media' && <SystemMediaTracker />}
      {!tour.active && !tour.pending && playbackMode !== 'system-media' && (Platform.OS === 'ios' || Platform.OS === 'android'
        ? <SpotifyNativeDetector ref={spotifyBrowserRef} />
        : <SpotifyBrowserFallback ref={spotifyBrowserRef} />)}
      </BlurTargetView>

      <SettingsMenu
        blurTarget={playerBlur.target}
        editor={customizing && ThemeEditor ? (
          <ThemeEditor initial={theme} mode={editorMode} close={closeMenu}
            apply={async next => {
              await save(next);
              setLyricsStyle(next.style);
              closeMenu();
            }} />
        ) : null}
        onCustomize={() => openThemeEditor('manager')}
        open={menuOpen}
        onScannerCoverageChange={handleScannerCoverageChange}
        landscapeAnchorWidth={isLandscape ? landscapeLeftPaneWidth : undefined}
        onClose={closeMenu}
        onReconnectBridge={() => {
          closeMenu();
          bridgeClient.reconnectNow();
        }}
        onRefetchLyrics={() => {
          closeMenu();
          void refreshLyricsForCurrentTrack("auto", { force: true });
        }}
        onRefetchLyricsFromSource={(source) => {
          closeMenu();
          void refreshLyricsForCurrentTrack(source, { force: true });
        }}
        onOpenBridgeSettings={() => {
          closeMenu();
          router.push("/(tabs)/explore");
        }}
        onOpenButtonTutorial={() => {
          closeMenu();
          usePlayerTourStore.getState().start();
        }}
        lyricsStyle={lyricsStyle}
        onChangeLyricsStyle={setLyricsStyle}
        connectionStatus={connectionStatus}
        playbackMode={playbackMode}
        errorMessage={errorMessage}
      />
      {tour.active && isScreenFocused && <PlayerTourOverlay controlsHeight={controlsDockHeight} transitioning={albumArtworkMorphing} landscape={isLandscape} fullscreen={fullscreenAlbumMode} />}
    </View>
  );
}

const styles = StyleSheet.create({
  tourHighlight: { borderWidth: 2, borderColor: '#A8F0CF', borderRadius: 22, backgroundColor: 'rgba(168,240,207,0.12)' },
  screen: {
    flex: 1,
    backgroundColor: "#0A0B11",
  },
  blurTarget: {
    flex: 1,
  },
  landscapeRoot: {
    flex: 1,
    flexDirection: "row",
    zIndex: 4,
  },
  landscapeLeftPane: {
    flexShrink: 0,
    flexGrow: 0,
    alignSelf: "stretch",
  },
  landscapeLeftSafe: {
    flex: 1,
    justifyContent: "center",
  },
  landscapeRightPane: {
    flex: 1,
    minWidth: 0,
    overflow: "visible",
  },
  topSafeArea: {
    zIndex: 5,
    backgroundColor: "transparent",
  },
  fullscreenBottomButton: {
    width: 42,
    height: 42,
    alignItems: "center",
    justifyContent: "center",
  },
  fullscreenBottomButtonPressed: {
    opacity: 0.72,
    transform: [{ scale: 0.94 }],
  },
  fullscreenTopSafeArea: {
    zIndex: 5,
    backgroundColor: "transparent",
  },
  lyricsWrap: {
    zIndex: 4,
  },
  fullscreenAlbumContent: {
    flex: 1,
    width: "100%",
    alignSelf: "stretch",
    alignItems: "center",
  },
  fullscreenAlbumMetaOuter: {
    width: "100%",
    alignItems: "center",
  },
  lyricsContentWrap: {
    flex: 1,
  },
  lyricsContentInner: {
    flex: 1,
  },
  fullscreenAlbumWrap: {
    ...StyleSheet.absoluteFill,
    zIndex: 4,
    alignItems: "center",
    justifyContent: "flex-start",
    paddingHorizontal: 14,
  },
  animatedAlbumArtworkShell: {
    position: "absolute",
    zIndex: 6,
    borderRadius: 22,
    overflow: "hidden",
    shadowColor: "#000000",
    shadowRadius: 24,
    shadowOffset: { width: 0, height: 18 },
  },
  animatedAlbumArtwork: {
    width: "100%",
    height: "100%",
  },
  fullscreenAlbumArtSpacer: {
    backgroundColor: "transparent",
  },
  fullscreenAlbumLabelWrap: {
    alignItems: "center",
  },
  fullscreenAlbumLabel: {
    color: "#FFFFFF",
    fontSize: 17,
    fontWeight: "800",
    textAlign: "center",
  },
  fullscreenAlbumMetaRow: {
    width: "94%",
    maxWidth: 520,
    marginTop: FULLSCREEN_META_OFFSET,
    flexDirection: "row",
    alignItems: "center",
    gap: 16,
  },
  fullscreenAlbumTitleWrap: {
    flex: 1,
    minWidth: 0,
  },
  fullscreenAlbumTitle: {
    color: "#FFFFFF",
    fontSize: 21,
    fontWeight: "700",
  },
  fullscreenAlbumArtist: {
    marginTop: 4,
    color: "rgba(255,255,255,0.68)",
    fontSize: 17,
    fontWeight: "500",
  },
  fullscreenAlbumActionRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 8,
  },
  fullscreenAlbumIconCapsule: {
    borderRadius: FULLSCREEN_ACTION_BUTTON_SIZE / 2,
    overflow: "hidden",
    backgroundColor: "rgba(255,255,255,0.1)",
  },
  fullscreenAlbumIconButton: {
    width: FULLSCREEN_ACTION_BUTTON_SIZE,
    height: FULLSCREEN_ACTION_BUTTON_SIZE,
    alignItems: "center",
    justifyContent: "center",
  },
  fullscreenAlbumIconButtonPressed: {
    backgroundColor: "rgba(255,255,255,0.18)",
    opacity: 0.94,
  },
  fillTouchBlocker: {
    position: "absolute", left: 0, right: 0, bottom: 0, zIndex: 5,
  },
  controlsRevealZone: {
    top: "60%",
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    zIndex: 20,
  },
  lyricsAttributionLayer: {
    ...StyleSheet.absoluteFill,
    zIndex: 21,
  },
  bottomArea: {
    overflow: "visible",
    position: "absolute",
    left: 0,
    right: 0,
    bottom: -25,
    paddingHorizontal: 18,
    paddingBottom: 10,
    zIndex: 6,
  },
  controlsCoverageClip: {
    // Natural height stays content + reserve at every offset. Move the clip
    // below the viewport instead of shrinking its layout around the content.
    overflow: "hidden",
    paddingBottom: 36,
  },
  controlsWrap: {
    overflow: "visible",
    width: "100%",
    position: "relative",
    backgroundColor: "transparent",
  },
  lyricsEdgeMaskSolid: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
    backgroundColor: "#000000",
  },
  lyricsEdgeMaskFade: {
    position: "absolute",
    left: 0,
    right: 0,
    top: 0,
  },
});

// Static native props retain their identity across renders.
const _stableEdges1 = ["top", "left", "bottom"] as const;
const _stableStyle2 = [
                styles.landscapeLeftSafe,
                { paddingHorizontal: LANDSCAPE_LEFT_PANE_PADDING },
              ];
const _stableEdges3 = ["top", "right", "bottom"] as const;
const _stableStyle4 = [
                styles.landscapeRightPane,
                { paddingLeft: LANDSCAPE_LYRICS_PADDING },
              ];
const _stableEdges5 = ["top", "left", "right"] as const;
const androidHeaderEdges = ["left", "right"] as const;
const _stableEdges6 = ["top", "left", "right"] as const;
const _stableEdges8 = ["bottom", "left", "right"] as const;
const _stableMaskColors9 = ["rgba(0,0,0,1)", "rgba(0,0,0,0)"] as const;
