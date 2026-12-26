import { Canvas, Picture, Skia } from '@shopify/react-native-skia';
import { memo, useMemo } from 'react';
import { ActivityIndicator, StyleSheet, View } from 'react-native';
import { GestureDetector, type Gesture } from 'react-native-gesture-handler';
import type { ShareFrame } from '@/components/share/share-card';
import { Design } from '@/constants/design';

/** The size a frame is drawn at to fit inside `box`, keeping its shape. */
export function fitPreview(frame: Pick<ShareFrame, 'width' | 'height'> | null, box: { width: number; height: number }) {
  if (!frame || box.width <= 0 || box.height <= 0) return { width: 0, height: 0 };
  const scale = Math.min(box.width / frame.width, box.height / frame.height);
  return { width: frame.width * scale, height: frame.height * scale };
}

type Props = {
  frame: ShareFrame | null;
  /** Song time to draw (video), or null for the still picture. */
  time: number | null;
  width: number;
  height: number;
  /** Lighter backdrop where a clear picture is transparent. */
  clear?: boolean;
  /** For example useStickerGesture's, to place lyrics on a photo. */
  gesture?: ReturnType<typeof Gesture.Simultaneous>;
};

/** A share frame (card, or lyrics over a photo) drawn on screen. Layout and controls are the caller's. */
export const SharePreview = memo(function SharePreview({ frame, time, width, height, clear, gesture }: Props) {
  const picture = useMemo(() => {
    if (!frame || !width || !height) return null;
    const recorder = Skia.PictureRecorder();
    const canvas = recorder.beginRecording(Skia.XYWHRect(0, 0, width, height));
    canvas.scale(width / frame.width, height / frame.height);
    frame.draw(canvas, time);
    return recorder.finishRecordingAsPicture();
  }, [frame, time, width, height]);
  const view = <View style={[styles.preview, clear && styles.clear, { width, height }]}>
    {picture ? <Canvas style={{ width, height }}><Picture picture={picture} /></Canvas> : <ActivityIndicator color={Design.text} />}
  </View>;
  return gesture ? <GestureDetector gesture={gesture}>{view}</GestureDetector> : view;
});

const styles = StyleSheet.create({
  preview: { borderRadius: 18, overflow: 'hidden', backgroundColor: Design.surface, alignItems: 'center', justifyContent: 'center' },
  clear: { backgroundColor: 'rgba(255,255,255,0.14)' },
});
