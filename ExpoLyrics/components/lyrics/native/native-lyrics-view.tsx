import { openLrcRed } from '@/lib/lrc-red-link';
import { createLyricsScrollEscape } from '@/lib/lyrics-scroll-escape';
import type { BatchedMotion } from './batched-amll-motion';
import { composeSimpleRegistry, createSimpleScrollState, type SimpleScrollState } from './simple-amll-motion';
import { useFastLyricLoading } from '@/lib/fast-lyric-loading';
import { BlurTargetView } from 'expo-blur';
import { NativeSharedBlur, NativeSharedBlurContext, NativeBlurGeometryContext, hasBlurGeometry, SHARED_BLUR_PROFILES, type BlurGeometry, type AttributionGeometry } from './native-shared-blur';
import { LyricsArrivalContext, LyricsArrivalCommit, useArrivalIdentity, useArrivalGeometry } from '@/lib/lyrics-arrival-context';
import { arrivalSpan, arrivalEvent } from '@/lib/lyrics-arrival-trace';
import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- RN FlatList is the intentional A/B fallback and the nested footer keeps RN responder semantics
import { Platform, AppState, FlatList, Linking, Pressable, StyleSheet, Text, View } from 'react-native';
import { Image } from 'expo-image';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { useAnimatedReaction, useDerivedValue, useSharedValue } from 'react-native-reanimated';
import { scheduleOnRN } from 'react-native-worklets';
import { useLyricsPacketTransition, withLyricsPacketTransition } from '../lyrics-packet-transition';
import { usePlaybackStore } from '@/store/playback-store';
import { detectLyricsTimingMode } from '@/lib/lyrics-timing';
import { getAutoScrollTargetRange, getBackgroundActiveLines, getLyricTimingIndex, getPlaybackWindowState } from '@/lib/lyrics-layout';
import type { LyricLine, LyricsMetadata } from '@/types/bridge';
import { buildNativeRows, nativeFollowIndex, nativeScrollSourceKey, type NativeLyricRow, type NativeLyricsStyle } from './native-lyrics-model';
import { NativeLyricRowView, type NativeReveal } from './native-lyric-row';
import { useNativeLyricsClock } from './use-native-lyrics-clock';
import { NativeLyricsFontContext, useNativeLyricsFonts } from './native-lyrics-fonts';
import { initialScrollCommand, ReferenceScrollContext, ReferenceScrollView, type RowMotionEntry } from './reference-scroll';
import { AmllLayoutCell } from './amll-layout-cell';
import type { PreviewPlaybackAnchor } from '../use-playback-timeline-clock';
import { buildNativeCueTimeline } from './native-cue-timeline';
import { NativeRendererReadyRefreshGate, requestNativeRendererReadyResync } from './native-renderer-ready-refresh';
import { emitNativeClockDiagnostic } from '@/lib/native-clock-diagnostics';

export type NativeLyricsViewProps = {
  demoLyrics?: LyricLine[]; demoLayout?: 'preview' | 'player'; demoIsPlaying?: boolean;
  demoPlayback?: PreviewPlaybackAnchor; demoDurationMs?: number;
  tapToSeekEnabled: boolean; showTranslatedText?: boolean; previewPositionMs?: number | null;
  autoFollowEnabled?: boolean; resumeAutoFollowSignal?: number; selectedLineKeys?: Set<string>;
  onLinePress?: (line: LyricLine) => void; onLineLongPress?: (line: LyricLine) => void;
  onActiveLineChange?: (index: number) => void; onAutoFollowChange?: (enabled: boolean) => void;
  onCreditsTimestampPress?: (position: number) => void; onUserInteraction?: () => void;
  fontScale?: number; landscapeMode?: boolean; active?: boolean;
};

const keyExtractor = (row: NativeLyricRow) => row.key;
const getItemType = (row: NativeLyricRow) => row.backgrounds.length ? 'background' : 'lead';
const maintainVisibleContentPosition = { disabled: true };
const emptyMetadata: LyricsMetadata = {};

/** Experimental native host. Both list backends deliberately use identical rows and clocks for A/B profiling. */
export const NativeLyricsView = withLyricsPacketTransition(memo(function NativeLyricsView({
  style, list = 'flash', reveal = 'clip', demoLyrics, demoLayout = 'preview', demoIsPlaying, demoPlayback, demoDurationMs,
  tapToSeekEnabled, showTranslatedText = true, previewPositionMs = null, autoFollowEnabled = true,
  resumeAutoFollowSignal = 0, selectedLineKeys, onLinePress, onLineLongPress, onActiveLineChange,
  onAutoFollowChange, onCreditsTimestampPress, onUserInteraction, fontScale = 1, landscapeMode = false, active = true,
}: NativeLyricsViewProps & { style: NativeLyricsStyle; list?: 'flat' | 'flash'; reveal?: NativeReveal }) {
  const fonts = useNativeLyricsFonts();
  const fastLoading = useFastLyricLoading();
  const simpleScroll = style === 'amll';
  const motionBatch = useSharedValue<BatchedMotion>({ rows: {}, cells: {}, dirty: false });
  const simpleState = useSharedValue<SimpleScrollState>(createSimpleScrollState());
  // iOS tint and masked backdrop sampling require phone acceptance.
  const sharedBlurEnabled = __DEV__ && fastLoading && (Platform.OS === 'ios' || Platform.OS === 'android' && Number(Platform.Version) >= 31) && Boolean(SHARED_BLUR_PROFILES[style]) && list === 'flash' && reveal === 'canvas';
  const blurTarget = useRef<View>(null);
  const blurRows = useSharedValue<BlurGeometry>([]);
  const attributionGeometry = useSharedValue<AttributionGeometry | null>(null);
  const baselineMotionRegistry = useSharedValue<Record<number, RowMotionEntry>>({});
  const batchRows = useSharedValue<Record<number, RowMotionEntry>>({});
  const composedMotionRegistry = useDerivedValue(() => {
    if (simpleScroll) return composeSimpleRegistry(batchRows.value, simpleState.value, motionBatch.value);
    return {};
  });
  const motionRegistry = simpleScroll ? composedMotionRegistry : baselineMotionRegistry;
  const [blurReadyKey, setBlurReadyKey] = useState('');
  const transition = useLyricsPacketTransition();
  const liveTrackId = usePlaybackStore(state => demoLyrics ? null : transition?.packet.currentTrack?.id ?? state.currentTrack?.id ?? null);
  const lyrics = usePlaybackStore(state => demoLyrics ?? transition?.packet.lyrics ?? state.lyrics);
  const source = usePlaybackStore(state => demoLyrics ? 'demo-syllable' : transition?.packet.lyricsSource ?? state.lyricsSource);
  const metadata = usePlaybackStore(state => demoLyrics ? emptyMetadata : transition?.packet.lyricsMetadata ?? state.lyricsMetadata);
  const hasFooter = Boolean(metadata?.credits?.songwriters?.length || metadata?.attribution);
  const footerLayoutRef = useRef<{ y: number; height: number } | null>(null);
  const status = usePlaybackStore(state => demoLyrics ? '' : transition?.packet.lyricsStatusMessage ?? state.lyricsStatusMessage);
  const trackDuration = usePlaybackStore(state => demoLyrics ? 0 : state.currentTrack?.durationMs ?? 0);
  const playing = usePlaybackStore(state => demoLyrics ? demoPlayback?.isPlaying ?? demoIsPlaying ?? true : state.isPlaying);
  const duration = useMemo(() => demoLyrics && demoDurationMs ? demoDurationMs : Math.max(trackDuration, Math.max(1, ...lyrics.map(line => Math.max(line.lineEndTime,
    ...(line.backgroundSyllables ?? []).map(part => part.endTime),
    ...(line.spicyBackgrounds ?? []).map(block => block.lineEndTime)))) + 1000), [demoDurationMs, demoLyrics, lyrics, trackDuration]);
  const staticLyrics = useMemo(() => detectLyricsTimingMode(lyrics, source) === 'static', [lyrics, source]);
  const { position, running, seekVersion } = useNativeLyricsClock({ active: active && !staticLyrics, duration, preview: previewPositionMs, demo: !!demoLyrics, playing: demoIsPlaying, demoPlayback, diagnosticStyle: `${style}/${list}/${reveal}` });
  const hasDuet = useMemo(() => lyrics.some(line => landscapeMode ? !line.oppositeAligned : !!line.oppositeAligned), [landscapeMode, lyrics]);
  const traceScope = useArrivalIdentity(__DEV__ ? lyrics : undefined, __DEV__ ? [lyrics, source, style, staticLyrics] : undefined);
  const { handle: trace, identity: traceGeneration, producers } = traceScope;
  const previousRows = useRef<NativeLyricRow[] | undefined>(undefined);
  const rows = useMemo(() => __DEV__ ? arrivalSpan(trace, traceGeneration.id, 'model', () => { producers.model = trace ? traceGeneration.id : 0; return buildNativeRows(lyrics, style, staticLyrics, previousRows.current); }) : buildNativeRows(lyrics, style, staticLyrics, previousRows.current), [lyrics, staticLyrics, style]);
  useEffect(() => {
    if (__DEV__ && trace) {
      const prior = new Set(previousRows.current?.flatMap(row => [row.lead, ...row.backgrounds]) ?? []);
      const voices = rows.flatMap(row => [row.lead, ...row.backgrounds]);
      arrivalEvent(trace, traceGeneration.id, 'model-output-voices', undefined, undefined, voices.length);
      arrivalEvent(trace, traceGeneration.id, 'new-model-voice-identities', undefined, undefined, voices.filter(voice => !prior.has(voice)).length);
    }
    previousRows.current = rows;
  }, [rows]);
  const backgrounds = useMemo(() => getBackgroundActiveLines(lyrics), [lyrics]);
  const timing = useMemo(() => getLyricTimingIndex(lyrics), [lyrics]);
  const latestLyrics = useRef(lyrics);
  latestLyrics.current = lyrics;
  const latestRows = useRef(rows);
  latestRows.current = rows;
  const latestBackgrounds = useRef(backgrounds);
  latestBackgrounds.current = backgrounds;
  const latestTiming = useRef(timing);
  latestTiming.current = timing;
  const currentPosition = useRef(0);
  const [window, setWindow] = useState(() => getPlaybackWindowState(0, lyrics, backgrounds, timing));
  const latestWindow = useRef(window);
  latestWindow.current = window;
  const scrollSourceKey = useMemo(() => JSON.stringify([liveTrackId, source, style, staticLyrics, nativeScrollSourceKey(rows)]),
    [liveTrackId, rows, source, staticLyrics, style]);
  const previousScrollSourceKey = useRef(scrollSourceKey);
  const translationOnlyLayout = useRef(false);
  if (previousScrollSourceKey.current !== scrollSourceKey) {
    previousScrollSourceKey.current = scrollSourceKey;
    blurRows.value = [];
    setBlurReadyKey('');
    translationOnlyLayout.current = false;
    currentPosition.current = 0;
    latestWindow.current = getPlaybackWindowState(0, lyrics, backgrounds, timing);
    baselineMotionRegistry.value = {};
    if (typeof simpleScroll !== 'undefined' && simpleScroll && typeof simpleState !== 'undefined') { if (typeof motionBatch !== 'undefined') motionBatch.value = { rows: {}, cells: {}, dirty: true }; simpleState.value = createSimpleScrollState(); }
    batchRows.value = {};
    if (typeof footerLayoutRef !== 'undefined' && footerLayoutRef) footerLayoutRef.current = null;
    if (typeof attributionGeometry !== 'undefined' && attributionGeometry) attributionGeometry.value = null;
  } else if (previousRows.current && previousRows.current !== rows) translationOnlyLayout.current = true;
  const rendererReadyGate = useRef(new NativeRendererReadyRefreshGate());
  const readyGate = rendererReadyGate.current;
  const rendererIdentity = useRef({ style, list, reveal, demo: !!demoLyrics, trackId: liveTrackId, source, lyrics, generation: 0 });
  const priorRendererIdentity = rendererIdentity.current;
  if (priorRendererIdentity.style !== style || priorRendererIdentity.list !== list || priorRendererIdentity.reveal !== reveal ||
    priorRendererIdentity.demo !== !!demoLyrics || priorRendererIdentity.trackId !== liveTrackId ||
    priorRendererIdentity.source !== source || priorRendererIdentity.lyrics !== lyrics) {
    rendererIdentity.current = { style, list, reveal, demo: !!demoLyrics, trackId: liveTrackId, source, lyrics,
      generation: priorRendererIdentity.generation + 1 };
  }
  const rendererReadyKey = `renderer-${rendererIdentity.current.generation}`;
  const rendererReadyGeneration = rendererReadyGate.current.begin(rendererReadyKey);
  const rendererReadyState = useRef({ key: rendererReadyKey, generation: rendererReadyGeneration, ready: false,
    eligible: !!active && !demoLyrics && lyrics.length > 0 });
  rendererReadyState.current = { key: rendererReadyKey, generation: rendererReadyGeneration,
    ready: rendererReadyState.current.key === rendererReadyKey ? rendererReadyState.current.ready : false,
    eligible: !!active && !demoLyrics && lyrics.length > 0 };
  const canDispatchRendererReady = useCallback((key: string, generation: number) => {
    const current = rendererReadyState.current;
    return current.key === key && current.generation === generation && current.eligible && AppState.currentState === 'active';
  }, []);
  useEffect(() => {
    readyGate.setMounted(true);
    return () => readyGate.setMounted(false);
  }, [readyGate]);
  useEffect(() => {
    let backgrounded = false;
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'background') { backgrounded = true; return; }
      if (state !== 'active' || !backgrounded) return;
      backgrounded = false;
      const ready = rendererReadyState.current;
      const generation = rendererReadyGate.current.foreground(ready.key);
      rendererReadyState.current = { ...ready, generation };
      const playback = usePlaybackStore.getState();
      if (ready.ready) rendererReadyGate.current.onReady(generation,
        ready.eligible && playback.playbackMode === 'mobile' && playback.connectionStatus !== 'connected', requestNativeRendererReadyResync,
        () => canDispatchRendererReady(ready.key, generation));
    });
    return () => subscription.remove();
  }, [canDispatchRendererReady]);
  const markRendererReady = useCallback((expectedKey: string) => {
    const state = rendererReadyState.current;
    if (state.key !== expectedKey) return;
    state.ready = true;
    if (__DEV__) arrivalEvent(trace, traceGeneration.id, 'readiness-not-presentation');
    const playback = usePlaybackStore.getState();
    if (__DEV__) emitNativeClockDiagnostic('renderer-ready', { rendererKey: state.key, rendererGeneration: state.generation,
      style, eligible: state.eligible, anchorPosition: playback.anchorPositionMs, anchorMono: playback.anchorMonotonicMs });
    rendererReadyGate.current.onReady(state.generation,
      state.eligible && playback.playbackMode === 'mobile' && playback.connectionStatus !== 'connected', requestNativeRendererReadyResync,
      () => canDispatchRendererReady(state.key, state.generation));
  }, [canDispatchRendererReady, style, ...(__DEV__ ? [trace, traceGeneration] : [])]);
  const flashRef = useRef<FlashListRef<NativeLyricRow>>(null);
  const flatRef = useRef<FlatList<NativeLyricRow>>(null);
  const scrollCommand = useSharedValue(initialScrollCommand);
  const scrollState = useRef(initialScrollCommand);
  const scrollResidual = useSharedValue(0);
  const renderedScrollResidual = useSharedValue(0);
  const actualScrollOffset = useSharedValue(0);
  const previousMotionMode = useRef(simpleScroll);
  if (previousMotionMode.current !== simpleScroll) {
    previousMotionMode.current = simpleScroll;
    // A style mode change remounts the list at the current command's exact
    // endpoint. Never carry an old viewport residual into a new spring owner.
    scrollResidual.value = 0;
    renderedScrollResidual.value = 0;
    scrollCommand.value = { ...scrollCommand.value, serial: scrollCommand.value.serial + 1, instant: true, delta: 0 };
    motionBatch.value = { rows: {}, cells: {}, dirty: true };
    simpleState.value = createSimpleScrollState();
    batchRows.value = {};
  }
  const referenceScroll = useMemo(() => ({ command: scrollCommand, residual: scrollResidual, renderedResidual: renderedScrollResidual,
    actualOffset: actualScrollOffset, spicy: style === 'spicy', motions: motionRegistry,
    batch: simpleScroll ? motionBatch : undefined, batchRows,
    simple: simpleScroll ? simpleState : undefined }), [actualScrollOffset, batchRows, motionBatch, motionRegistry, renderedScrollResidual, scrollCommand, scrollResidual, simpleScroll, simpleState, style]);
  const following = useRef(autoFollowEnabled);
  const escape = useRef(createLyricsScrollEscape());
  const manualDrag = useRef(false);
  const manualOffset = useRef(0);
  const cellLayouts = useRef<Record<number, number>>({});
  const escapeTrack = useRef(liveTrackId);
  if (escapeTrack.current !== liveTrackId) {
    escapeTrack.current = liveTrackId;
    escape.current.reset();
    manualDrag.current = false;
    following.current = true;
  }
  const pendingScroll = useRef<{ index: number; animated: boolean } | null>(null);
  const lastScrollTarget = useRef('');
  const activeIndex = useRef(-2);
  const generation = useRef(0);
  const mounted = useRef(true);
  const followControl = useRef({ enabled: autoFollowEnabled, signal: resumeAutoFollowSignal });
  const [viewportHeight, setViewportHeight] = useState(0);
  const [viewportWidth, setViewportWidth] = useState(0);
  const traceContext = useArrivalGeometry(traceScope, __DEV__ ? [trace, traceGeneration, landscapeMode, fontScale, viewportHeight, viewportWidth, fonts, list, reveal, showTranslatedText] : undefined);
  const layoutConfiguration = `${fontScale}:${landscapeMode}:${list}:${reveal}:${showTranslatedText}:${viewportHeight}:${viewportWidth}`;
  const blurGeometryKey = `${scrollSourceKey}:${layoutConfiguration}`;
  const hasKnownAttribution = !hasFooter || Boolean(attributionGeometry?.value && attributionGeometry.value.height > 0 && attributionGeometry.value.y > 0);
  const sharedBlurReady = sharedBlurEnabled && blurReadyKey === blurGeometryKey && (typeof hasKnownAttribution === 'undefined' ? true : hasKnownAttribution);
  const blurReadyKeyRef = useRef(blurReadyKey);
  blurReadyKeyRef.current = blurReadyKey;
  const blurGeometryKeyRef = useRef(blurGeometryKey);
  blurGeometryKeyRef.current = blurGeometryKey;
  const previousLayoutConfiguration = useRef(layoutConfiguration);
  if (previousLayoutConfiguration.current !== layoutConfiguration) {
    previousLayoutConfiguration.current = layoutConfiguration;
    blurRows.value = [];
    setBlurReadyKey('');
    translationOnlyLayout.current = false;
    if (typeof footerLayoutRef !== 'undefined' && footerLayoutRef) footerLayoutRef.current = null;
    if (typeof attributionGeometry !== 'undefined' && attributionGeometry) attributionGeometry.value = null;
  }
  const preview = !!demoLyrics && demoLayout === 'preview';
  const topPadding = preview ? 12 : landscapeMode ? 168 : 150;
  const contentStyle = useMemo(() => ({ paddingTop: topPadding, paddingBottom: Math.max(280, viewportHeight) }), [topPadding, viewportHeight]);
  const { cues, windows: cueWindows } = useMemo(() => __DEV__ ? arrivalSpan(trace, traceGeneration.id, 'cues', () => { producers.cues = trace ? traceGeneration.id : 0; return buildNativeCueTimeline(lyrics, backgrounds, timing); }) : buildNativeCueTimeline(lyrics, backgrounds, timing), [backgrounds, lyrics, timing]);
  // Compute discrete presentation state on the UI thread. Cells and their glyph
  // trees retain their identity when a cue advances, even if JS is busy.
  const presentationCue = useDerivedValue(() => {
    let low = 0;
    let high = cues.length;
    while (low < high) { const mid = (low + high) >>> 1; if (cues[mid] <= position.value) low = mid + 1; else high = mid; }
    return Math.max(0, low - 1);
  });

  const presentationWindow = useDerivedValue(() => cueWindows[presentationCue.value]);

  const scrollTo = useCallback((index: number, animated: boolean) => {
    const currentRows = latestRows.current;
    index = nativeFollowIndex(currentRows, index, currentPosition.current);
    if (manualDrag.current || !following.current || !active || staticLyrics || index < 0 || index >= currentRows.length) return;
    // A new semantic cue/seek or explicit follow request ends the one-update
    // translation guard so later estimated-layout measurements can correct it.
    translationOnlyLayout.current = false;
    const measured = list === 'flash' ? flashRef.current?.getLayout(index) : undefined;
    const target = `${index}:${landscapeMode}:${fontScale}:${showTranslatedText}:${viewportHeight}:${measured?.y}:${flashRef.current?.getFirstItemOffset()}`;
    if (target === lastScrollTarget.current) return;
    const anchor = preview ? 12 : style === 'amll' ? viewportHeight * 0.08 + 8 : landscapeMode ? 32 : 0;
    if (list === 'flash') {
      const host = flashRef.current;
      const layout = host?.getLayout(index);
      if (!host || !layout || !viewportHeight) { pendingScroll.current = { index, animated }; return; }
      pendingScroll.current = null;
      const offset = Math.max(0, layout.y + host.getFirstItemOffset() - anchor);
      const previous = scrollState.current;
      const oldOffset = previous.serial ? previous.offset : host.getAbsoluteLastScrollOffset();
      const command = { serial: previous.serial + 1, offset, delta: offset - oldOffset, index,
        firstVisible: host.getFirstVisibleIndex(), interval: index > 0 ? currentRows[index].lead.start - currentRows[index - 1].lead.start : 800,
        instant: !animated || !previous.serial,
        interlude: currentPosition.current > currentRows[index].lead.end, snap: true,
        geometry: style === 'amll' && animated && previous.snap && previous.index === index };
      scrollState.current = command;
      scrollCommand.value = command;
    } else flatRef.current?.scrollToIndex({ index, animated, viewPosition: 0, viewOffset: -anchor });
    lastScrollTarget.current = target;
  }, [active, fontScale, landscapeMode, list, preview, scrollCommand, showTranslatedText, staticLyrics, style, viewportHeight]);
  const updateWindow = useCallback((time: number, token: number, seek = false) => {
    if (!mounted.current || token !== generation.current || !active || AppState.currentState !== 'active') return;
    if (__DEV__) {
      const state = usePlaybackStore.getState();
      const projected = state.anchorPositionMs + (state.isPlaying ? Math.max(0, performance.now() - state.anchorMonotonicMs) : 0);
      emitNativeClockDiagnostic('rn-cue-received', { style, token, sampledPosition: time, projectedAtReceipt: projected,
        sampledMinusStoreMs: time - projected, seek });
    }
    const currentLyrics = latestLyrics.current;
    const currentBackgrounds = latestBackgrounds.current;
    const currentTiming = latestTiming.current;
    currentPosition.current = time;
    const next = getPlaybackWindowState(time, currentLyrics, currentBackgrounds, currentTiming);
    latestWindow.current = next;
    if (reveal !== 'canvas') setWindow(previous => previous.activeLineStartIndex === next.activeLineStartIndex &&
      previous.activeLineEndIndex === next.activeLineEndIndex && previous.visualActiveLineStartIndex === next.visualActiveLineStartIndex &&
      previous.visualActiveLineEndIndex === next.visualActiveLineEndIndex && previous.focusLineIndex === next.focusLineIndex &&
      previous.isLongPause === next.isLongPause && previous.pauseStartMs === next.pauseStartMs &&
      previous.pauseVisualDurationMs === next.pauseVisualDurationMs && previous.pauseBeforeIndex === next.pauseBeforeIndex &&
      previous.pauseAfterIndex === next.pauseAfterIndex ? previous : next);
    if (activeIndex.current !== next.activeLineStartIndex) {
      activeIndex.current = next.activeLineStartIndex;
      onActiveLineChange?.(next.activeLineStartIndex);
    }
    const range = getAutoScrollTargetRange(next, time, currentLyrics);
    if (seek) lastScrollTarget.current = '';
    if (range) scrollTo(range.startIndex, !seek);
    if (sharedBlurEnabled && blurReadyKeyRef.current !== blurGeometryKeyRef.current) {
      const snapshot = blurRows.value;
      const footerPresent = typeof hasFooter !== 'undefined' && hasFooter;
      const knownAttr = !footerPresent || Boolean(typeof attributionGeometry !== 'undefined' && attributionGeometry?.value && attributionGeometry.value.height > 0 && attributionGeometry.value.y > 0);
      if (snapshot && snapshot.length > 0 && knownAttr && hasBlurGeometry(snapshot, next, time, typeof attributionGeometry !== 'undefined' ? attributionGeometry?.value : null, footerPresent)) {
        setBlurReadyKey(blurGeometryKeyRef.current);
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, blurRows, onActiveLineChange, reveal, scrollTo, sharedBlurEnabled, style]);
  const cueIdentity = useMemo(() => ({ sourceKey: scrollSourceKey, token: ++generation.current }), [scrollSourceKey]);
  const token = cueIdentity.token;
  useAnimatedReaction(() => {
    if (!running.value || staticLyrics) return null;
    return { index: presentationCue.value, token, seek: seekVersion.value };
  }, (cue, previous) => {
    // Cross to JS only at a semantic cue, never on scroll or every playback frame.
    if (cue !== null && (cue.index !== previous?.index || cue.token !== previous?.token || cue.seek !== previous?.seek))
      scheduleOnRN(updateWindow, position.value, token, previous !== null && cue.seek !== previous.seek);
  });
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  useEffect(() => {
    if (staticLyrics && activeIndex.current !== -1) {
      activeIndex.current = -1;
      onActiveLineChange?.(-1);
    }
  }, [onActiveLineChange, staticLyrics]);
  useEffect(() => {
    const previous = followControl.current;
    if (previous.enabled !== autoFollowEnabled || previous.signal !== resumeAutoFollowSignal) following.current = autoFollowEnabled;
    if (previous.signal !== resumeAutoFollowSignal || (!previous.enabled && autoFollowEnabled)) {
      escape.current.reset(manualOffset.current);
      manualDrag.current = false;
      following.current = true;
    }
    followControl.current = { enabled: autoFollowEnabled, signal: resumeAutoFollowSignal };
    lastScrollTarget.current = '';
    const currentLyrics = latestLyrics.current;
    const current = getPlaybackWindowState(currentPosition.current, currentLyrics, latestBackgrounds.current, latestTiming.current);
    const range = getAutoScrollTargetRange(current, currentPosition.current, currentLyrics);
    if (following.current && range) scrollTo(range.startIndex, true);
  }, [autoFollowEnabled, resumeAutoFollowSignal, scrollSourceKey, scrollTo]);
  const takeOwnership = useCallback(() => {
    following.current = false;
    pendingScroll.current = null;
    lastScrollTarget.current = '';
    const command = { ...scrollState.current, offset: flashRef.current?.getAbsoluteLastScrollOffset() ?? 0,
      serial: scrollState.current.serial + 1, instant: true, snap: false };
    scrollState.current = command;
    scrollCommand.value = command;
    onAutoFollowChange?.(false);
    onUserInteraction?.();
  }, [onAutoFollowChange, onUserInteraction, scrollCommand]);
  const press = useCallback((row: NativeLyricRow) => {
    following.current = true;
    escape.current.reset(manualOffset.current);
    onAutoFollowChange?.(true);
    onUserInteraction?.();
    onLinePress?.(row.line);
  }, [onAutoFollowChange, onLinePress, onUserInteraction]);
  const manualTarget = () => {
    const current = getPlaybackWindowState(currentPosition.current, latestLyrics.current, latestBackgrounds.current, latestTiming.current);
    const range = getAutoScrollTargetRange(current, currentPosition.current, latestLyrics.current);
    if (!range) return NaN;
    const index = nativeFollowIndex(latestRows.current, range.startIndex, currentPosition.current);
    const y = list === 'flash' ? flashRef.current?.getLayout(index)?.y : cellLayouts.current[index];
    const anchor = style === 'amll' ? viewportHeight * 0.08 + 8 : landscapeMode ? 32 : 0;
    return y === undefined ? NaN : Math.max(0, y + (list === 'flash' ? flashRef.current?.getFirstItemOffset() ?? 0 : 0) - anchor);
  };
  const beginManualScroll = (event?: { nativeEvent: { contentOffset: { y: number } } }) => {
    if (event) manualOffset.current = event.nativeEvent.contentOffset.y;
    manualDrag.current = true;
    escape.current.begin(manualOffset.current);
    const command = { ...scrollState.current, offset: manualOffset.current,
      serial: scrollState.current.serial + 1, instant: true, snap: false };
    scrollState.current = command;
    scrollCommand.value = command;
    onUserInteraction?.();
  };
  const noteManualScroll = (event: { nativeEvent: { contentOffset: { y: number } } }) => {
    manualOffset.current = event.nativeEvent.contentOffset.y;
    if (!manualDrag.current) return;
    escape.current.move(manualOffset.current, manualTarget(), performance.now(), true, following.current);
    if (following.current && escape.current.graceUntil > 0) takeOwnership();
  };
  const endManualScroll = (event: { nativeEvent: { velocity?: { y: number }; contentOffset?: { y: number } } }) => {
    if (manualDrag.current && event.nativeEvent.contentOffset) noteManualScroll({ nativeEvent: { contentOffset: event.nativeEvent.contentOffset } });
    manualDrag.current = false;
    if (!escape.current.release(manualTarget(), 64, performance.now(), event.nativeEvent.velocity?.y ?? 0)) return;
    following.current = true;
    onAutoFollowChange?.(true);
    lastScrollTarget.current = '';
    const current = getPlaybackWindowState(currentPosition.current, latestLyrics.current, latestBackgrounds.current, latestTiming.current);
    const range = getAutoScrollTargetRange(current, currentPosition.current, latestLyrics.current);
    if (range) scrollTo(range.startIndex, true);
  };
  const FlatCell = useCallback((props: React.ComponentProps<typeof View> & { index: number }) => {
    const Cell = style === 'amll' && !staticLyrics ? AmllLayoutCell : View;
    return <Cell {...props} onLayout={event => {
      cellLayouts.current[props.index] = event.nativeEvent.layout.y;
      props.onLayout?.(event);
    }} />;
  }, [style, staticLyrics]);
  const longPress = useCallback((row: NativeLyricRow) => { onUserInteraction?.(); onLineLongPress?.(row.line); }, [onLineLongPress, onUserInteraction]);
  // Canvas presentation stays on the UI clock; background flow is permanent.
  const experimentalWindow = reveal === 'canvas' ? undefined : window;
  const blurDeadlines = useMemo(() => sharedBlurEnabled ? [...new Set(rows.flatMap(row => [row.lead, ...row.backgrounds].flatMap(v => [Math.max(0, v.start - 1500), v.start, v.end + 0.001]).concat(row.interlude ? [row.interlude.start, row.interlude.end] : [])))].sort((a, b) => a - b) : [], [rows, sharedBlurEnabled]);
  const refreshBlurGeometry = useCallback(() => {
    if (!sharedBlurEnabled) return;
    const firstOffset = flashRef.current?.getFirstItemOffset();
    const snapshot = rows.map((row, index) => {
      const geometry = flashRef.current?.getLayout(index);
      return { y: (geometry?.y ?? 0) + (firstOffset ?? 0), height: geometry && geometry.isHeightMeasured !== false && Number.isFinite(firstOffset) ? geometry.height : 0,
        start: Math.min(row.lead.start, ...row.backgrounds.map(v => v.start)), end: Math.max(row.lead.end, ...row.backgrounds.map(v => v.end)), interlude: row.interlude, voices: [row.lead, ...row.backgrounds].map(voice => ({ start: voice.start, end: voice.end })) };
    });
    blurRows.value = snapshot;
    const footerPresent = typeof hasFooter !== 'undefined' && hasFooter;
    if (footerPresent && typeof footerLayoutRef !== 'undefined' && footerLayoutRef.current && snapshot.length > 0) {
      const last = snapshot[snapshot.length - 1];
      if (last && Number.isFinite(last.y) && Number.isFinite(last.height) && last.height > 0) {
        if (typeof attributionGeometry !== 'undefined' && attributionGeometry) {
          attributionGeometry.value = {
            y: last.y + last.height + footerLayoutRef.current.y,
            height: footerLayoutRef.current.height,
          };
        }
      }
    }
    const time = currentPosition.current;
    const currentWin = latestWindow.current ?? getPlaybackWindowState(time, latestLyrics.current, latestBackgrounds.current, latestTiming.current);
    const knownAttr = !footerPresent || Boolean(typeof attributionGeometry !== 'undefined' && attributionGeometry?.value && attributionGeometry.value.height > 0 && attributionGeometry.value.y > 0);
    setBlurReadyKey(knownAttr && hasBlurGeometry(snapshot, currentWin, time, typeof attributionGeometry !== 'undefined' ? attributionGeometry?.value : null, footerPresent) ? blurGeometryKey : '');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [blurGeometryKey, blurRows, rows, sharedBlurEnabled]);
  const renderItem = useCallback(({ item }: { item: NativeLyricRow }) => <NativeLyricRowView hasDuet={hasDuet} row={item} position={position} seekVersion={seekVersion}
    style={style} fontScale={fontScale} landscape={landscapeMode} preview={preview} playing={playing} viewportWidth={viewportWidth} referenceScroll={referenceScroll}
    presentationWindow={presentationWindow}
    active={!!experimentalWindow && item.index >= experimentalWindow.visualActiveLineStartIndex && item.index <= experimentalWindow.visualActiveLineEndIndex}
    distance={experimentalWindow ? Math.abs(item.index - Math.max(0, experimentalWindow.focusLineIndex)) : 0}
    selected={selectedLineKeys?.has(`${item.line.lineStartTime}-${item.line.lineEndTime}`) ?? false}
    staticLyrics={staticLyrics} showTranslation={showTranslatedText} reveal={reveal} tapToSeek={tapToSeekEnabled}
    onPress={press} onLongPress={longPress} />,
  [fontScale, hasDuet, landscapeMode, longPress, playing, position, press, preview, referenceScroll, reveal, selectedLineKeys, showTranslatedText, staticLyrics, style, viewportWidth,
    tapToSeekEnabled, presentationWindow, experimentalWindow, seekVersion]);
  const footer = useMemo(() => !hasFooter ? null : <Pressable
    style={[styles.footer, landscapeMode && styles.rightFooter]}
    onLayout={event => {
      const { y, height } = event.nativeEvent.layout;
      if (Number.isFinite(height) && height > 0) {
        const layoutY = Number.isFinite(y) ? y : 0;
        footerLayoutRef.current = { y: layoutY, height };
        const snapshot = blurRows.value;
        if (snapshot && snapshot.length > 0) {
          const last = snapshot[snapshot.length - 1];
          if (last && Number.isFinite(last.y) && Number.isFinite(last.height) && last.height > 0) {
            attributionGeometry.value = { y: last.y + last.height + layoutY, height };
          }
        }
      }
    }}
    onPress={() => {
      onUserInteraction?.();
      onCreditsTimestampPress?.(Math.max(0, ...lyrics.map(line => line.lineEndTime)));
    }}>
    {!!metadata.credits?.songwriters?.length && <Text style={styles.credits}><Text style={styles.strong}>Written By: </Text>{metadata.credits.songwriters.join(', ')}</Text>}
    {!!metadata.attribution?.provider && (() => {
      const provider = metadata.attribution.provider;
      const isLrcRed = provider.trim().toLowerCase() === 'lrc.red';
      const url = metadata.attribution.url;
      return <Text style={styles.credits}>
        <Text style={styles.strong}>{'Provided By: '}</Text>
        {isLrcRed ? <Text
          accessibilityRole="link"
          accessibilityLabel={`Open ${provider}`}
          style={styles.profileLink}
          onPress={event => {
            event.stopPropagation();
            void openLrcRed(url, target => Linking.openURL(target));
          }}>lrc.red</Text> : provider}
      </Text>;
    })()}
    {metadata.attribution?.community && <Text style={styles.credits}>These lyrics have been provided by the Spicy Lyrics community</Text>}
    {[metadata.attribution?.maker, metadata.attribution?.uploader].map((profile, index) => profile?.username && <Pressable
      key={index} style={styles.profile}
      accessibilityRole={profile.url && /^https:\/\//i.test(profile.url) ? 'link' : 'text'}
      accessibilityLabel={`${index === 1 ? 'Uploaded' : 'Made'} by @${profile.username}`}
      onPress={event => {
        event.stopPropagation();
        if (profile.url && /^https:\/\//i.test(profile.url)) void Linking.openURL(profile.url).catch(() => {});
      }}>
      <Text style={styles.credits}><Text style={styles.strong}>{index === 1 ? 'Uploaded By: ' : 'Made By: '}</Text><Text style={profile.url && /^https:\/\//i.test(profile.url) ? styles.profileLink : undefined}>@{profile.username}</Text></Text>
      {!!profile.avatar && <Image source={{ uri: profile.avatar }} style={styles.avatar} accessibilityLabel={`${profile.username}'s avatar`} />}
    </Pressable>)}
  </Pressable>, [attributionGeometry, blurRows, hasFooter, landscapeMode, lyrics, metadata, onCreditsTimestampPress, onUserInteraction]);
  const retryFlatScroll = useCallback(({ index, averageItemLength }: { index: number; averageItemLength: number }) => {
    if (!following.current) return;
    pendingScroll.current = { index, animated: false };
    flatRef.current?.scrollToOffset({ offset: averageItemLength * index, animated: false });
    // Retry only after new rows have laid out; no delayed retries can steal a user drag.
  }, []);
  const onContentSizeChange = useCallback(() => {
    refreshBlurGeometry();
    transition?.onReady();
    markRendererReady(rendererReadyKey);
    if (pendingScroll.current && following.current) {
      const { index, animated } = pendingScroll.current;
      pendingScroll.current = null;
      lastScrollTarget.current = '';
      // A row measured after the cue still needs the requested animation.
      // Forcing an instant retry causes a cold-layout snap on the first song.
      scrollTo(index, animated);
    } else if (following.current && !translationOnlyLayout.current) {
      const currentLyrics = latestLyrics.current;
      const current = getPlaybackWindowState(currentPosition.current, currentLyrics, latestBackgrounds.current, latestTiming.current);
      const range = getAutoScrollTargetRange(current, currentPosition.current, currentLyrics);
      if (range) scrollTo(range.startIndex, true);
    }
  }, [refreshBlurGeometry, markRendererReady, rendererReadyKey, scrollTo, transition]);
  if (!lyrics.length) return <View style={styles.empty} onLayout={transition?.onReady}><Text style={styles.title}>{metadata.instrumental ? 'This song is an instrumental' : 'No synced lyrics yet'}</Text><Text style={styles.credits}>{status || `Source: ${source || 'unavailable'}`}</Text></View>;
  // The RN FlatList branch is the deliberate A/B fallback. It keeps RN's
  // scrollToIndex failure recovery, direct touch cancellation, and the nested
  // RN footer press target, so it must not be swapped for a GH scroller here.
  const content = <NativeLyricsFontContext.Provider key={simpleScroll ? `${scrollSourceKey}:simple-scroll` : 'baseline-motion'} value={fonts}><ReferenceScrollContext.Provider value={referenceScroll}>{list === 'flash'
      ? <FlashList ref={flashRef} data={rows} renderItem={renderItem} keyExtractor={keyExtractor} getItemType={getItemType}
          CellRendererComponent={style === 'amll' && !staticLyrics ? AmllLayoutCell : undefined}
          extraData={renderItem}
          drawDistance={420} renderScrollComponent={ReferenceScrollView} maintainVisibleContentPosition={maintainVisibleContentPosition} contentContainerStyle={contentStyle}
          onLoad={onContentSizeChange}
          onCommitLayoutEffect={onContentSizeChange}
          ListFooterComponent={footer} showsVerticalScrollIndicator={false} onScrollBeginDrag={beginManualScroll}
          onScroll={noteManualScroll} onScrollEndDrag={endManualScroll} scrollEventThrottle={16}
          onTouchStart={onUserInteraction} onTouchCancel={() => { manualDrag.current = false; escape.current.begin(manualOffset.current); }} onContentSizeChange={onContentSizeChange} />
      : <FlatList ref={flatRef} data={rows} renderItem={renderItem} keyExtractor={keyExtractor} contentContainerStyle={contentStyle}
          CellRendererComponent={FlatCell}
          extraData={renderItem}
          ListFooterComponent={footer} showsVerticalScrollIndicator={false} onScrollBeginDrag={beginManualScroll}
          onScroll={noteManualScroll} onScrollEndDrag={endManualScroll} scrollEventThrottle={16}
          onTouchStart={onUserInteraction} onTouchCancel={() => { manualDrag.current = false; escape.current.begin(manualOffset.current); }} onScrollToIndexFailed={retryFlatScroll} onContentSizeChange={onContentSizeChange}
          initialNumToRender={8} maxToRenderPerBatch={6} windowSize={5} removeClippedSubviews={false} />}</ReferenceScrollContext.Provider></NativeLyricsFontContext.Provider>;
  const renderedContent = __DEV__ ? <LyricsArrivalContext.Provider value={traceContext}><LyricsArrivalCommit>{content}</LyricsArrivalCommit></LyricsArrivalContext.Provider> : content;
  return <View style={styles.root} onLayout={event => { setViewportHeight(event.nativeEvent.layout.height); setViewportWidth(event.nativeEvent.layout.width); }} testID={`native-${style}-${list}-${reveal}`}>
    {sharedBlurEnabled ? <NativeSharedBlurContext.Provider value={sharedBlurReady}><NativeBlurGeometryContext.Provider value={refreshBlurGeometry}><BlurTargetView ref={blurTarget} style={styles.root}>{renderedContent}</BlurTargetView>{sharedBlurReady && <NativeSharedBlur target={blurTarget} rows={blurRows} window={presentationWindow} position={position} offset={actualScrollOffset} height={viewportHeight} deadlines={blurDeadlines} seekVersion={seekVersion} style={style} residual={scrollResidual} motions={motionRegistry} attribution={attributionGeometry} hasAttribution={hasFooter} />}</NativeBlurGeometryContext.Provider></NativeSharedBlurContext.Provider> : renderedContent}
  </View>;
}), { reuseSameSourcePackets: true });

const styles = StyleSheet.create({
  root: { flex: 1 }, empty: { flex: 1, justifyContent: 'center', alignItems: 'center', padding: 28 },
  title: { color: '#fff', fontSize: 22, fontWeight: '700', textAlign: 'center' },
  footer: { marginTop: 18, paddingTop: 18, paddingHorizontal: 28, paddingBottom: 32, width: '88%' },
  rightFooter: { alignSelf: 'flex-end', alignItems: 'flex-end' },
  credits: { color: 'rgba(255,255,255,0.56)', fontSize: 13, lineHeight: 18, fontWeight: '600' },
  strong: { fontWeight: '800' }, profile: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  profileLink: { textDecorationLine: 'underline' },
  avatar: { width: 18, height: 18 },
});
