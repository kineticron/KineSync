import Ionicons from '@react-native-vector-icons/ionicons';
import { useEffect, useState } from 'react';
// eslint-disable-next-line @typescript-eslint/no-restricted-imports -- this screen's own buttons predate the rule; its Modals are GestureModals, so gesture-handler buttons work in them too
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { GestureModal } from '@/components/ui/gesture-modal';
import { MotionPressable as Button } from '@/components/ui/motion-pressable';
import { Design } from '@/constants/design';
import type { LyricsFileFormat } from '@/lib/lyrics-file-export';
import type { LrcAdLibs, LrcTiming } from '@/lib/lyrics-lrc-export';

/**
 * Choose how to export lyrics: TTML (everything, as KineSync and Spicy Lyrics
 * read it) or LRC (line, word or syllable timing, ad-libs as bracketed lines
 * or left out). Only collects the choice; lib/lyrics-file-export.ts writes the
 * file. The last choice is remembered while the app is open.
 */
let lastChoice: LyricsFileFormat = { kind: 'ttml' };

const TIMINGS: { value: LrcTiming; label: string; hint: string }[] = [
  { value: 'syllable', label: 'Syllable by syllable', hint: 'Enhanced LRC, a time before each syllable.' },
  { value: 'word', label: 'Word by word', hint: 'Enhanced LRC, a time before each word.' },
  { value: 'line', label: 'Lines only', hint: 'Plain LRC, for players without word timing.' },
];

function Radio({ on, label, hint, onPress }: { on: boolean; label: string; hint?: string; onPress: () => void }) {
  return <Pressable onPress={onPress} style={styles.row} accessibilityRole="radio" accessibilityState={{ checked: on }}>
    <Ionicons name={on ? 'radio-button-on' : 'radio-button-off'} size={22} color={on ? Design.accent : Design.muted} />
    <View style={styles.flex}>
      <Text style={styles.label}>{label}</Text>
      {hint ? <Text style={styles.hint}>{hint}</Text> : null}
    </View>
  </Pressable>;
}

export function ExportFormatSheet({ visible, onClose, onExport, busy = false }: {
  visible: boolean;
  onClose: () => void;
  onExport: (format: LyricsFileFormat) => void;
  busy?: boolean;
}) {
  const [kind, setKind] = useState<'ttml' | 'lrc'>(lastChoice.kind);
  const [timing, setTiming] = useState<LrcTiming>(lastChoice.kind === 'lrc' ? lastChoice.timing : 'word');
  const [adLibs, setAdLibs] = useState<LrcAdLibs>(lastChoice.kind === 'lrc' ? lastChoice.adLibs : 'lines');
  useEffect(() => {
    if (!visible) return;
    setKind(lastChoice.kind);
    if (lastChoice.kind === 'lrc') { setTiming(lastChoice.timing); setAdLibs(lastChoice.adLibs); }
  }, [visible]);

  const exportNow = () => {
    const format: LyricsFileFormat = kind === 'lrc' ? { kind, timing, adLibs } : { kind: 'ttml' };
    lastChoice = format;
    onExport(format);
  };

  return <GestureModal visible={visible} transparent animationType="fade" onRequestClose={busy ? undefined : onClose}>
    <Pressable style={styles.backdrop} onPress={busy ? undefined : onClose}>
      <Pressable style={styles.sheet}>
        <Text style={styles.title}>Export lyrics</Text>
        <Radio on={kind === 'ttml'} label="TTML" hint="Everything: word and syllable timing, ad-libs, duets, translations. For KineSync and Spicy Lyrics." onPress={() => setKind('ttml')} />
        <Radio on={kind === 'lrc'} label="LRC" hint="For other players. Ad-libs show as normal lines, since LRC has no smaller ad-lib layer." onPress={() => setKind('lrc')} />
        {kind === 'lrc' ? <View style={styles.options}>
          <Text style={styles.section}>Timing</Text>
          {TIMINGS.map((choice) => <Radio key={choice.value} on={timing === choice.value} label={choice.label} hint={choice.hint} onPress={() => setTiming(choice.value)} />)}
          <Text style={styles.section}>Ad-libs</Text>
          <Radio on={adLibs === 'lines'} label="Own lines, in brackets" onPress={() => setAdLibs('lines')} />
          <Radio on={adLibs === 'drop'} label="Leave out" onPress={() => setAdLibs('drop')} />
        </View> : null}
        <View style={styles.buttons}>
          <Button style={[styles.secondary, styles.flex]} onPress={onClose} disabled={busy}><Text style={styles.label}>Cancel</Text></Button>
          <Button style={[styles.primary, styles.flex, busy && styles.disabled]} onPress={exportNow} disabled={busy}>
            <Ionicons name="share-outline" size={18} color={Design.accentInk} />
            <Text style={styles.primaryText}>{busy ? 'Exporting…' : 'Export'}</Text>
          </Button>
        </View>
      </Pressable>
    </Pressable>
  </GestureModal>;
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' },
  sheet: { margin: 12, padding: 16, gap: 6, borderRadius: 24, backgroundColor: Design.surface, borderWidth: 1, borderColor: Design.border },
  title: { color: Design.text, fontSize: 17, fontWeight: '700', marginBottom: 6 },
  section: { color: Design.muted, fontSize: 12, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.6, marginTop: 8 },
  options: { marginLeft: 32, gap: 2 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 },
  flex: { flex: 1 },
  label: { color: Design.text, fontSize: 14, fontWeight: '600' },
  hint: { color: Design.muted, fontSize: 12, marginTop: 2 },
  buttons: { flexDirection: 'row', gap: 8, marginTop: 10 },
  primary: { minHeight: 48, paddingHorizontal: 14, borderRadius: 16, backgroundColor: Design.accent, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 },
  primaryText: { color: Design.accentInk, fontSize: 14, fontWeight: '700' },
  secondary: { minHeight: 48, paddingHorizontal: 14, borderRadius: 16, backgroundColor: 'rgba(255,255,255,0.06)', borderWidth: 1, borderColor: Design.border, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 },
  disabled: { opacity: 0.45 },
});
