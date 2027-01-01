import type { LyricLine } from '@/types/bridge';
type ClockState = { playbackRate?: number; anchorPositionMs: number; anchorMonotonicMs: number; isPlaying: boolean; currentTrack: { id: string; durationMs: number } | null };
export type RustPaintVoice = { translation?: string; start: number; end: number; text: string; words: { text: string; offset: number; start: number; end: number; joined: boolean; gap_after: boolean; group: number | null; graphemes: string[]; appearance: { emphasized: boolean; origin: number; rtl: boolean; last: boolean; emphasis: { start: number; end: number; index: number; count: number; last: boolean } | null } }[]; cjk_breaks: number[]; opposite: boolean; duet: boolean };
export type RustCredits = { songwriters?: string[]; attribution?: { provider?: string; community?: boolean; maker?: string; uploader?: string; maker_url?: string; uploader_url?: string } };
export type RustEmptyState = { title: string; subtitle: string };
export type RustTranslation = { scale: number; whole_line: boolean };
type PreparedTrack = { settings: { style: 'spicy' | 'amll'; font_scale: number; landscape: boolean; translation?: RustTranslation }; paints: RustPaintVoice[]; backgrounds?: RustPaintVoice[][]; credits?: RustCredits | null; empty?: RustEmptyState | null };
type RustTrackBody = {
  schema: number; track_id: string; settings?: PreparedTrack['settings']; credits?: RustCredits;
  empty?: RustEmptyState; lines: readonly unknown[];
};
export function buildRustTrack(trackId: string, generation: number, lines: LyricLine[], prepared?: PreparedTrack): string;
export function buildRustTrackBody(trackId: string, lines: LyricLine[], prepared?: PreparedTrack): RustTrackBody;
export function rustTrackContentKey(body: RustTrackBody): string;
export function encodeRustTrack(body: RustTrackBody, generation: number, transition?: { epoch: number; reducedMotion: boolean }): string;
export function createRustRenderIdentity(readId: () => string, listen: (change: () => void) => () => void, nextEpoch: () => number): {
  getSnapshot(): { id: string; epoch: number };
  subscribe(change: () => void): () => void;
};
export function anchorChanged(state: ClockState, previous: ClockState): boolean;
export function projectPosition(state: ClockState, now: number): number;
export type VisualAnchor = { positionMs: number; nativeMs: number; playing: boolean; rate: number; snap: boolean; source: ClockState; preview: boolean };
export function nextVisualAnchor(state: ClockState, now: number, nativeMs: number, rate: number, previous: VisualAnchor | null, previewPositionMs?: number | null): VisualAnchor;
