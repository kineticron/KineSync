import { useEffect, useMemo, useRef } from 'react';
import { Gesture } from 'react-native-gesture-handler';
import { moveSticker, resizeSticker, type Size, type StickerPlacement } from '@/lib/share/sticker-placement';

type Options = {
  /** False while there is nothing to place (no photo) or while exporting. */
  enabled: boolean;
  /** The picture (photo scene) and the card, in their own pixels. */
  scene: Size | null;
  card: Size | null;
  /** How wide the picture is drawn on screen, to turn finger movement into picture pixels. */
  viewWidth: number;
  placement: StickerPlacement;
  onChange: (placement: StickerPlacement) => void;
};

/**
 * Drag to move the lyrics on a photo, pinch to resize them, both at once.
 * Attach the result to any view that shows the picture with a GestureDetector.
 *
 * Each event applies only its change since the last one to the current
 * placement, so a drag and a pinch never undo each other.
 */
export function useStickerGesture({ enabled, scene, card, viewWidth, placement, onChange }: Options) {
  const live = useRef(placement);
  const active = useRef(0);
  // Follow outside changes (a new photo, a reset) while no finger is down.
  useEffect(() => { if (!active.current) live.current = placement; }, [placement]);
  const latest = useRef({ scene, card, viewWidth, onChange });
  latest.current = { scene, card, viewWidth, onChange };

  return useMemo(() => {
    const apply = (change: (current: StickerPlacement, scene: Size, card: Size) => StickerPlacement) => {
      const { scene: s, card: c, onChange: notify } = latest.current;
      if (!s || !c) return;
      live.current = change(live.current, s, c);
      notify(live.current);
    };
    const begin = () => { active.current += 1; };
    const end = () => { active.current = Math.max(0, active.current - 1); };
    const pan = Gesture.Pan().runOnJS(true).enabled(enabled).averageTouches(true)
      .onBegin(begin).onFinalize(end)
      .onChange((event) => {
        const toScene = latest.current.scene && latest.current.viewWidth ? latest.current.scene.width / latest.current.viewWidth : 1;
        apply((current, s, c) => moveSticker(current, event.changeX * toScene, event.changeY * toScene, s, c));
      });
    const pinch = Gesture.Pinch().runOnJS(true).enabled(enabled)
      .onBegin(begin).onFinalize(end)
      .onChange((event) => apply((current, s, c) => resizeSticker(current, event.scaleChange, s, c)));
    return Gesture.Simultaneous(pan, pinch);
  }, [enabled]);
}
