import Ionicons from '@react-native-vector-icons/ionicons';
import { LinearGradient } from 'expo-linear-gradient';
import { fromHex, toHex, brightReveal, backdrop, type HSV } from '@/lib/theme-colors';
import { Asset } from 'expo-asset';
import { BlurView } from 'expo-blur';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  Clipboard,
  KeyboardAvoidingView,
  Platform,
  StyleSheet,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import {
  Gesture,
  GestureDetector,
  GestureHandlerRootView,
  // Gesture.Pan uses the legacy API, so its scroll dependency must use it too.
  LegacyScrollView as ScrollView,
} from 'react-native-gesture-handler';
import { NativeTouchable } from '@/components/ui/native-touchable';
import { SettingsButton, settingsButtonStyles } from '@/components/ui/settings-button';
import { scheduleOnRN } from 'react-native-worklets';
import Animated, { FadeIn, FadeOut, useAnimatedStyle, useSharedValue, withTiming } from 'react-native-reanimated';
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
import { ArtworkBackground, StaticArtworkBackground } from './artwork-background';
import { TopBar } from './top-bar';
import { RustLyricsView } from './rust/rust-lyrics-view';
import { useAlbumColors } from './use-lyric-theme';

const fadeIn = FadeIn.duration(220);
const fadeOut = FadeOut.duration(220);
const cover = require('@/assets/images/R.png');
const steps = ['style', 'size', 'highlight', 'accent', 'dynamic', 'surrounding'] as const;
const labels = [
  'Lyric style',
  'Text size',
  'Highlight color',
  'UI accent',
  'Background',
  'Brightness of inactive lines',
];
const palettes = Object.values(presets);
const art = 'Match album art';
const display = (value: string) => (value === 'native' ? 'Default' : value === 'album' ? art : value);
function Button({
  label,
  onPress,
  selected = false,
  primary = false,
}: {
  label: string;
  onPress: () => void;
  selected?: boolean;
  primary?: boolean;
}) {
  return (
    <SettingsButton onPress={onPress} accessibilityState={{ selected }} style={[s.button, primary && s.primary]}>
      <Text style={[settingsButtonStyles.text, s.center, primary && s.ink]}>{label}</Text>
      {selected && <Ionicons name="checkmark" size={16} color="#FFFFFF" />}
    </SettingsButton>
  );
}

function PercentageSlider({
  label,
  value,
  min,
  max,
  change,
  scrollRef,
}: {
  scrollRef: React.RefObject<ScrollView | null>;
  label: string;
  value: number;
  min: number;
  max: number;
  change: (next: number) => void;
}) {
  const width = useSharedValue(0);
  const fraction = (value - min) / (max - min);
  const progress = useSharedValue(fraction);
  useEffect(() => { progress.value = fraction; }, [fraction, progress]);
  const latest = useRef(change);
  latest.current = change;
  const commit = useCallback((next: number) => latest.current(next), []);
  const gesture = useMemo(() => {
    function move({ x }: { x: number }) {
      'worklet';
      if (width.value <= 0) return;
      const ratio = Math.max(0, Math.min(1, (x - 14) / width.value));
      progress.value = Math.round(ratio * (max - min) / 5) * 5 / (max - min);
    }
    // Move only the compositor layers during a drag. Publish one theme on release.
    function finish(event: { x: number; y: number }, success: boolean) {
      'worklet';
      if (!success || width.value <= 0) {
        progress.value = fraction;
        return;
      }
      move(event);
      scheduleOnRN(commit, min + Math.round(progress.value * (max - min)));
    }
    return Gesture.Race(
      Gesture.Pan()
        .minDistance(0)
        .blocksExternalGesture(scrollRef)
        .onStart(move)
        .onUpdate(move)
        .onEnd(finish),
      Gesture.Tap()
        .blocksExternalGesture(scrollRef)
        .onEnd(finish),
    );
  }, [commit, fraction, max, min, progress, scrollRef, width]);
  const fill = useAnimatedStyle(() => ({ transform: [{ scaleX: progress.value }] }));
  const thumb = useAnimatedStyle(() => ({ transform: [{ translateX: progress.value * width.value }] }));
  return (
    <GestureDetector gesture={gesture}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={label}
        accessibilityValue={{ min, max, now: value, text: value + '%' }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) =>
          change(Math.max(min, Math.min(max, value + (nativeEvent.actionName === 'increment' ? 5 : -5))))
        }
        style={s.slider}
      >
        <View
          style={s.rail}
          onLayout={(e) => {
            width.value = e.nativeEvent.layout.width;
          }}
        >
          <Animated.View style={[s.fill, fill]} />
          <Animated.View style={[s.thumb, thumb]}>
            <BlurView intensity={34} tint="light" style={StyleSheet.absoluteFill} />
          </Animated.View>
        </View>
        <View style={s.ends}>
          <Text style={s.note}>{min}%</Text>
          <Text style={s.note}>{max}%</Text>
        </View>
      </View>
    </GestureDetector>
  );
}

function Swatches({
  field,
  theme,
  change,
}: {
  field: 'highlight' | 'accent' | 'overlay';
  theme: Theme;
  change: (t: Theme) => void;
}) {
  return (
    <View style={[s.row, { paddingHorizontal: 0 }]}>
      {palettes.map((p) => {
        const color = field === 'overlay' ? p.tint : p[field];
        return (
          <SettingsButton
            key={color}
            accessibilityRole="button"
            accessibilityLabel={color}
            accessibilityState={{ selected: theme[field] === color }}
            onPress={() => change({ ...theme, [field]: color })}
            style={s.swatch}
          >
            <View pointerEvents="none" style={[s.color, { backgroundColor: color }]} />
            {theme[field] === color && (
              <Ionicons name="checkmark" size={21} color={field === 'overlay' ? 'white' : '#121621'} />
            )}
          </SettingsButton>
        );
      })}
    </View>
  );
}

function ColorSurface({
  x,
  y,
  update,
  children,
  scrollRef,
}: {
  scrollRef: React.RefObject<ScrollView | null>;
  x: number;
  y?: number;
  update: (x: number, y: number) => void;
  children: React.ReactNode;
}) {
  const bounds = useSharedValue({ width: 0, height: 0 });
  const position = useSharedValue({ x, y: y ?? 0.5 });
  useEffect(() => { position.value = { x, y: y ?? 0.5 }; }, [position, x, y]);
  const latest = useRef(update);
  latest.current = update;
  const commit = useCallback((u: number, v: number) => latest.current(u, v), []);
  const gesture = useMemo(() => {
    function move(e: { x: number; y: number }) {
      'worklet';
      const { width, height } = bounds.value;
      if (!width || !height) return;
      position.value = {
        x: Math.min(1, Math.max(0, e.x / width)),
        y: y === undefined ? 0.5 : Math.min(1, Math.max(0, e.y / height)),
      };
    }
    function finish(event: { x: number; y: number }, success: boolean) {
      'worklet';
      if (!success || !bounds.value.width || !bounds.value.height) {
        position.value = { x, y: y ?? 0.5 };
        return;
      }
      move(event);
      scheduleOnRN(commit, position.value.x, position.value.y);
    }
    return Gesture.Race(
      Gesture.Pan()
        .minDistance(0)
        .blocksExternalGesture(scrollRef)
        .onStart(move)
        .onUpdate(move)
        .onEnd(finish),
      Gesture.Tap()
        .blocksExternalGesture(scrollRef)
        .onEnd(finish),
    );
  }, [bounds, commit, position, scrollRef, x, y]);
  const marker = useAnimatedStyle(() => ({
    transform: [
      { translateX: position.value.x * bounds.value.width },
      { translateY: position.value.y * bounds.value.height },
    ],
  }));
  return (
    <GestureDetector gesture={gesture}>
      <View
        onLayout={(e) => {
          const { width, height } = e.nativeEvent.layout;
          bounds.value = { width, height };
        }}
        style={{ height: y === undefined ? 30 : 124 }}
      >
        <View
          pointerEvents="none"
          style={{
            ...StyleSheet.absoluteFill,
            borderRadius: 15,
            borderWidth: 1,
            borderColor: '#ffffff50',
            overflow: 'hidden',
          }}
        >
          {children}
        </View>
        <Animated.View pointerEvents="none" style={[s.marker, marker]} />
      </View>
    </GestureDetector>
  );
}

function ColorPicker({
  initial,
  label,
  preview,
  confirm,
  cancel,
  scrollRef,
}: {
  scrollRef: React.RefObject<ScrollView | null>;
  initial: string;
  label: string;
  preview: (value: string) => void;
  confirm: (value: string) => void;
  cancel: () => void;
}) {
  const [hex, setHex] = useState(initial);
  const [color, setColor] = useState(() => fromHex(initial));
  function pick(next: HSV) {
    setColor(next);
    const value = toHex(next);
    setHex(value);
    preview(value);
  }
  const value = '#' + hex.trim().replace(/^#/, '').toUpperCase();
  return (
    <>
      <View style={s.row}>
        <Text style={[s.label, s.flex]}>{label}</Text>
        <View style={[s.dot, { backgroundColor: initial }]} />
        <TextInput
          style={[s.input, { width: 110 }]}
          accessibilityLabel="Custom hex color"
          value={hex}
          maxLength={7}
          autoCapitalize="characters"
          autoCorrect={false}
          onChangeText={(raw) => {
            setHex(raw);
            const next = '#' + raw.trim().replace(/^#/, '').toUpperCase();
            if (isHex(next)) {
              setColor(fromHex(next));
              preview(next);
            }
          }}
        />
      </View>
      <ColorSurface scrollRef={scrollRef} x={color.s} y={1 - color.v} update={(s, y) => pick({ ...color, s, v: 1 - y })}>
        <LinearGradient
          style={StyleSheet.absoluteFill}
          colors={['#FFFFFF', toHex({ ...color, s: 1, v: 1 })]}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 0 }}
        />
        <LinearGradient style={StyleSheet.absoluteFill} colors={['#00000000', '#000000']} />
      </ColorSurface>
      <ColorSurface scrollRef={scrollRef} x={color.h} update={(h) => pick({ ...color, h })}>
        <LinearGradient
          style={StyleSheet.absoluteFill}
          colors={['#f00', '#ff0', '#0f0', '#0ff', '#00f', '#f0f', '#f00']}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 0 }}
        />
      </ColorSurface>
      <View style={s.row}>
        <Button label="Cancel" onPress={cancel} />
        <Button
          label="Confirm"
          onPress={() =>
            isHex(value) ? confirm(value) : Alert.alert('Enter a six-digit hex color', 'For example, #FFD36E')
          }
        />
      </View>
    </>
  );
}

// Keep the sample mounted until a real presentation, not merely a loaded track.
function PreviewLyrics({
  active,
  anchor,
  theme,
}: {
  active: boolean;
  anchor: { anchorPositionMs: number; anchorMonotonicMs: number; isPlaying: boolean };
  theme: ReturnType<typeof useAlbumColors>;
}) {
  const [presented, setPresented] = useState(false);
  // The first sample is already visible. Later cues, including loop-back, crossfade.
  const [cue, setCue] = useState<number | null>(null);
  const current = cue ?? 0;
  useEffect(() => {
    if (!active || presented) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function syncLine() {
      const elapsed = anchor.isPlaying ? performance.now() - anchor.anchorMonotonicMs : 0;
      const position = anchor.anchorPositionMs + elapsed;
      const next = DEMO_LYRICS.findIndex(line => line.lineStartTime > position);
      const index = next < 0 ? DEMO_LYRICS.length - 1 : Math.max(0, next - 1);
      setCue(old => (old ?? 0) === index ? old : index);
      if (!anchor.isPlaying || next < 0) return;
      timer = setTimeout(syncLine, Math.ceil(DEMO_LYRICS[next].lineStartTime - position));
    }
    syncLine();
    return () => clearTimeout(timer);
  }, [active, anchor, presented]);
  const blend = useSharedValue(0);
  const previousPresentation = useRef(false);
  useEffect(() => {
    // Start fully readable. Only animate an actual handoff between surfaces.
    if (previousPresentation.current !== presented) {
      previousPresentation.current = presented;
      blend.value = withTiming(presented ? 1 : 0, { duration: 220 });
    }
  }, [blend, presented]);
  const sampleStyle = useAnimatedStyle(() => ({ opacity: 1 - blend.value }));
  // Keep the TextureView drawable while waiting for its first frame on Android.
  const nativeStyle = useAnimatedStyle(() => ({ opacity: Math.max(0.01, blend.value) }));
  return (
    <View style={s.viewport} pointerEvents="none">
      <Animated.View
        style={[StyleSheet.absoluteFill, sampleStyle]}
        accessibilityElementsHidden={presented}
        importantForAccessibility={presented ? 'no-hide-descendants' : 'auto'}
      >
        <Animated.View
          key={current}
          entering={cue === null ? undefined : fadeIn}
          exiting={fadeOut}
          style={[StyleSheet.absoluteFill, s.sample]}
        >
          {[-1, 0, 1].map(offset => {
            const line = DEMO_LYRICS[(current + offset + DEMO_LYRICS.length) % DEMO_LYRICS.length];
            return (
              <Text
                key={offset}
                numberOfLines={2}
                style={{
                  fontSize: (theme.style === 'spicy' ? 29 : 26) * theme.size / 100,
                  fontWeight: theme.style === 'spicy' ? '800' : '700',
                  color: offset === 0 ? theme.highlight : '#FFFFFF',
                  opacity: offset === 0 ? 1 : theme.surrounding / 100,
                }}
              >
                {line.syllables.map(word => word.text).join('')}
              </Text>
            );
          })}
        </Animated.View>
      </Animated.View>
      <Animated.View style={[s.flex, nativeStyle]}>
        <RustLyricsView
          active={active}
          demoLyrics={DEMO_LYRICS}
          demoPlayback={anchor}
          demoDurationMs={TOUR_DURATION_MS}
          demoStyle={theme.style}
          theme={theme.renderer}
          onDemoPresented={setPresented}
          tapToSeekEnabled={false}
        />
      </Animated.View>
    </View>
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
  const scrollRef = useRef<ScrollView>(null);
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
  const [custom, setCustom] = useState<string | null>(null);
  const resolved = useAlbumColors(
    custom && (field === 'highlight' || field === 'accent') ? { ...draft, [field]: custom } : draft,
    Asset.fromModule(cover).uri,
    true,
  );
  const { accent } = resolved;
  const values = [
    draft.style === 'spicy' ? 'Spicy' : 'AMLL',
    draft.size + '%',
    display(draft.highlight),
    display(draft.accent),
    draft.dynamic
      ? 'Dynamic · ' + (draft.overlay === 'native' ? 'No overlay' : draft.overlay)
      : 'Static · Blurred cover',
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
    const background = resolved.coverBackground
      ? backdrop(resolved.coverBackground, next.dynamic, next.overlay)
      : next.tint === 'native'
        ? '#0A0B11'
        : next.tint;
    const poor = (['highlight', 'accent'] as const).filter(
      (k) =>
        isHex(next[k]) &&
        (next[k] !== draft[k] ||
          next.tint !== draft.tint ||
          next.dynamic !== draft.dynamic ||
          next.overlay !== draft.overlay) &&
        contrast(next[k], background) < (k === 'highlight' ? 4.5 : 3),
    );
    if (!poor.length) return setDraft(next);
    Alert.alert('Low contrast', 'The ' + poor.join(' and ') + ' may be hard to see against the background.', [
      { text: 'Cancel', style: 'cancel' },
      { text: 'Keep anyway', onPress: () => setDraft(next) },
    ]);
  }
  function jump(i: number, t = draft) {
    setCustom(null);
    setEntry(t);
    setIndex(i);
    setImporting(false);
  }
  function next(skip = false) {
    const t = skip ? entry : draft;
    setDraft(t);
    jump(editing ? steps.length : index + 1, t);
  }
  const openReview = useCallback(() => {
    setCustom(null);
    setIndex(steps.length);
    setImporting(false);
  }, []);
  const stock = { ...defaultTheme, style: initial.style };
  const draftCode = encodeTheme(draft);
  const selectedPreset = Object.keys(presets).find(name => encodeTheme(presets[name]) === draftCode);
  function togglePlayback() {
    const now = performance.now();
    setAnchor({
      anchorPositionMs:
        (anchor.anchorPositionMs + (anchor.isPlaying ? now - anchor.anchorMonotonicMs : 0)) %
        TOUR_DURATION_MS,
      anchorMonotonicMs: now,
      isPlaying: !anchor.isPlaying,
    });
  }
  const dismiss = (
    <NativeTouchable accessibilityRole="button" accessibilityLabel="Close customization" onPress={close} style={s.icon}>
      <Ionicons name="close" size={22} color="white" />
    </NativeTouchable>
  );
  const preview = (
    <View style={s.flex}>
      <TopBar
        title={TOUR_TRACK.title}
        artist={TOUR_TRACK.artist}
        artworkUrl=""
        accent={accent}
        lyricsTimingMode="karaoke"
        lyricsSource="Demo"
        onMenuPress={openReview}
      />
      <PreviewLyrics active={active} anchor={anchor} theme={resolved} />
    </View>
  );
  return (
    <GestureHandlerRootView style={s.flex}>
      <View style={[s.flex, { backgroundColor: resolved.tint }]}>
        {!review && draft.dynamic && (
          <>
            <ArtworkBackground uri={Asset.fromModule(cover).uri} active={active} playing={anchor.isPlaying} />
            {draft.overlay !== 'native' && (
              <View style={[StyleSheet.absoluteFill, { backgroundColor: draft.overlay + '99' }]} />
            )}
          </>
        )}
        {!draft.dynamic && !review && (
          <StaticArtworkBackground
            uri={Asset.fromModule(cover).uri}
            active={active}
            fallback={resolved.tint}
          />
        )}
        <SafeAreaView style={s.flex}>
          <KeyboardAvoidingView style={s.flex} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
            {review && (
              <View style={s.reviewHeader}>
                <Text style={s.title}>Review</Text>
                {dismiss}
              </View>
            )}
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
                <ScrollView
                  ref={scrollRef}
                  key={custom ? 'picker' : index}
                  keyboardShouldPersistTaps="handled"
                  contentContainerStyle={s.content}
                >
                  <Animated.View entering={fadeIn} style={s.stack}>
                    {review ? (
                      <>
                        <Text style={s.label}>Start with a preset</Text>
                        <Button
                          label="Default"
                          selected={draftCode === encodeTheme(stock)}
                          onPress={() => change(stock)}
                        />
                        <View style={s.wrap}>
                          {Object.entries(presets).map(([name, p]) => (
                            <SettingsButton
                              accessibilityRole="button"
                              key={name}
                              onPress={() => change(p)}
                              accessibilityState={{ selected: name === selectedPreset }}
                              style={s.tile}
                            >
                              <Text style={s.label}>{name}</Text>
                              <View style={[s.dot, { backgroundColor: p.highlight }]} />
                              <Ionicons
                                name={name === selectedPreset ? 'checkmark' : 'musical-note'}
                                color={name === selectedPreset ? 'white' : p.accent}
                                size={16}
                              />
                            </SettingsButton>
                          ))}
                        </View>
                        <View style={s.group}>
                          {steps.map((key, i) => (
                            <NativeTouchable
                              accessibilityRole="button"
                              key={key}
                              style={({ pressed }) => [s.item, pressed && s.pressed]}
                              onPress={() => {
                                setEditing(true);
                                jump(i);
                              }}
                            >
                              <Text style={settingsButtonStyles.text}>{labels[i]}</Text>
                              <Text style={s.note}>{values[i]} ›</Text>
                            </NativeTouchable>
                          ))}
                        </View>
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
                          primary
                          label="Apply theme"
                          onPress={() =>
                            void apply(draft).catch(() =>
                              Alert.alert('Could not save theme', 'Please try again.'),
                            )
                          }
                        />
                      </>
                    ) : custom && (field === 'highlight' || field === 'accent') ? (
                      <ColorPicker
                        scrollRef={scrollRef}
                        initial={custom}
                        label={labels[index]}
                        preview={setCustom}
                        confirm={(value) => {
                          change({ ...draft, [field]: value });
                          setCustom(null);
                        }}
                        cancel={() => setCustom(null)}
                      />
                    ) : (
                      <>
                        <View style={s.heading}>
                          <View style={s.flex}>
                            <Text style={s.title}>{labels[index]}</Text>
                            <Text style={s.note}>{editing ? values[index] : `${index + 1} of ${steps.length}  ·  ${values[index]}`}</Text>
                          </View>
                          <NativeTouchable
                            accessibilityRole="button"
                            accessibilityLabel={anchor.isPlaying ? 'Pause preview' : 'Play preview'}
                            style={s.icon}
                            onPress={togglePlayback}
                          >
                            <Ionicons name={anchor.isPlaying ? 'pause' : 'play'} size={17} color="white" />
                          </NativeTouchable>
                          {dismiss}
                        </View>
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
                          <PercentageSlider
                            scrollRef={scrollRef}
                            label={labels[index]}
                            value={draft[field]}
                            min={field === 'size' ? 80 : 40}
                            max={field === 'size' ? 130 : 90}
                            change={(value) =>
                              setDraft((old) => {
                                if (field === 'surrounding' && !old.explicitBrightness) {
                                  return { ...old, surrounding: value, explicitBrightness: true };
                                }
                                return old[field] === value ? old : { ...old, [field]: value };
                              })
                            }
                          />
                        )}
                        {(field === 'highlight' || field === 'accent') && (
                          <>
                            <Swatches field={field} theme={draft} change={change} />
                            <Button
                              label={art}
                              selected={draft[field] === 'album'}
                              onPress={() => change({ ...draft, [field]: 'album' })}
                            />
                            <Button
                              label="Custom color"
                              onPress={() => setCustom(isHex(draft[field]) ? draft[field] : resolved[field])}
                            />
                            {field === 'highlight' &&
                              isHex(draft.highlight) &&
                              brightReveal(draft.highlight) !== draft.highlight && (
                                <Text style={s.note}>Sung text brightened to {resolved.highlight}</Text>
                              )}
                          </>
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
                            {draft.dynamic ? (
                              <>
                                <Button
                                  label="No overlay"
                                  selected={draft.overlay === 'native'}
                                  onPress={() => change({ ...draft, overlay: 'native' })}
                                />
                                <Swatches field="overlay" theme={draft} change={change} />
                              </>
                            ) : (
                              <Text style={s.note}>A soft, still blur of the album cover.</Text>
                            )}
                          </>
                        )}
                        <View style={s.heading}>
                          <NativeTouchable accessibilityRole="button" style={s.skip} onPress={() => next(true)}>
                            <Text style={s.note}>{editing ? 'Cancel' : 'Skip'}</Text>
                          </NativeTouchable>
                          <Button
                            primary
                            label={editing || index === steps.length - 1 ? 'Review' : 'Continue'}
                            onPress={() => next()}
                          />
                        </View>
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
  viewport: { flex: 1, overflow: 'hidden' },
  sample: { justifyContent: 'center', gap: 16, paddingHorizontal: 24 },
  reviewHeader: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: 22, paddingTop: 12,
  },
  heading: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  icon: { width: 44, height: 44, justifyContent: 'center', alignItems: 'center' },
  skip: { minHeight: 48, paddingHorizontal: 18, justifyContent: 'center' },
  group: { backgroundColor: '#FFFFFF0D', borderRadius: 18, overflow: 'hidden' },
  pressed: { backgroundColor: '#FFFFFF18' },
  button: { flexGrow: 1, flexBasis: 0, paddingHorizontal: 10, gap: 4, justifyContent: 'center' },
  primary: { backgroundColor: '#8FF0C4' },
  ink: { color: '#09271D', fontWeight: '700' },
  center: { textAlign: 'center', flex: 0 },
  label: { fontSize: 14, fontWeight: '600', color: '#FFFFFF' },
  marker: {
    position: 'absolute',
    margin: -10,
    width: 20,
    height: 20,
    borderRadius: 10,
    borderWidth: 3,
    borderColor: 'white',
    boxShadow: '0 1px 5px #0009',
  },
  slider: { paddingTop: 20, paddingHorizontal: 14, minHeight: 68 },
  rail: { height: 7, backgroundColor: '#FFFFFF30', borderRadius: 7, justifyContent: 'center' },
  fill: { transformOrigin: 'left center', height: 7, backgroundColor: '#FFFFFFB8', borderRadius: 7 },
  thumb: {
    position: 'absolute',
    width: 28,
    height: 28,
    marginLeft: -14,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 1.5,
    borderColor: '#FFFFFFDF',
    backgroundColor: '#FFFFFF66',
  },
  ends: { marginTop: 14, flexDirection: 'row', justifyContent: 'space-between' },
  title: { fontSize: 26, fontWeight: '700', color: 'white' },
  note: { color: '#CECED9', fontSize: 14 },
  swatch: {
    width: 34,
    height: 34,
    minHeight: 34,
    borderRadius: 17,
    paddingHorizontal: 0,
    paddingVertical: 0,
    justifyContent: 'center',
  },
  color: { ...StyleSheet.absoluteFill, margin: 2, borderRadius: 16 },
  dot: { width: 10, height: 10, borderRadius: 5 },
  tile: { width: '30%', flexGrow: 1, paddingHorizontal: 4, justifyContent: 'center', gap: 3 },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    minHeight: 48,
    paddingHorizontal: 16,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: '#FFFFFF24',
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
