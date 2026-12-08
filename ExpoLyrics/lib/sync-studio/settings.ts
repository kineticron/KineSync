import { SYLLABLE_LANGUAGES, type SyllableLanguage } from '@/lib/sync-studio/syllables';

/**
 * Sync Studio's settings, without where they are kept: the phone keeps them in
 * AsyncStorage (storage.ts), the Desktop Bridge in its window's storage. Both
 * read them back through normalizeSyncStudioSettings.
 */
export type SyncStudioSettings = {
  /** Subtracted from every tap: your reaction time plus the player's delay. */
  tapOffsetMs: number;
  /** How far before a line playback starts when you tap that line (0–2 s). */
  leadInMs: number;
  wordMethod: 'tap' | 'swipe';
  /** Rewind and play the next line automatically after finishing one. */
  autoRewind: boolean;
  /** The language "Guess syllables" uses, remembered between songs. */
  syllableLanguage: SyllableLanguage;
  /** Tap mode: Commit (G) on a line's last word ends the line, like End, instead of carrying into the next one. */
  lastCommitEnds: boolean;
  /**
   * Tap mode: holding Start (F) or Commit (G) past a moment (HOLD_END_MS) ends
   * the word that press started when you let go, as End would. Taps are unchanged.
   */
  holdEnds: boolean;
  /**
   * "Hear it" (Adjust words, Adjust timing) plays its range moved by
   * hearOffsetMs when on, for a player whose seek lands early or late against
   * what the sync uses. Off until the user turns it on.
   */
  hearOffsetEnabled: boolean;
  hearOffsetMs: number;
  /**
   * With the offset on, Hear it also stops this much before the range's end:
   * a player pauses a moment late, so the end otherwise runs on a little.
   */
  hearEndTrimMs: number;
  /** Stop earlier by the delay learned from earlier Hear it presses instead of hearEndTrimMs. */
  hearEndAuto: boolean;
  /** The learned delay: how far the song runs on after Hear it sends its pause, averaged over recent presses. */
  hearEndLearnedMs: number;
  /** How many presses it is learned from (up to HEAR_LEARN_WINDOW count fully). */
  hearEndSamples: number;
};
/** How far the "Hear it" offset goes either way. */
export const HEAR_OFFSET_MAX_MS = 1000;
export const DEFAULT_SYNC_STUDIO_SETTINGS: SyncStudioSettings = { tapOffsetMs: 0, leadInMs: 1000, wordMethod: 'tap', autoRewind: true, syllableLanguage: 'en', lastCommitEnds: false, holdEnds: false, hearOffsetEnabled: false, hearOffsetMs: 0, hearEndTrimMs: 0, hearEndAuto: true, hearEndLearnedMs: 0, hearEndSamples: 0 };

/** Saved settings (possibly from an older version, or hand-edited) made safe to use. */
export function normalizeSyncStudioSettings(saved: Partial<SyncStudioSettings> | null | undefined): SyncStudioSettings {
  const settings = { ...DEFAULT_SYNC_STUDIO_SETTINGS, ...(saved && typeof saved === 'object' ? saved : {}) };
  // The lead-in slider runs 0–2 s in 0.25 s steps.
  settings.leadInMs = Math.min(2000, Math.max(0, Math.round(Number(settings.leadInMs) / 250) * 250 || 0));
  settings.tapOffsetMs = Number.isFinite(Number(settings.tapOffsetMs)) ? Number(settings.tapOffsetMs) : 0;
  if (settings.wordMethod !== 'swipe') settings.wordMethod = 'tap';
  settings.autoRewind = settings.autoRewind !== false;
  if (!SYLLABLE_LANGUAGES.some((entry) => entry.id === settings.syllableLanguage)) settings.syllableLanguage = 'en';
  settings.lastCommitEnds = settings.lastCommitEnds === true;
  settings.holdEnds = settings.holdEnds === true;
  settings.hearOffsetEnabled = settings.hearOffsetEnabled === true;
  settings.hearOffsetMs = Math.min(HEAR_OFFSET_MAX_MS, Math.max(-HEAR_OFFSET_MAX_MS, Math.round(Number(settings.hearOffsetMs) || 0)));
  settings.hearEndTrimMs = Math.min(HEAR_OFFSET_MAX_MS, Math.max(0, Math.round(Number(settings.hearEndTrimMs) || 0)));
  settings.hearEndAuto = settings.hearEndAuto !== false;
  settings.hearEndLearnedMs = Math.min(HEAR_OFFSET_MAX_MS, Math.max(0, Math.round(Number(settings.hearEndLearnedMs) || 0)));
  settings.hearEndSamples = Math.max(0, Math.floor(Number(settings.hearEndSamples) || 0));
  return settings;
}

/** The shortest range Hear it plays once its end is trimmed. */
const HEAR_MIN_MS = 50;

/** Where "Hear it" plays a range, with the user's offset and end trim when they are on. */
export function hearRange(settings: SyncStudioSettings, startMs: number, endMs: number) {
  const offset = settings.hearOffsetEnabled ? settings.hearOffsetMs : 0;
  const trim = settings.hearOffsetEnabled ? hearEndTrim(settings) : 0;
  const start = Math.max(0, startMs + offset);
  return { start, end: Math.max(start + HEAR_MIN_MS, endMs + offset - trim) };
}

/** How much earlier Hear it stops: the learned delay on Auto (once learned), else the value set by hand. */
export const hearEndTrim = (settings: SyncStudioSettings) =>
  settings.hearEndAuto && settings.hearEndSamples > 0 ? settings.hearEndLearnedMs : settings.hearEndTrimMs;

/** Recent presses count equally; older ones fade out. */
export const HEAR_LEARN_WINDOW = 8;

/**
 * Learn from one Hear it press: the song ran `lateMs` past the moment its
 * pause was sent. Readings that cannot be right (the song went backwards, or
 * ran on for over 1.5 s) are left out. Returns the settings to save, or null.
 */
export function learnHearEnd(settings: SyncStudioSettings, lateMs: number): Partial<SyncStudioSettings> | null {
  if (!Number.isFinite(lateMs) || lateMs < -50 || lateMs > 1500) return null;
  const sample = Math.max(0, lateMs);
  const samples = settings.hearEndSamples + 1;
  const weight = 1 / Math.min(samples, HEAR_LEARN_WINDOW);
  const learned = settings.hearEndSamples ? settings.hearEndLearnedMs + (sample - settings.hearEndLearnedMs) * weight : sample;
  return { hearEndLearnedMs: Math.min(HEAR_OFFSET_MAX_MS, Math.round(learned)), hearEndSamples: samples };
}
