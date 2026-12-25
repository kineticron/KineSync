import Ionicons from '@react-native-vector-icons/ionicons';
import { Asset } from 'expo-asset';
import { BlurView } from 'expo-blur';

import { useEffect, useState } from 'react';
import {
  Alert,
  AppState,
  Clipboard,
  Image,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import { GestureHandlerRootView, ScrollView } from 'react-native-gesture-handler';
import { MotionPressable as Pressable } from '@/components/ui/motion-pressable';
import Animated, { FadeIn } from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';
import { DEMO_LYRICS } from '@/lib/onboarding-demo-lyrics';
import {
  contrast,
  defaultTheme,
  decodeTheme,
  encodeTheme,
  isHex,
  presets,
  type Theme,
} from '@/lib/lyric-theme';
import { TOUR_DURATION_MS, TOUR_TRACK } from '@/store/player-tour-store';
import { ArtworkBackground } from './artwork-background';
import { RustLyricsView } from './rust/rust-lyrics-view';
import { useAlbumColors } from './use-lyric-theme';

const cover = require('@/assets/images/R.png');
const steps = ['style', 'size', 'highlight', 'accent', 'dynamic', 'surrounding'] as const;
const labels = [
  'Lyric style',
  'Text size',
  'Highlight color',
  'UI accent',
  'Background',
  'Surrounding lines',
];
const palettes = Object.values(presets);
const art = 'Match album art';
const display = (value: string) => (value === 'native' ? 'Default' : value === 'album' ? art : value);
function Button({
  label,
  onPress,
  selected = false,
  plain = false,
}: {
  label: string;
  onPress: () => void;
  selected?: boolean;
  plain?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [s.button, plain && s.plain, selected && s.selected, pressed && s.pressed]}
    >
      <Text style={[s.label, selected && s.ink]}>{label}</Text>
    </Pressable>
  );
}

function Swatches({
  field,
  theme,
  change,
}: {
  field: 'highlight' | 'accent' | 'tint';
  theme: Theme;
  change: (t: Theme) => void;
}) {
  return (
    <View style={[s.row, { paddingHorizontal: 0 }]}>
      {palettes.map((p) => {
        const color = p[field];
        return (
          <Pressable
            key={color}
            accessibilityRole="button"
            accessibilityLabel={color}
            accessibilityState={{ selected: theme[field] === color }}
            onPress={() => change({ ...theme, [field]: color })}
            style={[s.swatch, { backgroundColor: color }]}
          >
            {theme[field] === color && (
              <Ionicons name="checkmark" size={21} color={field === 'tint' ? 'white' : '#121621'} />
            )}
          </Pressable>
        );
      })}
    </View>
  );
}

function ColorChoice({
  field,
  theme,
  change,
}: {
  field: 'highlight' | 'accent';
  theme: Theme;
  change: (t: Theme) => void;
}) {
  const [hex, setHex] = useState('');
  return (
    <>
      <Swatches field={field} theme={theme} change={change} />
      <Button
        label={art}
        selected={theme[field] === 'album'}
        onPress={() => change({ ...theme, [field]: 'album' })}
      />
      <View style={s.row}>
        <TextInput
          accessibilityLabel="Custom hex color"
          placeholder="#RRGGBB"
          placeholderTextColor="#ADACBC"
          style={[s.input, s.flex]}
          value={hex}
          maxLength={7}
          autoCapitalize="characters"
          autoCorrect={false}
          onChangeText={setHex}
        />
        <Button
          label="Use custom"
          onPress={() => {
            const value = '#' + hex.trim().replace(/^#/, '').toUpperCase();
            if (!isHex(value)) return Alert.alert('Enter a six-digit hex color', 'For example, #FFD36E');
            change({ ...theme, [field]: value });
          }}
        />
      </View>
    </>
  );
}

export function ThemeEditor({
  initial,
  close,
  apply,
}: {
  initial: Theme;
  close: () => void;
  apply: (t: Theme) => Promise<void>;
}) {
  const [draft, setDraft] = useState(initial);
  const [entry, setEntry] = useState(initial);
  const [index, setIndex] = useState(0);
  const [editing, setEditing] = useState(false);
  const [code, setCode] = useState('');
  const [importing, setImporting] = useState(false);
  const [active, setActive] = useState(AppState.currentState === 'active');
  const [anchor, setAnchor] = useState(() => ({
    anchorPositionMs: 0,
    anchorMonotonicMs: performance.now(),
    isPlaying: true,
  }));
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  const review = index === steps.length;
  const field = steps[index];
  const resolved = useAlbumColors(draft, Asset.fromModule(cover).uri);
  const { accent } = resolved;
  const values = [
    draft.style === 'spicy' ? 'Spicy' : 'AMLL',
    draft.size + '%',
    display(draft.highlight),
    display(draft.accent),
    (draft.dynamic ? 'Dynamic' : 'Static') + ' · ' + display(draft.tint),
    draft.surrounding + '%',
  ];
  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (review || !active || !anchor.isPlaying) return;
    const timer = setTimeout(
      () => setAnchor({ anchorPositionMs: 0, anchorMonotonicMs: performance.now(), isPlaying: true }),
      Math.max(0, TOUR_DURATION_MS - anchor.anchorPositionMs - performance.now() + anchor.anchorMonotonicMs),
    );
    return () => clearTimeout(timer);
  }, [active, anchor, review]);
  function change(next: Theme) {
    const poor = (['highlight', 'accent'] as const).filter(
      (k) =>
        isHex(next[k]) &&
        (next[k] !== draft[k] || next.tint !== draft.tint) &&
        contrast(next[k], next.tint === 'native' ? '#0A0B11' : next.tint) < (k === 'highlight' ? 10 : 6),
    );
    if (!poor.length) return setDraft(next);
    Alert.alert('Low contrast', 'The ' + poor.join(' and ') + ' may be hard to see against this tint.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Keep anyway', onPress: () => setDraft(next) },
    ]);
  }
  function jump(i: number, t = draft) {
    setEntry(t);
    setIndex(i);
    setImporting(false);
  }
  function next(skip = false) {
    const t = skip ? entry : draft;
    setDraft(t);
    jump(editing ? steps.length : index + 1, t);
  }
  const preview = (
    <View style={s.flex}>
      <View style={s.row}>
        <Image source={cover} style={s.cover} />
        <View style={s.flex}>
          <Text style={[s.label, { color: accent }]}>{TOUR_TRACK.title}</Text>
          <Text style={{ color: accent }}>{TOUR_TRACK.artist}</Text>
        </View>
        <Ionicons name="mic" size={20} color={accent} />
        <Pressable
          hitSlop={10}
          accessibilityLabel={anchor.isPlaying ? 'Pause preview' : 'Play preview'}
          onPress={() => {
            const now = performance.now();
            setAnchor({
              anchorPositionMs:
                (anchor.anchorPositionMs + (anchor.isPlaying ? now - anchor.anchorMonotonicMs : 0)) %
                TOUR_DURATION_MS,
              anchorMonotonicMs: now,
              isPlaying: !anchor.isPlaying,
            });
          }}
        >
          <Ionicons name={anchor.isPlaying ? 'pause' : 'play'} size={28} color={accent} />
        </Pressable>
      </View>
      <View style={s.flex}>
        <RustLyricsView
          active={active && !review}
          demoLyrics={DEMO_LYRICS}
          demoPlayback={anchor}
          demoDurationMs={TOUR_DURATION_MS}
          demoStyle={draft.style}
          theme={
            draft.highlight === 'native' && draft.surrounding === 60
              ? { size: draft.size, highlight: '', surrounding: 60 }
              : resolved
          }
          tapToSeekEnabled={false}
        />
      </View>
    </View>
  );
  return (
    <GestureHandlerRootView style={s.flex}>
      <View style={[s.flex, { backgroundColor: resolved.tint }]}>
        {!review && draft.dynamic && (
          <>
            <ArtworkBackground uri={Asset.fromModule(cover).uri} active={active} playing={anchor.isPlaying} />
            {draft.tint !== 'native' && (
              <View style={[StyleSheet.absoluteFill, { backgroundColor: draft.tint + '99' }]} />
            )}
          </>
        )}
        <SafeAreaView style={s.flex}>
          <KeyboardAvoidingView style={s.flex} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
            <View style={s.row}>
              <Button plain label="Close" onPress={close} />
              {!review && (
                <>
                  <Button plain label="Skip" onPress={() => next(true)} />
                  <Text style={s.note}>
                    {index + 1} / {steps.length}
                  </Text>
                  <Button plain label="Review" onPress={() => jump(steps.length)} />
                </>
              )}
              {review && <Text style={s.title}>Review</Text>}
            </View>
            <View style={[s.flex, landscape && s.horizontal]}>
              {!review && preview}
              <BlurView
                intensity={42}
                tint="dark"
                style={[
                  s.panel,
                  (review || landscape) && s.flex,
                  !review && !landscape && { maxHeight: height * 0.52 },
                ]}
              >
                <ScrollView key={index} keyboardShouldPersistTaps="handled" contentContainerStyle={s.content}>
                  <Animated.View entering={FadeIn.duration(220)} style={s.stack}>
                    {review ? (
                      <>
                        <Text style={s.label}>Start with a preset</Text>
                        <Button
                          label="Default"
                          onPress={() => change({ ...defaultTheme, style: initial.style })}
                        />
                        <View style={s.wrap}>
                          {Object.entries(presets).map(([name, p]) => (
                            <Pressable
                              accessibilityRole="button"
                              key={name}
                              onPress={() => change(p)}
                              style={[s.tile, { backgroundColor: p.tint, borderColor: p.accent }]}
                            >
                              <Text style={[s.label, { color: p.highlight }]}>{name}</Text>
                              <Ionicons name="musical-note" color={p.accent} size={16} />
                            </Pressable>
                          ))}
                        </View>
                        {steps.map((key, i) => (
                          <Pressable
                            accessibilityRole="button"
                            key={key}
                            style={s.item}
                            onPress={() => {
                              setEditing(true);
                              jump(i);
                            }}
                          >
                            <Text style={s.label}>{labels[i]}</Text>
                            <Text style={s.note}>{values[i]} ›</Text>
                          </Pressable>
                        ))}
                        <View style={s.row}>
                          <Button label="Import" onPress={() => setImporting(!importing)} />
                          <Button
                            label="Copy code"
                            onPress={() => {
                              try {
                                Clipboard.setString(encodeTheme(draft));
                                Alert.alert('Theme code copied');
                              } catch {
                                Alert.alert('Copy this code', encodeTheme(draft));
                              }
                            }}
                          />
                        </View>
                        {importing && (
                          <>
                            <TextInput
                              style={s.input}
                              autoCapitalize="none"
                              autoCorrect={false}
                              placeholder="Paste KS1 code"
                              placeholderTextColor="#BBB"
                              onChangeText={setCode}
                              value={code}
                            />
                            <Button
                              label="Load theme"
                              onPress={() => {
                                try {
                                  change(decodeTheme(code));
                                  setImporting(false);
                                } catch (error) {
                                  Alert.alert('Could not import', String((error as Error).message));
                                }
                              }}
                            />
                          </>
                        )}
                        <Button
                          selected
                          label="Apply theme"
                          onPress={() =>
                            void apply(draft).catch(() =>
                              Alert.alert('Could not save theme', 'Please try again.'),
                            )
                          }
                        />
                      </>
                    ) : (
                      <>
                        <Text style={s.title}>{labels[index]}</Text>
                        <Text style={s.note}>{values[index]}</Text>
                        {field === 'style' && (
                          <View style={s.row}>
                            {(['spicy', 'amll'] as const).map((style) => (
                              <Button
                                key={style}
                                label={style === 'amll' ? 'AMLL' : 'Spicy'}
                                selected={draft.style === style}
                                onPress={() => change({ ...draft, style })}
                              />
                            ))}
                          </View>
                        )}
                        {(field === 'size' || field === 'surrounding') && (
                          <View style={s.row}>
                            {[-5, 5].map((delta) => (
                              <Button
                                key={delta}
                                label={delta > 0 ? '+ 5%' : '− 5%'}
                                onPress={() => {
                                  const [lo, hi] = field === 'size' ? [80, 130] : [40, 75];
                                  change({
                                    ...draft,
                                    [field]: Math.min(hi, Math.max(lo, draft[field] + delta)),
                                  });
                                }}
                              />
                            ))}
                          </View>
                        )}
                        {(field === 'highlight' || field === 'accent') && (
                          <ColorChoice field={field} theme={draft} change={change} />
                        )}
                        {field === 'dynamic' && (
                          <>
                            <View style={s.row}>
                              {[true, false].map((dynamic) => (
                                <Button
                                  key={String(dynamic)}
                                  label={dynamic ? 'Dynamic' : 'Static'}
                                  selected={draft.dynamic === dynamic}
                                  onPress={() => change({ ...draft, dynamic })}
                                />
                              ))}
                            </View>
                            <Swatches field="tint" theme={draft} change={change} />
                          </>
                        )}
                        <Button
                          selected
                          label={editing || index === 5 ? 'Review' : 'Continue'}
                          onPress={() => next()}
                        />
                      </>
                    )}
                  </Animated.View>
                </ScrollView>
              </BlurView>
            </View>
          </KeyboardAvoidingView>
        </SafeAreaView>
      </View>
    </GestureHandlerRootView>
  );
}

const s = StyleSheet.create({
  flex: { flex: 1 },
  horizontal: { flexDirection: 'row' },
  stack: { gap: 14 },
  content: { padding: 18 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 10,
    minHeight: 46,
  },
  wrap: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  panel: {
    overflow: 'hidden',
    borderRadius: 26,
    margin: 12,
    backgroundColor: '#10121B99',
    borderColor: '#FFFFFF26',
    borderWidth: 1,
  },
  cover: { width: 46, height: 46, borderRadius: 12 },
  button: {
    borderRadius: 18,
    backgroundColor: '#FFFFFF19',
    paddingHorizontal: 14,
    minHeight: 46,
    justifyContent: 'center',
    alignItems: 'center',
    flexGrow: 1,
  },
  plain: { backgroundColor: 'transparent', flexGrow: 0, paddingHorizontal: 9 },
  selected: { backgroundColor: '#A8F0CF' },
  pressed: { opacity: 0.6 },
  label: { fontSize: 15, fontWeight: '600', color: '#F8F8FE' },
  ink: { color: '#08251E' },
  title: { fontSize: 26, fontWeight: '700', color: 'white' },
  note: { color: '#CECED9', fontSize: 14 },
  swatch: {
    width: 32,
    height: 32,
    borderRadius: 16,
    borderColor: '#FFFFFF55',
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tile: {
    width: '30%',
    flexGrow: 1,
    minHeight: 56,
    borderRadius: 16,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
  },
  item: {
    minHeight: 42,
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: '#FFFFFF35',
    flexWrap: 'wrap',
  },
  input: {
    paddingHorizontal: 14,
    borderRadius: 14,
    minHeight: 46,
    backgroundColor: '#FFFFFF15',
    color: 'white',
    fontSize: 16,
  },
});
