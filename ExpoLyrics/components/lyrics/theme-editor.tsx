import Ionicons from '@react-native-vector-icons/ionicons';
import { LinearGradient } from 'expo-linear-gradient';
import { fromHex, toHex, brightReveal, backdrop, type HSV } from '@/lib/theme-colors';
import { Asset } from 'expo-asset';
import { BlurView, BlurTargetView } from 'expo-blur';
import { useAndroidBlurTarget } from './use-android-blur-target';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Alert,
  AppState,
  Clipboard,
  Image,
  KeyboardAvoidingView,
  Modal,
  Platform,
  StyleSheet,
  Switch,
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
import Animated, {
  cancelAnimation,
  useReducedMotion,
  Easing,
  FadeIn,
  FadeInDown,
  FadeOut,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withSpring,
  withTiming,
} from 'react-native-reanimated';
import { SafeAreaView } from 'react-native-safe-area-context';
import { DEMO_LYRICS } from '@/lib/onboarding-demo-lyrics';
import {
  ACCENT_SWATCHES,
  HIGHLIGHT_SWATCHES,
  OVERLAY_SWATCHES,
  contrast,
  defaultTheme,
  decodeTheme,
  encodeTheme,
  isHex,
  presetDescriptions,
  presets,
  type Theme,
} from '@/lib/lyric-theme';
import {
  deleteCustomTheme,
  loadCustomThemes,
  renameCustomTheme,
  saveCustomTheme,
  type SavedTheme,
} from '@/lib/custom-themes';
import { TOUR_DURATION_MS, TOUR_TRACK } from '@/store/player-tour-store';
import { ArtworkBackground, StaticArtworkBackground } from './artwork-background';
import { TopBar } from './top-bar';
import { RustLyricsView } from './rust/rust-lyrics-view';
import {
  confirmFrameDecoded,
  frameKey,
  hasSharedFrameKey,
  invalidateFrame,
  markFrameSaved,
  MAX_FRAME_ENTRIES,
  pruneFrames,
  recordFrame,
  shouldCaptureDurable,
  type BuiltinPresetId,
  type CardData,
  type Frames,
} from '@/lib/preset-frames';
import {
  deletePresetFrame,
  getBundledPresetFrame,
  hydratePresetFrames,
  prefetchPresetFrames,
  savePresetFrame,
} from '@/lib/preset-frame-cache';
import { useAlbumColors, useAlbumSample, resolveAlbumColors } from './use-lyric-theme';

const fadeIn = FadeIn.duration(220);
const fadeOut = FadeOut.duration(180);
const cover = require('@/assets/images/R.png');
const steps = ['style', 'size', 'translation', 'highlight', 'accent', 'dynamic', 'surrounding'] as const;
const labels = [
  'Lyric style',
  'Text size',
  'Translation options',
  'Highlight color',
  'UI accent',
  'Background',
  'Brightness of inactive lines',
];
const stepIcons = [
  'text-outline',
  'resize-outline',
  'language-outline',
  'color-wand-outline',
  'sparkles-outline',
  'layers-outline',
  'contrast-outline',
] as const;

export const SWITCH_TRACK_COLOR = { false: '#47534F', true: '#8FF0C4' } as const;
const art = 'Match album art';
const display = (value: string) => (value === 'native' ? 'Default' : value === 'album' ? art : value);

export function GlassButton({
  label,
  icon,
  onPress,
  selected = false,
  subtle = false,
  showCheck = true,
  accessibilityLabel,
}: {
  label: string;
  icon?: React.ComponentProps<typeof Ionicons>['name'];
  onPress: () => void;
  selected?: boolean;
  subtle?: boolean;
  showCheck?: boolean;
  accessibilityLabel?: string;
}) {
  return (
    <SettingsButton
      onPress={onPress}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ selected }}
      style={[
        s.button,
        subtle && s.buttonSubtle,
        selected && s.buttonSelected,
      ]}
    >
      {icon && <Ionicons name={icon} size={16} color={selected ? '#FFFFFF' : 'rgba(255,255,255,0.82)'} />}
      <Text style={[settingsButtonStyles.text, s.center, selected && s.selectedText]}>{label}</Text>
      {selected && showCheck && <Ionicons name="checkmark" size={15} color="#FFFFFF" />}
    </SettingsButton>
  );
}

/** Glassy button with a smooth animated shining border sweep (used for Apply theme). */
export function ShinyApplyButton({
  label,
  onPress,
  icon = 'checkmark-circle-outline',
  disabled = false,
}: {
  label: string;
  onPress: () => void;
  icon?: React.ComponentProps<typeof Ionicons>['name'];
  disabled?: boolean;
}) {
  const [bounds, setBounds] = useState({ width: 0, height: 50 });
  const side = Math.ceil(Math.hypot(bounds.width, bounds.height)) + 2;
  const reduceMotion = useReducedMotion();
  const angle = useSharedValue(0);
  const scale = useSharedValue(1);
  useEffect(() => {
    if (reduceMotion) return;
    angle.value = withRepeat(
      withTiming(1, { duration: 3200, easing: Easing.linear }),
      -1,
      false,
    );
    return () => cancelAnimation(angle);
  }, [angle, reduceMotion]);
  const shineStyle = useAnimatedStyle(() => ({
    transform: [{ rotate: `${angle.value * 360}deg` }],
  }));
  const pressStyle = useAnimatedStyle(() => ({
    transform: [{ scale: scale.value }],
  }));
  return (
    <Animated.View onLayout={event => setBounds(event.nativeEvent.layout)} style={[s.applyOuter, disabled && s.applyDisabled, pressStyle]}>
      <Animated.View pointerEvents="none" style={[{
        position: 'absolute', width: side, height: side,
        left: (bounds.width - side) / 2, top: (bounds.height - side) / 2,
      }, shineStyle]}>
        <LinearGradient
          colors={[
            'rgba(255,255,255,0.06)',
            'rgba(255,255,255,0.18)',
            'rgba(255,255,255,0.92)',
            'rgba(255,255,255,0.18)',
            'rgba(255,255,255,0.06)',
          ]}
          locations={[0, 0.36, 0.5, 0.64, 1]}
          start={{ x: 0, y: 0.5 }}
          end={{ x: 1, y: 0.5 }}
          style={s.applyShineGradient}
        />
      </Animated.View>
      <NativeTouchable
        accessibilityRole="button"
        accessibilityLabel={label}
        disabled={disabled}
        onPressIn={() => {
          scale.value = withSpring(0.975, { damping: 18, stiffness: 320 });
        }}
        onPressOut={() => {
          scale.value = withSpring(1, { damping: 16, stiffness: 280 });
        }}
        onPress={onPress}
        style={s.applyInner}
      >
        <BlurView intensity={Platform.OS === 'android' ? 18 : 40} tint="dark" style={StyleSheet.absoluteFill} />
        <LinearGradient
          colors={['rgba(255,255,255,0.16)', 'rgba(255,255,255,0.06)']}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={StyleSheet.absoluteFill}
        />
        <Ionicons name={icon} size={18} color="#FFFFFF" />
        <Text style={s.applyText}>{label}</Text>
      </NativeTouchable>
    </Animated.View>
  );
}

/** Show the position of the current panel, including on revisit. */
function TourProgressBar({
  current,
  total,
}: {
  current: number;
  total: number;
}) {
  const ratio = Math.max(0, Math.min(1, current / total));
  const fill = useSharedValue(ratio);
  const pulse = useSharedValue(1);
  const sheen = useSharedValue(-1);

  useEffect(() => {
    fill.value = withSpring(ratio, { damping: 14, stiffness: 150, mass: 0.7 });
    pulse.value = withSequence(
      withTiming(1.06, { duration: 120 }),
      withSpring(1, { damping: 10, stiffness: 260 }),
    );
    sheen.value = -1;
    sheen.value = withTiming(1.6, { duration: 750, easing: Easing.out(Easing.cubic) });
  }, [current, fill, pulse, ratio, sheen]);

  const fillStyle = useAnimatedStyle(() => ({
    width: `${Math.min(100, Math.max(0, fill.value * 100))}%`,
  }));
  const countStyle = useAnimatedStyle(() => ({
    transform: [{ scale: pulse.value }],
  }));
  const sheenStyle = useAnimatedStyle(() => ({
    transform: [{ translateX: sheen.value * 160 }],
  }));

  return (
    <View
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel="Customization tour"
      accessibilityValue={{ min: 1, now: current, max: total, text: `Panel ${current} of ${total}` }}
      style={s.progressWrap}
    >
      <Animated.Text style={[s.progressCount, countStyle]}>{current} of {total}</Animated.Text>
      <View style={s.progressTrack}>
        <Animated.View style={[s.progressFill, fillStyle]}>
          <Animated.View pointerEvents="none" style={[s.progressSheen, sheenStyle]}>
            <LinearGradient
              colors={['rgba(255,255,255,0)', 'rgba(255,255,255,0.65)', 'rgba(255,255,255,0)']}
              start={{ x: 0, y: 0.5 }}
              end={{ x: 1, y: 0.5 }}
              style={StyleSheet.absoluteFill}
            />
          </Animated.View>
        </Animated.View>
      </View>
    </View>
  );
}

/** Upgraded tactile animated slider with tick marks, spring thumb, and floating value bubble. */
export function PercentageSlider({
  label,
  value,
  min,
  max,
  step = 5,
  change,
  scrollRef,
}: {
  scrollRef: React.RefObject<ScrollView | null>;
  label: string;
  value: number;
  min: number;
  max: number;
  step?: number;
  change: (next: number, reject: () => void) => void;
}) {
  const width = useSharedValue(0);
  const fraction = (value - min) / Math.max(1, max - min);
  const progress = useSharedValue(fraction);
  const active = useSharedValue(0);
  const [displayValue, setDisplayValue] = useState(value);

  const restore = useCallback(() => {
    progress.value = withSpring(fraction, { damping: 18, stiffness: 240 });
    setDisplayValue(value);
  }, [fraction, progress, value]);

  useEffect(restore, [restore]);
  const latest = useRef(change);
  latest.current = change;
  const commit = useCallback((next: number) => latest.current(next, restore), [restore]);
  const previewNumber = useCallback((next: number) => setDisplayValue(next), []);

  const gesture = useMemo(() => {
    function move({ x }: { x: number }) {
      'worklet';
      if (width.value <= 0) return;
      const ratio = Math.max(0, Math.min(1, (x - 16) / width.value));
      const snapped = Math.round((ratio * (max - min)) / step) * step;
      progress.value = Math.max(0, Math.min(1, snapped / Math.max(1, max - min)));
      scheduleOnRN(previewNumber, min + snapped);
    }
    function start(e: { x: number }) {
      'worklet';
      active.value = withSpring(1, { damping: 14, stiffness: 280 });
      move(e);
    }
    function finish(event: { x: number; y: number }, success: boolean) {
      'worklet';
      active.value = withSpring(0, { damping: 16, stiffness: 240 });
      if (!success || width.value <= 0) {
        progress.value = withSpring(fraction, { damping: 18, stiffness: 240 });
        scheduleOnRN(previewNumber, min + Math.round(fraction * (max - min)));
        return;
      }
      move(event);
      const committed = min + Math.round(progress.value * (max - min));
      scheduleOnRN(commit, committed);
    }
    return Gesture.Race(
      Gesture.Pan()
        .minDistance(0)
        .blocksExternalGesture(scrollRef)
        .onStart(start)
        .onUpdate(move)
        .onEnd(finish)
        .onFinalize(() => {
          'worklet';
          active.value = withSpring(0, { damping: 16, stiffness: 240 });
        }),
      Gesture.Tap()
        .blocksExternalGesture(scrollRef)
        .onEnd(finish),
    );
  }, [active, commit, fraction, max, min, previewNumber, progress, scrollRef, step, width]);

  const fill = useAnimatedStyle(() => ({
    width: `${Math.max(0, Math.min(100, progress.value * 100))}%`,
  }));
  const thumb = useAnimatedStyle(() => ({
    transform: [
      { translateX: progress.value * width.value },
      { scale: 1 + active.value * 0.24 },
    ],
  }));
  const bubble = useAnimatedStyle(() => ({
    transform: [
      { translateX: progress.value * width.value },
      { translateY: -8 - active.value * 6 },
      { scale: 0.85 + active.value * 0.15 },
    ],
    opacity: 0.8 + active.value * 0.2,
  }));

  const ticks = 5;
  return (
    <GestureDetector gesture={gesture}>
      <View
        accessible
        accessibilityRole="adjustable"
        accessibilityLabel={label}
        accessibilityValue={{ min, max, now: displayValue, text: displayValue + '%' }}
        accessibilityActions={[{ name: 'increment' }, { name: 'decrement' }]}
        onAccessibilityAction={({ nativeEvent }) =>
          change(Math.max(min, Math.min(max, value + (nativeEvent.actionName === 'increment' ? step : -step))), restore)
        }
        style={s.slider}
      >
        <View style={s.bubbleLane} pointerEvents="none">
          <Animated.View style={[s.valueBubble, bubble]}>
            <BlurView intensity={30} tint="light" style={StyleSheet.absoluteFill} />
            <Text style={s.valueBubbleText}>{displayValue}%</Text>
          </Animated.View>
        </View>
        <View
          style={s.rail}
          onLayout={(e) => {
            width.value = e.nativeEvent.layout.width;
          }}
        >
          <View style={s.tickRow} pointerEvents="none">
            {Array.from({ length: ticks }).map((_, i) => (
              <View key={i} style={s.tick} />
            ))}
          </View>
          <Animated.View style={[s.fill, fill]} />
          <Animated.View style={[s.thumb, thumb]}>
            <BlurView intensity={40} tint="light" style={StyleSheet.absoluteFill} />
            <View style={s.thumbCore} />
          </Animated.View>
        </View>
        <View style={s.ends}>
          <Text style={s.sliderEnd}>{min}%</Text>
          <Text style={s.sliderEnd}>{max}%</Text>
        </View>
      </View>
    </GestureDetector>
  );
}

/** Curated swatch row with optional leading "No overlay" icon and trailing "Custom color" icon. */
function Swatches({
  field,
  theme,
  change,
  onCustomPress,
}: {
  field: 'highlight' | 'accent' | 'overlay';
  theme: Theme;
  change: (t: Theme) => void;
  onCustomPress: () => void;
}) {
  const colors =
    field === 'highlight'
      ? HIGHLIGHT_SWATCHES
      : field === 'accent'
        ? ACCENT_SWATCHES
        : OVERLAY_SWATCHES;
  const currentValue = theme[field];
  const isCustomActive =
    isHex(currentValue) && !(colors as readonly string[]).includes(currentValue.toUpperCase());

  return (
    <View style={s.swatchRow}>
      {field === 'overlay' && (
        <NativeTouchable
          accessibilityRole="button"
          accessibilityLabel="No overlay"
          accessibilityState={{ selected: theme.overlay === 'native' }}
          onPress={() => change({ ...theme, overlay: 'native' })}
          style={[s.swatchIconBtn, theme.overlay === 'native' && s.swatchIconSelected]}
        >
          <BlurView intensity={28} tint="light" style={StyleSheet.absoluteFill} />
          <Ionicons name="ban-outline" size={18} color="#FFFFFF" />
        </NativeTouchable>
      )}
      {colors.map((color) => {
        const selected = currentValue.toUpperCase() === color.toUpperCase();
        const light = color === '#FFFFFF' || contrast(color, '#FFFFFF') < 2.2;
        return (
          <NativeTouchable
            key={color}
            accessibilityRole="button"
            accessibilityLabel={color === '#FFFFFF' ? 'White' : color}
            accessibilityState={{ selected }}
            onPress={() => change({ ...theme, [field]: color })}
            style={[s.swatch, selected && s.swatchSelected]}
          >
            <View pointerEvents="none" style={[s.color, { backgroundColor: color }]} />
            {selected && (
              <Ionicons
                name="checkmark"
                size={16}
                color={field === 'overlay' || !light ? '#FFFFFF' : '#121621'}
              />
            )}
          </NativeTouchable>
        );
      })}
      <NativeTouchable
        accessibilityRole="button"
        accessibilityLabel="Custom color"
        accessibilityState={{ selected: isCustomActive }}
        onPress={onCustomPress}
        style={[s.swatchIconBtn, isCustomActive && s.swatchIconSelected]}
      >
        <LinearGradient
          colors={['#FF5E8F', '#F9C74F', '#7CF5D8', '#4EA8DE', '#B8C0FF']}
          start={{ x: 0, y: 0 }}
          end={{ x: 1, y: 1 }}
          style={[StyleSheet.absoluteFill, { opacity: 0.72 }]}
        />
        <Ionicons name="color-palette-outline" size={17} color="#FFFFFF" />
      </NativeTouchable>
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
  useEffect(() => {
    position.value = { x, y: y ?? 0.5 };
  }, [position, x, y]);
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
            borderRadius: 12,
            borderWidth: 1,
            borderColor: 'rgba(255,255,255,0.28)',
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
        <View style={[s.dot, { backgroundColor: isHex(value) ? value : initial }]} />
        <TextInput
          style={[s.input, { width: 108 }]}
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
      <ColorSurface scrollRef={scrollRef} x={color.s} y={1 - color.v} update={(sat, y) => pick({ ...color, s: sat, v: 1 - y })}>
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
        <GlassButton label="Cancel" subtle onPress={cancel} />
        <GlassButton
          label="Confirm"
          selected
          onPress={() =>
            isHex(value) ? confirm(value) : Alert.alert('Enter a six-digit hex color', 'For example, #FFFFFF')
          }
        />
      </View>
    </>
  );
}

// A paused native surface retains the renderer's own image, including backing vocals.
const cardWidth = 148;
const cardHeight = 112;
const rasterScale = 1.5;
const surface = { width: cardWidth * rasterScale, height: cardHeight * rasterScale };
// Match the renderer's portrait text origin in both raster and live previews.
// Spicy starts at 28 pt, AMLL at 42 pt. The paused reveal has different
// lead/backing scales. Align their baselines without going below the 0.5 floor.
function cardPlacement(theme: Theme) {
  const amll = theme.style === 'amll';
  return {
    left: amll ? (28 - 42) / rasterScale : 0,
    top: amll ? 19 : 26,
    fontScale: amll ? Math.max(50 / theme.size, 0.58) : 0.75,
  };
}
const still = { anchorPositionMs: 4250, anchorMonotonicMs: 0, isPlaying: false };
type Sample = ReturnType<typeof useAlbumSample>;
function cardKey(card: CardData, sample: Sample) {
  const { renderer } = resolveAlbumColors(card.theme, sample);
  // A neutral cover can resolve to the final white fallback. No sample
  // means the palette request is still outstanding, even if the color is white.
  return frameKey(card, renderer.highlight, sample !== undefined);
}

// One Android surface at a time. Remount on retry so a stalled surface and
// delayed callbacks cannot supply the next card's image.
function LyricStill({ card, capture, sample }: {
  card: CardData;
  sample: Sample;
  capture?: (key: string, uri?: string) => void;
}) {
  const { theme, name, description } = card;
  const ref = useRef<View>(null);
  const [presented, setPresented] = useState('');
  const key = cardKey(card, sample) ?? '';
  const finish = useMemo(() => {
    let done = false;
    return (uri?: string) => {
      if (!capture || done || !key) return;
      done = true;
      capture(key, uri);
    };
  }, [key, capture]);
  const [anchor, setAnchor] = useState(still);
  const retries = useRef(0);
  useEffect(() => {
    retries.current = 0;
    if (!capture) return;
    // An unavailable native module may never dispatch a presentation event.
    // Keep a failed card from blocking every subsequent thumbnail.
    const timeout = setTimeout(() => finish(), 6000);
    return () => clearTimeout(timeout);
  }, [finish, capture]);
  const onPresented = useCallback((ready: boolean) => {
    setPresented(ready ? key : '');
    if (ready) return;
    // A waiting surface accepts a new playback anchor. Bound the retries.
    if (retries.current++ < 2) setAnchor({ ...still });
    else finish();
  }, [key, finish]);

  const colors = resolveAlbumColors(theme, sample);
  const lyrics = useMemo(() => [{
    lineStartTime: 0, lineEndTime: 4600,
    syllables: [{ text: name, startTime: 0, endTime: 4600 }],
    backgroundSyllables: [{ text: description, startTime: 500, endTime: 4600 }],
  }], [name, description]);
  useEffect(() => {
    if (!capture || presented !== key) return;
    let live = true;
    const timer = setTimeout(async () => {
      try {
        const { makeImageFromView } = await import('@shopify/react-native-skia');
        if (!live || !ref.current) return;
        const frame = await makeImageFromView(ref);
        if (!frame) throw new Error('No preset frame');
        try {
          const data = frame.encodeToBase64();
          if (live) finish(data ? 'data:image/png;base64,' + data : undefined);
        } finally {
          frame.dispose();
        }
      } catch {
        if (live) finish();
      }
    }, 320);
    return () => { live = false; clearTimeout(timer); };
  }, [capture, finish, presented, key]);
  return (
    <View ref={ref} collapsable={false} style={surface}>
      <RustLyricsView active demoLyrics={lyrics} demoPlayback={anchor} demoStyle={theme.style}
        onDemoPresented={onPresented}
        theme={colors.renderer} tapToSeekEnabled={false} cardPreview fontScale={cardPlacement(theme).fontScale} />
    </View>
  );
}

function PresetFrame({
  card,
  frames,
  sample,
  brokenBundled,
  onImageLoad,
  onImageError,
}: {
  card: CardData;
  frames: Frames;
  sample: Sample;
  brokenBundled: ReadonlySet<string>;
  onImageLoad: (key: string) => void;
  onImageError: (key: string, bundled: boolean, builtinId?: BuiltinPresetId) => void;
}) {
  const uri = Asset.fromModule(cover).uri;
  const key = cardKey(card, sample) ?? '';
  const bundled = card.builtinId && !brokenBundled.has(card.builtinId)
    ? getBundledPresetFrame(card)
    : undefined;
  const image = frames.get(key)?.uri ?? bundled;
  const { theme } = card;
  const { left, top } = cardPlacement(theme);
  const colors = resolveAlbumColors(theme, sample);
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: colors.tint }]}>
      {theme.dynamic ? (
        <>
          <ArtworkBackground uri={uri} active playing={false} />
          {theme.overlay !== 'native' && (
            <View style={[StyleSheet.absoluteFill, { backgroundColor: theme.overlay + '99' }]} />
          )}
        </>
      ) : (
        <StaticArtworkBackground uri={uri} active fallback={colors.tint}
          staticStyle={theme.staticStyle} staticBlur={theme.staticBlur} staticDim={theme.staticDim} />
      )}
      {Platform.OS === 'android' ? (
        image ? (
          <Image
            style={{ position: 'absolute', width: cardWidth, height: cardHeight, left, top }}
            source={{ uri: image }}
            fadeDuration={0}
            onLoad={() => onImageLoad(key)}
            onError={() => onImageError(key, Boolean(bundled && image === bundled), card.builtinId)}
          />
        ) : (
          <Text style={{ color: 'white', marginTop: 42, marginHorizontal: 10 }} numberOfLines={1}>{card.name}</Text>
        )
      ) : (
        <View style={{ position: 'absolute', left: left - (surface.width - cardWidth) / 2, top: top - (surface.height - cardHeight) / 2, ...surface, transform: [{ scale: 1 / rasterScale }] }}>
          <LyricStill card={card} sample={sample} />
        </View>
      )}
    </View>
  );
}

function PresetCard({
  visible, frames, sample,
  builtinId,
  brokenBundled,
  onImageLoad,
  onImageError,
  name,
  description,
  theme,
  selected,
  isCustom,
  onPress,
  onLongPress,
}: {
  name: string;
  description: string;
  theme: Theme;
  builtinId?: BuiltinPresetId;
  brokenBundled: ReadonlySet<string>;
  onImageLoad: (key: string) => void;
  onImageError: (key: string, bundled: boolean, builtinId?: BuiltinPresetId) => void;
  selected: boolean;
  visible: boolean;
  frames: Frames;
  sample: Sample;
  isCustom?: boolean;
  onPress: () => void;
  onLongPress?: () => void;
}) {
  const scale = useSharedValue(1);
  const animated = useAnimatedStyle(() => ({ transform: [{ scale: scale.value }] }));
  const isSpicy = theme.style === 'spicy';
  return (
    <Animated.View style={[s.presetCardWrap, animated]}>
      <NativeTouchable
        accessibilityRole="button"
        accessibilityLabel={`${name} preset. ${description}`}
        accessibilityState={{ selected }}
        onPressIn={() => {
          scale.value = withSpring(0.955, { damping: 16, stiffness: 320 });
        }}
        onPressOut={() => {
          scale.value = withSpring(1, { damping: 14, stiffness: 260 });
        }}
        onLongPress={onLongPress}
        delayLongPress={360}
        onPress={onPress}
        style={[s.presetCard, selected && s.presetCardSelected]}
      >
        {visible && (
          <PresetFrame
            card={{ theme, name, description, builtinId }}
            frames={frames}
            sample={sample}
            brokenBundled={brokenBundled}
            onImageLoad={onImageLoad}
            onImageError={onImageError}
          />
        )}
        <View style={s.presetCardTop}>
          <View style={s.presetStyleBadge}>
            <Text style={s.presetStyleText}>{isSpicy ? 'Spicy' : 'AMLL'}</Text>
          </View>
          {selected ? (
            <View style={s.presetCheck}>
              <Ionicons name="checkmark" size={12} color="#10131C" />
            </View>
          ) : isCustom ? (
            <Ionicons name="bookmark" size={12} color="rgba(255,255,255,0.7)" />
          ) : null}
        </View>
      </NativeTouchable>
    </Animated.View>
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
  const [cue, setCue] = useState<number | null>(null);
  const current = cue ?? 0;
  useEffect(() => {
    if (!active || presented) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    function syncLine() {
      const elapsed = anchor.isPlaying ? performance.now() - anchor.anchorMonotonicMs : 0;
      const position = anchor.anchorPositionMs + elapsed;
      const next = DEMO_LYRICS.findIndex((line) => line.lineStartTime > position);
      const index = next < 0 ? DEMO_LYRICS.length - 1 : Math.max(0, next - 1);
      setCue((old) => ((old ?? 0) === index ? old : index));
      if (!anchor.isPlaying || next < 0) return;
      timer = setTimeout(syncLine, Math.ceil(DEMO_LYRICS[next].lineStartTime - position));
    }
    syncLine();
    return () => clearTimeout(timer);
  }, [active, anchor, presented]);
  const blend = useSharedValue(0);
  const previousPresentation = useRef(false);
  useEffect(() => {
    if (previousPresentation.current !== presented) {
      previousPresentation.current = presented;
      blend.value = withTiming(presented ? 1 : 0, { duration: 220 });
    }
  }, [blend, presented]);
  const sampleStyle = useAnimatedStyle(() => ({ opacity: 1 - blend.value }));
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
          {[-1, 0, 1].map((offset) => {
            const line = DEMO_LYRICS[(current + offset + DEMO_LYRICS.length) % DEMO_LYRICS.length];
            return (
              <Text
                key={offset}
                numberOfLines={2}
                style={{
                  fontSize: ((theme.style === 'spicy' ? 29 : 26) * theme.size) / 100,
                  fontWeight: theme.style === 'spicy' ? '800' : '700',
                  color: offset === 0 ? theme.highlight : '#FFFFFF',
                  opacity: offset === 0 ? 1 : theme.surrounding / 100,
                }}
              >
                {line.syllables.map((word) => word.text).join('')}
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
  mode = 'manager',
  close,
  apply,
}: {
  initial: Theme;
  mode?: 'tour' | 'manager';
  close: () => void;
  apply: (t: Theme) => Promise<void>;
}) {
  const scrollRef = useRef<ScrollView>(null);
  const [draft, setDraft] = useState(initial);
  const [entry, setEntry] = useState(initial);
  const entrySavedId = useRef<string | null>(null);
  const [index, setIndex] = useState(mode === 'tour' ? 0 : steps.length);
  const [editing, setEditing] = useState(false);
  const [code, setCode] = useState('');
  const [importing, setImporting] = useState(false);
  const [savedThemes, setSavedThemes] = useState<SavedTheme[]>([]);
  const [savedError, setSavedError] = useState<string | null>(null);
  const carouselRef = useRef<ScrollView>(null);
  const previewBlur = useAndroidBlurTarget();
  const [firstCard, setFirstCard] = useState(0);
  const [selectedSavedId, setSelectedSavedId] = useState<string | null>(null);
  const [themeDialog, setThemeDialog] = useState<
    | null
    | { kind: 'save' }
    | { kind: 'manage'; target: SavedTheme }
    | { kind: 'rename'; target: SavedTheme }
  >(null);
  const [dialogName, setDialogName] = useState('');
  const [dialogDesc, setDialogDesc] = useState('');
  const [active, setActive] = useState(AppState.currentState === 'active');
  const [anchor, setAnchor] = useState(() => ({
    anchorPositionMs: 0,
    anchorMonotonicMs: performance.now(),
    isPlaying: true,
  }));
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  const compactManager = landscape && mode === 'manager';
  const visibleCard = useCallback((i: number) =>
    active && i >= firstCard - 2 && i <= firstCard + Math.ceil(width / 158) + 2,
  [active, firstCard, width]);
  const review = index === steps.length;
  const field = steps[index];
  const [customField, setCustomField] = useState<'highlight' | 'accent' | 'overlay' | null>(null);
  const [custom, setCustom] = useState<string | null>(null);

  const refreshSavedThemes = useCallback(() => {
    setSavedError(null);
    void loadCustomThemes()
      .then((items) => setSavedThemes(items))
      .catch(() => setSavedError('Could not read saved themes. Tap to retry.'));
  }, []);

  useEffect(() => {
    let live = true;
    void loadCustomThemes()
      .then((items) => {
        if (live) {
          setSavedThemes(items);
          setSavedError(null);
        }
      })
      .catch(() => {
        if (live) setSavedError('Could not read saved themes. Tap to retry.');
      });
    return () => {
      live = false;
    };
  }, []);

  const previewDraft = useMemo(() => {
    if (!custom || !customField) return draft;
    return { ...draft, [customField]: custom };
  }, [custom, customField, draft]);

  const resolved = useAlbumColors(previewDraft, Asset.fromModule(cover).uri, true);
  const { accent } = resolved;

  const values = [
    draft.style === 'spicy' ? 'Spicy' : 'AMLL',
    draft.size + '%',
    (draft.translationSize ?? 100) + '%' + (draft.style === 'spicy' && draft.translationWholeLine ? ' · Whole line' : ''),
    display(draft.highlight),
    display(draft.accent),
    draft.dynamic
      ? 'Dynamic · ' + (draft.overlay === 'native' ? 'No overlay' : draft.overlay)
      : draft.staticStyle === 'solid'
        ? 'Static · Solid color'
        : `Static · Blur ${draft.staticBlur ?? 60}%`,
    draft.surrounding + '%',
  ];

  useEffect(() => {
    const sub = AppState.addEventListener('change', (state) => setActive(state === 'active'));
    return () => sub.remove();
  }, []);
  useEffect(() => {
    if (!active || !anchor.isPlaying) return;
    const timer = setTimeout(
      () => setAnchor({ anchorPositionMs: 0, anchorMonotonicMs: performance.now(), isPlaying: true }),
      Math.max(0, TOUR_DURATION_MS - anchor.anchorPositionMs - performance.now() + anchor.anchorMonotonicMs),
    );
    return () => clearTimeout(timer);
  }, [active, anchor]);

  function change(next: Theme, onAccepted?: () => void, preserveSavedId = false, reject?: () => void) {
    function accept() {
      if (!preserveSavedId) setSelectedSavedId(null);
      setDraft(next);
      onAccepted?.();
    }
    const solidTint = next.tint === 'native' ? '#0A0B11' : next.tint;
    const background = backdrop(
      resolved.coverBackground ?? [10, 11, 17],
      next.dynamic, next.overlay, next.staticStyle, next.staticDim, solidTint,
    );
    const bgChanged =
      next.tint !== draft.tint ||
      next.dynamic !== draft.dynamic ||
      next.overlay !== draft.overlay ||
      next.staticStyle !== draft.staticStyle ||
      next.staticBlur !== draft.staticBlur ||
      next.staticDim !== draft.staticDim;
    const poor = (['highlight', 'accent'] as const).filter(
      (k) =>
        (isHex(next[k]) || next[k] === 'native') &&
        (next[k] !== draft[k] || bgChanged) &&
        contrast(next[k] === 'native' ? '#FFFFFF' : next[k], background) < (k === 'highlight' ? 4.5 : 3),
    );
    if (!poor.length) return accept();
    Alert.alert('Low contrast', 'The ' + poor.join(' and ') + ' may be hard to see against the background.', [
      { text: 'Cancel', style: 'cancel', onPress: reject },
      { text: 'Keep anyway', onPress: accept },
    ]);
  }

  function jump(i: number, t = draft) {
    setCustom(null);
    setCustomField(null);
    setEntry(t);
    setFirstCard(0);
    setIndex(i);
    setImporting(false);
  }

  function next(skip = false) {
    const t = skip ? entry : draft;
    if (skip && editing) setSelectedSavedId(entrySavedId.current);
    if (!skip && index < steps.length) {
      if (encodeTheme(t) !== encodeTheme(entry)) setSelectedSavedId(null);
    }
    setDraft(t);
    const target = editing ? steps.length : index + 1;
    jump(target, t);
  }

  const stock = useMemo(() => ({ ...defaultTheme, style: initial.style }), [initial.style]);
  const sample = useAlbumSample(review && active ? Asset.fromModule(cover).uri : '');
  const defaultBuiltinId: BuiltinPresetId = stock.style === 'spicy' ? 'default-spicy' : 'default-amll';
  const cards: CardData[] = useMemo(() => [
    ...savedThemes.map((t) => ({ name: t.name, description: t.description, theme: t.theme })),
    { name: 'Default', description: 'Stock renderer look', theme: stock, builtinId: defaultBuiltinId },
    ...Object.entries(presets).map(([name, theme]) => ({
      name,
      theme,
      description: presetDescriptions[name],
      builtinId: name as BuiltinPresetId,
    })),
  ], [savedThemes, stock, defaultBuiltinId]);
  const cardKeys = useMemo(() => cards.map((card) => cardKey(card, sample) ?? ''), [cards, sample]);
  const [hydratedKeys, setHydratedKeys] = useState<string[]>();
  const [durableKeys, setDurableKeys] = useState<Set<string>>(() => new Set());
  const [brokenBundled, setBrokenBundled] = useState<Set<string>>(() => new Set());
  const [frames, setFrames] = useState<Frames>(() => {
    const initialFrames: Frames = new Map();
    if (Platform.OS === 'android') {
      const builtinCards: CardData[] = [
        { name: 'Default', description: 'Stock renderer look', theme: stock, builtinId: defaultBuiltinId },
        ...Object.entries(presets).map(([name, theme]) => ({
          name,
          theme,
          description: presetDescriptions[name],
          builtinId: name as BuiltinPresetId,
        })),
      ];
      for (const card of builtinCards) {
        const key = cardKey(card, undefined);
        const uri = getBundledPresetFrame(card);
        if (key && uri) initialFrames.set(key, { uri, failures: 0 });
      }
    }
    return initialFrames;
  });
  useEffect(() => {
    if (Platform.OS !== 'android' || !review) return;
    let live = true;
    const validKeys = cardKeys.filter(Boolean);
    void hydratePresetFrames(validKeys).then(({ frames: hydrated, durable }) => {
      if (!live) return;
      setHydratedKeys(cardKeys);
      if (durable.size > 0) {
        setDurableKeys((old) => {
          let changed = false;
          const next = new Set(old);
          for (const k of durable) {
            if (!next.has(k)) {
              next.add(k);
              changed = true;
            }
          }
          return changed ? next : old;
        });
      }
      if (hydrated.size > 0) {
        setFrames((old) => {
          let changed = false;
          const next = new Map(old);
          for (const [k, entry] of hydrated) {
            if (!next.get(k)?.uri && entry.uri) {
              next.delete(k);
              next.set(k, { ...entry, failures: old.get(k)?.failures ?? entry.failures });
              changed = true;
            }
          }
          return changed ? pruneFrames(next, MAX_FRAME_ENTRIES) : old;
        });
      }
    });
    return () => { live = false; };
  }, [cardKeys, review]);
  // Re-hydrate evicted durable keys when they scroll back into the visible window
  // instead of re-capturing them with a native surface, and reconcile any vanished
  // or corrupt files back into bounded regeneration eligibility.
  useEffect(() => {
    if (Platform.OS !== 'android' || !review || !active) return;
    let live = true;
    const evicted = cardKeys.filter((key, i) =>
      key && visibleCard(i) && !frames.get(key)?.uri && durableKeys.has(key));
    if (evicted.length) {
      void hydratePresetFrames(evicted).then(({ frames: found, durable }) => {
        if (!live) return;
        if (durable.size < evicted.length) {
          setDurableKeys(old => {
            const next = new Set(old);
            for (const key of evicted) if (!durable.has(key)) next.delete(key);
            return next.size === old.size ? old : next;
          });
        }
        if (found.size) {
          setFrames(old => {
            const next = new Map(old);
            for (const [key, entry] of found) {
              next.delete(key);
              next.set(key, { ...entry, failures: old.get(key)?.failures ?? 0 });
            }
            return pruneFrames(next, MAX_FRAME_ENTRIES);
          });
        }
      });
    }
    const neighborUris: string[] = [];
    const end = Math.min(cards.length, firstCard + Math.ceil(width / 158) + 3);
    for (let i = Math.max(0, firstCard - 2); i < end; i += 1) {
      const key = cardKeys[i];
      const uri = key ? frames.get(key)?.uri : undefined;
      if (uri) neighborUris.push(uri);
    }
    if (neighborUris.length > 0) prefetchPresetFrames(neighborUris);
    return () => { live = false; };
  }, [active, cards.length, cardKeys, durableKeys, firstCard, frames, review, visibleCard, width]);
  useEffect(() => {
    if (!active || !review) setFrames(old => new Map([...old].filter(([, entry]) => entry.uri)));
  }, [active, review]);
  // A delete or rename can commit while the native file write is pending.
  // The storage queue orders disk changes. Ignore superseded UI results too.
  const pendingWrites = useRef(new Map<string, Promise<string | undefined>>());
  const removeFrame = useCallback((key: string) => {
    pendingWrites.current.delete(key);
    void deletePresetFrame(key).catch(() => {
      // Deletion failure keeps session-only pending state and persists a .del
      // tombstone when storage allows, retrying on next access or cold reload.
    });
  }, []);
  const capture = useCallback((key: string, uri?: string) => {
    if (!uri) {
      setFrames(old => recordFrame(old, key, uri));
      return;
    }
    const write = savePresetFrame(key, uri);
    pendingWrites.current.set(key, write);
    void write.then((fileUri) => {
      if (pendingWrites.current.get(key) !== write) return;
      pendingWrites.current.delete(key);
      if (!fileUri) {
        setFrames(old => recordFrame(old, key));
        return;
      }
      setDurableKeys((old) => {
        if (old.has(key)) return old;
        const next = new Set(old);
        next.add(key);
        return next;
      });
      // Preserve per-key retry budget until <Image onLoad> confirms real decode.
      setFrames(old => markFrameSaved(old, key, fileUri));
    });
  }, []);
  const handleImageLoad = useCallback((key: string) => {
    if (!key) return;
    setFrames((old) => confirmFrameDecoded(old, key));
  }, []);
  const handleImageError = useCallback((key: string, bundled: boolean, builtinId?: BuiltinPresetId) => {
    if (bundled && builtinId) {
      setBrokenBundled((old) => {
        if (old.has(builtinId)) return old;
        const next = new Set(old);
        next.add(builtinId);
        return next;
      });
    }
    if (key) {
      removeFrame(key);
      setDurableKeys((old) => {
        if (!old.has(key)) return old;
        const next = new Set(old);
        next.delete(key);
        return next;
      });
      setFrames((old) => invalidateFrame(old, key));
    }
  }, [removeFrame]);
  const pending = active && review && hydratedKeys === cardKeys && Platform.OS === 'android'
    ? cards.find((card, i) => {
        if (!visibleCard(i)) return false;
        const hasValidBundled = card.builtinId && !brokenBundled.has(card.builtinId) && Boolean(getBundledPresetFrame(card));
        if (hasValidBundled) return false;
        const key = cardKeys[i];
        return shouldCaptureDurable(frames, key, durableKeys);
      })
    : undefined;
  const pendingKey = pending ? cardKey(pending, sample)! : '';
  const draftCode = encodeTheme(draft);
  const selectedPreset = selectedSavedId
    ? undefined
    : draftCode === encodeTheme(stock)
      ? '__default__'
      : Object.keys(presets).find((name) => encodeTheme(presets[name]) === draftCode);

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

  async function handleSaveCustom() {
    try {
      const nextList = await saveCustomTheme(draft, dialogName || 'My Theme', dialogDesc || 'Custom look');
      setSavedThemes(nextList);
      setSavedError(null);
      carouselRef.current?.scrollTo({ x: 0, animated: true });
      setSelectedSavedId(nextList[0]?.id ?? null);
      setThemeDialog(null);
    } catch {
      Alert.alert('Could not save preset', 'Your existing saved themes were left unchanged. Please try again.');
    }
  }

  async function handleRenameCustom(target: SavedTheme) {
    try {
      const oldKey = cardKey(target, sample);
      const nextList = await renameCustomTheme(target.id, dialogName || target.name, dialogDesc || target.description);
      if (oldKey) {
        const remaining: CardData[] = [
          ...nextList.map((t) => ({ name: t.name, description: t.description, theme: t.theme })),
          { name: 'Default', description: 'Stock renderer look', theme: stock, builtinId: defaultBuiltinId },
          ...Object.entries(presets).map(([name, theme]) => ({
            name,
            theme,
            description: presetDescriptions[name],
            builtinId: name as BuiltinPresetId,
          })),
        ];
        if (!hasSharedFrameKey(oldKey, remaining, (c) => cardKey(c, sample))) {
          removeFrame(oldKey);
          setDurableKeys((old) => {
            if (!old.has(oldKey)) return old;
            const next = new Set(old);
            next.delete(oldKey);
            return next;
          });
          setFrames((old) => {
            if (!old.has(oldKey)) return old;
            const next = new Map(old);
            next.delete(oldKey);
            return next;
          });
        }
      }
      setSavedThemes(nextList);
      setSavedError(null);
      setThemeDialog(null);
    } catch {
      Alert.alert('Could not rename preset', 'Please try again.');
    }
  }

  async function handleDeleteCustom(target: SavedTheme) {
    try {
      const oldKey = cardKey(target, sample);
      const nextList = await deleteCustomTheme(target.id);
      if (oldKey) {
        const remaining: CardData[] = [
          ...nextList.map((t) => ({ name: t.name, description: t.description, theme: t.theme })),
          { name: 'Default', description: 'Stock renderer look', theme: stock, builtinId: defaultBuiltinId },
          ...Object.entries(presets).map(([name, theme]) => ({
            name,
            theme,
            description: presetDescriptions[name],
            builtinId: name as BuiltinPresetId,
          })),
        ];
        if (!hasSharedFrameKey(oldKey, remaining, (c) => cardKey(c, sample))) {
          removeFrame(oldKey);
          setDurableKeys((old) => {
            if (!old.has(oldKey)) return old;
            const next = new Set(old);
            next.delete(oldKey);
            return next;
          });
          setFrames((old) => {
            if (!old.has(oldKey)) return old;
            const next = new Map(old);
            next.delete(oldKey);
            return next;
          });
        }
      }
      setSavedThemes(nextList);
      setSavedError(null);
      setSelectedSavedId((old) => (old === target.id ? null : old));
      setThemeDialog(null);
    } catch {
      Alert.alert('Could not delete preset', 'Please try again.');
    }
  }

  const overlayActive = previewDraft.dynamic && previewDraft.overlay !== 'native';
  const previewWrapStyle = review ? s.previewRecessed : undefined;
  const needsAndroidBlurFallback = Platform.OS === 'android' && !previewBlur.target;

  return (
    <GestureHandlerRootView style={s.flex}>
      <View style={[s.flex, { backgroundColor: resolved.tint }]}>
        <BlurTargetView ref={previewBlur.ref} style={StyleSheet.absoluteFill}>
          {previewDraft.dynamic ? (
            <>
              <ArtworkBackground uri={Asset.fromModule(cover).uri} active={active} playing={anchor.isPlaying} />
              {overlayActive && (
                <View style={[StyleSheet.absoluteFill, { backgroundColor: previewDraft.overlay + '99' }]} />
              )}
            </>
          ) : (
            <StaticArtworkBackground
              uri={Asset.fromModule(cover).uri}
              active={active}
              fallback={resolved.tint}
              staticStyle={previewDraft.staticStyle}
              staticBlur={previewDraft.staticBlur}
              staticDim={previewDraft.staticDim}
            />
          )}
        </BlurTargetView>

        {pending && (
          <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants"
            style={{ position: 'absolute', opacity: 0.01 }}>
            <LyricStill key={frames.get(pendingKey)?.failures ?? 0}
              card={pending} sample={sample} capture={capture} />
          </View>
        )}
        <SafeAreaView style={s.flex}>
          <KeyboardAvoidingView style={s.flex} behavior={Platform.OS === 'ios' ? 'padding' : 'height'}>
            {/* Live preview with customized top bar (play/pause + X) remains visible underneath everything */}
            <View style={[s.flex, landscape && !review && s.horizontal]}>
              <View style={s.flex}>
                <TopBar
                  title={TOUR_TRACK.title}
                  artist={TOUR_TRACK.artist}
                  artworkUrl=""
                  accent={accent}
                  customizing
                  isPlaying={anchor.isPlaying}
                  onTogglePlay={togglePlayback}
                  onMenuPress={close}
                />
                <View style={[s.flex, previewWrapStyle]}>
                  <PreviewLyrics active={active} anchor={anchor} theme={resolved} />
                </View>
              </View>

              {!review && (
                <BlurView
                  intensity={34}
                  tint="dark"
                  blurTarget={previewBlur.target}
                  blurMethod={previewBlur.target ? 'dimezisBlurViewSdk31Plus' : undefined}
                  style={[
                    s.panel,
                    needsAndroidBlurFallback && s.androidBlurFallback,
                    landscape && s.panelLandscape,
                    !landscape && { maxHeight: height * 0.56 },
                  ]}
                >
                  {!(custom && customField) && (
                    <View style={s.panelTitleRow}>
                      <View style={s.panelIconChip}>
                        <Ionicons name={stepIcons[index]} size={16} color="#FFFFFF" />
                      </View>
                      <View style={s.flex}>
                        <Text style={s.title}>{labels[index]}</Text>
                        <Text style={s.note}>{values[index]}</Text>
                      </View>
                      {mode === 'tour' && <TourProgressBar current={index + 1} total={steps.length} />}
                    </View>
                  )}
                  <ScrollView
                    ref={scrollRef}
                    key={custom ? `picker-${customField}` : index}
                    keyboardShouldPersistTaps="handled"
                    showsVerticalScrollIndicator={false}
                    contentContainerStyle={s.content}
                  >
                    <Animated.View entering={fadeIn} style={s.stack}>
                      {custom && customField ? (
                        <ColorPicker
                          scrollRef={scrollRef}
                          initial={custom}
                          label={customField === 'overlay' ? 'Overlay color' : labels[index]}
                          preview={setCustom}
                          confirm={(value) => {
                            change({ ...draft, [customField]: value }, () => {
                              setCustom(null);
                              setCustomField(null);
                            });
                          }}
                          cancel={() => {
                            setCustom(null);
                            setCustomField(null);
                          }}
                        />
                      ) : (
                        <>
                          {field === 'style' && (
                            <View style={s.rowTight}>
                              {(['spicy', 'amll'] as const).map((style) => (
                                <GlassButton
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
                              change={(value) => {
                                setSelectedSavedId(null);
                                setDraft((old) => {
                                  if (field === 'surrounding' && !old.explicitBrightness) {
                                    return { ...old, surrounding: value, explicitBrightness: true };
                                  }
                                  return old[field] === value ? old : { ...old, [field]: value };
                                });
                              }}
                            />
                          )}

                          {field === 'translation' && (
                            <>
                              <Text style={s.sliderMiniLabel}>Translation size</Text>
                              <PercentageSlider
                                scrollRef={scrollRef}
                                label="Translation size"
                                value={draft.translationSize ?? 100}
                                min={80}
                                max={160}
                                change={(translationSize) => change({ ...draft, translationSize })}
                              />
                              {draft.style === 'spicy' && (
                                <View style={s.row}>
                                  <View style={s.flex}>
                                    <Text style={s.label}>Light whole line at once</Text>
                                    <Text style={s.note}>Instead of word by word</Text>
                                  </View>
                                  <Switch
                                    accessibilityLabel="Light whole translated line at once"
                                    value={!!draft.translationWholeLine}
                                    onValueChange={(translationWholeLine) => change({ ...draft, translationWholeLine })}
                                    trackColor={SWITCH_TRACK_COLOR}
                                    thumbColor="#FFFFFF"
                                  />
                                </View>
                              )}
                            </>
                          )}

                          {(field === 'highlight' || field === 'accent') && (
                            <>
                              <Swatches
                                field={field}
                                theme={draft}
                                change={change}
                                onCustomPress={() => {
                                  setCustomField(field);
                                  setCustom(isHex(draft[field]) ? draft[field] : resolved[field]);
                                }}
                              />
                              <GlassButton
                                icon="disc-outline"
                                label={art}
                                selected={draft[field] === 'album'}
                                onPress={() => change({ ...draft, [field]: 'album' })}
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
                              <View style={s.rowTight}>
                                {[true, false].map((dynamic) => (
                                  <GlassButton
                                    key={String(dynamic)}
                                    icon={dynamic ? 'water-outline' : 'image-outline'}
                                    label={dynamic ? 'Dynamic' : 'Static'}
                                    selected={draft.dynamic === dynamic}
                                    onPress={() => change({ ...draft, dynamic })}
                                  />
                                ))}
                              </View>
                              {draft.dynamic ? (
                                <View style={s.subSection}>
                                  <Text style={s.sectionHeader}>Overlay Tint</Text>
                                  <Swatches
                                    field="overlay"
                                    theme={draft}
                                    change={change}
                                    onCustomPress={() => {
                                      setCustomField('overlay');
                                      setCustom(isHex(draft.overlay) ? draft.overlay : '#0B132B');
                                    }}
                                  />
                                </View>
                              ) : (
                                <View style={s.subSection}>
                                  <Text style={s.sectionHeader}>Static Backdrop</Text>
                                  <View style={s.rowTight}>
                                    <GlassButton
                                      icon="albums-outline"
                                      label="Blurred cover"
                                      selected={(draft.staticStyle ?? 'cover') === 'cover'}
                                      onPress={() => change({ ...draft, staticStyle: 'cover' })}
                                    />
                                    <GlassButton
                                      icon="square-outline"
                                      label="Solid color"
                                      selected={draft.staticStyle === 'solid'}
                                      onPress={() => change({ ...draft, staticStyle: 'solid' })}
                                    />
                                  </View>
                                  {(draft.staticStyle ?? 'cover') === 'cover' ? (
                                    <>
                                      <Text style={s.sliderMiniLabel}>Blur strength</Text>
                                      <PercentageSlider
                                        scrollRef={scrollRef}
                                        label="Blur strength"
                                        value={draft.staticBlur ?? 60}
                                        min={0}
                                        max={100}
                                        step={10}
                                        change={(v, reject) => {
                                          change({ ...draft, staticBlur: v }, undefined, false, reject);
                                        }}
                                      />
                                      <Text style={s.sliderMiniLabel}>Background dim</Text>
                                      <PercentageSlider
                                        scrollRef={scrollRef}
                                        label="Background dim"
                                        value={draft.staticDim ?? 50}
                                        min={0}
                                        max={90}
                                        step={10}
                                        change={(v, reject) => {
                                          change({ ...draft, staticDim: v }, undefined, false, reject);
                                        }}
                                      />
                                    </>
                                  ) : (
                                    <Text style={s.note}>
                                      Solid tinted backdrop inspired by Spicy Lyrics static mode.
                                    </Text>
                                  )}
                                </View>
                              )}
                            </>
                          )}

                          <View style={s.navRow}>
                            <NativeTouchable accessibilityRole="button" style={s.skipBtn} onPress={() => next(true)}>
                              <Text style={s.skipText}>{editing ? 'Cancel' : 'Skip'}</Text>
                            </NativeTouchable>
                            <GlassButton
                              label={editing || index === steps.length - 1 ? 'Review' : 'Continue'}
                              icon={editing || index === steps.length - 1 ? 'checkmark-done-outline' : 'arrow-forward'}
                              selected
                              showCheck={false}
                              onPress={() => next()}
                            />
                          </View>
                        </>
                      )}
                    </Animated.View>
                  </ScrollView>
                </BlurView>
              )}
            </View>

            {/* Review / Theme Manager floating glassy overlay */}
            {review && (
              <Animated.View pointerEvents="box-none" entering={FadeInDown.duration(260)} exiting={FadeOut.duration(180)} style={s.managerBackdrop}>
                <View style={[s.managerOverlayCard, needsAndroidBlurFallback && s.androidBlurFallback]}>
                  <BlurView
                    intensity={34}
                    tint="dark"
                    blurTarget={previewBlur.target}
                    blurMethod={previewBlur.target ? 'dimezisBlurViewSdk31Plus' : undefined}
                    style={StyleSheet.absoluteFill}
                  />
                  <View style={[s.managerHeader, compactManager && s.compactManagerHeader]}>
                    <View style={[s.flex, compactManager && s.inlineManagerHeading]}>
                      <Text style={s.managerTitle}>
                        {mode === 'manager' ? 'Theme Manager' : 'Review'}
                      </Text>
                      {mode === 'manager' && (
                        <Text style={[s.managerSubtitle, compactManager && s.inlineManagerSubtitle]}>
                          Presets, sharing & live controls
                        </Text>
                      )}
                    </View>
                    {mode === 'tour' && <TourProgressBar current={steps.length} total={steps.length} />}
                  </View>

                  <ScrollView
                    ref={scrollRef}
                    showsVerticalScrollIndicator={false}
                    keyboardShouldPersistTaps="handled"
                    contentContainerStyle={[s.managerContent, compactManager && s.compactManagerContent]}
                  >
                    {/* Section 1: Presets carousel */}
                    <View style={s.sectionBlock}>
                      <View style={s.sectionHeaderRow}>
                        <Text style={s.sectionHeader}>Presets</Text>
                        <Text style={s.sectionHint}>Hold saved cards to edit</Text>
                      </View>
                      <ScrollView
                        ref={carouselRef}
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={s.carousel}
                        scrollEventThrottle={48}
                        onScroll={({ nativeEvent }) => setFirstCard(Math.max(0, Math.floor((nativeEvent.contentOffset.x - 112) / 158)))}
                      >
                        {/* Save current custom theme card */}
                        <NativeTouchable
                          accessibilityRole="button"
                          accessibilityLabel="Save current theme as preset"
                          onPress={() => {
                            setDialogName('');
                            setDialogDesc('Saved look');
                            setThemeDialog({ kind: 'save' });
                          }}
                          style={[s.saveCard, s.settingsSurface]}
                        >
                          <View style={s.saveCardIcon}>
                            <Ionicons name="add" size={22} color="#FFFFFF" />
                          </View>
                          <Text style={s.saveCardTitle}>Save</Text>
                          <Text style={s.saveCardSub}>New preset</Text>
                        </NativeTouchable>

                        {/* Saved themes load error banner */}
                        {savedError && (
                          <NativeTouchable
                            accessibilityRole="button"
                            onPress={refreshSavedThemes}
                            style={s.saveCard}
                          >
                            <Ionicons name="refresh-outline" size={20} color="#F28482" />
                            <Text style={s.saveCardTitle}>Retry</Text>
                            <Text style={s.saveCardSub} numberOfLines={2}>Load failed</Text>
                          </NativeTouchable>
                        )}

                        {/* User custom themes placed ahead of built-in presets */}
                        {savedThemes.map((item, i) => (
                          <PresetCard
                            frames={frames} sample={sample} visible={visibleCard(i)}
                            brokenBundled={brokenBundled} onImageLoad={handleImageLoad} onImageError={handleImageError}
                            key={`${item.id}:${item.name}:${item.description}:${item.code}`}
                            name={item.name}
                            description={item.description}
                            theme={item.theme}
                            selected={selectedSavedId === item.id}
                            isCustom
                            onPress={() => {
                              change(item.theme, () => setSelectedSavedId(item.id), true);
                            }}
                            onLongPress={() => setThemeDialog({ kind: 'manage', target: item })}
                          />
                        ))}

                        {/* Default reset card retaining entry style */}
                        <PresetCard
                          frames={frames} sample={sample} visible={visibleCard(savedThemes.length)}
                          builtinId={defaultBuiltinId} brokenBundled={brokenBundled} onImageLoad={handleImageLoad} onImageError={handleImageError}
                          key="__default__"
                          name="Default"
                          description="Stock renderer look"
                          theme={stock}
                          selected={selectedPreset === '__default__'}
                          onPress={() => {
                            change(stock);
                          }}
                        />

                        {/* Built-in presets */}
                        {Object.entries(presets).map(([name, p], i) => (
                          <PresetCard
                            frames={frames} sample={sample} visible={visibleCard(savedThemes.length + 1 + i)}
                            builtinId={name as BuiltinPresetId} brokenBundled={brokenBundled} onImageLoad={handleImageLoad} onImageError={handleImageError}
                            key={name}
                            name={name}
                            description={presetDescriptions[name] ?? 'Preset theme'}
                            theme={p}
                            selected={name === selectedPreset}
                            onPress={() => {
                              change(p);
                            }}
                          />
                        ))}
                      </ScrollView>
                    </View>

                    {/* Section 2: Import and Copy Code right below Presets with icons */}
                    <View style={s.rowTight}>
                      <GlassButton
                        icon="download-outline"
                        label="Import"
                        selected={importing}
                        onPress={() => setImporting(!importing)}
                      />
                      <GlassButton
                        icon="copy-outline"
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
                      <Animated.View entering={fadeIn} style={s.importBox}>
                        <TextInput
                          style={s.input}
                          autoCapitalize="none"
                          autoCorrect={false}
                          placeholder="Paste KS1 code"
                          placeholderTextColor="rgba(255,255,255,0.45)"
                          onChangeText={setCode}
                          value={code}
                        />
                        <GlassButton
                          icon="checkmark-outline"
                          showCheck={false}
                          label="Load theme"
                          selected
                          onPress={() => {
                            try {
                              change(decodeTheme(code), () => setImporting(false));
                            } catch (error) {
                              Alert.alert('Could not import', String((error as Error).message));
                            }
                          }}
                        />
                      </Animated.View>
                    )}

                    {/* Section 3: Editable raw theme values */}
                    <View style={s.sectionBlock}>
                      <Text style={s.sectionHeader}>Theme Settings</Text>
                      <View style={[s.group, s.settingsSurface]}>
                        {steps.map((key, i) => {
                          const isColor = key === 'highlight' || key === 'accent';
                          const dotColor = isColor
                            ? draft[key] === 'native'
                              ? '#FFFFFF'
                              : draft[key] === 'album'
                                ? resolved[key]
                                : draft[key]
                            : undefined;
                          return (
                            <NativeTouchable
                              accessibilityRole="button"
                              key={key}
                              style={({ pressed }) => [
                                s.item,
                                i === steps.length - 1 && { borderBottomWidth: 0 },
                                pressed && s.pressed,
                              ]}
                              onPress={() => {
                                entrySavedId.current = selectedSavedId;
                                setEditing(true);
                                jump(i);
                              }}
                            >
                              <View style={s.itemIcon}>
                                <Ionicons name={stepIcons[i]} size={15} color="rgba(255,255,255,0.84)" />
                              </View>
                              <Text style={[settingsButtonStyles.text, s.flex]}>{labels[i]}</Text>
                              {dotColor && <View style={[s.dot, { backgroundColor: dotColor }]} />}
                              <Text style={s.note}>{values[i]}</Text>
                              <Ionicons name="chevron-forward" size={14} color="rgba(255,255,255,0.4)" />
                            </NativeTouchable>
                          );
                        })}
                      </View>
                    </View>
                  </ScrollView>

                  <View style={[s.managerFooter, compactManager && s.compactManagerFooter]}>
                    <ShinyApplyButton
                      label="Apply theme"
                      onPress={() =>
                        void apply(draft).catch(() =>
                          Alert.alert('Could not save theme', 'Please try again.'),
                        )
                      }
                    />
                  </View>
                </View>
              </Animated.View>
            )}
          </KeyboardAvoidingView>
        </SafeAreaView>

        {/* Save / Rename / Manage custom theme modal */}
        <Modal
          transparent
          animationType="fade"
          visible={themeDialog !== null}
          onRequestClose={() => setThemeDialog(null)}
        >
          <GestureHandlerRootView style={s.modalScrim}>
            <View style={s.modalCard}>
              <BlurView intensity={56} tint="dark" style={StyleSheet.absoluteFill} />
              {themeDialog?.kind === 'manage' && (
                <View style={s.stack}>
                  <Text style={s.modalTitle}>{themeDialog.target.name}</Text>
                  <Text style={s.note}>{themeDialog.target.description}</Text>
                  <View style={s.rowTight}>
                    <GlassButton
                      icon="pencil-outline"
                      label="Rename"
                      onPress={() => {
                        setDialogName(themeDialog.target.name);
                        setDialogDesc(themeDialog.target.description);
                        setThemeDialog({ kind: 'rename', target: themeDialog.target });
                      }}
                    />
                    <GlassButton
                      icon="trash-outline"
                      label="Delete"
                      subtle
                      onPress={() => void handleDeleteCustom(themeDialog.target)}
                    />
                  </View>
                  <GlassButton label="Cancel" subtle onPress={() => setThemeDialog(null)} />
                </View>
              )}
              {(themeDialog?.kind === 'save' || themeDialog?.kind === 'rename') && (
                <View style={s.stack}>
                  <Text style={s.modalTitle}>
                    {themeDialog.kind === 'save' ? 'Save Custom Theme' : 'Rename Theme'}
                  </Text>
                  <TextInput
                    style={s.input}
                    placeholder="Theme name (e.g. Midnight)"
                    placeholderTextColor="rgba(255,255,255,0.45)"
                    maxLength={24}
                    value={dialogName}
                    onChangeText={setDialogName}
                    autoFocus
                  />
                  <TextInput
                    style={s.input}
                    placeholder="Short subtitle (e.g. Quiet neon glow)"
                    placeholderTextColor="rgba(255,255,255,0.45)"
                    maxLength={32}
                    value={dialogDesc}
                    onChangeText={setDialogDesc}
                  />
                  <View style={s.rowTight}>
                    <GlassButton label="Cancel" subtle onPress={() => setThemeDialog(null)} />
                    <GlassButton
                      icon="checkmark-outline"
                      showCheck={false}
                      label={themeDialog.kind === 'save' ? 'Save' : 'Update'}
                      selected
                      onPress={() =>
                        themeDialog.kind === 'save'
                          ? void handleSaveCustom()
                          : void handleRenameCustom(themeDialog.target)
                      }
                    />
                  </View>
                </View>
              )}
            </View>
          </GestureHandlerRootView>
        </Modal>
      </View>
    </GestureHandlerRootView>
  );
}

/** Share uses these too, so both popups stay the same glass. */
export { s as managerStyles };
const s = StyleSheet.create({
  flex: { flex: 1 },
  horizontal: { flexDirection: 'row' },
  stack: { gap: 14 },
  content: { padding: 16, paddingBottom: 18 },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    minHeight: 44,
  },
  rowTight: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  panel: {
    overflow: 'hidden',
    borderRadius: 22,
    marginHorizontal: 12,
    marginBottom: 12,
    borderColor: 'rgba(255,255,255,0.16)',
    borderWidth: 1,
  },
  androidBlurFallback: {
    backgroundColor: 'rgba(14,17,26,0.88)',
  },
  panelLandscape: {
    flex: 1,
    marginTop: 12,
    marginLeft: 0,
  },
  panelTitleRow: {
    paddingHorizontal: 16,
    paddingTop: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  panelIconChip: {
    width: 34,
    height: 34,
    borderRadius: 10,
    backgroundColor: 'rgba(255,255,255,0.12)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.18)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  viewport: { flex: 1, overflow: 'hidden' },
  sample: { justifyContent: 'center', gap: 16, paddingHorizontal: 24 },
  progressWrap: {
    minWidth: 76,
    gap: 5,
  },
  progressCount: {
    alignSelf: 'flex-end',
    fontSize: 13,
    fontWeight: '600',
    fontVariant: ['tabular-nums'],
    color: 'rgba(255,255,255,0.9)',
  },
  progressTrack: {
    height: 5,
    borderRadius: 3,
    backgroundColor: 'rgba(255,255,255,0.2)',
    overflow: 'hidden',
  },
  progressFill: {
    height: '100%',
    borderRadius: 3,
    backgroundColor: '#FFFFFF',
    overflow: 'hidden',
  },
  progressSheen: {
    position: 'absolute',
    top: 0,
    bottom: 0,
    width: 64,
  },
  navRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingTop: 4,
  },
  skipBtn: {
    minHeight: 46,
    paddingHorizontal: 18,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: 12,
    backgroundColor: 'rgba(255,255,255,0.06)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.12)',
  },
  skipText: {
    color: 'rgba(255,255,255,0.72)',
    fontSize: 14,
    fontWeight: '600',
  },
  button: {
    flexGrow: 1,
    flexBasis: 0,
    minHeight: 44,
    borderRadius: 12,
    paddingHorizontal: 12,
    gap: 6,
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderColor: 'rgba(255,255,255,0.15)',
  },
  buttonSubtle: {
    backgroundColor: 'rgba(255,255,255,0.04)',
    borderColor: 'rgba(255,255,255,0.1)',
  },
  buttonSelected: {
    backgroundColor: 'rgba(255,255,255,0.2)',
    borderColor: 'rgba(255,255,255,0.42)',
  },
  selectedText: {
    color: '#FFFFFF',
    fontWeight: '700',
  },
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
  slider: { paddingTop: 22, paddingHorizontal: 16, minHeight: 74 },
  bubbleLane: { height: 22, marginBottom: 4, justifyContent: 'flex-end' },
  valueBubble: {
    position: 'absolute',
    left: -24,
    width: 48,
    paddingVertical: 3,
    borderRadius: 8,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.16)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.28)',
  },
  valueBubbleText: {
    fontSize: 11,
    fontWeight: '700',
    color: '#FFFFFF',
    fontVariant: ['tabular-nums'],
  },
  rail: {
    height: 10,
    backgroundColor: 'rgba(255,255,255,0.16)',
    borderRadius: 5,
    justifyContent: 'center',
  },
  tickRow: {
    ...StyleSheet.absoluteFill,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 8,
  },
  tick: {
    width: 3,
    height: 3,
    borderRadius: 1.5,
    backgroundColor: 'rgba(255,255,255,0.28)',
  },
  fill: {
    position: 'absolute',
    left: 0,
    top: 0,
    bottom: 0,
    backgroundColor: 'rgba(255,255,255,0.9)',
    borderRadius: 5,
  },
  thumb: {
    position: 'absolute',
    width: 28,
    height: 28,
    marginLeft: -14,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 2,
    borderColor: '#FFFFFF',
    backgroundColor: 'rgba(255,255,255,0.34)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  thumbCore: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: '#FFFFFF',
  },
  ends: { marginTop: 12, flexDirection: 'row', justifyContent: 'space-between' },
  sliderEnd: { color: 'rgba(255,255,255,0.52)', fontSize: 12, fontWeight: '600', fontVariant: ['tabular-nums'] },
  sliderMiniLabel: { color: 'rgba(255,255,255,0.72)', fontSize: 12, fontWeight: '600', marginTop: 4 },
  title: { fontSize: 21, fontWeight: '700', color: '#FFFFFF', letterSpacing: -0.3 },
  note: { color: 'rgba(235,238,248,0.68)', fontSize: 13, fontWeight: '500' },
  swatchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 6,
    paddingVertical: 4,
  },
  swatch: {
    width: 34,
    height: 34,
    borderRadius: 17,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.18)',
  },
  swatchSelected: {
    borderColor: '#FFFFFF',
    transform: [{ scale: 1.08 }],
  },
  swatchIconBtn: {
    width: 34,
    height: 34,
    borderRadius: 17,
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1.5,
    borderColor: 'rgba(255,255,255,0.28)',
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  swatchIconSelected: {
    borderColor: '#FFFFFF',
    backgroundColor: 'rgba(255,255,255,0.26)',
  },
  color: { ...StyleSheet.absoluteFill, margin: 2, borderRadius: 15 },
  dot: { width: 10, height: 10, borderRadius: 5, borderWidth: 1, borderColor: 'rgba(255,255,255,0.35)' },
  subSection: { gap: 10 },
  sectionBlock: { gap: 10 },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  sectionHeader: {
    fontSize: 11,
    fontWeight: '700',
    letterSpacing: 1.1,
    textTransform: 'uppercase',
    color: 'rgba(255,255,255,0.58)',
  },
  sectionHint: {
    fontSize: 11,
    fontWeight: '500',
    color: 'rgba(255,255,255,0.42)',
  },
  managerBackdrop: {
    ...StyleSheet.absoluteFill,
    backgroundColor: 'rgba(3,4,10,0.34)',
    justifyContent: 'flex-start',
    paddingTop: 84,
    paddingHorizontal: 14,
    paddingBottom: 16,
  },
  managerOverlayCard: {
    flex: 1,
    borderRadius: 24,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.16)',
  },
  previewRecessed: {
    opacity: 0.45,
  },
  managerHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 18,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.14)',
  },
  managerTitle: {
    fontSize: 24,
    fontWeight: '800',
    color: '#FFFFFF',
    letterSpacing: -0.4,
  },
  managerSubtitle: {
    marginTop: 2,
    fontSize: 12,
    fontWeight: '500',
    color: 'rgba(255,255,255,0.58)',
  },
  managerContent: {
    padding: 16,
    gap: 18,
  },
  managerFooter: {
    paddingHorizontal: 16,
    paddingTop: 10,
    paddingBottom: 14,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.12)',
  },
  // Keep the full-size carousel above the fixed Apply button on short screens.
  compactManagerHeader: { paddingTop: 6, paddingBottom: 6 },
  inlineManagerHeading: { flexDirection: 'row', alignItems: 'baseline', gap: 12 },
  inlineManagerSubtitle: { marginTop: 0, flexShrink: 1 },
  compactManagerContent: { paddingTop: 8 },
  compactManagerFooter: { paddingTop: 6, paddingBottom: 6 },
  carousel: {
    gap: 10,
    paddingRight: 8,
  },
  saveCard: {
    width: 102,
    height: 112,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 1,
    borderStyle: 'dashed',
    borderColor: 'rgba(255,255,255,0.34)',
    backgroundColor: 'rgba(255,255,255,0.08)',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 4,
    padding: 10,
  },
  saveCardIcon: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: 'rgba(255,255,255,0.16)',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 2,
  },
  saveCardTitle: { color: '#FFFFFF', fontSize: 13, fontWeight: '700' },
  saveCardSub: { color: 'rgba(255,255,255,0.55)', fontSize: 11, fontWeight: '500' },
  presetCardWrap: { width: cardWidth, height: cardHeight },
  presetCard: {
    flex: 1,
    borderRadius: 14,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.18)',
    padding: 11,
    justifyContent: 'space-between',
  },
  presetCardSelected: {
    borderColor: '#FFFFFF',
  },
  presetCardTop: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  presetStyleBadge: {
    paddingHorizontal: 6,
    paddingVertical: 2,
    borderRadius: 6,
    backgroundColor: 'rgba(255,255,255,0.14)',
  },
  presetStyleText: {
    color: 'rgba(255,255,255,0.88)',
    fontSize: 9,
    fontWeight: '700',
    letterSpacing: 0.4,
    textTransform: 'uppercase',
  },
  presetCheck: {
    width: 18,
    height: 18,
    borderRadius: 9,
    backgroundColor: '#FFFFFF',
    alignItems: 'center',
    justifyContent: 'center',
  },
  settingsSurface: { backgroundColor: 'rgba(255,255,255,0.06)' },
  group: {
    borderRadius: 14,
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.14)',
    overflow: 'hidden',
  },
  item: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    minHeight: 48,
    paddingHorizontal: 14,
    paddingVertical: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: 'rgba(255,255,255,0.12)',
  },
  itemIcon: {
    width: 28,
    height: 28,
    borderRadius: 8,
    backgroundColor: 'rgba(255,255,255,0.09)',
    alignItems: 'center',
    justifyContent: 'center',
  },
  pressed: { backgroundColor: 'rgba(255,255,255,0.12)' },
  importBox: { gap: 10 },
  input: {
    paddingHorizontal: 14,
    borderRadius: 12,
    minHeight: 44,
    backgroundColor: 'rgba(255,255,255,0.09)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.16)',
    color: '#FFFFFF',
    fontSize: 15,
  },
  applyOuter: {
    height: 50,
    borderRadius: 14,
    padding: 1.5,
    overflow: 'hidden',
    position: 'relative',
    backgroundColor: 'rgba(255,255,255,0.12)',
  },
  applyDisabled: { opacity: 0.45 },
  applyShineGradient: {
    flex: 1,
  },
  applyInner: {
    flex: 1,
    borderRadius: 12.5,
    overflow: 'hidden',
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    backgroundColor: 'rgba(18,22,34,0.88)',
  },
  applyText: {
    color: '#FFFFFF',
    fontSize: 15,
    fontWeight: '700',
    letterSpacing: 0.1,
  },
  modalScrim: {
    flex: 1,
    backgroundColor: 'rgba(4,6,12,0.58)',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 20,
  },
  modalCard: {
    width: '100%',
    maxWidth: 340,
    borderRadius: 20,
    overflow: 'hidden',
    padding: 18,
    backgroundColor: 'rgba(22,26,38,0.82)',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.2)',
  },
  modalTitle: {
    fontSize: 18,
    fontWeight: '700',
    color: '#FFFFFF',
  },
});
