import { useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import { WebView, type WebViewProps } from 'react-native-webview';

import {
  isAllowedSpotifyLoginNavigation,
  isTrustedSpotifyWebViewMessageUrl,
  spotifyAuthProbeScript,
  SPOTIFY_WEBVIEW_ORIGIN_WHITELIST,
} from '@/lib/spotify-browser';
import { fetchSpotifyBearer, SPOTIFY_COOKIE_CHECK_URL } from '@/lib/spotify-detector/session';
import { finishSpotifyLogin, prepareSpotifyLogin, useSpotifySessionStore } from '@/store/spotify-session-store';
import { NativeTouchable } from '@/components/ui/native-touchable';
import type { AuthPhase, GuardDecision, TraceScope } from '@/lib/device-diagnostics';

const native = Platform.OS === 'ios' || Platform.OS === 'android';
const LOGIN_URL = `https://accounts.spotify.com/login?continue=${encodeURIComponent(native ? SPOTIFY_COOKIE_CHECK_URL : 'https://open.spotify.com/')}`;
const diagnostics = Platform.OS === 'ios' && typeof process !== 'undefined' &&
  process.env.EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS === '1'
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ? (require('@/lib/device-diagnostics') as typeof import('@/lib/device-diagnostics')) : undefined;

function isLoomIos(): boolean {
  if (Platform.OS !== 'ios') return false;
  // Read the same native setting as the pinned Loom renderer selector.
  const { nativeFabricUIManager } = globalThis as typeof globalThis & {
    nativeFabricUIManager?: { loomSettings?: { jsRenderer?: string } };
  };
  return nativeFabricUIManager?.loomSettings?.jsRenderer === 'loom';
}

function isSpotifyPlayerLoad(url: unknown): boolean {
  // eslint-disable-next-line no-control-regex
  return typeof url === 'string' && !/[\\\s\x00-\x1f\x7f-\x9f]/.test(url) &&
    /^https:\/\/open\.spotify\.com(?::443)?(?:[/?#]|$)/i.test(url);
}

export function SpotifyLoginWebView({ onMessage }: Pick<WebViewProps, 'onMessage'>) {
  const committing = useSpotifySessionStore(state => state.loginCommitting);
  const [generation, setGeneration] = useState(0);
  const [error, setError] = useState(false);
  const [loginRevision, setLoginRevision] = useState<number | null>(null);
  const attempt = useRef(0);
  const completed = useRef(false);
  const verification = useRef<AbortController | null>(null);
  const documentUrl = useRef(LOGIN_URL);
  const trace = useRef<TraceScope<AuthPhase> | undefined>(undefined);
  const documentProbe = useRef({ ordinal: 0, navigation: 0, activated: false, retired: false });
  useEffect(() => {
    let active = true;
    const scope = diagnostics?.getDeviceDiagnostics()?.beginAuth();
    const probe = { ordinal: 0, navigation: 0, activated: false, retired: false };
    documentProbe.current = probe;
    trace.current = scope;
    scope?.record(generation === 0 ? 'prepare-requested' : 'retry');
    const observe = scope && ((phase: AuthPhase) => { if (trace.current === scope) scope.record(phase); });
    void prepareSpotifyLogin(observe).then(revision => {
      if (active) {
        observe?.('prepare-ok');
        observe?.('webview-requested');
        setLoginRevision(revision);
      }
    }).catch(() => {
      if (active) { observe?.('prepare-failed'); setError(true); }
    });
    return () => {
      active = false;
      probe.retired = true;
      if (Platform.OS === 'ios') diagnostics?.activateLoginDiagnostics(scope, false);
      if (useSpotifySessionStore.getState().loginCommitting) return;
      observe?.('attempt-retired');
      if (trace.current === scope) trace.current = undefined;
      attempt.current++;
      verification.current?.abort();
    };
  }, [generation]);
  const retry = () => {
    if (useSpotifySessionStore.getState().loginCommitting) return;
    if (Platform.OS === 'ios') diagnostics?.activateLoginDiagnostics(trace.current, false);
    trace.current?.record('attempt-retired');
    trace.current = undefined;
    documentUrl.current = LOGIN_URL;
    setError(false);
    setLoginRevision(null);
    attempt.current++;
    verification.current?.abort();
    verification.current = null;
    completed.current = false;
    setGeneration(value => value + 1);
  };

  const renderedAttempt = attempt.current;
  const scope = trace.current;
  const record = (phase: AuthPhase) => { if (scope && trace.current === scope) scope.record(phase); };
  const activateProbe = () => {
    if (Platform.OS !== 'ios' || !scope || trace.current !== scope || documentProbe.current.retired || documentProbe.current.activated) return;
    documentProbe.current.activated = true;
    diagnostics?.activateLoginDiagnostics(scope, true);
  };

  return (
    <View style={styles.container}>
      {error && (
        <View style={styles.error}>
          <Text style={styles.message}>Spotify sign-in stopped responding. Retry to open a fresh login page.</Text>
        </View>
      )}
      {loginRevision !== null && <WebView
        key={`spotify-login-${generation}`}
        source={{ uri: LOGIN_URL }}
        originWhitelist={SPOTIFY_WEBVIEW_ORIGIN_WHITELIST}
        injectedJavaScript={native ? undefined : spotifyAuthProbeScript}
        nativeConfig={scope && diagnostics ? { props: {
          ...(Platform.OS === 'ios' ? { testID: `kinesync-login-${scope.token}` } : {}),
          onLayout: (event: LayoutChangeEvent) => {
            activateProbe();
            const layout = event?.nativeEvent?.layout;
            record(diagnostics.layoutPhase(layout?.width, layout?.height));
          },
        } } : undefined}
        onLoadStart={scope ? () => {
          if (trace.current !== scope) return;
          activateProbe();
          documentProbe.current.navigation = Math.min(documentProbe.current.navigation + 1, 1_000_000);
          record('load-start');
        } : undefined}
        onShouldStartLoadWithRequest={({ url, isTopFrame }) => {
          const allowed = isAllowedSpotifyLoginNavigation(url, isTopFrame);
          if (scope) {
            const frame = isTopFrame === true ? 'main' : isTopFrame === false ? 'other' : 'unknown';
            record(`policy-${frame}-${allowed ? 'allow' : 'deny'}`);
          }
          if (allowed && isTopFrame !== false) documentUrl.current = url;
          return allowed;
        }}
        onNavigationStateChange={({ url }) => { documentUrl.current = url; }}
        onLoad={event => {
          record('load-finished');
          let comparedUrl: unknown;
          let reason: GuardDecision = 4;
          if (!native) reason = 0;
          else if (completed.current) reason = 1;
          else if (verification.current) reason = 2;
          else {
            const loom = isLoomIos();
            if (loom || (scope && trace.current === scope)) {
              comparedUrl = event.nativeEvent.url;
              // Cleanup retires the document even when a durable commit keeps the attempt alive.
              if (comparedUrl !== SPOTIFY_COOKIE_CHECK_URL &&
                  (!loom || renderedAttempt !== attempt.current || documentProbe.current.retired ||
                   !isSpotifyPlayerLoad(comparedUrl))) reason = 3;
            } else if (event.nativeEvent.url !== SPOTIFY_COOKIE_CHECK_URL) reason = 3;
          }
          if (scope && trace.current === scope) {
            diagnostics?.recordCookieGuard(scope, event, SPOTIFY_COOKIE_CHECK_URL, reason,
              native, completed.current, verification.current !== null, comparedUrl);
            if (Platform.OS === 'ios' && !documentProbe.current.retired) {
              activateProbe();
              const probe = documentProbe.current;
              const ordinal = probe.ordinal = Math.min(probe.ordinal + 1, 5);
              const navigation = probe.navigation;
              diagnostics?.readLoginDocument(scope, ordinal, () => trace.current === scope &&
                documentProbe.current === probe && !probe.retired && probe.ordinal === ordinal && probe.navigation === navigation);
            }
          }
          if (reason !== 4) {
            record('cookie-check-skipped');
            return;
          }
          record('cookie-check-matched');
          const current = attempt.current;
          // Retain the native event before the asynchronous cookie lookup.
          const message = {
            ...event,
            nativeEvent: { ...event.nativeEvent, data: '{"type":"signedIn","signedIn":true}' },
          };
          const controller = new AbortController();
          verification.current = controller;
          const { signal } = controller;
          void (async () => {
            try {
              const bearer = await fetchSpotifyBearer(signal, true, true, scope ? record : undefined);
              if (attempt.current !== current || signal.aborted) { record('verification-superseded'); return; }
              record(bearer ? 'bearer-present' : 'bearer-empty');
              if (!bearer) { setError(true); return; }
              completed.current = true;
              if (await finishSpotifyLogin(loginRevision, bearer, signal, scope ? record : undefined)) onMessage?.(message);
              else completed.current = false;
            } catch {
              if (attempt.current === current && !signal.aborted) {
                record('verification-failed');
                completed.current = false;
                setError(true);
              }
            } finally {
              if (verification.current === controller) verification.current = null;
            }
          })();
        }}
        sharedCookiesEnabled
        thirdPartyCookiesEnabled
        domStorageEnabled
        javaScriptEnabled
        setSupportMultipleWindows={false}
        onError={() => { record('load-error'); setError(true); }}
        onHttpError={({ nativeEvent }) => {
          if (scope) record(nativeEvent.statusCode >= 400 && nativeEvent.statusCode < 500 ? 'http-4xx' :
            nativeEvent.statusCode >= 500 && nativeEvent.statusCode < 600 ? 'http-5xx' : 'http-other');
          if (nativeEvent.statusCode >= 400) setError(true);
        }}
        onContentProcessDidTerminate={() => { record('process-exited'); setError(true); }}
        onRenderProcessGone={() => { record('process-exited'); setError(true); }}
        onMessage={event => {
          // iOS may omit the message URL. Challenge pages may navigate here,
          // but only Accounts/the player may report a session or token.
          if (native) return;
          const url = event.nativeEvent.url || documentUrl.current;
          if (!url || !isTrustedSpotifyWebViewMessageUrl(url)) return;
          const current = attempt.current;
          let signedIn = false;
          try {
            const payload = JSON.parse(event.nativeEvent.data);
            signedIn = payload.type === 'signedIn' && payload.signedIn === true;
          } catch { /* The consumer validates other messages. */ }
          if (!signedIn) { onMessage?.(event); return; }
          if (verification.current) return;
          const controller = new AbortController();
          verification.current = controller;
          void finishSpotifyLogin(loginRevision, null, controller.signal).then(finished => {
            if (finished) onMessage?.(event);
          }).catch(() => { if (attempt.current === current) setError(true); })
            .finally(() => { if (verification.current === controller) verification.current = null; });
        }}
        style={styles.container}
      />}
      <View style={styles.error}>
        <NativeTouchable accessibilityRole="button" disabled={committing} onPress={retry} style={styles.retry}>
          <Text style={styles.message}>Retry sign-in</Text>
        </NativeTouchable>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1 },
  error: { padding: 16, backgroundColor: '#242424', gap: 12 },
  message: { color: '#FFFFFF' },
  retry: { alignSelf: 'flex-start', padding: 12, backgroundColor: '#454545', borderRadius: 8 },
});
