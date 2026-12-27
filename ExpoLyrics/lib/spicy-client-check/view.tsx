import { useSyncExternalStore } from 'react';
import { Alert, Linking, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { spicyCheck } from './index';
import { host, paneHtml, paneOrigin } from './pane';

const source = { html: paneHtml, baseUrl: host };
const docs = 'https://github.com/Spikerko/spicy-lyrics/blob/main/docs/';

export function SpicyConsent({ enabled, change }: { enabled: boolean; change: (on: boolean) => void }) {
  return <View style={styles.settings}>
    <Text style={styles.body}>
      Share your current Spotify access token with Spicy Lyrics for this session. It can access your account until the token expires. Verification uses a Cloudflare check.
    </Text>
    <View style={styles.links}>
      <Text accessibilityRole="link" style={styles.link} onPress={() => Linking.openURL(docs + 'terms.md')}>Terms</Text>
      <Text accessibilityRole="link" style={styles.link} onPress={() => Linking.openURL(docs + 'privacy.md')}>Privacy</Text>
      <Pressable accessibilityRole="switch" accessibilityState={{ checked: enabled }}
        accessibilityLabel="Spicy community syncs" style={[styles.toggle, enabled && styles.on]}
        onPress={() => enabled ? change(false) : Alert.alert(
          'Enable Spicy community syncs?',
          'I agree to the Spicy Lyrics Terms of Service and acknowledge the Privacy Policy. I allow KineSync to share my current Spotify access token with api.spicylyrics.org.',
          [{ text: 'Cancel', style: 'cancel' }, { text: 'Agree and enable', onPress: () => change(true) }],
        )}>
        <Text style={styles.heading}>{enabled ? 'Enabled' : 'Enable'}</Text>
      </Pressable>
    </View>
  </View>;
}

export function SpicyVerification() {
  const pane = useSyncExternalStore(spicyCheck.subscribe, spicyCheck.snapshot);
  const insets = useSafeAreaInsets();
  if (!pane) return null;
  const { WebView } = require('react-native-webview') as typeof import('react-native-webview');
  const fail = () => spicyCheck.receive(pane.id, 4);
  return <View style={[styles.card, { top: insets.top + 12 }, !pane.visible && styles.hidden]}
    pointerEvents={pane.visible ? 'auto' : 'none'} accessibilityElementsHidden={!pane.visible}
    importantForAccessibility={pane.visible ? 'auto' : 'no-hide-descendants'}>
    <View style={styles.row}>
      <Text style={styles.heading}>Verify for Spicy Lyrics</Text>
      <Pressable accessibilityRole="button" hitSlop={12} onPress={spicyCheck.skip}>
        <Text style={styles.link}>Skip</Text>
      </Pressable>
    </View>
    <View style={styles.frame}>
      {/* Android incognito clears the entire app's WebView cookie jar. */}
      <WebView key={pane.id} source={source} incognito={Platform.OS === 'ios'} cacheEnabled={false} scrollEnabled={false}
        webviewDebuggingEnabled={false} allowFileAccess={false} javaScriptCanOpenWindowsAutomatically={false}
        onOpenWindow={() => {}} onError={fail} onContentProcessDidTerminate={fail} onRenderProcessGone={fail}
        onShouldStartLoadWithRequest={nav => nav.url === host || nav.url === 'about:blank' ||
          (!nav.isTopFrame && (nav.url.startsWith(paneOrigin + '/') || nav.url.startsWith('https://challenges.cloudflare.com/')))}
        onMessage={({ nativeEvent }) => {
          if (nativeEvent.url !== host || nativeEvent.data.length > 8300) return;
          try {
            const message = JSON.parse(nativeEvent.data);
            if (Array.isArray(message)) spicyCheck.receive(pane.id, message[0], message[1]);
          } catch { fail(); }
        }} />
    </View>
  </View>;
}

const styles = StyleSheet.create({
  card: { position: 'absolute', alignSelf: 'center', zIndex: 9999, elevation: 16, padding: 10, backgroundColor: '#172321', borderRadius: 18 },
  hidden: { transform: [{ translateX: -5000 }], elevation: 0 },
  frame: { width: 300, height: 65, overflow: 'hidden', borderRadius: 8 },
  row: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 5, height: 40 },
  settings: { gap: 10, paddingVertical: 8 },
  links: { flexDirection: 'row', alignItems: 'center', gap: 18 },
  link: { color: '#88E6CA', fontSize: 15, paddingVertical: 8 },
  toggle: { marginLeft: 'auto', backgroundColor: '#364743', paddingHorizontal: 14, paddingVertical: 10, borderRadius: 20 },
  on: { backgroundColor: '#17664F' },
  heading: { color: 'white', fontWeight: '600', fontSize: 15 },
  body: { color: '#D1DBD9', fontSize: 14, lineHeight: 20 },
});
