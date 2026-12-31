import type { SavedTheme } from './custom-themes';

export type BuiltinPresetId =
  | 'default-amll'
  | 'default-spicy'
  | 'Tide'
  | 'Dusk'
  | 'Moon'
  | 'Ember'
  | 'Orchid'
  | 'Pure';

export type CardData = Pick<SavedTheme, 'theme' | 'name' | 'description'> & {
  /** Explicit built-in identity; never inferred from mutable display names. */
  builtinId?: BuiltinPresetId;
};
export type Frames = Map<string, { uri?: string; failures: number }>;

export const MAX_FRAME_ENTRIES = 24;

export function frameKey(card: CardData, highlight: string, paletteReady: boolean) {
  if (card.theme.highlight === 'album' && !paletteReady) return undefined;
  const { style, size, surrounding, explicitBrightness } = card.theme;
  return JSON.stringify([card.name, card.description, style, size, surrounding, !!explicitBrightness, highlight]);
}

export function shouldCapture(frames: Frames, key?: string) {
  if (!key) return false;
  const entry = frames.get(key);
  return !entry?.uri && (entry?.failures ?? 0) < 3;
}

export function shouldCaptureDurable(frames: Frames, key: string | undefined, durableKeys: ReadonlySet<string>) {
  if (!key || durableKeys.has(key)) return false;
  return shouldCapture(frames, key);
}

export function pruneFrames(frames: Frames, max = MAX_FRAME_ENTRIES): Frames {
  while (frames.size > max) {
    const oldest = frames.keys().next().value;
    if (oldest === undefined) break;
    frames.delete(oldest);
  }
  return frames;
}

export function recordFrame(frames: Frames, key: string, uri?: string): Frames {
  if (!shouldCapture(frames, key)) return frames;
  const next = new Map(frames);
  const failures = frames.get(key)?.failures ?? 0;
  next.delete(key);
  pruneFrames(next, MAX_FRAME_ENTRIES - 1);
  return next.set(key, uri ? { uri, failures: 0 } : { failures: failures + 1 });
}

/**
 * Store a newly written durable URI while preserving the per-key decode failure
 * budget until the image actually decodes and displays (`confirmFrameDecoded`).
 */
export function markFrameSaved(frames: Frames, key: string, uri: string): Frames {
  const existing = frames.get(key);
  const failures = existing?.failures ?? 0;
  if (existing?.uri === uri) return frames;
  const next = new Map(frames);
  next.delete(key);
  pruneFrames(next, MAX_FRAME_ENTRIES - 1);
  return next.set(key, { uri, failures });
}

/** Reset the per-key retry budget only after actual successful image decode. */
export function confirmFrameDecoded(frames: Frames, key: string): Frames {
  const existing = frames.get(key);
  if (!existing || existing.failures === 0) return frames;
  const next = new Map(frames);
  next.set(key, { ...existing, failures: 0 });
  return next;
}

export function invalidateFrame(frames: Frames, key: string): Frames {
  const next = new Map(frames);
  const failures = (frames.get(key)?.failures ?? 0) + 1;
  next.delete(key);
  pruneFrames(next, MAX_FRAME_ENTRIES - 1);
  return next.set(key, { failures });
}

export function hasSharedFrameKey(
  key: string,
  remainingCards: readonly CardData[],
  resolveKey: (card: CardData) => string | undefined,
) {
  return remainingCards.some((card) => resolveKey(card) === key);
}
