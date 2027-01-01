import { Canvas, Group, Picture, Skia, TextAlign, type SkImage } from '@shopify/react-native-skia';
import { Directory, File, Paths } from 'expo-file-system';
import { router, useLocalSearchParams } from 'expo-router';
import { shareAsync } from 'expo-sharing';
import { useMemo, useRef, useState } from 'react';
import { Alert, FlatList, Platform, ScrollView, StyleSheet, Text, useWindowDimensions, View } from 'react-native';
import { GestureDetector } from 'react-native-gesture-handler';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useNativeLyricsFonts } from '@/components/lyrics/native/native-lyrics-fonts';
import { ColorPicker } from '@/components/share/color-picker';
import { composePhoto, encodePicture, prepareCard } from '@/components/share/share-card';
import { useStickerGesture } from '@/components/share/use-sticker-gesture';
import { MotionPressable as Button } from '@/components/ui/motion-pressable';
import { Design } from '@/constants/design';
import { canShare, initialSelection, MAX_LINES, shareRows } from '@/lib/share/selection';
import { DEFAULT_PLACEMENT } from '@/lib/share/sticker-placement';
import { usePlaybackStore } from '@/store/playback-store';

export default function ShareLyrics() {
  const params = useLocalSearchParams<{ track?: string; lines?: string }>();
  const [snapshot] = useState(() => usePlaybackStore.getState());
  const valid = usePlaybackStore(state => canShare(snapshot, state, params.track ?? ''));
  const rows = useMemo(() => shareRows(snapshot.lyrics), [snapshot]);
  const list = useRef<FlatList<(typeof rows)[number]>>(null);
  const [indices, setIndices] = useState(() => initialSelection(typeof params.lines === 'string' ? params.lines : '', rows));
  const [design, setDesign] = useState(false);
  const [translated, setTranslated] = useState(snapshot.showTranslatedText);
  const [details, setDetails] = useState(true);
  const [align, setAlign] = useState(TextAlign.Left);
  const [size, setSize] = useState(62);
  const [color, setColor] = useState('#FFFFFF');
  const [backing, setBacking] = useState('#23354A');
  const [clear, setClear] = useState(false);
  const [picker, setPicker] = useState<'text' | 'background' | null>(null);
  const [photo, setPhoto] = useState<SkImage | null>(null);
  const [placement, setPlacement] = useState(DEFAULT_PLACEMENT);
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const fonts = useNativeLyricsFonts();
  const window = useWindowDimensions();
  const track = snapshot.currentTrack;
  const card = useMemo(() => design && valid && fonts && track ? prepareCard({
    fonts, rows: rows.filter(row => indices.includes(row.index)), translated, align, color, size,
    backing: clear ? '' : backing, details: details ? [track.title, track.artist].filter(Boolean).join(' · ') : '',
  }) : null, [design, valid, fonts, track, rows, indices, translated, align, color, size, clear, backing, details]);
  const frame = useMemo(() => card && photo ? composePhoto(card, photo, placement) : card, [card, photo, placement]);
  const scale = frame ? Math.min((window.width - 64) / frame.width, window.height * 0.43 / frame.height) : 1;
  const width = frame ? frame.width * scale : 0;
  const gesture = useStickerGesture({ enabled: !!photo && !busy, scene: frame, card, viewWidth: width, placement, onChange: setPlacement });

  async function run(action: 'photo' | 'save' | 'share') {
    if (locked.current || !frame) return;
    locked.current = true;
    setBusy(true);
    try {
      if (action === 'photo') {
        const picked = await File.pickFileAsync({ mimeTypes: ['image/jpeg', 'image/png'] });
        if (picked.canceled) return;
        if (picked.result.size > 16 * 1024 * 1024) throw new Error('Choose a photo under 16 MB.');
        const image = Skia.Image.MakeImageFromEncoded(Skia.Data.fromBytes(await picked.result.bytes()));
        if (!image || image.width() * image.height() > 24000000) throw new Error('Choose a JPEG or PNG up to 24 megapixels.');
        setPhoto(image);
        setPlacement(DEFAULT_PLACEMENT);
        setClear(true);
        return;
      }
      let directory: Directory | undefined;
      if (action === 'save') {
        try {
          directory = await Directory.pickDirectoryAsync();
        } catch (error) {
          if (/cancel/i.test(String(error))) return;
          throw error;
        }
      }
      if (!canShare(snapshot, usePlaybackStore.getState(), params.track ?? '')) throw new Error('Lyrics changed. Reopen Share.');
      const bytes = encodePicture(frame);
      const name = `KineSync-${Date.now()}.png`;
      if (directory) {
        directory.createFile(name, 'image/png').write(bytes);
        Alert.alert('Picture saved', name);
      } else {
        const file = new File(Paths.cache, name);
        file.write(bytes);
        await shareAsync(file.uri, { mimeType: 'image/png', UTI: 'public.png', dialogTitle: 'Share lyrics' });
      }
    } catch (error) {
      Alert.alert('Could not complete Share', error instanceof Error ? error.message : String(error));
    } finally {
      locked.current = false;
      setBusy(false);
    }
  }

  const button = (label: string, press: () => void, active = false, disabled = false) =>
    <Button key={label} onPress={press} disabled={busy || disabled} accessibilityState={{ selected: active }}
      style={[styles.button, active && styles.active, (busy || disabled) && styles.disabled]}>
      <Text style={[styles.label, active && styles.ink]}>{label}</Text>
    </Button>;
  const close = () => router.canGoBack() ? router.back() : router.replace('/');
  return <SafeAreaView style={styles.screen}>
    <View style={styles.row}>
      {button('Back', () => valid && design ? setDesign(false) : close())}
      <Text style={styles.heading}>{design ? 'Design picture' : 'Share lyrics'}</Text>
      {valid && !design && button('Next', () => setDesign(true), true, !indices.length)}
    </View>
    {!valid ? <Text style={styles.label}>These lyrics are unavailable for sharing. Go back to the player.</Text>
      : !design ? <>
        <View style={styles.row}>
          <Text style={styles.heading}>{indices.length} of {MAX_LINES} lines</Text>
          {button('Clear', () => setIndices([]))}
        </View>
        <FlatList data={rows} extraData={indices} keyExtractor={row => String(row.index)}
          initialScrollIndex={Math.max(0, rows.findIndex(row => row.index === indices[0]))}
          onScrollToIndexFailed={({ index, averageItemLength }) => list.current?.scrollToOffset({ offset: index * averageItemLength, animated: false })}
          ref={list}
          renderItem={({ item }) => {
            const selected = indices.includes(item.index);
            return <Button style={[styles.line, selected && styles.active]} accessibilityState={{ selected }}
              onPress={() => selected ? setIndices(indices.filter(id => id !== item.index))
                : indices.length < MAX_LINES ? setIndices([...indices, item.index]) : Alert.alert('Choose up to 12 lines')}>
              <Text style={[styles.label, selected && styles.ink]}>{item.text}</Text>
            </Button>;
          }} />
      </> : <ScrollView contentContainerStyle={styles.content}>
        {frame ? <GestureDetector gesture={gesture}>
          <View collapsable={false} style={[styles.preview, { width, height: frame.height * scale }]}>
            <Canvas style={StyleSheet.absoluteFill}><Group transform={[{ scale }]}><Picture picture={frame.picture} /></Group></Canvas>
          </View>
        </GestureDetector> : <Text style={styles.label}>{fonts ? 'Choose fewer lines or reduce the text size to fit.' : 'Loading fonts…'}</Text>}
        {photo && <Text style={styles.label}>Drag to move the lyrics. Pinch to resize.</Text>}
        <View style={styles.row}>
          {button('Share PNG', () => void run('share'), true, !frame)}
          {Platform.OS === 'android' && button('Save to files', () => void run('save'), false, !frame)}
        </View>
        <View style={styles.row}>
          {button('Photo', () => void run('photo'), !!photo, !frame)}
          {photo && button('Remove photo', () => setPhoto(null))}
          {button('Transparent', () => setClear(!clear), clear)}
          {button('Song details', () => setDetails(!details), details)}
          {rows.some(row => row.translation) && button('Translation', () => setTranslated(!translated), translated)}
        </View>
        <View style={styles.row}>
          {button('Text color', () => setPicker('text'))}
          {button('Background', () => setPicker('background'))}
          {button('Smaller', () => setSize(size - 8), false, size <= 38)}
          {button('Larger', () => setSize(size + 8), false, size >= 94)}
        </View>
        <View style={styles.row}>
          {button('Left', () => setAlign(TextAlign.Left), align === TextAlign.Left)}
          {button('Center', () => setAlign(TextAlign.Center), align === TextAlign.Center)}
          {button('Right', () => setAlign(TextAlign.Right), align === TextAlign.Right)}
        </View>
        {picker && <ColorPicker open title={picker === 'text' ? 'Text color' : 'Background'} value={picker === 'text' ? color : backing}
          onClose={() => setPicker(null)} onDone={hex => {
            if (picker === 'text') setColor(hex);
            else { setBacking(hex); setClear(false); }
            setPicker(null);
          }} />}
      </ScrollView>}
  </SafeAreaView>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, paddingHorizontal: 16, backgroundColor: Design.background, gap: 12 },
  row: { flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 8 },
  heading: { color: Design.text, flex: 1, fontWeight: '700', fontSize: 20 },
  content: { gap: 14, paddingBottom: 24 },
  preview: { alignSelf: 'center', backgroundColor: '#59616D' },
  button: { paddingHorizontal: 14, minHeight: 44, justifyContent: 'center', borderRadius: 22, backgroundColor: Design.surface },
  line: { padding: 16, marginBottom: 6, borderRadius: 14, backgroundColor: Design.surface },
  active: { backgroundColor: Design.accent },
  label: { color: Design.text, fontSize: 16, fontWeight: '600' },
  ink: { color: Design.accentInk },
  disabled: { opacity: 0.45 },
});
