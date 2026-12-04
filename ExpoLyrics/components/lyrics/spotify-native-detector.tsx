import { useSpotifyConnectionStore } from '@/store/spotify-connection-store';
import { subscribeSpotifyReachability } from '@/lib/spotify-detector/reachability';
import { forwardRef, useCallback, useEffect, useImperativeHandle, useRef } from 'react';
import { Alert, AppState, Linking, Share } from 'react-native';
import { router } from 'expo-router';
import { SpotifyControlRejectedError, SpotifyDetector, SpotifyPlaybackUnavailableError } from '@/lib/spotify-detector/client';
import {
  registerPlaybackCommandTransport, schedulePlaybackCommandRefresh, submitPlaybackCommand,
} from '@/lib/optimistic-playback';
import type { PlaybackCommand } from '@/lib/playback-command-queue';
import { fetchSpotifyBearer, resolveSpotifyRoutes, saveSpotifyBearer, SpotifySessionRateLimit } from '@/lib/spotify-detector/session';
import { logDevelopmentLifecycle, logDevelopmentTiming } from '@/lib/spotify-detector/development-timing-log';
import { detectorPacket } from '@/lib/spotify-detector/packet';
import { clearTimingCapture, startTimingCapture, timingSnapshot } from '@/lib/spotify-detector/timing-diagnostics';
import type { Sample, TrackMetadata } from '@/lib/spotify-detector/protocol';
import { registerSpotifyPlayerActions } from '@/lib/spotify-player-actions';
import { refreshLyricsForCurrentTrack } from '@/lib/lyrics-sync';
import { usePlaybackStore } from '@/store/playback-store';
import { useSpotifySessionStore } from '@/store/spotify-session-store';
import { usePlayerTourStore } from '@/store/player-tour-store';
import type { SpotifyBrowserFallbackHandle } from './spotify-browser-fallback';
import { registerNativeRendererReadyResync } from './native/native-renderer-ready-refresh';
import { emitNativeClockDiagnostic, nativeClockCaptureActive } from '@/lib/native-clock-diagnostics';

function hasUsableTitle(title: string) {
  const trimmed = title.trim();
  return !!trimmed && !/^unknown track$/i.test(trimmed);
}

/** Dealer owns detection. Controls and metadata use the native HTTP session. */
export const SpotifyNativeDetector = forwardRef<SpotifyBrowserFallbackHandle>(function SpotifyNativeDetector(_props, ref) {
  const mobile = usePlaybackStore(s => s.playbackMode === 'mobile' && s.connectionStatus !== 'connected');
  const loggedOut = useSpotifySessionStore(s => s.loggedOut);
  const loginVersion = useSpotifySessionStore(s => s.loginVersion);
  const handledLogin = useRef(loginVersion);
  const hydrated = useSpotifySessionStore(s => s.hydrated);
  const mounted = useRef(false);
  const sessionRequest = useRef<{ id: number; controller: AbortController } | null>(null);
  const bearerRejected = useRef(false);
  const lastSample = useRef<Sample | null>(null);
  const lyricsTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lyricsDispatchedRun = useRef(-1);
  const enriched = useRef(new Map<string, TrackMetadata>());
  const enrichmentRun = useRef(0);
  const metadataPending = useRef('');
  const metadataAttempts = useRef(new Map<string, number>());
  const callbacks = useRef({ sample: (_s: Sample) => {}, status: (_s: string) => {},
    sessionNeeded: (_id: number, _bypassCachedBearer = false) => {}, sessionFinished: (_id: number) => {} });
  const detectorRef = useRef<SpotifyDetector | null>(null);
  if (!detectorRef.current) detectorRef.current = new SpotifyDetector({
    httpSession: true,
    health: health => {
      useSpotifyConnectionStore.setState({ health });
      if (health.phase === 'signInRequired' && health.reason === 'sessionChallenge' && !useSpotifySessionStore.getState().loggedOut) {
        useSpotifySessionStore.getState().setSignedIn(false);
        void saveSpotifyBearer(null).catch(() => {});
      }
      schedulePlaybackCommandRefresh();
    },
    sample: s => callbacks.current.sample(s), status: s => callbacks.current.status(s),
    sessionNeeded: (id, bypassCachedBearer) => callbacks.current.sessionNeeded(id, bypassCachedBearer),
    sessionFinished: id => callbacks.current.sessionFinished(id), authenticated: () => {},
    bearerRejected: () => {
      bearerRejected.current = true;
      void saveSpotifyBearer(null).catch(() => {});
    },
    ready: () => {},
  });
  const detector = detectorRef.current;
  const canIngest = useCallback(() => AppState.currentState !== 'background' && mounted.current && !usePlayerTourStore.getState().active && !usePlayerTourStore.getState().pending && !useSpotifySessionStore.getState().loggedOut &&
    usePlaybackStore.getState().playbackMode === 'mobile' && usePlaybackStore.getState().connectionStatus !== 'connected', []);
  const publish = (s: Sample, stage: 'sample-publish' | 'metadata-publish' = 'sample-publish') => {
    if (!canIngest()) return;
    logDevelopmentTiming(stage, s);
    const metadata = enriched.current.get(s.uri);
    const packet = detectorPacket(metadata ? { ...s, title: metadata.title || s.title,
      artist: metadata.artist || s.artist, album: metadata.album || s.album,
      artworkUrl: metadata.artworkUrl || s.artworkUrl } : s);
    const store = usePlaybackStore.getState();
    const beforeMono = __DEV__ && nativeClockCaptureActive() ? performance.now() : null;
    const result = store.ingestPacket(packet, 'mobile');
    if (beforeMono !== null) {
      const after = usePlaybackStore.getState();
      const now = performance.now();
      const beforeProjected = store.anchorPositionMs + (store.isPlaying ? Math.max(0, now - store.anchorMonotonicMs) : 0);
      const afterProjected = after.anchorPositionMs + (after.isPlaying ? Math.max(0, now - after.anchorMonotonicMs) : 0);
      emitNativeClockDiagnostic('store-ingest-result', { publication: stage, rawPosition: s.positionMs,
        playerTimestamp: s.positionTimestampMs, serverTimestamp: s.sourceServerTimestampMs,
        receiptWall: s.positionObservedAt?.wallMs, receiptMono: s.positionObservedAt?.monotonicMs,
        normalizedPosition: packet.positionMs, packetWall: packet.capturedAtMs, playing: s.playing,
        beforeAnchorPosition: store.anchorPositionMs, beforeAnchorMono: store.anchorMonotonicMs,
        afterAnchorPosition: after.anchorPositionMs, afterAnchorMono: after.anchorMonotonicMs,
        beforeProjected, afterProjected, sourceCorrectionMs: afterProjected - beforeProjected,
        sourceIdentityComplete: after.sourceAnchorProof !== null,
        sourceAnchorPreserved: store.sourceAnchorProof !== null &&
          store.sourceAnchorProof?.key === after.sourceAnchorProof?.key &&
          store.anchorPositionMs === after.anchorPositionMs && store.anchorMonotonicMs === after.anchorMonotonicMs,
        trackChanged: result.trackChanged, seekDetected: result.seekDetected, ingestMs: now - beforeMono });
    }
    if (result.trackChanged) {
      logDevelopmentTiming('store-track-change', s);
      enrichmentRun.current++;
      metadataPending.current = '';
      if (lyricsTimer.current !== null) clearTimeout(lyricsTimer.current);
      lyricsTimer.current = null;
      store.setLyricsStatusMessage('Spotify detected. Loading mobile lyrics…');
    }
    const run = enrichmentRun.current;
    const uri = s.uri;
    const ownsSample = () => canIngest() && run === enrichmentRun.current && lastSample.current?.uri === uri &&
      usePlaybackStore.getState().currentTrack?.id === packet.trackId;
    const currentTrack = usePlaybackStore.getState().currentTrack;
    // A complete observation can start lyrics while catalog enrichment runs.
    // Sparse observations pass through here again when enrichment is published.
    if (lyricsTimer.current === null && lyricsDispatchedRun.current !== run && ownsSample() &&
        currentTrack && hasUsableTitle(currentTrack.title) && currentTrack.artist.trim()) {
      const timer = setTimeout(() => {
        if (lyricsTimer.current !== timer) return;
        lyricsTimer.current = null;
        const track = usePlaybackStore.getState().currentTrack;
        if (!ownsSample() || !track || !hasUsableTitle(track.title) || !track.artist.trim()) return;
        lyricsDispatchedRun.current = run;
        void refreshLyricsForCurrentTrack('auto');
      }, 100);
      lyricsTimer.current = timer;
    }
    const needsMetadata = !packet.artist.trim() || !packet.album || !hasUsableTitle(packet.title) || !packet.artworkUrl;
    if ((result.trackChanged || (!metadata && needsMetadata)) && metadataPending.current !== s.uri && (metadataAttempts.current.get(s.uri) ?? 0) < 3) {
      metadataPending.current = s.uri;
      if (metadataAttempts.current.size >= 32) metadataAttempts.current.clear();
      metadataAttempts.current.set(s.uri, (metadataAttempts.current.get(s.uri) ?? 0) + 1);
      // This bearer is scoped for spclient, not the public Web API. Resolve
      // the exact track GID, with no artist-dependent search prerequisite.
      void detector.metadata(uri).then(match => {
        if (!match || !ownsSample()) return;
        if (enriched.current.size >= 32) enriched.current.clear();
        enriched.current.set(uri, match);
        if (lastSample.current) publish(lastSample.current, 'metadata-publish');
      }).catch(error => {
        if (ownsSample()) {
          const message = error instanceof Error ? error.message : 'Spotify metadata lookup failed.';
          if (!usePlaybackStore.getState().currentTrack?.artist) store.setLyricsStatusMessage(`${message} Reconnect Spotify to retry artist lookup.`);
        }
      }).finally(() => {
        if (run === enrichmentRun.current && metadataPending.current === uri) metadataPending.current = '';
      });
    }
  };
  callbacks.current = {
    sample: s => {
      if (!canIngest()) return;
      lastSample.current = s;
      publish(s);
    },
    status: s => {
      if (mounted.current && __DEV__) console.debug('[Spotify detector]', s);
    },
    sessionNeeded: (id, bypassCachedBearer) => {
      if (!mounted.current || useSpotifySessionStore.getState().loggedOut) return;
      sessionRequest.current?.controller.abort();
      const controller = new AbortController();
      sessionRequest.current = { id, controller };
      const { signal } = controller;
      const ownsRequest = () => !signal.aborted && sessionRequest.current?.id === id &&
        !useSpotifySessionStore.getState().loggedOut;
      void (async () => {
        try {
          const routes = resolveSpotifyRoutes(signal);
          // The token verdict can finish the acquisition before route discovery.
          void routes.catch(() => {});
          const bearer = await fetchSpotifyBearer(signal, bearerRejected.current || bypassCachedBearer === true);
          if (!ownsRequest()) return;
          if (!bearer) {
            detector.completeHttpSession(id, null);
            return;
          }
          bearerRejected.current = false;
          useSpotifySessionStore.getState().setSignedIn(true);
          if (!bearer.fromCache) void saveSpotifyBearer(bearer).catch(() => {});
          const endpoints = await routes;
          if (ownsRequest()) detector.completeHttpSession(id, { ...bearer, ...endpoints });
        } catch (error) {
          if (ownsRequest()) detector.failHttpSession(id, error instanceof SpotifySessionRateLimit ? error.response : undefined);
        }
      })();
    },
    sessionFinished: id => {
      if (sessionRequest.current?.id !== id) return;
      sessionRequest.current.controller.abort();
      sessionRequest.current = null;
    },
  };
  const openBrowser = useCallback(() => {
    if (detector.health.phase === 'denied' || detector.health.phase === 'signInRequired') detector.beginSignIn();
    const { status } = useSpotifySessionStore.getState();
    if (status === 'signedOut') { router.push({ pathname: '/explore', params: { action: 'login' } }); return; }
    if (status === 'connecting') { detector.refresh(true); return; }
    void Linking.openURL('https://open.spotify.com/').catch(() => {});
  }, [detector]);
  const runDiagnostics = useCallback(() => {
    if (!__DEV__) return;
    Alert.alert('Spotify timing diagnostics', 'Optional: capture up to 60 seconds and 256 timing records in memory, then share. Device and playback session identities use temporary labels. No playback adjustment is applied.', [
      { text: 'Start capture', onPress: startTimingCapture },
      { text: 'Share capture', onPress: () => { void Share.share({ message: JSON.stringify(timingSnapshot(), null, 2) }).catch(() => {}); } },
      { text: 'Clear', style: 'destructive', onPress: clearTimingCapture },
    ]);
  }, []);
  const sendCommand = useCallback((command: PlaybackCommand | 'toggle') => {
    if (!useSpotifySessionStore.getState().signedIn) { openBrowser(); return; }
    if (canIngest()) submitPlaybackCommand(command);
  }, [canIngest, openBrowser]);
  const resyncPlayback = useCallback(() => { metadataAttempts.current.clear(); detector.refresh(); }, [detector]);
  const reload = useCallback(() => {
    if (!canIngest()) return;
    metadataAttempts.current.clear();
    detector.refresh(true);
  }, [canIngest, detector]);
  useImperativeHandle(ref, () => ({ openBrowser, reload,
    togglePlayPause: () => sendCommand('toggle'), resyncPlayback,
    skipPrevious: () => sendCommand({ type: 'previous' }), skipNext: () => sendCommand({ type: 'next' }),
    seekTo: positionMs => sendCommand({ type: 'seek', positionMs: Math.max(0, positionMs) }), runDiagnostics,
  }), [detector, openBrowser, reload, resyncPlayback, runDiagnostics, sendCommand]);

  useEffect(() => {
    mounted.current = true;
    logDevelopmentLifecycle('cold-mount', { next: AppState.currentState });
    const enrichmentEpoch = enrichmentRun;
    const unregisterTransport = registerPlaybackCommandTransport('mobile', {
      accountVersion: () => detector.playbackAccountVersion,
      canQueue: () => detector.health.session !== 'denied' && detector.health.session !== 'signInRequired',
      read: () => canIngest() ? detector.playbackCommandState : { ready: false },
      requestObservation: () => { if (canIngest()) detector.recheckPlaybackObservation(); },
      send: async command => {
        if (command.type === 'resync') return 'rejected';
        try {
          await detector.control(command, 'queue');
          return 'sent';
        } catch (error) {
          return error instanceof SpotifyControlRejectedError || error instanceof SpotifyPlaybackUnavailableError ? 'rejected' : 'unknown';
        }
      },
    });
    const unregister = registerSpotifyPlayerActions({
      resolveTrackMetadata: id => canIngest() ? detector.metadata(`spotify:track:${id}`) : undefined,
      open: openBrowser, reload, logout: () => {
      sessionRequest.current?.controller.abort();
      detector.clear(); enrichmentRun.current++; enriched.current.clear(); lastSample.current = null;
      metadataAttempts.current.clear(); metadataPending.current = '';
    } });
    return () => {
      mounted.current = false; unregister(); unregisterTransport(); detector.clear(); enrichmentEpoch.current++;
      if (lyricsTimer.current !== null) clearTimeout(lyricsTimer.current);
      lyricsTimer.current = null;
    };
  }, [canIngest, detector, openBrowser, reload]);
  useEffect(() => registerNativeRendererReadyResync({ canResync: canIngest, resyncPlayback }), [canIngest, resyncPlayback]);
  useEffect(() => {
    if (handledLogin.current !== loginVersion) {
      handledLogin.current = loginVersion;
      bearerRejected.current = false;
      detector.restartAfterLogin();
    }
    if (loggedOut) { enrichmentRun.current++; metadataAttempts.current.clear(); metadataPending.current = ''; lastSample.current = null; enriched.current.clear(); }
    const update = (activity = AppState.currentState) => {
      const enabled = hydrated && mobile && !loggedOut && activity !== 'background';
      logDevelopmentLifecycle('observation-policy', { next: activity, enabled, mobile, loggedOut });
      detector.setEnabled(enabled);
    };
    detector.setActivity(AppState.currentState === 'active' ? 'active' : AppState.currentState === 'background' ? 'background' : 'inactive');
    update();
    const unsubscribeNetwork = subscribeSpotifyReachability((hint, path) => detector.setReachability(hint, path));
    let previous = AppState.currentState;
    const sub = AppState.addEventListener('change', next => {
      logDevelopmentLifecycle('app-state', { previous, next });
      previous = next;
      detector.setActivity(next === 'active' ? 'active' : next === 'background' ? 'background' : 'inactive');
      if (next === 'background') detector.setEnabled(false);
      else if (next === 'active') update(next);
    });
    return () => { sub.remove(); unsubscribeNetwork(); detector.setEnabled(false); };
  }, [detector, hydrated, loginVersion, mobile, loggedOut]);

  return null;
});
