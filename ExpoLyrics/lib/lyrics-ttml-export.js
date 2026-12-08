const { unwrapTtmlBackgroundText } = require("../../DesktopBridge/src/lyricsTtmlTranslations");

const ITUNES_NS = "http://itunes.apple.com/lyric-ttml-extensions";

function escapeXml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function formatTtmlClock(ms) {
  const safeMs = Math.max(0, Math.round(Number(ms) || 0));
  const hours = Math.floor(safeMs / 3_600_000);
  const minutes = Math.floor((safeMs % 3_600_000) / 60_000);
  const seconds = Math.floor((safeMs % 60_000) / 1000);
  const millis = safeMs % 1000;
  return `${String(hours).padStart(2, "0")}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}.${String(millis).padStart(3, "0")}`;
}

const OPENING_DOUBLE_QUOTE_WORD_LEAD_RE = /^[""«"\u201c]([A-Za-z0-9])/;

function nextSyllableLeadsWithOpeningDoubleQuotedWord(leftText, nextText) {
  const leftTrim = String(leftText || "").trim();
  const nextTrim = String(nextText || "").trim();
  if (!leftTrim || !nextTrim || !/[A-Za-z0-9]$/.test(leftTrim)) {
    return false;
  }
  return OPENING_DOUBLE_QUOTE_WORD_LEAD_RE.test(nextTrim);
}

function nextSyllableLeadsWithAttachPunctuation(nextText) {
  const trimmed = String(nextText || "").trim();
  if (!trimmed) {
    return false;
  }
  if (/^[,;.!?)\]\}%\-–—]/.test(trimmed)) {
    return true;
  }
  // Apostrophe-led contractions (e.g. 'm, 's) stay tight with the previous syllable.
  if (/^(['’‘](?:[mtsd]|re|ve|ll|clock|all)\b|n['’]t\b)/i.test(trimmed)) {
    return true;
  }
  // Standalone closing quote syllables attach to the previous word.
  if (/^['’‘"”]$/.test(trimmed)) {
    return true;
  }
  return false;
}

function shouldInsertSyllableBoundarySpace(leftText, rightText) {
  if (!leftText || !rightText) {
    return false;
  }
  if (/\s$/.test(leftText) || /^\s/.test(rightText)) {
    return false;
  }
  if (nextSyllableLeadsWithOpeningDoubleQuotedWord(leftText, rightText)) {
    return true;
  }
  if (nextSyllableLeadsWithAttachPunctuation(rightText)) {
    return false;
  }
  const leftChar = leftText[leftText.length - 1];
  const rightChar = rightText[0];
  // Prefix elisions (e.g. c', d', l', o', y') cling to the following word.
  if (/^(?:[cdjlnst]|qu|[ouy]|all|dell|nell|sant)['’]$/i.test(String(leftText || "").trim())) {
    return false;
  }
  const leftIsWord =
    /[A-Za-z0-9]/.test(leftChar) ||
    (/[A-Za-z0-9]['’]$/u.test(String(leftText || "").trim()) || /^['’][A-Za-z0-9]['’]$/u.test(String(leftText || "").trim()));
  const rightIsWord =
    /[A-Za-z0-9]/.test(rightChar) ||
    (/^['’][A-Za-z0-9]/u.test(String(rightText || "").trim()) && !nextSyllableLeadsWithAttachPunctuation(rightText));

  return leftIsWord && rightIsWord;
}

function getLyricLineText(line) {
  const parts = (line?.syllables || [])
    .map((s) => ({
      text: String(s?.text || ""),
      isPartOfWord:
        typeof s?.isPartOfWord === "boolean" ? s.isPartOfWord : undefined,
    }))
    .filter((part) => part.text.length > 0);
  if (!parts.length) {
    return "";
  }

  let text = parts[0].text;
  for (let index = 1; index < parts.length; index += 1) {
    const nextPart = parts[index];
    const prevPart = parts[index - 1];
    const hasWhitespaceBoundary = /\s$/.test(text) || /^\s/.test(nextPart.text);
    const boundaryFromWordFlag = prevPart.isPartOfWord === false;
    const boundaryFromHeuristic =
      prevPart.isPartOfWord !== true &&
      prevPart.isPartOfWord !== false &&
      shouldInsertSyllableBoundarySpace(text, nextPart.text);
    if (
      !hasWhitespaceBoundary &&
      (boundaryFromWordFlag || boundaryFromHeuristic)
    ) {
      text += " ";
    }
    text += nextPart.text;
  }
  return text.trim();
}

function resolveLineEndTime(line, index, lyrics, durationMs) {
  const start = Math.max(0, Number(line?.lineStartTime) || 0);
  let end = Number(line?.lineEndTime);
  if (!Number.isFinite(end) || end <= start) {
    const nextLine = lyrics[index + 1];
    const nextStart = Number(nextLine?.lineStartTime);
    if (Number.isFinite(nextStart) && nextStart > start) {
      end = nextStart;
    }
  }
  if (!Number.isFinite(end) || end <= start) {
    const fallbackDuration = Number(durationMs);
    end =
      Number.isFinite(fallbackDuration) && fallbackDuration > start
        ? fallbackDuration
        : start + 3000;
  }
  return Math.max(start + 1, Math.round(end));
}

function detectLyricsTimingMode(lyrics, lyricsSource = "") {
  const safeLyrics = Array.isArray(lyrics) ? lyrics : [];
  if (!safeLyrics.length) {
    return "unknown";
  }

  const source = String(lyricsSource || "").toLowerCase();
  if (source.includes("spicy-lyrics-static")) {
    return "static";
  }
  if (source.includes("lrc-red-karaoke")) return "karaoke";
  if (source.includes("lrc-red-line")) return "interpolated";
  if (source.includes("spicy-lyrics-line")) {
    return "interpolated";
  }
  if (
    source.includes("musicu-qrc") ||
    source.includes("qrc") ||
    source.includes("yrc") ||
    source.includes("spicy-lyrics-syllable")
  ) {
    return "karaoke";
  }
  if (source.includes("interpolated")) {
    return "interpolated";
  }

  let inspectedLines = 0;
  let nonUniformLines = 0;

  for (const line of safeLyrics) {
    const syllables = line.syllables || [];
    if (syllables.length < 3) {
      continue;
    }

    const durations = syllables
      .map((syllable) => Math.max(0, syllable.endTime - syllable.startTime))
      .filter((value) => Number.isFinite(value));
    if (durations.length < 3) {
      continue;
    }

    inspectedLines += 1;
    const mean =
      durations.reduce((sum, value) => sum + value, 0) / durations.length;
    const maxDelta = durations.reduce(
      (max, value) => Math.max(max, Math.abs(value - mean)),
      0,
    );
    if (maxDelta > 35) {
      nonUniformLines += 1;
    }
  }

  if (!inspectedLines) {
    return "unknown";
  }

  return nonUniformLines > 0 ? "karaoke" : "interpolated";
}

function lineHasKaraokeTiming(line) {
  const syllables = [
    ...(Array.isArray(line?.syllables) ? line.syllables : []),
    ...(Array.isArray(line?.backgroundSyllables) ? line.backgroundSyllables : []),
  ].filter((part) => String(part?.text || "").trim());
  if (syllables.length < 2) {
    return false;
  }

  const timedSyllables = syllables.filter((part) => {
    const start = Number(part?.startTime);
    const end = Number(part?.endTime);
    return Number.isFinite(start) && Number.isFinite(end) && end > start;
  });
  if (timedSyllables.length < 2) {
    return false;
  }

  const starts = timedSyllables.map((part) => Number(part.startTime));
  if (starts.some((start, index) => index > 0 && start !== starts[index - 1])) {
    return true;
  }

  const durations = timedSyllables.map((part) =>
    Math.max(0, Number(part.endTime) - Number(part.startTime)),
  );
  const mean =
    durations.reduce((sum, value) => sum + value, 0) / durations.length;
  const maxDelta = durations.reduce(
    (max, value) => Math.max(max, Math.abs(value - mean)),
    0,
  );
  return maxDelta > 35;
}

function lyricsUseKaraokeTiming(lyrics, source = "") {
  const mode = detectLyricsTimingMode(lyrics, source);
  if (mode === "karaoke") {
    return true;
  }
  if (mode === "interpolated") {
    return false;
  }
  return (Array.isArray(lyrics) ? lyrics : []).some((line) =>
    lineHasKaraokeTiming(line),
  );
}

function clampSyllableTime(value, min, max) {
  if (!Number.isFinite(value)) {
    return min;
  }
  return Math.max(min, Math.min(max, Math.round(value)));
}

function formatKaraokeSpanText(syllable, nextSyllable) {
  let text = String(syllable?.text || "");
  if (!text) {
    return "";
  }

  const needsTrailingSpace =
    typeof syllable?.isPartOfWord === "boolean"
      ? syllable.isPartOfWord === false
      : Boolean(
          nextSyllable &&
          shouldInsertSyllableBoundarySpace(
            text,
            String(nextSyllable.text || ""),
          ),
        );

  if (needsTrailingSpace && nextSyllable && !/\s$/.test(text)) {
    text += " ";
  }
  return text;
}

function buildKaraokeSpanMarkup(syllables, lineStart, lineEnd) {
  const usable = syllables.filter(
    (part) => String(part?.text || "").length > 0,
  );
  const spans = [];

  for (let index = 0; index < usable.length; index += 1) {
    const syllable = usable[index];
    const nextSyllable = usable[index + 1];
    const text = formatKaraokeSpanText(syllable, nextSyllable);
    if (!text) {
      continue;
    }

    let start = Number(syllable?.startTime);
    let end = Number(syllable?.endTime);
    if (!Number.isFinite(start)) {
      start = lineStart;
    }
    if (!Number.isFinite(end) || end <= start) {
      end = nextSyllable
        ? Number(nextSyllable.startTime)
        : Math.max(start + 1, lineEnd);
    }
    if (!Number.isFinite(end) || end <= start) {
      end = Math.max(start + 1, lineEnd);
    }

    start = clampSyllableTime(start, lineStart, lineEnd - 1);
    end = clampSyllableTime(end, start + 1, lineEnd);
    spans.push(
      `<span begin="${formatTtmlClock(start)}" end="${formatTtmlClock(end)}">${escapeXml(text)}</span>`,
    );
  }

  return spans.join("");
}

function buildBackgroundVocalMarkup(backgroundSyllables, lineStart, lineEnd) {
  const usable = (
    Array.isArray(backgroundSyllables) ? backgroundSyllables : []
  ).filter((part) => String(part?.text || "").trim());
  if (!usable.length) {
    return "";
  }

  let bgStart = Number(usable[0]?.startTime);
  let bgEnd = Number(usable[usable.length - 1]?.endTime);
  if (!Number.isFinite(bgStart)) {
    bgStart = lineStart;
  }
  if (!Number.isFinite(bgEnd) || bgEnd <= bgStart) {
    bgEnd = lineEnd;
  }
  // Background vocals can extend beyond the lead paragraph (Geronimo).
  bgStart = Math.max(0, Math.min(...usable.map(part => Number(part.startTime)).filter(Number.isFinite), bgStart));
  bgEnd = Math.max(bgStart + 1, ...usable.map(part => Number(part.endTime)).filter(Number.isFinite), bgEnd);

  const inner = buildKaraokeSpanMarkup(usable, bgStart, bgEnd);
  if (!inner) {
    return "";
  }

  return `<span ttm:role="x-bg" begin="${formatTtmlClock(bgStart)}" end="${formatTtmlClock(bgEnd)}">${inner}</span>`;
}

function buildTranslationMarkup(line) {
  const translated = String(line?.translatedText || "").trim();
  if (!translated) {
    return "";
  }
  return `<span ttm:role="x-translation" xml:lang="en">${escapeXml(translated)}</span>`;
}

function buildBackgroundTranslationMarkup(line) {
  const translated = String(line?.backgroundTranslatedText || "").trim();
  if (!translated) {
    return "";
  }
  return `<span ttm:role="x-bg-translation" xml:lang="en">${escapeXml(translated)}</span>`;
}

function buildKaraokeParagraphMarkup(
  line,
  index,
  lyrics,
  durationMs,
  lineNumber,
) {
  const lineStart = Math.max(0, Number(line?.lineStartTime) || 0);
  const lineEnd = resolveLineEndTime(line, index, lyrics, durationMs);
  const syllables = Array.isArray(line?.syllables) ? line.syllables : [];
  const inner =
    buildKaraokeSpanMarkup(syllables, lineStart, lineEnd) ||
    (getLyricLineText(line)
      ? `<span begin="${formatTtmlClock(lineStart)}" end="${formatTtmlClock(lineEnd)}">${escapeXml(getLyricLineText(line))}</span>`
      : "");
  const background = buildBackgroundVocalMarkup(
    line.backgroundSyllables,
    lineStart,
    lineEnd,
  );
  if (!inner && !background) {
    return { markup: "", endTime: lineEnd };
  }
  const translation = buildTranslationMarkup(line);
  const backgroundTranslation = buildBackgroundTranslationMarkup(line);
  const markup = `<p begin="${formatTtmlClock(lineStart)}" end="${formatTtmlClock(lineEnd)}" itunes:key="L${lineNumber}" ttm:agent="${line.oppositeAligned ? "v2" : "v1"}">${inner}${background}${backgroundTranslation}${translation}</p>`;
  return { markup, endTime: lineEnd };
}

function buildLineParagraphMarkup(line, index, lyrics, durationMs, lineNumber) {
  const lineStart = Math.max(0, Number(line?.lineStartTime) || 0);
  const lineEnd = resolveLineEndTime(line, index, lyrics, durationMs);
  const plainText = getLyricLineText(line);
  const background = buildBackgroundVocalMarkup(line.backgroundSyllables, lineStart, lineEnd);
  if (!plainText && !background) {
    return { markup: "", endTime: lineEnd };
  }

  const translation = buildTranslationMarkup(line);
  const backgroundTranslation = buildBackgroundTranslationMarkup(line);
  const markup = `<p begin="${formatTtmlClock(lineStart)}" end="${formatTtmlClock(lineEnd)}" itunes:key="L${lineNumber}" ttm:agent="${line.oppositeAligned ? "v2" : "v1"}">${escapeXml(plainText)}${background}${backgroundTranslation}${translation}</p>`;
  return { markup, endTime: lineEnd };
}

function buildParagraphMarkup(
  line,
  index,
  lyrics,
  durationMs,
  lineNumber,
  useKaraoke,
) {
  if (useKaraoke) {
    return buildKaraokeParagraphMarkup(
      line,
      index,
      lyrics,
      durationMs,
      lineNumber,
    );
  }
  return buildLineParagraphMarkup(line, index, lyrics, durationMs, lineNumber);
}

function sanitizeFilenamePart(value) {
  return String(value || "")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

function buildDefaultTtmlFilename({ title = "", artist = "" } = {}) {
  const safeTitle = sanitizeFilenamePart(title) || "lyrics";
  const safeArtist = sanitizeFilenamePart(artist);
  const base = safeArtist ? `${safeTitle} - ${safeArtist}` : safeTitle;
  return `${base}.ttml`;
}

// Regenerated rows are canonical. Write an extra source wrapper only when
// their literal text could itself be mistaken for the source wrapper.
function protectLiteralBackgroundWrapper(line) {
  const background = (line.backgroundSyllables || []).filter(part => String(part?.text || "").trim());
  const text = background.map(part => part.text).join("").trim();
  const translation = String(line.backgroundTranslatedText || "").trim();
  const wrapVocals = unwrapTtmlBackgroundText(text) !== text;
  const wrapTranslation = unwrapTtmlBackgroundText(translation) !== translation;
  if (!wrapVocals && !wrapTranslation) return line;
  return {
    ...line,
    ...(wrapVocals ? { backgroundSyllables: background.map((part, index) => ({
      ...part, text: (index === 0 ? "(" : "") + part.text + (index === background.length - 1 ? ")" : ""),
    })) } : {}),
    ...(wrapTranslation ? { backgroundTranslatedText: "(" + translation + ")" } : {}),
  };
}

function lyricsToTtml({
  lyrics = [],
  title = "",
  artist = "",
  album = "",
  source = "",
  durationMs = 0,
  xmlLang = "en",
  metadata = {},
  preserveOriginal = true,
  spotifyTrackId = "",
} = {}) {
  // Imported documents are archives: export their original XML verbatim so
  // namespaces, extensions, agents, structure, and whitespace survive.
  // Callers generating a new document from edited lyrics can opt out.
  if (preserveOriginal && typeof metadata?.ttml?.content === "string" && metadata.ttml.content) {
    return metadata.ttml.content;
  }
  const safeLyrics = Array.isArray(lyrics) ? lyrics : [];
  const useKaraoke = lyricsUseKaraokeTiming(safeLyrics, source);
  const canonicalBackground = metadata?.ttml?.parentheticalBackgroundResolved === true;
  let lineNumber = 0;
  let documentEndMs = 0;
  const paragraphs = [];

  for (let index = 0; index < safeLyrics.length; index += 1) {
    const original = safeLyrics[index];
    const line = canonicalBackground || original?.literalBackgroundParentheses
      ? protectLiteralBackgroundWrapper(original) : original;
    const built = buildParagraphMarkup(
      line,
      index,
      safeLyrics,
      durationMs,
      lineNumber + 1,
      useKaraoke,
    );
    if (built.markup) {
      lineNumber += 1;
      paragraphs.push(built.markup);
      documentEndMs = Math.max(documentEndMs, built.endTime);
    }
  }

  if (!paragraphs.length) {
    throw new Error("No lyric lines available to export.");
  }

  const fallbackDuration = Number(durationMs);
  if (Number.isFinite(fallbackDuration) && fallbackDuration > documentEndMs) {
    documentEndMs = Math.round(fallbackDuration);
  }

  const metadataBlocks = [];
  const safeTitle = String(title || "").trim();
  const safeArtist = String(artist || "").trim();
  const safeSource = String(source || "").trim();

  metadataBlocks.push(
    `<ttm:agent type="person" xml:id="v1">${safeArtist ? `<ttm:name type="full">${escapeXml(safeArtist)}</ttm:name>` : ""}</ttm:agent>`,
  );
  if (safeLyrics.some(line => line.oppositeAligned)) {
    metadataBlocks.push('<ttm:agent type="person" xml:id="v2"/>');
  }
  if (safeTitle) {
    metadataBlocks.push(`<ttm:title>${escapeXml(safeTitle)}</ttm:title>`);
  }
  if (String(album || "").trim()) {
    metadataBlocks.push(`<amll:meta key="album" value="${escapeXml(String(album).trim())}"/>`);
  }
  // Spicy Lyrics and AMLL match uploads to a song by its Spotify track ID.
  const safeSpotifyId = String(spotifyTrackId || "").trim();
  if (/^[A-Za-z0-9]{22}$/.test(safeSpotifyId)) {
    if (safeTitle) metadataBlocks.push(`<amll:meta key="musicName" value="${escapeXml(safeTitle)}"/>`);
    if (safeArtist) metadataBlocks.push(`<amll:meta key="artists" value="${escapeXml(safeArtist)}"/>`);
    metadataBlocks.push(`<amll:meta key="spotifyId" value="${safeSpotifyId}"/>`);
  }
  const songwriters = Array.isArray(metadata?.credits?.songwriters) ? metadata.credits.songwriters : [];
  if (songwriters.length) {
    metadataBlocks.push(`<iTunesMetadata xmlns="http://music.apple.com/lyric-ttml-internal"><songwriters>${songwriters.map(name => `<songwriter>${escapeXml(name)}</songwriter>`).join("")}</songwriters></iTunesMetadata>`);
  }
  if (metadata?.attribution) {
    metadataBlocks.push(`<amll:meta key="kinesync:attribution" value="${escapeXml(JSON.stringify(metadata.attribution))}"/>`);
    const credit = metadata.attribution;
    const contributors = credit.community ? [
      credit.uploader && `Uploaded by: ${credit.uploader.username || credit.uploader.id || "Unknown"}${credit.uploader.url ? ` (${credit.uploader.url})` : ""}`,
      credit.maker && `Made by: ${credit.maker.username || credit.maker.id || "Unknown"}${credit.maker.url ? ` (${credit.maker.url})` : ""}`,
    ].filter(Boolean) : [];
    metadataBlocks.push(`<ttm:desc>${escapeXml([`Provided by: ${credit.provider || "Unknown"}`, ...contributors].join("; "))}</ttm:desc>`);
  }
  if (metadata?.spicyApi) {
    metadataBlocks.push(`<amll:meta key="kinesync:spicyApi" value="${escapeXml(JSON.stringify(metadata.spicyApi))}"/>`);
  }
  if (safeSource) {
    metadataBlocks.push(
      `<ttm:copyright>${escapeXml(`Source: ${safeSource}`)}</ttm:copyright>`,
    );
  }

  const metadataXml = metadataBlocks.length
    ? `<metadata>\n      ${metadataBlocks.join("\n      ")}\n    </metadata>`
    : "";

  const itunesTiming = useKaraoke ? "Word" : "Line";
  const bodyDur =
    documentEndMs > 0 ? ` dur="${formatTtmlClock(documentEndMs)}"` : "";

  return `<?xml version="1.0" encoding="UTF-8"?>
<tt xmlns="http://www.w3.org/ns/ttml" xmlns:ttm="http://www.w3.org/ns/ttml#metadata" xmlns:tts="http://www.w3.org/ns/ttml#styling" xmlns:itunes="${ITUNES_NS}" xmlns:amll="http://www.example.com/ns/amll" xml:lang="${escapeXml(xmlLang)}" itunes:timing="${itunesTiming}" amll:wordBoundaries="explicit">
  <head>
    ${metadataXml}
    <styling>
      <style xml:id="defaultStyle" tts:fontSize="100%" tts:textAlign="center" />
    </styling>
    <layout>
      <region xml:id="subtitleRegion" tts:displayAlign="after" tts:textAlign="center" />
    </layout>
  </head>
  <body${bodyDur}>
    <div>
      ${paragraphs.join("\n      ")}
    </div>
  </body>
</tt>`;
}

module.exports = {
  buildDefaultTtmlFilename,
  detectLyricsTimingMode,
  escapeXml,
  formatTtmlClock,
  getLyricLineText,
  lineHasKaraokeTiming,
  lyricsToTtml,
  lyricsUseKaraokeTiming,
  sanitizeFilenamePart,
};
