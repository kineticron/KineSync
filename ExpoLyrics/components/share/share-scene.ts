/**
 * The lyrics laid over a photo: the photo fills the picture, and the card
 * (made with a clear background) sits at a placement the user chooses. It is a
 * ShareFrame like the card itself, so the preview and both exports draw it
 * the same way.
 */
import { AlphaType, ColorType, Skia, type SkCanvas, type SkImage } from '@shopify/react-native-skia';
import { cardFrame, drawCard, type PreparedCard, type ShareAlign, type ShareFlow, type ShareFrame } from '@/components/share/share-card';
import { sceneSize, stickerRect, type Size, type StickerPlacement } from '@/lib/share/sticker-placement';

/** The picture's size for a photo, fitted inside `box` (the card's own size limits). */
export const photoSceneSize = (photo: SkImage, box: Size) => sceneSize({ width: photo.width(), height: photo.height() }, box);

/** A colour behind the lyrics (photo or clear backgrounds): #RRGGBB, and how see-through it is (0 none, 1 solid). */
export type ShareBacking = { color: string; opacity: number } | null;

/** The rounded panel of colour behind a card of `width` by `height`, drawn at the canvas's origin. */
export function drawBacking(canvas: SkCanvas, backing: ShareBacking, width: number, height: number) {
  if (!backing || backing.opacity <= 0) return;
  const paint = Skia.Paint();
  paint.setAntiAlias(true);
  const color = Skia.Color(backing.color);
  color[3] = Math.max(0, Math.min(1, backing.opacity));
  paint.setColor(color);
  const radius = Math.min(width, height) * 0.06;
  canvas.drawRRect(Skia.RRectXY(Skia.XYWHRect(0, 0, width, height), radius, radius), paint);
}

export function photoFrame(card: PreparedCard, photo: SkImage, placement: StickerPlacement, size: Size, backing: ShareBacking = null): ShareFrame {
  const scene = { width: size.width, height: size.height };
  const rect = stickerRect(placement, scene, card);
  // The photo covers the picture, centred, cropped to its shape.
  const scale = Math.max(scene.width / photo.width(), scene.height / photo.height());
  const source = Skia.XYWHRect((photo.width() - scene.width / scale) / 2, (photo.height() - scene.height / scale) / 2,
    scene.width / scale, scene.height / scale);
  const target = Skia.XYWHRect(0, 0, scene.width, scene.height);
  const paint = Skia.Paint();
  return {
    ...scene,
    draw: (canvas, time) => {
      canvas.drawImageRect(photo, source, target, paint);
      canvas.save();
      canvas.translate(rect.x, rect.y);
      canvas.scale(rect.width / card.width, rect.height / card.height);
      drawBacking(canvas, backing, card.width, card.height);
      drawCard(canvas, card, time);
      canvas.restore();
    },
  };
}

/** How a share looks, apart from which lines and picture or video. Any UI can set these. */
export type ShareBackground = 'card' | 'photo' | 'clear';
export type ShareLook = {
  /** 'card': the blurred-artwork card. 'photo': the lyrics alone over a photo. 'clear': the lyrics alone on transparency (pictures only). */
  background: ShareBackground;
  /** Cover art, title and artist at the top. */
  details: boolean;
  /** Video lines that stay, or that scroll away once sung. */
  flow: ShareFlow;
  /** With lines that stay: show only the current line and the next one or two, so the lyrics cover less of a photo. */
  nextOnly: boolean;
  /** Lyrics, header and logo to the left, centre or right. */
  align: ShareAlign;
  /** Text colour without the card (photo or clear). */
  textColor: string;
  /** Without the card: a colour panel behind the lyrics (#RRGGBB), or none. */
  backingColor: string | null;
  /** How solid that panel is, 0 to 1. */
  backingOpacity: number;
  /** Without the card: the lyrics' size, as a share of the usual (lib/share/colors.ts TEXT_SCALE). */
  textScale: number;
};
export const DEFAULT_LOOK: ShareLook = { background: 'card', details: true, flow: 'stay', nextOnly: false, align: 'left', textColor: '#FFFFFF',
  backingColor: null, backingOpacity: 0.6, textScale: 1 };

/** The colour panel a look asks for, on the background it ends up with (never on the card itself). */
export const lookBacking = (look: Pick<ShareLook, 'backingColor' | 'backingOpacity'>, background: ShareBackground): ShareBacking =>
  background !== 'card' && look.backingColor ? { color: look.backingColor, opacity: look.backingOpacity } : null;

/** Text colours offered for lyrics without the card: the basic colours, tuned to stay readable. */
export const TEXT_COLORS: { name: string; value: string }[] = [
  { name: 'White', value: '#FFFFFF' },
  { name: 'Grey', value: '#A1A1AA' },
  { name: 'Black', value: '#111111' },
  { name: 'Red', value: '#FF4D4F' },
  { name: 'Orange', value: '#FF9A3C' },
  { name: 'Yellow', value: '#FFD93D' },
  { name: 'Green', value: '#4ADE80' },
  { name: 'Teal', value: '#2DD4BF' },
  { name: 'Blue', value: '#3B82F6' },
  { name: 'Purple', value: '#A78BFA' },
  { name: 'Pink', value: '#F472B6' },
  { name: 'Brown', value: '#A0673A' },
];

/** The album art shrunk to 8 by 8, as RGBA bytes. */
function artPixels(art: SkImage | null): Uint8Array | null {
  if (!art) return null;
  const surface = Skia.Surface.Make(8, 8);
  if (!surface) return null;
  surface.getCanvas().drawImageRect(art, Skia.XYWHRect(0, 0, art.width(), art.height()), Skia.XYWHRect(0, 0, 8, 8), Skia.Paint());
  surface.flush();
  const pixels = surface.makeImageSnapshot().readPixels(0, 0, { width: 8, height: 8, colorType: ColorType.RGBA_8888, alphaType: AlphaType.Unpremul });
  return pixels instanceof Uint8Array ? pixels : null;
}

/**
 * The album art's most vivid colour, as #RRGGBB (null without art): the art is
 * shrunk to 8 by 8 and the pixel with the most colour wins, so a muddy average
 * of everything is avoided.
 */
export function albumColor(art: SkImage | null): string | null {
  const pixels = artPixels(art);
  if (!pixels) return null;
  let best = [255, 255, 255];
  let bestScore = -1;
  for (let i = 0; i < pixels.length; i += 4) {
    const [r, g, b] = [pixels[i], pixels[i + 1], pixels[i + 2]];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    // Saturated and not too dark.
    const score = (max - min) * (max / 255);
    if (score > bestScore) { bestScore = score; best = [r, g, b]; }
  }
  return `#${best.map((value) => value.toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

/** The album art's colours mixed together (the average of its 8 by 8 shrink), as #RRGGBB (null without art). */
export function albumMix(art: SkImage | null): string | null {
  const pixels = artPixels(art);
  if (!pixels) return null;
  const colors: number[][] = [];
  for (let i = 0; i < pixels.length; i += 4) colors.push([pixels[i], pixels[i + 1], pixels[i + 2]]);
  return mixHex(colors);
}

/** The average of some RGB colours, as #RRGGBB. */
export function mixHex(colors: number[][]) {
  const sum = [0, 0, 0];
  for (const color of colors) for (let i = 0; i < 3; i++) sum[i] += color[i];
  return `#${sum.map((value) => Math.round(value / Math.max(1, colors.length)).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

/** A video has no transparency, so a clear background falls back to the card there; a photo needs a photo. */
export function effectiveBackground(look: ShareLook, mode: 'picture' | 'video', photo: SkImage | null): ShareBackground {
  if (look.background === 'clear') return mode === 'video' ? 'card' : 'clear';
  if (look.background === 'photo') return photo ? 'photo' : 'card';
  return 'card';
}

/** The card options for a look: everything but the card background draws the lyrics alone. */
export const cardLook = (look: ShareLook, background: ShareBackground) =>
  ({ clear: background !== 'card', details: look.details, flow: look.flow, nextOnly: look.flow === 'stay' && look.nextOnly, align: look.align, textColor: look.textColor,
    textScale: background === 'card' ? 1 : look.textScale });

/** The frame to preview or export: the card itself, or the card over the photo. */
export function shareFrame(card: PreparedCard, background: ShareBackground, photo: SkImage | null, placement: StickerPlacement, box: Size,
  backing: ShareBacking = null): ShareFrame {
  if (background === 'photo' && photo) return photoFrame(card, photo, placement, photoSceneSize(photo, box), backing);
  if (background === 'clear' && backing) {
    return { width: card.width, height: card.height, draw: (canvas, time) => {
      canvas.clear(Skia.Color('transparent'));
      drawBacking(canvas, backing, card.width, card.height);
      drawCard(canvas, card, time);
    } };
  }
  return cardFrame(card);
}
