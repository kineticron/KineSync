import Ionicons from '@react-native-vector-icons/ionicons';
import { Canvas, Group, Picture, Skia, useImage, type SkPicture } from '@shopify/react-native-skia';
import { BlurView } from 'expo-blur';
import { Directory } from 'expo-file-system';
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { shareAsync } from 'expo-sharing';
import { useEffect, useMemo, useRef, useState, type ComponentProps, type RefObject } from 'react';
import { Alert, AppState, Platform, StyleSheet, Switch, Text, useWindowDimensions, View } from 'react-native';
import { LegacyScrollView as ScrollView } from 'react-native-gesture-handler';
import Animated, { FadeInDown, useReducedMotion } from 'react-native-reanimated';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useNativeLyricsFonts } from '@/components/lyrics/native/native-lyrics-fonts';
import {
  GlassButton, managerStyles as glass, PercentageSlider, ShinyApplyButton, SWITCH_TRACK_COLOR, ThemeEditor,
} from '@/components/lyrics/theme-editor';
import { useAlbumColors, type resolveAlbumColors } from '@/components/lyrics/use-lyric-theme';
import { GestureModal } from '@/components/ui/gesture-modal';
import { NativeTouchable } from '@/components/ui/native-touchable';
import type { Theme } from '@/lib/lyric-theme';
import { selectTimedLyricLines } from '@/lib/lyrics-timing';
import { MAX_LINES, shareRows, skipsLines, startRow, toggleRow } from '@/lib/share/selection';
import { paceLines } from '@/lib/share/timeline';
import type { LyricLine } from '@/types/bridge';
import { exportPhoto, exportVideo, loadShareArt } from './share-export';
import { buildShareScene, type ShareArt, type ShareLook, type ShareScene } from './share-scene';

/** A copy of the song taken when Share opened, so the next song cannot change it. */
export type ShareSource = {
  lyrics: LyricLine[];
  held?: LyricLine;
  position: number;
  untimed: boolean;
  translated: boolean;
  title: string;
  artist: string;
  artworkUrl: string;
};
type IconName = ComponentProps<typeof Ionicons>['name'];
const KEEP_AWAKE = 'kinesync-share-video';
const PREVIEW_FRAME_MS = 1000 / 30;

function record(scene: ShareScene, time: number) {
  const recorder = Skia.PictureRecorder();
  scene.draw(recorder.beginRecording(Skia.XYWHRect(0, 0, scene.width, scene.height)), time);
  return recorder.finishRecordingAsPicture();
}

/** The real export drawing, at screen size. */
function Preview({ scene, scale, playing }: { scene: ShareScene; scale: number; playing: boolean }) {
  const [picture, setPicture] = useState<SkPicture | null>(null);
  useEffect(() => {
    if (!playing) return;
    setPicture(record(scene, 0));
    if (!scene.duration) return;
    const start = performance.now();
    let drawn = 0;
    let request = requestAnimationFrame(function tick() {
      request = requestAnimationFrame(tick);
      const time = performance.now() - start;
      if (time - drawn < PREVIEW_FRAME_MS - 2) return;
      drawn = time;
      setPicture(record(scene, time % scene.duration));
    });
    return () => cancelAnimationFrame(request);
  }, [playing, scene]);
  const size = { width: scene.width * scale, height: scene.height * scale };
  return (
    <View accessible accessibilityRole="image" accessibilityLabel={scene.duration ? 'Video preview' : 'Photo preview'}
      pointerEvents="none" style={[styles.preview, size]}>
      <Canvas style={size}>{picture && <Group transform={[{ scale }]}><Picture picture={picture} /></Group>}</Canvas>
    </View>
  );
}

function useShareArt(uri: string): ShareArt | null {
  const logo = useImage(require('@/assets/images/share-watermark.png'));
  const [art, setArt] = useState<Omit<ShareArt, 'logo'> | null>(null);
  useEffect(() => {
    let live = true;
    void loadShareArt(uri).then(next => { if (live) setArt(next); });
    return () => { live = false; };
  }, [uri]);
  return useMemo(() => art && logo ? { ...art, logo } : null, [art, logo]);
}

function IconButton({ icon, label, onPress }: { icon: IconName; label: string; onPress: () => void }) {
  return (
    <NativeTouchable accessibilityRole="button" accessibilityLabel={label} hitSlop={8} onPress={onPress}
      style={({ pressed }) => [styles.iconButton, pressed && glass.pressed]}>
      <Ionicons name={icon} size={19} color="#FFFFFF" />
    </NativeTouchable>
  );
}

function Option({ icon, label, last, value, onChange }: {
  icon: IconName; label: string; last?: boolean; value: boolean; onChange: (value: boolean) => void;
}) {
  return (
    <View style={[glass.item, last && styles.lastItem]}>
      <View style={glass.itemIcon}><Ionicons name={icon} size={15} color="rgba(255,255,255,0.84)" /></View>
      <Text style={[glass.label, glass.flex]}>{label}</Text>
      <Switch accessibilityLabel={label} value={value} onValueChange={onChange} trackColor={SWITCH_TRACK_COLOR} thumbColor="#FFFFFF" />
    </View>
  );
}

export function ShareSheet({ source, theme, applyTheme, blurTarget, close }: {
  source: ShareSource;
  theme: Theme;
  applyTheme: (theme: Theme) => Promise<void>;
  blurTarget?: RefObject<View | null>;
  close: () => void;
}) {
  const insets = useSafeAreaInsets();
  const window = useWindowDimensions();
  const landscape = window.width > window.height;
  const reduceMotion = useReducedMotion();
  const fonts = useNativeLyricsFonts();
  const art = useShareArt(source.artworkUrl);
  const scroll = useRef<ScrollView>(null);
  const [rows] = useState(() => shareRows(source.lyrics));
  const [start] = useState(() => startRow(rows, source.lyrics, source.untimed ? -1 : source.position, source.held));
  const [selected, setSelected] = useState([start]);
  const [page, setPage] = useState<'lines' | 'look' | 'theme'>('lines');
  const [look, setLook] = useState<ShareLook>({ kind: 'photo', transparent: false, details: true, watermark: 1 });
  const [hidden, setHidden] = useState(false);
  const [progress, setProgress] = useState<number | null>(null);
  const busy = useRef(false);
  const placed = useRef(false);
  const canceled = useRef(false);
  useEffect(() => () => { canceled.current = true; }, []);
  // Android drops the blurred player while another screen covers the app, and this
  // window can redraw first and blur nothing. Blur again once the player is back.
  const [returns, setReturns] = useState(0);
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const app = AppState.addEventListener('change', state => {
      clearTimeout(timer);
      if (state === 'active') timer = setTimeout(() => setReturns(count => count + 1), 120);
    });
    return () => { clearTimeout(timer); app.remove(); };
  }, []);

  const { kind } = look;
  const count = `${selected.length} ${selected.length === 1 ? 'line' : 'lines'}`;
  // Theme objects are new on every player render. Only a real change should lay out the scene again.
  const themeKey = JSON.stringify(useAlbumColors(theme, source.artworkUrl, true));
  const scene = useMemo(() => {
    if (page !== 'look' || !fonts || !art) return null;
    const picked = selected.map(row => rows[row]);
    const lines = picked.map(row => row.line);
    const timed = !source.untimed && selectTimedLyricLines(lines).length === lines.length;
    return buildShareScene({
      fonts, art, theme: JSON.parse(themeKey) as ReturnType<typeof resolveAlbumColors>,
      lines: look.kind === 'photo' || timed ? lines : paceLines(picked),
      skipped: selected.map((_, at) => skipsLines(selected, at)),
      translated: source.translated, title: source.title, artist: source.artist,
      look: hidden ? { ...look, watermark: 0 } : look,
    });
  }, [art, fonts, hidden, look, page, rows, selected, source, themeKey]);

  const width = Math.min(window.width - 28, 480);
  const scale = scene ? Math.min((width - 32) / scene.width, window.height * (landscape ? 0.6 : 0.42) / scene.height) : 1;

  async function run(save = false) {
    if (busy.current || !scene) return;
    busy.current = true;
    canceled.current = false;
    try {
      const directory = save ? await Directory.pickDirectoryAsync().catch(error => {
        if (/cancel/i.test(String(error))) return null;
        throw error;
      }) : undefined;
      if (directory === null) return;
      setProgress(0);
      await activateKeepAwakeAsync(KEEP_AWAKE).catch(() => {});
      // Let the progress row appear before a photo takes over this thread.
      await new Promise(resolve => setTimeout(resolve, 32));
      const file = kind === 'photo' ? exportPhoto(scene) : await exportVideo(scene, setProgress, () => canceled.current);
      if (!file || canceled.current) return;
      const mimeType = kind === 'photo' ? 'image/png' : 'video/mp4';
      if (directory) {
        await file.copy(directory);
        Alert.alert(kind === 'photo' ? 'Photo saved' : 'Video saved', file.name);
        file.delete();
      } else {
        await shareAsync(file.uri, { mimeType, UTI: kind === 'photo' ? 'public.png' : 'public.mpeg-4', dialogTitle: `Share ${kind}` });
      }
    } catch (error) {
      if (!canceled.current) Alert.alert(`Could not share the ${kind}`, error instanceof Error ? error.message : String(error));
    } finally {
      busy.current = false;
      setProgress(null);
      void deactivateKeepAwake(KEEP_AWAKE).catch(() => {});
    }
  }

  function back() {
    if (progress !== null) canceled.current = true;
    else if (page === 'lines') close();
    else {
      placed.current = false;
      setPage(page === 'theme' ? 'look' : 'lines');
    }
  }

  const kinds = (
    <View style={glass.rowTight}>
      <GlassButton icon="image-outline" label="Photo" showCheck={false} selected={kind === 'photo'}
        onPress={() => { if (!busy.current) setLook({ ...look, kind: 'photo' }); }} />
      <GlassButton icon="videocam-outline" label="Video" showCheck={false} selected={kind === 'video'}
        onPress={() => { if (!busy.current) setLook({ ...look, kind: 'video' }); }} />
    </View>
  );
  const top = insets.top + (landscape ? 10 : 68);

  return (
    <GestureModal visible transparent animationType={reduceMotion ? 'none' : 'fade'} onRequestClose={back}
      supportedOrientations={['portrait', 'portrait-upside-down', 'landscape', 'landscape-left', 'landscape-right']}>
      {page === 'theme' ? (
        <ThemeEditor initial={theme} close={() => setPage('look')}
          apply={async next => { await applyTheme(next); setPage('look'); }} />
      ) : (
        <View style={[styles.backdrop, { paddingTop: top, paddingBottom: Math.max(insets.bottom, landscape ? 10 : 16) }]}>
          <Animated.View entering={reduceMotion ? undefined : FadeInDown.duration(260)}
            style={[glass.managerOverlayCard, { width }, Platform.OS === 'android' && !blurTarget && glass.androidBlurFallback]}>
            <BlurView key={returns} pointerEvents="none" intensity={34} tint="dark" blurTarget={blurTarget}
              blurMethod={blurTarget ? 'dimezisBlurViewSdk31Plus' : undefined} style={StyleSheet.absoluteFill} />
            <View style={[glass.managerHeader, styles.header, landscape && glass.compactManagerHeader]}>
              <View style={glass.rowTight}>
                {page === 'look' && <IconButton icon="chevron-back" label="Back to lines" onPress={back} />}
                <View style={glass.flex}>
                  <Text accessibilityRole="header" style={glass.managerTitle}>{page === 'lines' ? 'Share lyrics' : `Share ${kind}`}</Text>
                  <Text style={glass.managerSubtitle}>
                    {page === 'lines' ? `Pick up to ${MAX_LINES} lines`
                      : scene?.duration ? `${count}, ${Math.round(scene.duration / 1000)} seconds, no sound` : count}
                  </Text>
                </View>
                <IconButton icon="close" label="Close share" onPress={close} />
              </View>
              {kinds}
            </View>

            {page === 'lines' ? (
              <ScrollView key="lines" ref={scroll} style={glass.flex} showsVerticalScrollIndicator={false} contentContainerStyle={styles.lines}>
                {rows.map(({ text }, row) => {
                  const on = selected.includes(row);
                  const full = !on && selected.length >= MAX_LINES;
                  return (
                    // Open on the line being sung, or on the earliest pick when coming back.
                    <View key={row} onLayout={row === (selected[0] ?? start) && !placed.current ? ({ nativeEvent }) => {
                      placed.current = true;
                      scroll.current?.scrollTo({ y: nativeEvent.layout.y - 56, animated: false });
                    } : undefined}>
                      <NativeTouchable accessibilityRole="checkbox" accessibilityLabel={text} accessibilityState={{ checked: on }}
                        disabled={full} onPress={() => setSelected(current => toggleRow(current, row))}
                        style={({ pressed }) => [styles.line, on && styles.lineOn, pressed && glass.pressed]}>
                        <Text style={[styles.lineText, on && styles.lineTextOn, full && styles.lineTextFull]}>{text}</Text>
                        {on && <Ionicons name="checkmark" size={18} color="#FFFFFF" />}
                      </NativeTouchable>
                    </View>
                  );
                })}
              </ScrollView>
            ) : (
              <ScrollView key="look" ref={scroll} style={glass.flex} showsVerticalScrollIndicator={false} contentContainerStyle={glass.managerContent}>
                {scene ? <Preview scene={scene} scale={scale} playing={progress === null} />
                  : <View style={styles.waiting}><Text style={glass.note}>Preparing the preview</Text></View>}
                <View pointerEvents={progress === null ? 'auto' : 'none'} style={[glass.group, glass.settingsSurface, progress !== null && styles.dimmed]}>
                  <NativeTouchable accessibilityRole="button" onPress={() => setPage('theme')}
                    style={({ pressed }) => [glass.item, pressed && glass.pressed]}>
                    <View style={glass.itemIcon}><Ionicons name="color-palette-outline" size={15} color="rgba(255,255,255,0.84)" /></View>
                    <Text style={[glass.label, glass.flex]}>Theme Manager</Text>
                    <Ionicons name="chevron-forward" size={14} color="rgba(255,255,255,0.4)" />
                  </NativeTouchable>
                  {kind === 'photo' && <Option icon="layers-outline" label="Transparent background" value={look.transparent}
                    onChange={transparent => setLook({ ...look, transparent })} />}
                  <Option icon="musical-notes-outline" label="Show song details" value={look.details}
                    onChange={details => setLook({ ...look, details })} />
                  <Option icon="eye-off-outline" label="Hide watermark" value={hidden} onChange={setHidden} last={hidden} />
                  {!hidden && (
                    <View style={styles.slider}>
                      <Text style={glass.sliderMiniLabel}>Watermark transparency</Text>
                      <PercentageSlider scrollRef={scroll} label="Watermark transparency" min={0} max={80}
                        value={Math.round(100 - look.watermark * 100)}
                        change={value => setLook({ ...look, watermark: 1 - value / 100 })} />
                    </View>
                  )}
                </View>
              </ScrollView>
            )}

            <View style={[glass.managerFooter, landscape && glass.compactManagerFooter]}>
              {page === 'lines' ? (
                <ShinyApplyButton label={selected.length ? `Use ${count}` : 'Pick a line'} disabled={!selected.length}
                  onPress={() => setPage('look')} />
              ) : progress !== null ? (
                <View style={glass.rowTight}>
                  <View style={styles.progress} accessibilityRole="progressbar" accessibilityValue={{ min: 0, max: 100, now: progress }}>
                    <Text style={glass.label}>{kind === 'photo' ? 'Making your photo' : `Making your video, ${progress}%`}</Text>
                    {kind === 'video' && <View style={glass.progressTrack}><View style={[glass.progressFill, { width: `${progress}%` }]} /></View>}
                  </View>
                  {kind === 'video' && <NativeTouchable accessibilityRole="button" accessibilityLabel="Stop making the video"
                    style={glass.skipBtn} onPress={back}><Text style={glass.skipText}>Stop</Text></NativeTouchable>}
                </View>
              ) : (
                <View style={glass.rowTight}>
                  {Platform.OS === 'android' && <NativeTouchable accessibilityRole="button" disabled={!scene}
                    style={[glass.skipBtn, styles.save]} onPress={() => void run(true)}><Text style={glass.skipText}>Save to files</Text></NativeTouchable>}
                  <View style={glass.flex}>
                    <ShinyApplyButton icon="share-outline" label={`Share ${kind}`} disabled={!scene} onPress={() => void run()} />
                  </View>
                </View>
              )}
            </View>
          </Animated.View>
        </View>
      )}
    </GestureModal>
  );
}

const styles = StyleSheet.create({
  backdrop: { flex: 1, alignItems: 'center', backgroundColor: 'rgba(3,4,10,0.34)' },
  header: { flexDirection: 'column', alignItems: 'stretch', gap: 12 },
  iconButton: {
    width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.1)',
  },
  lines: { padding: 10, gap: 2 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 48, paddingHorizontal: 12, paddingVertical: 9, borderRadius: 14 },
  lineOn: { backgroundColor: 'rgba(255,255,255,0.12)' },
  lineText: { flex: 1, color: 'rgba(255,255,255,0.56)', fontSize: 19, lineHeight: 25, fontWeight: '700' },
  lineTextOn: { color: '#FFFFFF' },
  lineTextFull: { opacity: 0.5 },
  preview: { alignSelf: 'center', borderRadius: 14, overflow: 'hidden' },
  waiting: { height: 220, alignItems: 'center', justifyContent: 'center' },
  lastItem: { borderBottomWidth: 0 },
  slider: { paddingHorizontal: 14, paddingTop: 10, paddingBottom: 12 },
  dimmed: { opacity: 0.45 },
  progress: { flex: 1, gap: 8, minHeight: 50, justifyContent: 'center' },
  save: { minHeight: 50, borderRadius: 14 },
});
