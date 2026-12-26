// The line format the web lyric renderers take, shared by the app's WebView
// hosts and the Desktop Bridge's lyrics view (built from this file).
import type { LyricLine, LyricSyllable, SpicyBackgroundSyllableBlock } from "@/types/bridge";

type WebLyricsSyllable = {
  text: string;
  startTime: number;
  endTime: number;
  isPartOfWord?: boolean;
};

export type SpicyWebLine = {
  lineStartTime: number;
  lineEndTime: number;
  syllables: WebLyricsSyllable[];
  backgroundSyllables?: WebLyricsSyllable[];
  spicyBackgrounds?: SpicyBackgroundSyllableBlock[];
  spicyLyricsStartTime?: number;
  translatedText?: string;
  backgroundTranslatedText?: string;
  oppositeAligned?: boolean;
};

function toFiniteMs(value: unknown, fallback = 0) {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? Math.max(0, numberValue) : fallback;
}

function toWebSyllable(syllable: { text: string; startTime: number; endTime: number; isPartOfWord?: boolean }): WebLyricsSyllable {
  const startTime = toFiniteMs(syllable.startTime);
  return {
    text: String(syllable.text || ""),
    startTime,
    endTime: Math.max(startTime + 1, toFiniteMs(syllable.endTime, startTime + 1)),
    isPartOfWord: syllable.isPartOfWord,
  };
}

function toExactWebSyllable(syllable: LyricSyllable): WebLyricsSyllable {
  return {
    text: syllable.text,
    startTime: syllable.startTime,
    endTime: syllable.endTime,
    isPartOfWord: syllable.isPartOfWord,
  };
}

export function toSpicyWebLine(
  line: LyricLine,
  preserveExactSpicySyllables = false,
): SpicyWebLine {
  const startTime = preserveExactSpicySyllables
    ? line.lineStartTime
    : toFiniteMs(line.lineStartTime);
  return {
    lineStartTime: startTime,
    lineEndTime: preserveExactSpicySyllables
      ? line.lineEndTime
      : Math.max(startTime + 1, toFiniteMs(line.lineEndTime, startTime + 1)),
    syllables: (line.syllables || []).map(
      preserveExactSpicySyllables ? toExactWebSyllable : toWebSyllable,
    ),
    backgroundSyllables: line.backgroundSyllables?.length
      ? line.backgroundSyllables.map(
          preserveExactSpicySyllables ? toExactWebSyllable : toWebSyllable,
        )
      : undefined,
    spicyBackgrounds: line.spicyBackgrounds,
    spicyLyricsStartTime: line.spicyLyricsStartTime,
    translatedText: String(line.translatedText || "").trim() || undefined,
    backgroundTranslatedText:
      String(line.backgroundTranslatedText || "").trim() || undefined,
    oppositeAligned: Boolean(line.oppositeAligned),
  };
}


// AMLL keeps a lighter line shape.
type AmllWebSyllable = {
  text: string;
  startTime: number;
  endTime: number;
  isPartOfWord?: boolean;
};

export type AmllWebLine = {
  lineStartTime: number;
  lineEndTime: number;
  syllables: AmllWebSyllable[];
  backgroundSyllables?: AmllWebSyllable[];
  translatedText?: string;
  backgroundTranslatedText?: string;
  oppositeAligned?: boolean;
};

function amllFiniteMs(value: unknown, fallback = 0) {
  const numberValue = Number(value);
  return Number.isFinite(numberValue) ? Math.max(0, numberValue) : fallback;
}

function toAmllWebSyllable(syllable: { text: string; startTime: number; endTime: number; isPartOfWord?: boolean }): AmllWebSyllable {
  const startTime = amllFiniteMs(syllable.startTime);
  return {
    text: String(syllable.text || ""),
    startTime,
    endTime: Math.max(startTime + 1, amllFiniteMs(syllable.endTime, startTime + 1)),
    // Spicy-sourced lyrics carry explicit join flags with no whitespace in the
    // text; the AMLL entry groups fragments into words from these flags.
    ...(typeof syllable.isPartOfWord === "boolean"
      ? { isPartOfWord: syllable.isPartOfWord }
      : {}),
  };
}

export function toAmllWebLine(line: LyricLine): AmllWebLine {
  const startTime = amllFiniteMs(line.lineStartTime);
  return {
    lineStartTime: startTime,
    lineEndTime: Math.max(startTime + 1, amllFiniteMs(line.lineEndTime, startTime + 1)),
    syllables: (line.syllables || []).map(toAmllWebSyllable),
    backgroundSyllables: line.backgroundSyllables?.length
      ? line.backgroundSyllables.map(toAmllWebSyllable)
      : undefined,
    translatedText: String(line.translatedText || "").trim() || undefined,
    backgroundTranslatedText:
      String(line.backgroundTranslatedText || "").trim() || undefined,
    oppositeAligned: Boolean(line.oppositeAligned),
  };
}

