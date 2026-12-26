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
import {
  fetchSpotifyBearer, resolveSpotifyRoutes, saveSpotifyBearer, spotifyRouteIdentity,
  SpotifyRouteTransportError, SpotifySessionRateLimit, type SpotifyRoutes,
} from '@/lib/spotify-detector/session';
import type { SpotifyHealth } from '@/lib/spotify-detector/health';
import { detectorPacket } from '@/lib/spotify-detector/packet';
import type { Sample, TrackMetadata } from '@/lib/spotify-detector/protocol';
import { registerSpotifyPlayerActions } from '@/lib/spotify-player-actions';
import { refreshLyricsForCurrentTrack } from '@/lib/lyrics-sync';
import { usePlaybackStore } from '@/store/playback-store';
import { useSpotifySessionStore } from '@/store/spotify-session-store';
import { usePlayerTourStore } from '@/store/player-tour-store';
import type { SpotifyBrowserFallbackHandle } from './spotify-browser-fallback';
import { registerNativeRendererReadyResync } from './native/native-renderer-ready-refresh';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const developmentTimingLog = typeof __DEV__ !== 'undefined' && __DEV__ ? require('@/lib/spotify-detector/development-timing-log') as typeof import('@/lib/spotify-detector/development-timing-log') : null;

// eslint-disable-next-line @typescript-eslint/no-require-imports
const nativeClockDiagnostics = typeof __DEV__ !== 'undefined' && __DEV__ ? require('@/lib/native-clock-diagnostics') as typeof import('@/lib/native-clock-diagnostics') : null;

const runDiagnostics = __DEV__ ? () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { clearTimingCapture, startTimingCapture, timingSnapshot } = require('@/lib/spotify-detector/timing-diagnostics') as typeof import('@/lib/spotify-detector/timing-diagnostics');
  Alert.alert('Spotify timing diagnostics', 'Optional: capture up to 60 seconds and 256 timing records in memory, then share. Device and playback session identities use temporary labels. No playback adjustment is applied.', [
    { text: 'Start capture', onPress: startTimingCapture },
    { text: 'Share capture', onPress: () => { void Share.share({ message: JSON.stringify(timingSnapshot(), null, 2) }).catch(() => {}); } },
    { text: 'Clear', style: 'destructive', onPress: clearTimingCapture },
  ]);
} : undefined;

function hasUsableTitle(title: string) {
  const trimmed = title.trim();
  return !!trimmed && !/^unknown track$/i.test(trimmed);
}

const ROUTE_FALLBACK_MAX_AGE_MS = 5 * 60_000;
type SessionRequest = {
  id: number; controller: AbortController; stage: 'bearer' | 'routes' | 'observer'; settled: boolean;
};
type ObservedRoutes = {
  endpoints: SpotifyRoutes; identity: string; loginVersion: number; verifiedAt: number; used: boolean;
};

function logSession(event: 'acquire' | 'retry' | 'cancel' | 'fail' | 'handoff', activity: SpotifyHealth['appActivity'],
  request: SessionRequest | null, outcome?: string) {
  if (__DEV__) console.debug('[Spotify session]', {
    event, captureId: request?.id ?? null, nativeActivity: AppState.currentState, detectorActivity: activity,
    pendingStage: request?.stage ?? null, outcome,
  });
}

/** Dealer owns detection. Controls and metadata use the native HTTP session. */
export const SpotifyNativeDetector = forwardRef<SpotifyBrowserFallbackHandle>(function SpotifyNativeDetector(_props, ref) {
  const mobile = usePlaybackStore(s => s.playbackMode === 'mobile' && s.connectionStatus !== 'connected');
  const loggedOut = useSpotifySessionStore(s => s.loggedOut);
  const loginVersion = useSpotifySessionStore(s => s.loginVersion);
  const handledLogin = useRef(loginVersion);
  const hydrated = useSpotifySessionStore(s => s.hydrated);
  const mounted = useRef(false);
  const sessionRequest = useRef<SessionRequest | null>(null);
  const observedRoutes = useRef<ObservedRoutes | null>(null);
  const offeredRoutes = useRef<{ endpoints: SpotifyRoutes; loginVersion: number } | null>(null);
  const awaitingObservation = useRef<{
    endpoints: SpotifyRoutes; loginVersion: number; identity: string; generation: number;
  } | null>(null);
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
      if (health.session === 'signInRequired' || health.session === 'denied') {
        observedRoutes.current = null;
        awaitingObservation.current = null;
      }
      if (health.phase === 'signInRequired' && health.reason === 'sessionChallenge' && !useSpotifySessionStore.getState().loggedOut) {
        useSpotifySessionStore.getState().setSignedIn(false);
        void saveSpotifyBearer(null).catch(() => {});
      }
      schedulePlaybackCommandRefresh();
    },
    sample: s => callbacks.current.sample(s), status: s => callbacks.current.status(s),
    sessionNeeded: (id, bypassCachedBearer) => callbacks.current.sessionNeeded(id, bypassCachedBearer),
    sessionFinished: id => callbacks.current.sessionFinished(id),
    authenticated: token => {
      const offered = offeredRoutes.current;
      const current = detectorRef.current;
      awaitingObservation.current = offered && current ? {
        // The installed session opens its Dealer socket in the next generation.
        ...offered, identity: spotifyRouteIdentity(token), generation: current.health.generation + 1,
      } : null;
    },
    bearerRejected: () => {
      bearerRejected.current = true;
      observedRoutes.current = null;
      awaitingObservation.current = null;
      void saveSpotifyBearer(null).catch(() => {});
    },
    ready: () => {
      const candidate = awaitingObservation.current;
      if (!candidate) return;
      awaitingObservation.current = null;
      const current = detectorRef.current?.health;
      const auth = useSpotifySessionStore.getState();
      if (mounted.current && current?.observerConfirmed && current.generation === candidate.generation &&
          !auth.loggedOut && auth.loginVersion === candidate.loginVersion) {
        observedRoutes.current = { ...candidate, verifiedAt: Date.now(), used: false };
      }
    },
  });
  const detector = detectorRef.current;
  const canIngest = useCallback(() => AppState.currentState !== 'background' && mounted.current && !usePlayerTourStore.getState().active && !usePlayerTourStore.getState().pending && !useSpotifySessionStore.getState().loggedOut &&
    usePlaybackStore.getState().playbackMode === 'mobile' && usePlaybackStore.getState().connectionStatus !== 'connected', []);
  const publish = (s: Sample, stage: 'sample-publish' | 'metadata-publish' = 'sample-publish') => {
    if (!canIngest()) return;
    if (__DEV__) developmentTimingLog?.logDevelopmentTiming(stage, s);
    const metadata = enriched.current.get(s.uri);
    const packet = detectorPacket(metadata ? { ...s, title: metadata.title || s.title,
      artist: metadata.artist || s.artist, album: metadata.album || s.album,
      artworkUrl: metadata.artworkUrl || s.artworkUrl } : s);
    const store = usePlaybackStore.getState();
    const beforeMono = __DEV__ && nativeClockDiagnostics?.nativeClockCaptureActive() ? performance.now() : null;
    const result = store.ingestPacket(packet, 'mobile');
    if (beforeMono !== null) {
      const after = usePlaybackStore.getState();
      const now = performance.now();
      const beforeProjected = store.anchorPositionMs + (store.isPlaying ? Math.max(0, now - store.anchorMonotonicMs) : 0);
      const afterProjected = after.anchorPositionMs + (after.isPlaying ? Math.max(0, now - after.anchorMonotonicMs) : 0);
      nativeClockDiagnostics?.emitNativeClockDiagnostic('store-ingest-result', { publication: stage, rawPosition: s.positionMs,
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
      if (__DEV__) developmentTimingLog?.logDevelopmentTiming('store-track-change', s);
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
      const auth = useSpotifySessionStore.getState();
      if (!mounted.current || auth.loggedOut) return;
      sessionRequest.current?.controller.abort();
      const controller = new AbortController();
      const request: SessionRequest = { id, controller, stage: 'bearer', settled: false };
      sessionRequest.current = request;
      const { signal } = controller;
      const ownsRequest = () => !request.settled && !signal.aborted && sessionRequest.current === request &&
        mounted.current && !useSpotifySessionStore.getState().loggedOut &&
        useSpotifySessionStore.getState().loginVersion === auth.loginVersion;
      const failRequest = (error: unknown, outcome = 'request-failed') => {
        if (!ownsRequest()) return;
        request.settled = true;
        const rateLimit = error instanceof SpotifySessionRateLimit;
        logSession('fail', detector.health.appActivity, request, rateLimit ? 'rate-limit' : outcome);
        detector.failHttpSession(id, rateLimit ? error.response : undefined);
      };
      logSession('acquire', detector.health.appActivity, request);
      void (async () => {
        let routeFailure: string | undefined;
        try {
          const routes = resolveSpotifyRoutes(signal);
          // Apply an owned cooldown even while bearer acquisition is pending.
          // Other route failures still wait for the bearer verdict below.
          void routes.catch(error => {
            if (error instanceof SpotifySessionRateLimit) failRequest(error);
          });
          const bearer = await fetchSpotifyBearer(signal, bearerRejected.current || bypassCachedBearer === true);
          if (!ownsRequest()) return;
          if (!bearer) {
            request.settled = true;
            logSession('fail', detector.health.appActivity, request, 'sign-in');
            detector.completeHttpSession(id, null);
            return;
          }
          bearerRejected.current = false;
          useSpotifySessionStore.getState().setSignedIn(true);
          if (!bearer.fromCache) void saveSpotifyBearer(bearer).catch(() => {});
          request.stage = 'routes';
          let endpoints: SpotifyRoutes;
          let freshRoutes = true;
          try {
            endpoints = await routes;
          } catch (error) {
            if (!ownsRequest()) return;
            if (!(error instanceof SpotifyRouteTransportError)) throw error;
            routeFailure = `${error.stage}-${error.reason}`;
            const previous = observedRoutes.current;
            const health = detector.health;
            if (!previous || previous.used || !canIngest() || AppState.currentState !== 'active' ||
                health.appActivity !== 'active' || health.reachability === 'offline') throw error;
            const age = Date.now() - previous.verifiedAt;
            if (age < 0 || age >= ROUTE_FALLBACK_MAX_AGE_MS || previous.loginVersion !== auth.loginVersion ||
                previous.identity !== spotifyRouteIdentity(bearer.token)) {
              observedRoutes.current = null;
              throw error;
            }
            previous.used = true;
            endpoints = previous.endpoints;
            freshRoutes = false;
          }
          if (!ownsRequest()) return;
          request.stage = 'observer';
          request.settled = true;
          logSession('handoff', detector.health.appActivity, request, freshRoutes ? 'discovered' : 'route-fallback');
          // Only the synchronous authenticated callback can associate this
          // discovery with the installed generation. Ready confirms observation.
          offeredRoutes.current = freshRoutes ? { endpoints, loginVersion: auth.loginVersion } : null;
          try { detector.completeHttpSession(id, { ...bearer, ...endpoints }); }
          finally { offeredRoutes.current = null; }
        } catch (error) {
          failRequest(error, routeFailure);
        }
      })();
    },
    sessionFinished: id => {
      if (sessionRequest.current?.id !== id) return;
      if (!sessionRequest.current.settled) logSession('cancel', detector.health.appActivity, sessionRequest.current);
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
  const sendCommand = useCallback((command: PlaybackCommand | 'toggle') => {
    if (!useSpotifySessionStore.getState().signedIn) { openBrowser(); return; }
    if (canIngest()) submitPlaybackCommand(command);
  }, [canIngest, openBrowser]);
  const resyncPlayback = useCallback(() => { metadataAttempts.current.clear(); detector.refresh(); }, [detector]);
  const updateObservationPolicy = useCallback((activity = AppState.currentState) => {
    const auth = useSpotifySessionStore.getState();
    const playback = usePlaybackStore.getState();
    const mobile = playback.playbackMode === 'mobile' && playback.connectionStatus !== 'connected';
    const enabled = auth.hydrated && mobile && !auth.loggedOut && activity !== 'background';
    if (__DEV__) developmentTimingLog?.logDevelopmentLifecycle('observation-policy', { next: activity, enabled, mobile, loggedOut: auth.loggedOut });
    detector.setEnabled(enabled);
  }, [detector]);
  const reload = useCallback(() => {
    const health = detector.health;
    logSession('retry', health.appActivity, sessionRequest.current);
    if (!canIngest() || !useSpotifySessionStore.getState().hydrated) return;
    if (AppState.currentState !== 'active') {
      if (health.appActivity === 'inactive' && health.phase === 'renewingSession' && !sessionRequest.current) {
        useSpotifyConnectionStore.setState({ health: { ...health, phase: 'suspended', reason: 'suspended', session: 'unknown' } });
      }
      return;
    }
    metadataAttempts.current.clear();
    if (health.appActivity === 'inactive' || health.appActivity === 'background') {
      // Enable while acquisition is still gated by activity, then resume once.
      updateObservationPolicy('active');
      detector.setActivity('active');
      return;
    }
    detector.refresh(true);
  }, [canIngest, detector, updateObservationPolicy]);
  useImperativeHandle(ref, () => ({ openBrowser, reload,
    togglePlayPause: () => sendCommand('toggle'), resyncPlayback,
    skipPrevious: () => sendCommand({ type: 'previous' }), skipNext: () => sendCommand({ type: 'next' }),
    seekTo: positionMs => sendCommand({ type: 'seek', positionMs: Math.max(0, positionMs) }),
    ...(__DEV__ ? { runDiagnostics } : {}),
  }), [detector, openBrowser, reload, resyncPlayback, sendCommand]);

  useEffect(() => {
    mounted.current = true;
    if (__DEV__) developmentTimingLog?.logDevelopmentLifecycle('cold-mount', { next: AppState.currentState });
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
      observedRoutes.current = null; awaitingObservation.current = null;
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
      observedRoutes.current = null; awaitingObservation.current = null;
      detector.restartAfterLogin();
    }
    if (loggedOut) {
      observedRoutes.current = null; awaitingObservation.current = null;
      enrichmentRun.current++; metadataAttempts.current.clear(); metadataPending.current = ''; lastSample.current = null; enriched.current.clear();
    }
    detector.setActivity(AppState.currentState === 'active' ? 'active' : AppState.currentState === 'background' ? 'background' : 'inactive');
    updateObservationPolicy();
    const unsubscribeNetwork = subscribeSpotifyReachability((hint, path) => detector.setReachability(hint, path));
    let previous = AppState.currentState;
    const sub = AppState.addEventListener('change', next => {
      if (__DEV__) developmentTimingLog?.logDevelopmentLifecycle('app-state', { previous, next });
      previous = next;
      detector.setActivity(next === 'active' ? 'active' : next === 'background' ? 'background' : 'inactive');
      if (next === 'background') detector.setEnabled(false);
      else if (next === 'active') updateObservationPolicy(next);
    });
    return () => { sub.remove(); unsubscribeNetwork(); detector.setEnabled(false); };
  }, [detector, hydrated, loginVersion, mobile, loggedOut, updateObservationPolicy]);

  return null;
});
