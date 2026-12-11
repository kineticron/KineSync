import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { AccessibilityInfo, Alert, AppState, DevSettings, Linking, PanResponder, Platform, Share, StyleSheet, Text, View, useWindowDimensions, type ViewProps } from 'react-native';
import { requireNativeViewManager, requireOptionalNativeModule } from 'expo-modules-core';
import { usePlaybackStore, type LyricsStyle } from '@/store/playback-store';
import { anchorChanged, createRustRenderIdentity, encodeRustTrack, nextVisualAnchor, rustTrackContentKey, type VisualAnchor } from '@/lib/rust-lyrics-protocol';
import { acceptsTraceSummary, applyTraceReset, type LegacyMetrics, type TraceEvent, type TraceExport, type TraceGate, type TraceReset, type TraceUpdate } from '@/lib/rust-frame-trace';
import { createRustLyricsGesture } from '@/lib/rust-lyrics-gesture';
import { createRustLyricsFollow, type FollowCommand } from '@/lib/rust-lyrics-follow';
import type { TuningConnection, TuningOwner, TuningReceipt } from '@/lib/rust-lyrics-dev-tuning-client';
import type { ScrubPreviewSource } from '@/lib/scrub-preview';
import type { LyricLine } from '@/types/bridge';
import { diagnosticDimension, type PlayerPhase, type PreviewPhase, type TraceScope } from '@/lib/device-diagnostics';

import type { PreviewPlaybackAnchor } from '@/components/lyrics/use-playback-timeline-clock';

import { prepareRustTrackBody } from '@/lib/rust-lyrics-preparation';
import { arrivalEvent, arrivalHandle } from '@/lib/lyrics-arrival-trace';
import { LANDSCAPE_FONT_SCALE } from '@/constants/player-layout';
import { selectTimedLyricLines, shouldHideTimedRenderer } from '@/lib/lyrics-timing';
import { getStaticLineText, StaticLyricsView } from './static-lyrics-view';
import { RustFpsOverlay } from './rust-fps-overlay';

const previewDiagnosticsEnabled = typeof process !== 'undefined' &&
  process.env.EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS === '1';

type NativeApi = {
  abiVersion(): number;
  monotonicMs(): number;
  frameTraceAvailable?(): boolean;
  devTuningAvailable?(): boolean;
  contentTransitionAvailable?(): boolean;
  startRotationTrace?(): void;
  hasRotationTrace?(): boolean;
  exportRotationTrace?(): Promise<string>;
};
type NativeStatus = { state: string; message?: string; generation: number; ownershipEpoch?: number; sequence?: number; renderEpoch?: number; wakeID?: number };
type NativeRef = {
  setAnchor(value: string): Promise<boolean | void>;
  setFollowing(value: boolean, epoch: number, generation: number, gesture: boolean): Promise<void>;
  reserveTouchEpoch(value: boolean, epoch: number, generation: number): Promise<void>;
  scrollBy(dy: number, epoch: number, generation: number): Promise<void>;
  fling(velocity: number, epoch: number, generation: number): Promise<void>;
  hitTest(x: number, y: number): Promise<number | { unavailable: true }>;
  exportFrameTrace?(session: string): Promise<string>;
  getDevTuningOwner?(): Promise<TuningOwner>;
  applyDevTuning?(sequence: number, envelope: string, session: number): Promise<TuningReceipt>;
};
type Props = ViewProps & { trackJson: string; active: boolean; ref?: React.Ref<NativeRef>;
  onStatus(event: { nativeEvent: NativeStatus }): void;
  diagnosticScope?: string | null;
  traceSession?: string;
  tracePanelVisible?: boolean;
  onDevTuningOwner?(event: { nativeEvent: TuningOwner }): void;
  onFrameTrace?(event: { nativeEvent: TraceEvent }): void;
  onFrameTraceReset?(event: { nativeEvent: TraceReset }): void;
  onMetrics?(event: { nativeEvent: LegacyMetrics }): void };
function useDevTuning(native: React.RefObject<NativeRef | null>, active: boolean, supported: boolean) {
  if (__DEV__) {
    const [view, setView] = useState<NativeRef | null>(null);
    const refresh = useRef<(() => void) | undefined>(undefined);
    const attach = useCallback((instance: NativeRef | null) => {
      native.current = instance;
      setView(instance);
    }, [native]);
    // Events can be delivered after their native view is removed. Use them as
    // wakeups and read readiness from the current ref, instead of trusting the
    // event's view-local session number.
    const onOwnerChange = useCallback(() => refresh.current?.(), []);

    useEffect(() => {
      const endpoint = process.env.EXPO_PUBLIC_RUST_LIVE_TUNING_URL;
      if (!supported || !active || !endpoint || !view?.applyDevTuning || !view.getDevTuningOwner) return;
      const apply = view.applyDevTuning.bind(view);
      const getOwner = view.getDevTuningOwner.bind(view);
      let lifecycle = 0;
      let connection: TuningConnection | undefined;

      function stop() {
        refresh.current = undefined;
        connection?.stop();
        connection = undefined;
      }

      function update(state: string) {
        const request = ++lifecycle;
        stop();
        if (state !== 'active') return;
        const isCurrent = () => request === lifecycle && native.current === view;
        const reportSetup = (error: unknown) => {
          if (isCurrent()) console.warn('Rust lyric tuning setup failed', error);
        };
        void import('@/lib/rust-lyrics-dev-tuning-client').then(({ connectRustLyricsDevTuning }) => {
          if (!isCurrent()) return;
          const current = connectRustLyricsDevTuning({
            endpoint,
            token: process.env.EXPO_PUBLIC_RUST_LIVE_TUNING_TOKEN,
            apply: (sequence, envelope, session) => isCurrent()
              ? apply(sequence, envelope, session)
              : Promise.resolve({ sequence, status: 'disposed' }),
            report: (revision, message) => console.warn('Rust lyric tuning', revision, message),
          });
          connection = current;
          let observation = 0;
          const readOwner = () => {
            if (!isCurrent()) return;
            const reading = ++observation;
            void getOwner().then(owner => {
              if (isCurrent() && reading === observation && Number.isSafeInteger(owner?.session) &&
                  typeof owner?.ready === 'boolean') current.setOwner(owner);
            }).catch(reportSetup);
          };
          refresh.current = readOwner;
          readOwner();
        }).catch(reportSetup);
      }

      const subscription = AppState.addEventListener('change', update);
      update(AppState.currentState);
      return () => {
        lifecycle++;
        subscription.remove();
        stop();
      };
    }, [active, native, supported, view]);

    return { ref: supported ? attach : native, onOwnerChange: supported ? onOwnerChange : undefined };
  }
  return { ref: native, onOwnerChange: undefined };
}

// A view can be torn down while a command is in flight during a track switch.
// Expo rejects the stale tag; that is a lifecycle race, not a renderer failure.
const STALE_VIEW = /Unable to find[^\n]*KineSyncRustLyricsView[^\n]*tag/i;
const WAITING_LYRICS = 'Waiting for current-track timed lyrics';
// No native require on web/Expo Go. Missing modules are an explicit unavailable state.
function loadNative(): { api: NativeApi | null; view: React.ComponentType<Props> | null; error: string } {
  if (Platform.OS !== 'ios' && Platform.OS !== 'android') return { api: null, view: null, error: 'Rust native surfaces require iOS or Android' };
  try {
    const api = requireOptionalNativeModule<NativeApi>('KineSyncRustLyrics');
    if (!api || api.abiVersion() !== 12) return { api: null, view: null, error: 'Use a KineSync build with the compatible Rust lyrics module. Expo Go is unsupported.' };
    return { api, view: requireNativeViewManager<Props>('KineSyncRustLyrics'), error: '' };
  } catch (error) { return { api: null, view: null, error: `Rust module unavailable: ${String(error)}` }; }
}
const { api, view: NativeView, error: moduleError } = loadNative();
const devTuningSupported = __DEV__ && Platform.OS === 'ios' && api?.devTuningAvailable?.() === true;
const contentTransitionSupported = api?.contentTransitionAvailable?.() === true;
const frameTraceSupported = __DEV__ && Platform.OS === 'ios' && api?.frameTraceAvailable?.() === true;
const rotationTrace = __DEV__ && Platform.OS === 'ios' && api?.startRotationTrace && api.hasRotationTrace && api.exportRotationTrace
  ? {
      start: api.startRotationTrace.bind(api),
      hasCapture: api.hasRotationTrace.bind(api),
      exportCapture: api.exportRotationTrace.bind(api),
    }
  : undefined;
if (frameTraceSupported || rotationTrace) {
  DevSettings.addMenuItem('Show Rust debug overlay', () => usePlaybackStore.getState().setShowRustDebugOverlay(true));
}
if (rotationTrace) {
  void import('expo-dev-client').then(({ registerDevMenuItems }) => registerDevMenuItems([
    {
      name: 'Capture Rust rotation',
      shouldCollapse: true,
      callback: () => {
        try {
          rotationTrace.start();
        } catch {
          Alert.alert('Could not start rotation capture');
        }
      },
    },
    {
      name: 'Share Rust rotation log',
      // Keep the presenting window in place while iOS shows its share sheet.
      shouldCollapse: false,
      callback: async () => {
        try {
          const message = await rotationTrace.exportCapture();
          if (!message) {
            Alert.alert('No rotation capture', 'Select Capture Rust rotation in the developer menu first.');
            return;
          }
          await Share.share({ message });
        } catch {
          Alert.alert('Could not share the rotation log');
        }
      },
    },
  ])).catch(() => console.warn('Could not register rotation capture in the developer menu.'));
}
export const rustLyricsAvailable = NativeView !== null;
let nextGeneration = 0;
function generation() {
  nextGeneration = Math.max(nextGeneration + 1, Math.floor(performance.now() * 1000));
  return nextGeneration;
}

const demoTrack = { id: 'kinesync-demo', epoch: 0 };
const demoObserver = {
  getSnapshot: () => demoTrack,
  subscribe: () => () => {},
};
const NO_DEMO_LYRICS: LyricLine[] = [];
type PlaybackState = ReturnType<typeof usePlaybackStore.getState>;

function usePlaybackValue<T>(
  isDemo: boolean, demoValue: T, select: (state: PlaybackState) => T,
) {
  const getSnapshot = () => isDemo ? demoValue : select(usePlaybackStore.getState());
  return useSyncExternalStore(isDemo ? demoObserver.subscribe : usePlaybackStore.subscribe, getSnapshot, getSnapshot);
}

type PacketRevision = {
  generation: number; renderKey: number; epoch: number; contentKey: string; reducedMotion: boolean;
  payload: { json: string; error: string };
};

const emptyScrubPreview: ScrubPreviewSource = {
  getSnapshot: () => null,
  subscribe: () => () => {},
};

export const RustLyricsView = memo(function RustLyricsView({ active, deferPlaybackAnchors = false, albumWakeID = null, onAlbumWakeReady, onWakeDrawSupported, previewPositionMs: seekPreviewPositionMs, previewPositionSource, tapToSeekEnabled, shouldRevealTap, onRevealOwnershipChange, autoFollowEnabled, resumeAutoFollowSignal, onLinePress, onLineLongPress, onAutoFollowChange, onCreditsTimestampPress, onUserInteraction,
  demoLyrics, demoPlayback, demoDurationMs = 25000, demoStyle = 'spicy', demoInteractive = false, diagnosticPreview, diagnosticPlayer, diagnosticOrientation, fontScale: demoFontScale, showTranslatedText, renderContainer, fallbackContent }: {
  active: boolean; deferPlaybackAnchors?: boolean; previewPositionMs?: number | null; previewPositionSource?: ScrubPreviewSource; tapToSeekEnabled: boolean; autoFollowEnabled?: boolean; resumeAutoFollowSignal?: number;
  albumWakeID?: number | null; onAlbumWakeReady?: (wakeID: number) => void; onWakeDrawSupported?: (supported: boolean) => void;
  demoLyrics?: LyricLine[]; demoPlayback?: PreviewPlaybackAnchor; demoDurationMs?: number; demoStyle?: LyricsStyle;
  demoInteractive?: boolean;
  diagnosticPreview?: TraceScope<PreviewPhase>;
  diagnosticPlayer?: TraceScope<PlayerPhase>;
  diagnosticOrientation?: 'portrait' | 'landscape';
  fontScale?: number; showTranslatedText?: boolean;
  shouldRevealTap?: (pageY: number) => boolean;
  onRevealOwnershipChange?: (ownsReveal: boolean) => void;
  onLinePress?: (line: LyricLine) => void; onLineLongPress?: (line: LyricLine) => void;
  onCreditsTimestampPress?: (position: number) => void;
  onAutoFollowChange?: (enabled: boolean) => void; onUserInteraction?: () => void;
  renderContainer?: (content: React.ReactElement | null, hasTimedNativeSurface: boolean) => React.ReactElement;
  fallbackContent?: React.ReactElement | null;
}) {
  const previewSource = previewPositionSource ?? emptyScrubPreview;
  const effectivePreview = useSyncExternalStore(previewSource.subscribe, previewSource.getSnapshot, previewSource.getSnapshot);
  const previewPositionMs = previewPositionSource ? effectivePreview : seekPreviewPositionMs;
  const isDemo = demoLyrics !== undefined;
  const showingFallback = fallbackContent !== undefined;
  const useFallbackPlayback = isDemo || showingFallback;
  const interactive = !isDemo || demoInteractive;
  const rawLyrics = usePlaybackValue(useFallbackPlayback, showingFallback ? NO_DEMO_LYRICS : demoLyrics ?? NO_DEMO_LYRICS, state => state.lyrics);
  const arrival = __DEV__ ? arrivalHandle(rawLyrics) : undefined;
  const metadata = usePlaybackValue<PlaybackState['lyricsMetadata'] | null>(useFallbackPlayback, null, state => state.lyricsMetadata);
  const lyricsSource = usePlaybackValue(useFallbackPlayback, '', state => state.lyricsSource);
  // Plain lyrics use the raw store rows, including older provider results
  // that lack the untimed flag.
  const timedLyrics = useMemo(() => selectTimedLyricLines(rawLyrics), [rawLyrics]);
  const untimed = shouldHideTimedRenderer(rawLyrics, lyricsSource, metadata?.untimed) ||
    (rawLyrics.length > 0 && !timedLyrics.length);
  const showStaticLyrics = useMemo(() => untimed && rawLyrics.some(getStaticLineText), [rawLyrics, untimed]);
  const lyrics = useMemo(() => untimed ? [] : timedLyrics, [timedLyrics, untimed]);
  const credits = useMemo(() => {
    const songwriters = metadata?.credits?.songwriters?.filter(name => typeof name === 'string' && name.length > 0) ?? [];
    const a = metadata?.attribution;
    const attribution = a ? {
      ...(a.provider ? { provider: a.provider } : {}),
      ...(a.community ? { community: true } : {}),
      ...(a.maker?.username ? { maker: a.maker.username, ...(a.maker.url ? { maker_url: a.maker.url } : {}) } : {}),
      ...(a.uploader?.username ? { uploader: a.uploader.username, ...(a.uploader.url ? { uploader_url: a.uploader.url } : {}) } : {}),
    } : null;
    const hasAttribution = attribution && Object.keys(attribution).length > 0;
    if (!songwriters.length && !hasAttribution) return null;
    return { ...(songwriters.length ? { songwriters } : {}), ...(hasAttribution ? { attribution } : {}) };
  }, [metadata]);
  const lyricsStatusMessage = usePlaybackValue(useFallbackPlayback, '', state => state.lyricsStatusMessage);
  const empty = useMemo(() => lyrics.length ? null : {
    title: untimed ? 'Plain lyrics available' : metadata?.instrumental ? 'This song is an instrumental' : 'No synced lyrics yet',
    subtitle: untimed ? 'Timed lyrics are unavailable for this recording.' : lyricsStatusMessage || `Source: ${lyricsSource || 'unavailable'}`,
  }, [lyrics.length, metadata?.instrumental, lyricsStatusMessage, lyricsSource, untimed]);
  const showRustDebugOverlay = usePlaybackValue(useFallbackPlayback, false, state => __DEV__ && state.showRustDebugOverlay);
  const trackIdentity = useMemo(() => useFallbackPlayback ? demoObserver : createRustRenderIdentity(
    () => usePlaybackStore.getState().currentTrack?.id ?? '', usePlaybackStore.subscribe, generation,
  ), [useFallbackPlayback]);
  const { id: trackId, epoch: renderKey } = useSyncExternalStore(trackIdentity.subscribe, trackIdentity.getSnapshot, trackIdentity.getSnapshot);
  const [reducedMotion, setReducedMotion] = useState(true);
  useEffect(() => {
    if (showingFallback || !contentTransitionSupported) return;
    let current = true;
    let receivedChange = false;
    const subscription = AccessibilityInfo.addEventListener('reduceMotionChanged', value => {
      receivedChange = true;
      setReducedMotion(value);
    });
    void AccessibilityInfo.isReduceMotionEnabled().then(value => {
      if (current && !receivedChange) setReducedMotion(value);
    }).catch(() => {});
    return () => { current = false; subscription.remove(); };
  }, [showingFallback]);
  const style = usePlaybackValue(useFallbackPlayback, demoStyle, state => state.lyricsStyle);
  const showTranslation = usePlaybackValue(useFallbackPlayback, showTranslatedText ?? true, state => state.showTranslatedText);
  const window = useWindowDimensions();
  const landscape = window.width > window.height;
  const fontScale = (isDemo ? demoFontScale : undefined) ?? (landscape ? LANDSCAPE_FONT_SCALE : 1);
  const prepared = useMemo(() => {
    const started = performance.now();
    if (showingFallback || showStaticLyrics) return { body: null, key: '', error: '', started };
    try {
      const body = prepareRustTrackBody(trackId, lyrics, style === 'amll' ? 'amll' : 'spicy', fontScale, landscape, showTranslation, credits, empty);
      return { body, key: rustTrackContentKey(body), error: '', started };
    }
    catch (error) { return { body: null, key: '', error: String(error), started }; }
  }, [lyrics, trackId, style, fontScale, landscape, showTranslation, credits, empty, showingFallback, showStaticLyrics]);
  const [previousRevision, setRevision] = useState<PacketRevision | null>(null);
  const contentKey = prepared.error || prepared.key;
  let packetRevision = previousRevision;
  if (!packetRevision || packetRevision.renderKey !== renderKey || packetRevision.contentKey !== contentKey || packetRevision.reducedMotion !== reducedMotion) {
    const nextGeneration = generation();
    const epoch = packetRevision?.renderKey === renderKey ? packetRevision.epoch : nextGeneration;
    let payload = { json: '', error: prepared.error };
    if (prepared.body) {
      try {
        const transition = contentTransitionSupported ? { epoch, reducedMotion } : undefined;
        payload = { json: encodeRustTrack(prepared.body, nextGeneration, transition), error: '' };
        if (arrival) arrivalEvent(arrival, nextGeneration, 'rust-packet-prepared', prepared.started, performance.now());
      } catch (error) { payload = { json: '', error: String(error) }; }
    }
    packetRevision = { generation: nextGeneration, renderKey, epoch, contentKey, reducedMotion, payload };
    setRevision(packetRevision);
  }
  const revision = packetRevision;
  const { payload } = revision;
  const native = useRef<NativeRef | null>(null);
  const mounted = useRef(true);
  const anchorsParked = useRef(deferPlaybackAnchors);
  const wakeSupportReported = useRef(false);
  const pendingWakeDraw = useRef<{
    id: number; sequence: number; playback: PlaybackState | null;
    preview: number | null | undefined; previewSource?: ScrubPreviewSource;
  } | null>(null);
  const wakeReady = useRef(onAlbumWakeReady);
  const sequence = useRef(0);
  const pendingSnap = useRef<{ epoch: number; surfaceEpoch: number; generation: number; sequence: number } | null>(null);
  const visual = useRef<(VisualAnchor & { epoch: number; surfaceEpoch: number; previewPositionMs?: number | null }) | null>(null);
  const demoVisual = useRef<{ epoch: number; surfaceEpoch: number; positionMs: number; nativeMs: number; playing: boolean; previewPositionMs?: number | null } | null>(null);
  const [surfaceEpoch, setSurfaceEpoch] = useState(0);
  const [rate, setRate] = useState(1);
  const [traceRun, setTraceRun] = useState(0);
  const nextTraceRun = useRef<number | null>(null);
  const activeTrace = useRef<TraceGate | null>(null);
  const [status, setStatus] = useState('Preparing Rust Metal renderer');
  const [failed, setFailed] = useState(false);
  const [readySurface, setReadySurface] = useState<{ generation: number; surfaceEpoch: number } | null>(null);
  const traceSubscription = useRef<((update: TraceUpdate) => void) | null>(null);
  const identity = useRef({ generation: revision.generation, epoch: revision.epoch, surfaceEpoch });
  identity.current = { generation: revision.generation, epoch: revision.epoch, surfaceEpoch };
  const previewTrace = useMemo(() => previewDiagnosticsEnabled
    ? diagnosticPlayer?.fork() ?? (isDemo ? diagnosticPreview?.fork() : undefined) : undefined,
    [diagnosticPlayer, diagnosticPreview, isDemo, revision.generation, surfaceEpoch]);
  const mainTrace = diagnosticPlayer ? previewTrace as TraceScope<PlayerPhase> | undefined : undefined;
  const nativeDiagnosticToken = previewTrace
    ? previewTrace.token + (diagnosticPlayer ? diagnosticOrientation === 'landscape' ? '-l' : '-p' : '') : null;
  useLayoutEffect(() => {
    mainTrace?.record(diagnosticOrientation === 'landscape' ? 'landscape' : 'portrait');
  }, [mainTrace, diagnosticOrientation]);
  const tracedAnchor = useRef<typeof previewTrace>(undefined);
  const latest = useRef({ shouldRevealTap, tapToSeekEnabled, onLinePress, onLineLongPress, onAutoFollowChange, onUserInteraction, onCreditsTimestampPress, metadata, lyrics });
  latest.current = { shouldRevealTap, tapToSeekEnabled, onLinePress, onLineLongPress, onAutoFollowChange, onUserInteraction, onCreditsTimestampPress, metadata, lyrics };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const commandFailed = useCallback((error: unknown) => {
    if (!mounted.current || STALE_VIEW.test(String(error))) return;
    setFailed(true);
    setReadySurface(null);
    setStatus(String(error));
  }, []);
  const send = useCallback((run: (view: NativeRef) => Promise<unknown>) => {
    const view = native.current;
    if (!view || !mounted.current) return;
    const requested = identity.current;
    void run(view).catch(error => {
      if (native.current === view && identity.current.generation === requested.generation &&
          identity.current.surfaceEpoch === requested.surfaceEpoch) commandFailed(error);
    });
  }, [commandFailed]);
  const followEnabled = autoFollowEnabled ?? true;
  const follow = useRef(createRustLyricsFollow());
  follow.current.sync(trackId ? String(revision.epoch) : '', followEnabled);
  const followGeneration = useRef(revision.generation);
  followGeneration.current = revision.generation;
  const followSurface = useRef(surfaceEpoch);
  const sendFollow = useCallback((command: FollowCommand) => {
    send(view => view.setFollowing(command.value, command.epoch, command.generation, command.gesture));
  }, [send]);
  const setFollow = useCallback((enabled: boolean) => {
    sendFollow(follow.current.issue(enabled, followGeneration.current, true));
  }, [follow, sendFollow]);
  const gestureGeneration = revision.generation;
  const androidGestureGeneration = Platform.OS === 'android' ? gestureGeneration : undefined;
  const gesture = useMemo(() => {
    const isSameInstance = () => mounted.current && identity.current.epoch === revision.epoch && identity.current.surfaceEpoch === surfaceEpoch &&
      (isDemo || trackIdentity.getSnapshot().epoch === renderKey);
    const isCurrent = () => isSameInstance() && identity.current.generation === gestureGeneration;
    return createRustLyricsGesture({
      hitTest: async (y, x) => {
        const view = native.current;
        if (!view || !isCurrent()) return -1;
        const index = await view.hitTest(x, y);
        if (native.current !== view || !isSameInstance()) return -1;
        if (isCurrent()) return index;
        return contentTransitionSupported ? { unavailable: true } : -1;
      },
      followIntent: () => follow.current.desired,
      followOwnership: () => follow.current.epoch,
      restoreUnavailableFollow: () => {
        if (!isSameInstance() || !native.current) return;
        setFollow(true);
        latest.current.onAutoFollowChange?.(true);
      },
      // Android PanResponder supplies logical dp and dp/ms. UIKit supplies iOS movement directly.
      scrollBy: dy => {
        if (androidGestureGeneration !== undefined && isCurrent()) {
          send(view => view.scrollBy(dy, follow.current.epoch, androidGestureGeneration));
        }
      },
      fling: velocity => {
        if (androidGestureGeneration !== undefined && isCurrent()) {
          send(view => view.fling(velocity, follow.current.epoch, androidGestureGeneration));
        }
      },
      setFollowing: enabled => { if (isCurrent()) setFollow(enabled); },
      tapEnabled: () => latest.current.tapToSeekEnabled,
      shouldRevealTap: pageY => latest.current.shouldRevealTap?.(pageY) ?? false,
      reserveTouchEpoch: () => {
        if (!isCurrent()) return;
        const command = follow.current.issue(follow.current.desired, followGeneration.current, true);
        // UIKit already observes touch-down. Android reserves the reveal touch
        // explicitly so it can invalidate a release without taking ownership.
        if (androidGestureGeneration !== undefined) {
          send(view => view.reserveTouchEpoch(command.value, command.epoch, command.generation));
        }
      },
      onFooterPress: target => {
        if (!isCurrent()) return;
        const value = latest.current;
        if (target === -2) value.onCreditsTimestampPress?.(Math.max(0, ...value.lyrics.map(line => line.lineEndTime)));
        else {
          const profile = target === -3 ? value.metadata?.attribution?.maker : value.metadata?.attribution?.uploader;
          if (profile?.url && /^https:\/\//i.test(profile.url)) void Linking.openURL(profile.url).catch(() => {});
        }
      },
      onLinePress: index => { const line = latest.current.lyrics[index]; if (line && isCurrent()) latest.current.onLinePress?.(line); },
      onLineLongPress: index => { const line = latest.current.lyrics[index]; if (line && isCurrent()) latest.current.onLineLongPress?.(line); },
      onAutoFollowChange: enabled => { if (isCurrent()) latest.current.onAutoFollowChange?.(enabled); },
      onUserInteraction: () => latest.current.onUserInteraction?.(),
    });
  }, [androidGestureGeneration, gestureGeneration, isDemo, renderKey, revision.epoch, send, setFollow, surfaceEpoch, trackIdentity]);
  const panResponder = useMemo(() => PanResponder.create({
    onStartShouldSetPanResponder: () => true,
    onMoveShouldSetPanResponder: () => true,
    onPanResponderGrant: event => {
      if (Platform.OS === 'android' && gesture.isActive()) gesture.terminate();
      gesture.grant(event.nativeEvent.locationY, event.nativeEvent.locationX, event.nativeEvent.pageY);
    },
    onPanResponderMove: (_event, state) => gesture.move(state.dy, state.dx),
    onPanResponderRelease: () => gesture.release(),
    onPanResponderTerminate: () => gesture.terminate(),
    onPanResponderTerminationRequest: () => false,
    onShouldBlockNativeResponder: () => true,
  }), [gesture]);
  const endGesture = useMemo(() => () => {
    const current = identity.current;
    const sameInstanceRevision = contentTransitionSupported && mounted.current && native.current &&
      current.generation !== gestureGeneration && current.epoch === revision.epoch && current.surfaceEpoch === surfaceEpoch &&
      (isDemo || trackIdentity.getSnapshot().epoch === renderKey);
    gesture.terminate(sameInstanceRevision ? () => {
      // Restore only follow intent. The old hit can never act on new rows.
      setFollow(true);
      latest.current.onAutoFollowChange?.(true);
    } : undefined);
  }, [gesture, gestureGeneration, isDemo, renderKey, revision.epoch, setFollow, surfaceEpoch, trackIdentity]);
  useLayoutEffect(() => endGesture, [endGesture, showingFallback, showStaticLyrics]);
  useEffect(() => {
    if (!api || !native.current) return;
    const recreated = followSurface.current !== surfaceEpoch;
    followSurface.current = surfaceEpoch;
    const command = recreated ? follow.current.reassert(revision.generation) : follow.current.reconcile(revision.generation);
    if (command) sendFollow(command);
    // A stale parent false from the previous song must not undo the fresh
    // track reset. Ask the player to acknowledge follow once for this track.
    if (follow.current.resetPending && !followEnabled) latest.current.onAutoFollowChange?.(true);
    // `resumeAutoFollowSignal` re-asserts the same value after the player's
    // explicit resume gesture; the number itself carries no state.
  }, [followEnabled, resumeAutoFollowSignal, revision.generation, sendFollow, surfaceEpoch, trackId]);
  const demoPlaying = isDemo && active && demoPlayback?.isPlaying === true;
  const sendAnchor = useCallback((retrySnap = false) => {
    if (anchorsParked.current || !mounted.current || !api || !native.current || payload.error || identity.current.generation !== revision.generation || identity.current.surfaceEpoch !== surfaceEpoch) return;
    const state = isDemo ? null : usePlaybackStore.getState();
    if (state && (state.currentTrack?.id !== trackId || trackIdentity.getSnapshot().epoch !== renderKey)) return;
    const anchorPreview = albumWakeID !== null && previewPositionSource ? previewPositionSource.getSnapshot() : previewPositionMs;
    const started = performance.now();
    let next: Pick<VisualAnchor, 'positionMs' | 'nativeMs' | 'playing' | 'snap'>;
    if (!state) {
      const elapsed = demoPlayback?.isPlaying ? Math.max(0, started - demoPlayback.anchorMonotonicMs) : 0;
      const projected = (demoPlayback?.anchorPositionMs ?? 0) + elapsed;
      const positionMs = Math.max(0, Math.min(demoDurationMs, anchorPreview ?? projected));
      const nativeMs = api.monotonicMs();
      const playing = demoPlaying && anchorPreview == null && positionMs < demoDurationMs;
      const previous = demoVisual.current;
      const snap = !previous || previous.epoch !== revision.epoch || previous.surfaceEpoch !== surfaceEpoch ||
        previous.previewPositionMs !== anchorPreview ||
        Math.abs(positionMs - previous.positionMs - (previous.playing ? (nativeMs - previous.nativeMs) * rate : 0)) > 250;
      demoVisual.current = { epoch: revision.epoch, surfaceEpoch, positionMs, nativeMs, playing, previewPositionMs: anchorPreview };
      next = { positionMs, nativeMs, playing, snap };
    } else {
      const prior = visual.current;
      const previous = prior?.surfaceEpoch === surfaceEpoch && prior.epoch === revision.epoch ? prior : null;
      const live = nextVisualAnchor(state, started, api.monotonicMs(), rate, previous, anchorPreview);
      if (anchorPreview != null && previous?.previewPositionMs === anchorPreview) live.snap = false;
      visual.current = { ...live, epoch: revision.epoch, surfaceEpoch, previewPositionMs: anchorPreview };
      next = live;
    }
    const { positionMs, nativeMs, playing } = next;
    const pending = pendingSnap.current;
    const sameInstance = pending !== null && pending.epoch === revision.epoch && pending.surfaceEpoch === surfaceEpoch;
    if (!sameInstance) pendingSnap.current = null;
    const snap = next.snap || (sameInstance && (retrySnap || pending.generation !== revision.generation));
    const command = { generation: revision.generation, sequence: ++sequence.current, positionMs, nativeMs, playing, rate, snap,
      ...(albumWakeID === null ? {} : { wakeID: albumWakeID }) };
    if (albumWakeID !== null) pendingWakeDraw.current = {
      id: albumWakeID, sequence: command.sequence, playback: state, preview: anchorPreview, previewSource: previewPositionSource,
    };
    if (snap && contentTransitionSupported) {
      pendingSnap.current = { epoch: revision.epoch, surfaceEpoch, generation: command.generation, sequence: command.sequence };
    }
    const view = native.current;
    const anchorTrace = previewTrace && tracedAnchor.current !== previewTrace ? previewTrace : undefined;
    if (anchorTrace) {
      tracedAnchor.current = anchorTrace;
      anchorTrace.record('anchor-requested');
    }
    const reportAnchor = anchorTrace && ((phase: 'anchor-completed' | 'anchor-rejected') => {
      if (mounted.current && native.current === view && identity.current.generation === revision.generation &&
          identity.current.surfaceEpoch === surfaceEpoch) anchorTrace.record(phase);
    });
    void native.current.setAnchor(JSON.stringify(command)).then(support => {
      reportAnchor?.('anchor-completed');
      if (support === true && mounted.current && onWakeDrawSupported && !wakeSupportReported.current) {
        wakeSupportReported.current = true;
        onWakeDrawSupported(true);
      }
    }, error => {
      reportAnchor?.('anchor-rejected');
      if (identity.current.generation !== revision.generation || identity.current.surfaceEpoch !== surfaceEpoch) return;
      commandFailed(error);
    });
    return state;
  }, [albumWakeID, commandFailed, demoDurationMs, demoPlayback, demoPlaying, isDemo, onWakeDrawSupported, payload.error, previewPositionMs, previewPositionSource, previewTrace, rate, renderKey, revision.epoch, revision.generation, surfaceEpoch, trackId, trackIdentity]);
  const currentAnchorSender = useRef<typeof sendAnchor | null>(null);
  const wakeAnchorSent = useRef<{ sender: typeof sendAnchor; playback: PlaybackState | null } | null>(null);
  useLayoutEffect(() => {
    const wasParked = anchorsParked.current;
    anchorsParked.current = deferPlaybackAnchors;
    currentAnchorSender.current = sendAnchor;
    wakeReady.current = onAlbumWakeReady;
    if (albumWakeID === null) pendingWakeDraw.current = null;
    wakeAnchorSent.current = null;
    if ((!wasParked && albumWakeID === null) || deferPlaybackAnchors || showingFallback || showStaticLyrics) return;
    // Submit the latest anchor before the parent's reveal starts, including a pending snap.
    const playback = sendAnchor(true);
    if (playback !== undefined) wakeAnchorSent.current = { sender: sendAnchor, playback };
  }, [albumWakeID, deferPlaybackAnchors, onAlbumWakeReady, sendAnchor, showingFallback, showStaticLyrics]);
  useEffect(() => {
    if (deferPlaybackAnchors || showingFallback || showStaticLyrics) return;
    const sent = wakeAnchorSent.current;
    wakeAnchorSent.current = null;
    if (isDemo) {
      if (sent?.sender !== sendAnchor) sendAnchor();
      return;
    }
    const unsubscribe = usePlaybackStore.subscribe((state, previous) => { if (anchorChanged(state, previous)) currentAnchorSender.current?.(); });
    const appState = AppState.addEventListener('change', state => { if (state === 'active') currentAnchorSender.current?.(); });
    if (sent?.sender !== sendAnchor || !sent.playback || anchorChanged(usePlaybackStore.getState(), sent.playback)) sendAnchor();
    return () => { unsubscribe(); appState.remove(); };
  }, [active, deferPlaybackAnchors, isDemo, sendAnchor, showingFallback, showStaticLyrics]);
  const onStatus = useCallback(({ nativeEvent }: { nativeEvent: NativeStatus }) => {
    if (!mounted.current || identity.current.generation !== revision.generation || identity.current.surfaceEpoch !== surfaceEpoch || nativeEvent.generation !== revision.generation) return;
    if (!isDemo && trackIdentity.getSnapshot().epoch !== renderKey) return;
    if (previewTrace && (nativeEvent.state === 'waiting' || nativeEvent.state === 'ready' ||
        nativeEvent.state === 'error' || nativeEvent.state === 'presented')) previewTrace.record(nativeEvent.state);
    if (nativeEvent.state === 'wakeDrawAccepted') {
      const pending = pendingWakeDraw.current;
      if (pending && pending.id === nativeEvent.wakeID && pending.sequence === nativeEvent.sequence) {
        pendingWakeDraw.current = null;
        // Native can respond before the waking subscription or preview render catches up.
        if ((pending.playback && anchorChanged(usePlaybackStore.getState(), pending.playback)) ||
            (pending.previewSource && pending.previewSource.getSnapshot() !== pending.preview)) {
          const sender = currentAnchorSender.current;
          const playback = sender?.(true);
          if (sender && playback !== undefined) wakeAnchorSent.current = { sender, playback };
          return;
        }
        wakeReady.current?.(pending.id);
      }
      return;
    }
    if (nativeEvent.state === 'snapApplied') {
      const pending = pendingSnap.current;
      if (pending?.epoch === revision.epoch && pending.epoch === nativeEvent.renderEpoch && pending.surfaceEpoch === surfaceEpoch &&
          pending.generation === nativeEvent.generation && (nativeEvent.sequence ?? 0) >= pending.sequence) {
        pendingSnap.current = null;
      }
      return;
    }
    if (nativeEvent.state === 'follow') {
      // The native release recaptured follow near the active line. Only the
      // exact latest ownership epoch may move parent state. A delayed release
      // from an earlier touch on the same song is ignored after a newer touch.
      if (!follow.current.accept(nativeEvent.ownershipEpoch ?? -1, revision.generation)) return;
      latest.current.onAutoFollowChange?.(true);
      return;
    }
    if (nativeEvent.message !== undefined) setStatus(nativeEvent.message);
    setFailed(nativeEvent.state === 'error');
    if (nativeEvent.state === 'error') setReadySurface(null);
    if (nativeEvent.state === 'ready') {
      setReadySurface({ generation: revision.generation, surfaceEpoch });
      if (arrival) arrivalEvent(arrival, revision.generation, 'rust-track-ready-not-presentation');
      // A handoff sent before the native owner existed is replayed by the owner
      // now. Reassert the current intent rather than a render-captured value.
      const command = follow.current.reassert(revision.generation);
      sendFollow(command);
      currentAnchorSender.current?.(true);
    }
  }, [arrival, follow, isDemo, previewTrace, renderKey, revision.epoch, revision.generation, sendFollow, surfaceEpoch, trackIdentity]);
  const onFrameTrace = useCallback(({ nativeEvent }: { nativeEvent: TraceEvent }) => {
    const capture = activeTrace.current;
    if (!mounted.current || identity.current.surfaceEpoch !== surfaceEpoch || nativeEvent.surface !== surfaceEpoch ||
        nativeEvent.generation !== identity.current.generation || !capture || !acceptsTraceSummary(capture, nativeEvent)) return;
    traceSubscription.current?.({ kind: 'trace', event: nativeEvent });
  }, [surfaceEpoch]);
  const onFrameTraceReset = useCallback(({ nativeEvent }: { nativeEvent: TraceReset }) => {
    const capture = activeTrace.current;
    if (!mounted.current || identity.current.surfaceEpoch !== surfaceEpoch || nativeEvent.surface !== surfaceEpoch ||
        nativeEvent.generation !== identity.current.generation || !capture || !applyTraceReset(capture, nativeEvent)) return;
    traceSubscription.current?.({ kind: 'reset' });
  }, [surfaceEpoch]);
  const onMetrics = useCallback(({ nativeEvent }: { nativeEvent: LegacyMetrics }) => {
    if (mounted.current && identity.current.surfaceEpoch === surfaceEpoch && nativeEvent.generation === identity.current.generation) {
      traceSubscription.current?.({ kind: 'legacy', event: nativeEvent });
    }
  }, [surfaceEpoch]);
  const exportFrameTrace = useCallback(async (): Promise<TraceExport> => {
    const view = native.current;
    const capture = activeTrace.current;
    const { generation, surfaceEpoch: surface } = identity.current;
    if (!view?.exportFrameTrace || !capture?.active) throw new Error('Frame trace export is unavailable.');
    const { session, minimumToken } = capture;
    const isCurrent = () => mounted.current && native.current === view &&
      activeTrace.current === capture && capture.active && capture.minimumToken === minimumToken &&
      identity.current.generation === generation && identity.current.surfaceEpoch === surface;
    const json = await view.exportFrameTrace(session);
    if (!isCurrent()) throw new Error('The capture changed before export.');
    return { json, expected: { session, generation, surface, minimumToken, token: minimumToken }, isCurrent };
  }, []);
  const setCapture = useCallback((enabled: boolean) => {
    activeTrace.current = null;
    if (enabled) nextTraceRun.current = (nextTraceRun.current ?? 0) + 1;
    setTraceRun(enabled ? nextTraceRun.current ?? 0 : 0);
  }, []);
  const hideTracePanel = useCallback(() => {
    if (activeTrace.current) activeTrace.current.visibleSince = Infinity;
    usePlaybackStore.getState().setShowRustDebugOverlay(false);
  }, []);
  const recreateSurface = useCallback(() => {
    activeTrace.current = null;
    setSurfaceEpoch(value => value + 1);
    setFailed(false);
    setStatus('Recreating Rust surface');
  }, []);
  const cycleVisualRate = useCallback(() => {
    setRate(value => value === 1 ? 0.5 : value === 0.5 ? 1.5 : 1);
  }, []);
  const waiting = !isDemo && payload.error.includes(WAITING_LYRICS);
  const unavailable = moduleError || (waiting ? '' : payload.error);
  useEffect(() => {
    if (waiting) setStatus(WAITING_LYRICS);
  }, [waiting]);
  useEffect(() => {
    // A new track gets a fresh chance even if the previous surface raced with
    // teardown; genuine errors return on the next status/anchor command.
    setFailed(false);
  }, [revision.generation]);
  useEffect(() => {
    if (__DEV__ && !showingFallback && !showStaticLyrics && !isDemo && (unavailable || failed)) console.error('Rust lyrics renderer:', unavailable || status);
  }, [isDemo, unavailable, failed, status, showingFallback, showStaticLyrics]);
  const nativeGestureReady = active && interactive && rustLyricsAvailable && !!payload.json &&
    !unavailable && !failed && readySurface?.generation === revision.generation &&
    readySurface.surfaceEpoch === surfaceEpoch;
  useLayoutEffect(() => {
    if (Platform.OS === 'android' && nativeGestureReady) return endGesture;
  }, [endGesture, nativeGestureReady]);
  const ownsReveal = !!shouldRevealTap && !!onUserInteraction &&
    ((showStaticLyrics && interactive) || nativeGestureReady);
  useLayoutEffect(() => {
    if (!ownsReveal || !onRevealOwnershipChange) return;
    onRevealOwnershipChange(true);
    return () => onRevealOwnershipChange(false);
  }, [ownsReveal, onRevealOwnershipChange]);
  const visibleError = unavailable || (failed ? status : '');
  const traceSession = frameTraceSupported && traceRun > 0 && !failed && !unavailable && !showStaticLyrics && payload.json
    ? `${revision.generation}:${surfaceEpoch}:${traceRun}` : '';
  if (!traceSession) {
    activeTrace.current = null;
  } else if (activeTrace.current?.session !== traceSession) {
    activeTrace.current = { session: traceSession, minimumToken: 0, active: false, visibleSince: Infinity };
  }
  const trace = activeTrace.current;
  if (trace) {
    if (!showRustDebugOverlay) trace.visibleSince = Infinity;
    else if (trace.visibleSince === Infinity) trace.visibleSince = api?.monotonicMs() ?? 0;
  }
  const renderNative = payload.json && !unavailable && !failed && NativeView;
  const packetPhase = payload.error ? 'packet-failed' : payload.json ? 'packet-present' : 'packet-missing';
  const preparedLineCount = prepared.body?.lines.length ?? 0;
  useLayoutEffect(() => {
    if (!previewTrace) return;
    const count = (value: number) => Math.min(1000, value);
    previewTrace.record(packetPhase, count(rawLyrics.length), count(timedLyrics.length), count(preparedLineCount));
    if (showStaticLyrics) previewTrace.record('static-sample');
    previewTrace.record(renderNative && !showStaticLyrics ? 'native-requested' : 'native-unavailable');
    previewTrace.record(native.current ? 'ref-present' : 'ref-absent');
  }, [packetPhase, preparedLineCount, previewTrace, rawLyrics.length, renderNative, showStaticLyrics, timedLyrics.length]);
  const tuningSurfaceActive = !!renderNative && active && !showingFallback && !showStaticLyrics && !isDemo;
  const tuning = useDevTuning(native, tuningSurfaceActive, devTuningSupported);
  useLayoutEffect(() => {
    if (active && albumWakeID !== null && (showingFallback || showStaticLyrics || !renderNative)) {
      onAlbumWakeReady?.(albumWakeID);
    }
  }, [active, albumWakeID, onAlbumWakeReady, renderNative, showingFallback, showStaticLyrics]);
  useLayoutEffect(() => {
    mainTrace?.record('branch', Number(showingFallback), Number(showStaticLyrics), Number(!untimed),
      Number(!!renderNative), Number(failed), Number(active), Number(isDemo));
  }, [mainTrace, showingFallback, showStaticLyrics, untimed, renderNative, failed, active, isDemo]);
  const diagnosticLayout = useCallback(({ nativeEvent }: { nativeEvent: { layout: { width: number; height: number } } }) => {
    mainTrace?.record('layout', diagnosticDimension(nativeEvent.layout.width), diagnosticDimension(nativeEvent.layout.height));
  }, [mainTrace]);
  const diagnosticNativeLayout = useCallback(({ nativeEvent }: { nativeEvent: { layout: { width: number; height: number } } }) => {
    mainTrace?.record('native-layout', diagnosticDimension(nativeEvent.layout.width), diagnosticDimension(nativeEvent.layout.height));
    mainTrace?.record(native.current ? 'ref-present' : 'ref-absent');
  }, [mainTrace]);
  const rotationOnly = showStaticLyrics || !!unavailable;
  const debugOverlay = __DEV__ && showRustDebugOverlay && (!rotationOnly || rotationTrace)
    ? <RustFpsOverlay key={`${revision.generation}:${surfaceEpoch}:${traceRun}`}
      subscription={traceSubscription} supported={frameTraceSupported} android={Platform.OS === 'android'}
      failed={failed} capturing={!!traceSession} ready={readySurface?.generation === revision.generation && readySurface?.surfaceEpoch === surfaceEpoch}
      visualRate={rate} onCapture={setCapture} onExport={exportFrameTrace} onHide={hideTracePanel}
      onRecreate={recreateSurface} onVisualRate={cycleVisualRate} rotationTrace={rotationTrace} rotationOnly={rotationOnly} />
    : null;
  if (showingFallback) {
    return renderContainer ? renderContainer(fallbackContent, false) : fallbackContent;
  }
  if (showStaticLyrics) {
    const staticLyrics = <StaticLyricsView key={trackId} lines={rawLyrics} fontScale={fontScale} landscape={landscape}
      showTranslation={showTranslation} credits={credits} interactive={interactive}
      shouldRevealTap={shouldRevealTap} onUserInteraction={onUserInteraction} />;
    const content = debugOverlay ? <View style={styles.root}>{staticLyrics}{debugOverlay}</View> : staticLyrics;
    return renderContainer ? renderContainer(content, false) : content;
  }
  const content = <View style={styles.root} {...(mainTrace ? { onLayout: diagnosticLayout } : {})}>
    <View style={styles.gestureWrap} pointerEvents={interactive ? undefined : 'none'} {...(nativeGestureReady ? panResponder.panHandlers : {})}>
      {(unavailable || failed) ? <Text style={styles.rendererError}>
        {isDemo && !demoInteractive ? 'Lyrics preview unavailable.' : 'Lyrics renderer unavailable.'}
        {' Choose Skia in Settings → Advanced → Lyrics renderer.'}
        {__DEV__ && visibleError ? ` ${visibleError}` : null}
      </Text> : null}
      {renderNative ? <NativeView key={surfaceEpoch} ref={tuning.ref}
        style={styles.canvas} trackJson={payload.json} active={active} onStatus={onStatus}
        {...(mainTrace ? { onLayout: diagnosticNativeLayout } : {})}
        {...(Platform.OS === 'ios' && previewDiagnosticsEnabled && (diagnosticPlayer || isDemo) ? { diagnosticScope: nativeDiagnosticToken } : {})}
        {...(__DEV__ ? { onDevTuningOwner: tuning.onOwnerChange } : {})}
        {...(frameTraceSupported ? { traceSession, tracePanelVisible: showRustDebugOverlay, onFrameTrace, onFrameTraceReset } : {})}
        onMetrics={__DEV__ && showRustDebugOverlay && Platform.OS === 'android' ? onMetrics : undefined} /> : null}
    </View>
    {debugOverlay}
  </View>;
  return renderContainer ? renderContainer(content, !!renderNative && lyrics.length > 0) : content;
});
const styles = StyleSheet.create({
  root: { flex: 1, minHeight: 0, overflow: 'hidden' }, gestureWrap: { flex: 1, minHeight: 0 }, canvas: { flex: 1, minHeight: 0 },
  rendererError: { color: 'rgba(255,255,255,0.82)', fontSize: 12, paddingHorizontal: 12 },
});
