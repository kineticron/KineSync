/**
 * Where the lyric card sits when it is laid over a photo, as fractions of the
 * picture so the preview and the full-size export agree: the card's centre
 * (x, y) and its width as a share of the picture's width (scale).
 *
 * Pure layout with no drawing or UI, so any control (drag, pinch, buttons,
 * presets) can drive it.
 */
export type StickerPlacement = { x: number; y: number; scale: number };
export type Size = { width: number; height: number };
export type Rect = { x: number; y: number; width: number; height: number };

export const DEFAULT_PLACEMENT: StickerPlacement = { x: 0.5, y: 0.5, scale: 0.72 };
export const MIN_STICKER_SCALE = 0.25;
export const MAX_STICKER_SCALE = 1;
/** The card may not be taller than this share of the picture. */
const MAX_HEIGHT_SHARE = 0.96;

// Rounded down, so the picture never outgrows the box.
const roundTo = (value: number, multiple: number) => Math.max(multiple, Math.floor(value / multiple) * multiple);

/**
 * The output size for a photo: its own shape, fitted inside `box` (turned on
 * its side for a landscape photo), each side a multiple of 16 so every video
 * encoder takes it.
 */
export function sceneSize(photo: Size, box: Size, multiple = 16): Size {
  const landscape = photo.width > photo.height;
  const limit = landscape ? { width: box.height, height: box.width } : box;
  const fit = Math.min(limit.width / photo.width, limit.height / photo.height, 1);
  return { width: roundTo(photo.width * fit, multiple), height: roundTo(photo.height * fit, multiple) };
}

/** The largest scale at which the card still fits the picture. */
function maxScale(scene: Size, card: Size) {
  const fitHeight = (scene.height * MAX_HEIGHT_SHARE * card.width) / (card.height * scene.width);
  return Math.max(MIN_STICKER_SCALE, Math.min(MAX_STICKER_SCALE, fitHeight));
}

/** Keep the card a sensible size and wholly inside the picture. */
export function clampPlacement(placement: StickerPlacement, scene: Size, card: Size): StickerPlacement {
  const scale = Math.min(maxScale(scene, card), Math.max(MIN_STICKER_SCALE, placement.scale));
  const halfWidth = scale / 2;
  const halfHeight = (scale * scene.width * card.height) / card.width / scene.height / 2;
  const within = (value: number, half: number) => (half >= 0.5 ? 0.5 : Math.min(1 - half, Math.max(half, value)));
  return { x: within(placement.x, halfWidth), y: within(placement.y, halfHeight), scale };
}

/** The card's rectangle in picture pixels. */
export function stickerRect(placement: StickerPlacement, scene: Size, card: Size): Rect {
  const { x, y, scale } = clampPlacement(placement, scene, card);
  const width = scale * scene.width;
  const height = (width * card.height) / card.width;
  return { x: x * scene.width - width / 2, y: y * scene.height - height / 2, width, height };
}

/** Move by a distance in picture pixels (a drag), scale by a factor (a pinch), kept inside the picture. */
export function moveSticker(placement: StickerPlacement, dx: number, dy: number, scene: Size, card: Size) {
  return clampPlacement({ ...placement, x: placement.x + dx / scene.width, y: placement.y + dy / scene.height }, scene, card);
}

export function resizeSticker(placement: StickerPlacement, factor: number, scene: Size, card: Size) {
  return clampPlacement({ ...placement, scale: placement.scale * factor }, scene, card);
}
