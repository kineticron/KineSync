import Ionicons from '@react-native-vector-icons/ionicons';
import { BlurView } from 'expo-blur';
import { memo } from 'react';
import { StyleSheet, Text } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import Animated, { FadeInDown, ReduceMotion } from 'react-native-reanimated';

import type { SpotifySessionStatus } from '@/store/spotify-session-store';
import { MotionPressable } from '@/components/ui/motion-pressable';

const entrance = FadeInDown.duration(380).reduceMotion(ReduceMotion.System);

export const ListeningEmptyState = memo(function ListeningEmptyState({ mobile, connected, spotifySession, onConnect, onSignIn }: {
  mobile: boolean;
  connected: boolean;
  spotifySession: SpotifySessionStatus;
  onConnect: () => void;
  onSignIn: () => void;
}) {
  const needsLogin = mobile && spotifySession === 'signedOut';
  const needsBridge = !mobile && !connected;
  return (
    <ScrollView style={styles.scroll} contentContainerStyle={styles.container} showsVerticalScrollIndicator={false}>
      <Animated.View entering={entrance} style={styles.card}>
        <BlurView pointerEvents="none" intensity={30} tint="dark" style={StyleSheet.absoluteFill} />
        <Ionicons name={needsBridge ? 'desktop-outline' : needsLogin ? 'person-outline' : 'musical-notes-outline'} size={28} color="#FFFFFF" />
        <Text style={styles.title}>
          {needsBridge ? 'Desktop Bridge is not connected' : needsLogin ? 'No Spotify Login' : mobile && spotifySession === 'connecting' ? 'Connecting to Spotify' : 'Play a song on Spotify'}
        </Text>
        {(needsLogin || needsBridge) && (
          <MotionPressable
            accessibilityLabel={needsLogin ? 'Sign in with Spotify' : undefined}
            onPress={needsBridge ? onConnect : onSignIn}
            style={styles.button}>
            <Ionicons name={needsBridge ? 'qr-code-outline' : 'log-in-outline'} size={18} color="#FFFFFF" />
            <Text style={styles.buttonText}>{needsBridge ? 'Scan QR code' : 'Log In'}</Text>
          </MotionPressable>
        )}
      </Animated.View>
    </ScrollView>
  );
});

const styles = StyleSheet.create({
  scroll: { flex: 1 },
  container: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 20, paddingVertical: 16 },
  card: { width: '100%', maxWidth: 320, alignItems: 'center', padding: 22, gap: 18, borderRadius: 24, borderWidth: 1, borderColor: 'rgba(255,255,255,0.18)', backgroundColor: 'rgba(255,255,255,0.04)', overflow: 'hidden' },
  title: { color: '#FFFFFF', fontSize: 21, fontWeight: '600', letterSpacing: -0.4, textAlign: 'center' },
  button: { minHeight: 46, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 9, backgroundColor: 'rgba(255,255,255,0.12)', borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)', borderRadius: 14, paddingHorizontal: 18, paddingVertical: 12 },
  buttonText: { color: '#FFFFFF', fontSize: 14, fontWeight: '600', flexShrink: 1 },
});
