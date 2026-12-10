import { Alert, Pressable, StyleSheet, Text, type StyleProp, type ViewStyle } from 'react-native';
import { useEffect } from 'react';
import { File, Paths } from 'expo-file-system';
import { isAvailableAsync, shareAsync } from 'expo-sharing';
import { Design } from '@/constants/design';
import { diagnosticBuild, diagnosticsForExport, exportDeviceDiagnostics, getDeviceDiagnostics, probeDiagnosticViews, type ExportOrigin } from '@/lib/device-diagnostics';

export function DeviceDiagnosticsButton({ origin, step, style, spotifyModalVisible }: { origin: ExportOrigin; step?: number; style?: StyleProp<ViewStyle>; spotifyModalVisible?: boolean }) {
  useEffect(() => {
    if (!spotifyModalVisible) return;
    const trace = getDeviceDiagnostics()?.beginAuth();
    trace?.record('modal-open');
    return () => trace?.record('modal-closed');
  }, [spotifyModalVisible]);
  if (!diagnosticBuild) return null;
  async function share() {
    const recorder = diagnosticsForExport();
    if (!recorder) return;
    let file: File | undefined;
    const result = await exportDeviceDiagnostics(recorder, origin, step, {
      probe: probeDiagnosticViews,
      available: isAvailableAsync,
      write: (snapshot, name) => {
        const scratch = new File(Paths.cache, name);
        scratch.create();
        file = scratch;
        file.write(snapshot);
      },
      share: async () => {
        if (!file) throw new Error('Missing diagnostics file');
        await shareAsync(file.uri, { mimeType: 'application/json', UTI: 'public.json' });
      },
      cleanup: () => { if (file?.exists) file.delete(); },
    });
    if (result === 'busy') Alert.alert('Diagnostics are busy', 'Try again after the current capture.');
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
