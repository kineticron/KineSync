// The app's Sync Studio, without its phone screens, for the Desktop Bridge's
// Sync Studio window (bundled by scripts/build-desktop-sync-studio.mjs): the
// engine, the undo history, the session controller (taps, holds, slide
// passes), the settings, syllable guessing (and the letters the syllable
// editor splits between), the Advanced tools, the Hear it offset and LRC export.
import * as engine from '@/lib/sync-studio/engine';
import { createStudioHistory, MAX_HISTORY } from '@/lib/sync-studio/history';
import { createStudioController, HOLD_END_MS, NEXT_LINE_LEAD_IN_MS, songMatches } from '@/lib/sync-studio/session';
import * as advanced from '@/lib/sync-studio/advanced';
import * as commands from '@/lib/sync-studio/commands';
import * as askGemini from '@/lib/sync-studio/ask-gemini';
import { DEFAULT_SYNC_STUDIO_SETTINGS, HEAR_LEARN_WINDOW, HEAR_OFFSET_MAX_MS, hearEndTrim, hearRange, learnHearEnd, normalizeSyncStudioSettings } from '@/lib/sync-studio/settings';
import { guessLineSyllables, guessSongSyllables, SYLLABLE_LANGUAGES } from '@/lib/sync-studio/syllables';
import { characters } from '@/lib/sync-studio/swipe';
import { buildDefaultLrcFilename, lyricsToLrc } from '@/lib/lyrics-lrc-export';

(globalThis as unknown as { KineSyncStudio: unknown }).KineSyncStudio = {
  ...engine,
  // The Advanced tools (lib/sync-studio/advanced.ts), as K.advanced.
  advanced,
  // The command language (lib/sync-studio/commands.ts), as K.commands.
  commands,
  // "Ask Gemini" (lib/sync-studio/ask-gemini.ts), as K.askGemini.
  askGemini,
  createStudioHistory, MAX_HISTORY,
  createStudioController, HOLD_END_MS, NEXT_LINE_LEAD_IN_MS, songMatches,
  DEFAULT_SYNC_STUDIO_SETTINGS, normalizeSyncStudioSettings, HEAR_LEARN_WINDOW, HEAR_OFFSET_MAX_MS, hearEndTrim, hearRange, learnHearEnd,
  guessLineSyllables, guessSongSyllables, SYLLABLE_LANGUAGES, characters,
  lyricsToLrc, buildDefaultLrcFilename,
};
