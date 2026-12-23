import { useEffect, useRef, useState } from 'react';
import { Platform, StyleSheet, Text, View } from 'react-native';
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

const native = Platform.OS === 'ios' || Platform.OS === 'android';
const LOGIN_URL = `https://accounts.spotify.com/login?continue=${encodeURIComponent(native ? SPOTIFY_COOKIE_CHECK_URL : 'https://open.spotify.com/')}`;

function isLoomIos(): boolean {
  if (Platform.OS !== 'ios') return false;
  // Read the same native setting as the pinned Loom renderer selector.
  const { nativeFabricUIManager } = globalThis as typeof globalThis & {
    nativeFabricUIManager?: { loomSettings?: { jsRenderer?: string } };
  };
  return nativeFabricUIManager?.loomSettings?.jsRenderer === 'loom';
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
  useEffect(() => {
    let active = true;
    void prepareSpotifyLogin().then(revision => {
      if (active) setLoginRevision(revision);
    }).catch(() => { if (active) setError(true); });
    return () => {
      active = false;
      if (useSpotifySessionStore.getState().loginCommitting) return;
      attempt.current++;
      verification.current?.abort();
    };
  }, [generation]);
  const retry = () => {
    if (useSpotifySessionStore.getState().loginCommitting) return;
    documentUrl.current = LOGIN_URL;
    setError(false);
    setLoginRevision(null);
    attempt.current++;
    verification.current?.abort();
    verification.current = null;
    completed.current = false;
    setGeneration(value => value + 1);
  };

  // Android reports history changes through onLoadStart. Spotify can append
  // flow_ctx and ubi to the clock URL or land on the player homepage instead.
  // These routes only trigger verification. Never use query values as credentials.
  const renderedAttempt = attempt.current;
  const verifyReturn: NonNullable<WebViewProps['onLoad']> = event => {
    if (renderedAttempt !== attempt.current || !native || loginRevision === null || completed.current || verification.current) return;
    if (event.nativeEvent.url !== SPOTIFY_COOKIE_CHECK_URL) {
      const { url } = event.nativeEvent;
      if ((Platform.OS !== 'android' && !isLoomIos()) || !isAllowedSpotifyLoginNavigation(url, true)) return;
      const destination = new URL(url);
      if (destination.origin !== 'https://open.spotify.com') return;
      const clockReturn = destination.origin + destination.pathname === SPOTIFY_COOKIE_CHECK_URL &&
        /[?&]flow_ctx=[^&]+/.test(destination.search);
      if (destination.pathname !== '/' && !clockReturn) return;
    }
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
        const bearer = await fetchSpotifyBearer(signal, true, true);
        if (attempt.current !== current || signal.aborted) return;
        if (!bearer) { setError(true); return; }
        completed.current = true;
        if (await finishSpotifyLogin(loginRevision, bearer, signal)) onMessage?.(message);
        else completed.current = false;
      } catch {
        if (attempt.current === current && !signal.aborted) {
          completed.current = false;
          setError(true);
        }
      } finally {
        if (verification.current === controller) verification.current = null;
      }
    })();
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
        onShouldStartLoadWithRequest={({ url, isTopFrame }) => {
          const allowed = isAllowedSpotifyLoginNavigation(url, isTopFrame);
          if (allowed && isTopFrame !== false) documentUrl.current = url;
          return allowed;
        }}
        onNavigationStateChange={({ url }) => { documentUrl.current = url; }}
        onLoadStart={Platform.OS === 'android' ? verifyReturn : undefined}
        onLoad={verifyReturn}
        sharedCookiesEnabled
        thirdPartyCookiesEnabled
        domStorageEnabled
        javaScriptEnabled
        setSupportMultipleWindows={false}
        onError={() => setError(true)}
        onHttpError={({ nativeEvent }) => {
          if (nativeEvent.statusCode >= 400) setError(true);
        }}
        onContentProcessDidTerminate={() => setError(true)}
        onRenderProcessGone={() => setError(true)}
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
