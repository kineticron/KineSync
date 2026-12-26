import Ionicons from '@react-native-vector-icons/ionicons';
import { useEffect } from 'react';
import { Alert, StyleSheet, Text, View } from 'react-native';
import { NativeTouchable } from '@/components/ui/native-touchable';
import Animated, { FadeInUp, FadeOutUp } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { deliverShareFile } from '@/components/share/share-export';
import { MotionPressable as Button } from '@/components/ui/motion-pressable';
import { Design } from '@/constants/design';
import { cancelShareJob, clearShareJob, getShareJob, useShareJob } from '@/lib/share/share-job';

/**
 * A lyrics video being made in the background (lib/share/share-job.ts): a
 * small pill over every screen with its progress and Cancel, then Share or
 * Save once it is ready. Only layout: replacing it changes nothing else.
 */
export function ShareJobPill() {
  const job = useShareJob();
  const insets = useSafeAreaInsets();

  useEffect(() => {
    if (job?.status !== 'failed') return;
    Alert.alert(job.kind === 'picture' ? 'Picture not made' : 'Video not made', job.error ?? 'Something went wrong.');
    clearShareJob();
  }, [job?.status, job?.kind, job?.error]);

  if (!job || job.status === 'failed') return null;
  const ready = job.status === 'ready';
  const what = job.kind === 'picture' ? 'picture' : 'video';

  const deliver = async () => {
    const current = getShareJob();
    if (!current?.uri) return;
    try {
      await deliverShareFile(current.uri, current.kind, current.action);
      clearShareJob();
    } catch (error) {
      Alert.alert('Not shared', error instanceof Error ? error.message : String(error));
    }
  };

  return <Animated.View entering={FadeInUp} exiting={FadeOutUp} pointerEvents="box-none" style={[styles.wrap, { top: insets.top + 8 }]}>
    <View style={styles.pill}>
      <Ionicons name={ready ? 'checkmark-circle' : 'film-outline'} size={18} color={ready ? Design.accent : Design.text} />
      <View style={styles.middle}>
        <Text style={styles.label} numberOfLines={1}>
          {ready ? `Lyrics ${what} ready` : `Making the lyrics ${what}… ${Math.round(job.progress * 100)}%`}
        </Text>
        {ready ? null : <View style={styles.bar}><View style={[styles.fill, { width: `${Math.round(job.progress * 100)}%` }]} /></View>}
      </View>
      {ready ? <Button style={styles.action} onPress={() => void deliver()} accessibilityLabel={job.action === 'save' ? `Save the ${what}` : `Share the ${what}`}>
        <Text style={styles.actionText}>{job.action === 'save' ? 'Save' : 'Share'}</Text>
      </Button> : null}
      <NativeTouchable onPress={cancelShareJob} hitSlop={10} accessibilityLabel={ready ? 'Dismiss' : `Cancel the ${what}`}>
        <Ionicons name="close" size={18} color={Design.text} />
      </NativeTouchable>
    </View>
  </Animated.View>;
}

const styles = StyleSheet.create({
  wrap: { position: 'absolute', left: 16, right: 16, alignItems: 'center', zIndex: 1000, elevation: 1000 },
  pill: { flexDirection: 'row', alignItems: 'center', gap: 10, maxWidth: 420, width: '100%', paddingVertical: 10, paddingHorizontal: 14,
    borderRadius: 22, backgroundColor: Design.surface, borderWidth: StyleSheet.hairlineWidth, borderColor: 'rgba(255,255,255,0.14)',
    shadowColor: '#000', shadowOpacity: 0.35, shadowRadius: 12, shadowOffset: { width: 0, height: 4 } },
  middle: { flex: 1, gap: 6 },
  label: { color: Design.text, fontSize: 14, fontWeight: '700' },
  bar: { height: 4, borderRadius: 2, backgroundColor: 'rgba(255,255,255,0.14)', overflow: 'hidden' },
  fill: { height: '100%', backgroundColor: Design.accent },
  action: { paddingVertical: 6, paddingHorizontal: 14, borderRadius: 14, backgroundColor: Design.accent },
  actionText: { color: Design.accentInk, fontSize: 14, fontWeight: '700' },
});
