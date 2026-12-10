import { Alert, Pressable, StyleSheet, Text, type StyleProp, type ViewStyle } from 'react-native';
import { useEffect } from 'react';
import { File, Paths } from 'expo-file-system';
import { isAvailableAsync, shareAsync } from 'expo-sharing';
import { Design } from '@/constants/design';
import { deviceDiagnostics, exportDeviceDiagnostics } from '@/lib/device-diagnostics';

export function DeviceDiagnosticsButton({ style, spotifyModalVisible }: { style?: StyleProp<ViewStyle>; spotifyModalVisible?: boolean }) {
  useEffect(() => {
    if (!spotifyModalVisible || !deviceDiagnostics) return;
    const trace = deviceDiagnostics.beginAuth();
    trace.record('modal-open');
    return () => trace.record('modal-closed');
  }, [spotifyModalVisible]);
  if (!deviceDiagnostics) return null;
  const recorder = deviceDiagnostics;
  async function share() {
    let file: File | undefined;
    const result = await exportDeviceDiagnostics(recorder, {
      available: isAvailableAsync,
      write: snapshot => {
        file = new File(Paths.cache, 'kinesync-device-diagnostics.json');
        file.create({ overwrite: true });
        file.write(snapshot);
      },
      share: async () => {
        if (!file) throw new Error('Missing diagnostics file');
        await shareAsync(file.uri, { mimeType: 'application/json', UTI: 'public.json' });
      },
      cleanup: () => { if (file?.exists) file.delete(); },
    });
    if (result === 'unavailable' || result === 'failed') {
      Alert.alert('Could not export diagnostics', 'Try again from Bridge settings.');
    }
  }
  return (
    <Pressable accessibilityRole="button" accessibilityLabel="Export diagnostics" onPress={() => void share()} style={[styles.button, style]}>
      <Text style={styles.label}>Export diagnostics</Text>
    </Pressable>
  );
}
const styles = StyleSheet.create({
  button: { minHeight: 44, minWidth: 44, justifyContent: 'center', paddingHorizontal: 8 },
  label: { color: Design.accent, fontSize: 13, fontWeight: '600' },
});
