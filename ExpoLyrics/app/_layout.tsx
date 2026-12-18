import { DarkTheme, ThemeProvider } from 'expo-router/react-navigation';
import { Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import { Platform } from 'react-native';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import 'react-native-reanimated';

import { BridgeProvider } from '@/providers/bridge-provider';
import { Design } from '@/constants/design';
import { usePlayerTourStore } from '@/store/player-tour-store';

const diagnosticsEnabled = typeof process !== 'undefined' && process.env.EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS === '1';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const diagnostics = diagnosticsEnabled ? (require('@/lib/device-diagnostics') as typeof import('@/lib/device-diagnostics')) : undefined;
const witness = diagnostics?.diagnosticWitness('root');
diagnostics?.initializeDeviceDiagnostics();

const appTheme = { ...DarkTheme, colors: { ...DarkTheme.colors, background: Design.background, card: Design.background, primary: Design.accent } };

export const unstable_settings = {
  anchor: '(tabs)',
};

export default function RootLayout() {
  if (witness && !witness.entered) witness.entered = true;
  useEffect(() => {
    const trace = diagnostics?.getDeviceDiagnostics()?.beginPreview();
    trace?.record('root-committed');
    return () => trace?.record('root-unmounted');
  }, []);
  const touring = usePlayerTourStore(state => state.active || state.pending);
  const portraitOnly = usePlayerTourStore(state => state.active || state.pending);
  return (
    <GestureHandlerRootView style={_stableStyle1}>
      <SafeAreaProvider>
        <ThemeProvider value={appTheme}>
          <BridgeProvider>
            <Stack screenOptions={{ orientation: portraitOnly ? 'portrait' : 'default', statusBarHidden: false, statusBarStyle: 'light', contentStyle: { backgroundColor: Design.background } }}>
              <Stack.Screen name="(tabs)" options={{ headerShown: false, gestureEnabled: !touring }} />
              <Stack.Screen name="modal" options={_stableOptions2} />
            </Stack>
          </BridgeProvider>
          {Platform.OS !== 'ios' && <StatusBar style="light" hidden={false} />}
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

// Static native props retain their identity across renders.
const _stableStyle1 = { flex: 1 };
const _stableOptions2 = { presentation: 'modal', title: 'Modal' } as const;
