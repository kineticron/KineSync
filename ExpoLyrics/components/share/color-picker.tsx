import { LinearGradient } from 'expo-linear-gradient';
import { useEffect, useRef, useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View, type GestureResponderEvent } from 'react-native';

import { GestureModal } from '@/components/ui/gesture-modal';
import { MotionPressable as Button } from '@/components/ui/motion-pressable';
import { NativeTouchable } from '@/components/ui/native-touchable';
import { Design } from '@/constants/design';
import { hexToHsv, hsvToHex, isLightHex, normalizeHex, type Hsv } from '@/lib/share/colors';

const HUES = ['#FF0000', '#FFFF00', '#00FF00', '#00FFFF', '#0000FF', '#FF00FF', '#FF0000'] as const;

/**
 * Any colour, for the share screen's text and the colour behind the lyrics:
 * drag in the square for how vivid and how bright, along the bar for the hue,
 * or type a hex code. The colour is only used when Done is pressed.
 */
export function ColorPicker({ open, title, value, onDone, onClose }: {
  open: boolean; title: string; value: string; onDone: (hex: string) => void; onClose: () => void;
}) {
  const [hsv, setHsv] = useState<Hsv>(() => hexToHsv(value));
  const [typed, setTyped] = useState(value);
  // Each time it opens, start from the colour in use.
  useEffect(() => {
    if (!open) return;
    setHsv(hexToHsv(value));
    setTyped(value);
  }, [open, value]);
  const hex = hsvToHex(hsv);
  const pick = (next: Hsv) => { setHsv(next); setTyped(hsvToHex(next)); };

  const square = useRef({ width: 1, height: 1 });
  const bar = useRef(1);
  const onSquare = (event: GestureResponderEvent) => {
    const { locationX, locationY } = event.nativeEvent;
    pick({ h: hsv.h, s: clamp(locationX / square.current.width), v: 1 - clamp(locationY / square.current.height) });
  };
  const onBar = (event: GestureResponderEvent) => pick({ ...hsv, h: clamp(event.nativeEvent.locationX / bar.current) * 359.9 });
  const typedHex = normalizeHex(typed);

  return <GestureModal visible={open} transparent animationType="fade" onRequestClose={onClose}>
    <NativeTouchable style={styles.scrim} onPress={onClose} accessibilityLabel="Close the colour picker" />
    <KeyboardAvoidingView pointerEvents="box-none" style={styles.bottom} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
    <ScrollView style={styles.sheet} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.head}>
        <Text style={[styles.title, styles.flex]}>{title}</Text>
        <View style={[styles.preview, { backgroundColor: hex }]} />
      </View>
      <View style={styles.square} onLayout={(event) => { square.current = event.nativeEvent.layout; }}
        onStartShouldSetResponder={() => true} onMoveShouldSetResponder={() => true} onResponderTerminationRequest={() => false}
        onResponderGrant={onSquare} onResponderMove={onSquare}
        accessibilityRole="adjustable" accessibilityLabel={`Colour ${hex}: drag for how vivid and how bright`}>
        <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: hsvToHex({ h: hsv.h, s: 1, v: 1 }) }]} />
        <LinearGradient pointerEvents="none" style={StyleSheet.absoluteFill} colors={['#FFFFFF', 'rgba(255,255,255,0)']} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} />
        <LinearGradient pointerEvents="none" style={StyleSheet.absoluteFill} colors={['rgba(0,0,0,0)', '#000000']} start={{ x: 0, y: 0 }} end={{ x: 0, y: 1 }} />
        <View pointerEvents="none" style={[styles.knob, { left: `${hsv.s * 100}%`, top: `${(1 - hsv.v) * 100}%`, borderColor: isLightHex(hex) ? '#111111' : '#FFFFFF' }]} />
      </View>
      <View style={styles.bar} onLayout={(event) => { bar.current = event.nativeEvent.layout.width; }}
        onStartShouldSetResponder={() => true} onMoveShouldSetResponder={() => true} onResponderTerminationRequest={() => false}
        onResponderGrant={onBar} onResponderMove={onBar}
        accessibilityRole="adjustable" accessibilityLabel={`Hue ${Math.round(hsv.h)} degrees`}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={(event) => pick({ ...hsv, h: (hsv.h + (event.nativeEvent.actionName === 'increment' ? 10 : 350)) % 360 })}>
        <LinearGradient pointerEvents="none" style={[StyleSheet.absoluteFill, styles.barFill]} colors={HUES} start={{ x: 0, y: 0 }} end={{ x: 1, y: 0 }} />
        <View pointerEvents="none" style={[styles.barKnob, { left: `${(hsv.h / 360) * 100}%` }]} />
      </View>
      <View style={styles.row}>
        <Text style={styles.label}>Hex</Text>
        <TextInput style={[styles.input, styles.flex, !typedHex && styles.inputBad]} value={typed} autoCapitalize="characters" autoCorrect={false}
          onChangeText={(text) => { setTyped(text); const parsed = normalizeHex(text); if (parsed) setHsv(hexToHsv(parsed)); }}
          maxLength={7} placeholder="#FF8800" placeholderTextColor={Design.muted} accessibilityLabel="Colour as a hex code" />
      </View>
      <View style={styles.row}>
        <Button style={[styles.button, styles.flex]} onPress={onClose}><Text style={styles.buttonText}>Cancel</Text></Button>
        <Button style={[styles.button, styles.primary, styles.flex]} disabled={!typedHex} onPress={() => onDone(hex)}><Text style={styles.primaryText}>Done</Text></Button>
      </View>
    </ScrollView>
    </KeyboardAvoidingView>
  </GestureModal>;
}

const clamp = (value: number) => Math.max(0, Math.min(1, value));

const styles = StyleSheet.create({
  scrim: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.55)' },
  bottom: { flex: 1, justifyContent: 'flex-end' },
  content: { padding: 18, paddingBottom: 34, gap: 14 },
  sheet: { flexGrow: 0, maxHeight: '95%', borderTopLeftRadius: 22, borderTopRightRadius: 22, backgroundColor: Design.surface },
  head: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  title: { color: Design.text, fontSize: 17, fontWeight: '700' },
  flex: { flex: 1 },
  preview: { width: 36, height: 36, borderRadius: 18, borderWidth: 1, borderColor: 'rgba(255,255,255,0.3)' },
  square: { height: 190, borderRadius: 14, overflow: 'hidden' },
  knob: { position: 'absolute', width: 24, height: 24, marginLeft: -12, marginTop: -12, borderRadius: 12, borderWidth: 3 },
  bar: { height: 28, justifyContent: 'center' },
  barFill: { borderRadius: 14 },
  barKnob: { position: 'absolute', top: -2, width: 14, height: 32, marginLeft: -7, borderRadius: 7, borderWidth: 3, borderColor: '#FFFFFF', backgroundColor: 'transparent' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  label: { color: Design.muted, fontSize: 14, fontWeight: '600' },
  input: { minHeight: 42, paddingHorizontal: 12, color: Design.text, fontSize: 15, borderRadius: 12, borderWidth: 1, borderColor: 'rgba(255,255,255,0.15)', backgroundColor: 'rgba(3,8,15,0.4)' },
  inputBad: { borderColor: '#FFB4A8' },
  button: { minHeight: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(255,255,255,0.08)' },
  buttonText: { color: Design.text, fontSize: 15, fontWeight: '600' },
  primary: { backgroundColor: Design.accent },
  primaryText: { color: Design.accentInk, fontSize: 15, fontWeight: '700' },
});
