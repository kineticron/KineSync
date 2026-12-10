import Ionicons from '@react-native-vector-icons/ionicons';
import type { ComponentProps } from 'react';
import { Modal, StyleSheet, Text, View } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { MotionPressable } from '@/components/ui/motion-pressable';
import { cancelSpotifyLogin, useSpotifySessionStore } from '@/store/spotify-session-store';
import { SpotifyLoginWebView } from './spotify-login-webview';

const enabled = typeof process !== 'undefined' &&
  process.env.EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS === '1';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const diagnostics = enabled ? (require('@/lib/device-diagnostics') as typeof import('@/lib/device-diagnostics')) : undefined;
// eslint-disable-next-line @typescript-eslint/no-require-imports
const DiagnosticsButton = enabled ? (require('@/components/ui/device-diagnostics-button') as typeof import('@/components/ui/device-diagnostics-button')).DeviceDiagnosticsButton : undefined;

type SpotifyLoginModalProps = Pick<ComponentProps<typeof SpotifyLoginWebView>, 'onMessage'> & {
  visible: boolean;
  diagnosticStep?: number;
  onClose: () => void;
};

export function SpotifyLoginModal({ visible, onClose, onMessage, diagnosticStep }: SpotifyLoginModalProps) {
  const committing = useSpotifySessionStore(state => state.loginCommitting);
  const requestClose = () => {
    if (cancelSpotifyLogin()) onClose();
  };
  return (
    <Modal
      animationType="slide"
      visible={visible}
      onShow={diagnostics ? () => diagnostics.getDeviceDiagnostics()?.beginAuth().record('modal-shown') : undefined}
      onRequestClose={requestClose}
      supportedOrientations={['portrait', 'landscape-left', 'landscape-right']}
    >
      <GestureHandlerRootView style={styles.root}>
        <SafeAreaProvider>
          <SafeAreaView style={styles.content} edges={['top', 'right', 'bottom', 'left']}>
            <View style={styles.header}>
              <Text style={styles.title}>Sign in with Spotify</Text>
              <MotionPressable
                accessibilityRole="button"
                accessibilityLabel="Close Spotify sign in"
                disabled={committing}
                onPress={requestClose}
                style={styles.closeButton}
              >
                <Ionicons name="close" size={21} color="#FFFFFF" />
              </MotionPressable>
              {DiagnosticsButton && <DiagnosticsButton origin="spotify-modal" step={diagnosticStep} spotifyModalVisible={visible} />}
            </View>
            <SpotifyLoginWebView onMessage={onMessage} />
          </SafeAreaView>
        </SafeAreaProvider>
      </GestureHandlerRootView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    backgroundColor: '#090A11',
  },
  content: {
    flex: 1,
  },
  header: {
    paddingHorizontal: 18,
    paddingVertical: 7,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    backgroundColor: '#11131C',
  },
  title: {
    flexShrink: 1,
    color: '#FFFFFF',
    fontSize: 18,
    fontWeight: '700',
  },
  closeButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
});
