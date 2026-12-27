"use strict";

// Netease, Spicy Lyrics, and LRCLib source adapters.
// This file is evaluated by ../index.js in a shared compatibility context.
// Keep behavior changes deliberate; most code here was moved verbatim from src/lyricsService.js.

function neteaseNameVariants(entry, fallback = "") {
  const names = [
    entry?.name || entry?.title || fallback,
    ...(Array.isArray(entry?.transNames) ? entry.transNames : []),
    ...(Array.isArray(entry?.alias) ? entry.alias : []),
  ];
  return [...new Set(names.filter(name => typeof name === "string").map(name => name.trim()).filter(Boolean))];
}

function neteaseCrossScriptDurationMatch(track, song, title, artist, durationMs) {
  // A provider-declared exact title translation can bridge an untransliterated
  // primary artist, but duration must be present and within 2.5 seconds.
  if (!(Number.isFinite(track.durationMs) && track.durationMs > 0 && Number.isFinite(durationMs) && durationMs > 0) || Math.abs(track.durationMs - durationMs) > 2500) return false;
  if (!normalizeText(track.title) || normalizeText(track.title) !== normalizeText(title)) return false;
  if (title === String(song?.name || song?.title || "").trim()) return false;
  const queryPrimary = getPrimaryArtistName(track.artist);
  const candidatePrimary = getPrimaryArtistName(artist);
  const latinOnly = value => /[a-z]/i.test(value) && !/[^\p{Script=Latin}\P{L}]/u.test(value);
  const nonLatinOnly = value => /\p{L}/u.test(value) && !/\p{Script=Latin}/u.test(value);
  if (!((latinOnly(queryPrimary) && nonLatinOnly(candidatePrimary)) ||
    (nonLatinOnly(queryPrimary) && latinOnly(candidatePrimary)))) return false;
  return isLikelySameTrack(track, title, track.artist, durationMs);
}

function matchNeteaseSong(track, song) {
  const titles = neteaseNameVariants(song);
  const artists = Array.isArray(song?.artists) ? song.artists : Array.isArray(song?.ar) ? song.ar : [];
  // Keep each artist's alternatives together rather than combining unrelated songs.
  // Pick the best spelling for each credited artist using the existing overlap metric.
  const canonicalArtist = artists.length
    ? artists.map(entry => entry?.name || "").join(", ")
    : String(song?.artist || "").trim();
  const translatedArtist = artists.map(entry => neteaseNameVariants(entry)
    .sort((a, b) => getBestArtistOverlap(track.artist, b) - getBestArtistOverlap(track.artist, a))[0] || "")
    .join(", ");
  const artistVariants = [...new Set([canonicalArtist, translatedArtist].filter(Boolean))];
  if (!artistVariants.length) artistVariants.push("");
  const durationMs = Number(song?.duration || song?.dt || 0);
  let best = null;
  for (const title of titles) {
    for (const artist of artistVariants) {
      const score = scoreCandidate(track, title, artist) + scoreDurationBonus(track, title, artist, durationMs);
      const likely = isLikelySameTrack(track, title, artist, durationMs) || neteaseCrossScriptDurationMatch(track, song, title, artist, durationMs);
      // A high scoring but invalid spelling must not hide a valid translation.
      if (!best || (likely && !best.likely) || (likely === best.likely && score > best.score)) {
        best = { song, title, artist, durationMs, score, likely };
      }
    }
  }
  return best || { song, title: "", artist: canonicalArtist, durationMs, score: 0, likely: false };
}

async function fetchFromNetease(track, { spotifyAccessToken = "" } = {}) {
  track = await resolveLyricsTrackMetadata(track, lyricsTextMatchFields, { spotifyAccessToken });
  if (!track.title?.trim() || !track.artist?.trim()) return null;
  const queryVariants = buildQueryVariants(track).slice(0, MAX_QUERY_VARIANTS);
  const rawSongs = [];
  await Promise.all(queryVariants.map(async query => {
    try {
      const payload = await fetchNeteaseSearchJson(query, { timeoutMs: 10_000 });
      const songs = Array.isArray(payload?.result?.songs) ? payload.result.songs : [];
      rawSongs.push(...songs);
    } catch { /* Continue with the other independent queries. */ }
  }));
  if (!rawSongs.length) return null;

  const deduped = [];
  const seen = new Set();
  for (const song of rawSongs) {
    const id = Number(song?.id || 0);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    deduped.push(song);
  }
  const ranked = deduped.map(song => matchNeteaseSong(track, song));
  const likely = ranked.filter(candidate => candidate.likely)
    .sort((left, right) => compareCandidateMatchQuality(track, left, right)).slice(0, 8);
  const lyricResults = createRankedProbePool(likely, 4, async candidate => {
    try {
      const payload = await fetchNeteaseLyricsJson(candidate.song.id, { timeoutMs: 10_000 });
      const karaokeText = payload?.yrc?.lyric || payload?.klyric?.lyric || payload?.data?.yrc?.lyric || payload?.data?.klyric?.lyric || "";
      const karaokeLyrics = stripLeadingMetadataLines(parseNeteaseYrc(cleanNeteaseSpacing(karaokeText)), track);
      if (karaokeLyrics.length) return {
        source: "netease-yrc", lyrics: karaokeLyrics,
        coverage: scoreLyricsCoverage(karaokeLyrics, track.durationMs),
        coverageRatio: getLyricsCoverageRatio(karaokeLyrics, track.durationMs),
      };
      const rawTimed = payload?.lrc?.lyric || payload?.data?.lrc?.lyric || payload?.lyric || "";
      const lyrics = stripLeadingMetadataLines(parseLrc(cleanNeteaseSpacing(rawTimed)), track);
      return lyrics.length ? { source: "netease-lrc", lyrics, coverage: scoreLyricsCoverage(lyrics, track.durationMs) } : null;
    } catch { return null; }
  });

  let bestResult = null;
  let bestScore = -1;
  // Results are consumed in original match-rank order, preserving early-return semantics.
  try {
    for (let index = 0; index < likely.length; index += 1) {
      const result = await lyricResults.read(index);
      if (!result?.lyrics?.length) continue;
      if (result.coverage > bestScore) { bestScore = result.coverage; bestResult = result; }
      if (result.source === "netease-yrc" && likely[index].score >= MATCH_CONFIDENCE_SCORE && result.coverageRatio >= EARLY_RETURN_COVERAGE_RATIO) {
        return { lyrics: result.lyrics, source: result.source };
      }
    }
    return bestResult ? { lyrics: bestResult.lyrics, source: bestResult.source } : null;
  } finally { lyricResults.stop(); }
}

async function resolveQqReferenceFingerprint(track) {
  if (!shouldUseQqFingerprintForSpicyVariantCheck(track)) {
    return "";
  }
  let timeoutHandle = null;
  const fetchFingerprint = async () => {
    try {
      const qqResult = await fetchFromQQDirect(track);
      if (!qqResult?.lyrics?.length) {
        return "";
      }
      return buildLyricsContentFingerprint(qqResult.lyrics, track);
    } catch {
      return "";
    }
  };
  try {
    return await Promise.race([
      fetchFingerprint(),
      new Promise((resolve) => {
        timeoutHandle = setTimeout(
          () => resolve(""),
          SPICY_QQ_FINGERPRINT_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    if (timeoutHandle) {
      clearTimeout(timeoutHandle);
    }
  }
}

function createSpicyFetchProfiler() {
  const enabled = ["1", "true", "yes", "on"].includes(
    String(process.env.SPICY_PROFILE || "").trim().toLowerCase(),
  );
  if (!enabled) {
    return {
      mark() {},
      finish() {
        return null;
      },
    };
  }
  const startedAt = Date.now();
  let lastAt = startedAt;
  const steps = [];
  return {
    mark(step, meta = {}) {
      const now = Date.now();
      steps.push({
        step,
        elapsedMs: now - lastAt,
        totalMs: now - startedAt,
        ...meta,
      });
      lastAt = now;
    },
    finish(meta = {}) {
      const summary = {
        steps,
        totalMs: Date.now() - startedAt,
        ...meta,
      };
      console.log("[spicy-profile]", JSON.stringify(summary));
      return summary;
    },
  };
}

function createSpicyNoMatch(stage) {
  const error = createSourceStageNoMatchError("spicy", stage);
  error.sourceFailureKind = "permanent-no-match";
  error.sourceFailureSource = "spicy-lyrics";
  return error;
}

async function fetchSpicyCommunity(spotifyTrackId, getSpicyCommunityToken) {
  const original = getSpicyCommunityToken();
  const accessToken = String(original || "").trim().replace(/^Bearer\s+/i, "");
  if (!/^[A-Za-z0-9]{22}$/.test(spotifyTrackId) || accessToken.length >= 4096 ||
      !/^[A-Za-z0-9._~+/-]+=*$/.test(accessToken) || /^(?:sl_pk_|sl_sk_|sp_dc=)/i.test(accessToken)) {
    throw new Error("invalid track or bearer");
  }
  const expected = { expectedOperation: "lyrics", expectedOperationId: "0", expectedTrackId: spotifyTrackId };
  const queryResults = await fetchSpicyLyricsQueryWithQueueRetry(
    [{ operation: "lyrics", variables: buildSpicyLyricsQueryVariables(spotifyTrackId) }],
    { "SpicyLyrics-WebAuth": "Bearer " + accessToken },
    { ...expected, stillAuthorized: () => getSpicyCommunityToken() === original },
  );
  const result = selectSpicyQueryResult(queryResults, expected)?.result;
  if (Number(result?.httpStatus) !== 200) throw new Error("query status " + (Number(result?.httpStatus) || 0));
  const { data } = result;
  const payload = isSpicyObjPackPayload(data) ? new SLObjPack().unpack(data) : data;
  if (!payload || (payload.id && payload.id !== spotifyTrackId) ||
      (payload.ids?.spotify && payload.ids.spotify !== spotifyTrackId)) throw new Error("track mismatch");
  if (!extractSpicyPayloadMetadata(payload).attribution?.community) throw new Error("non-community source");
  if (!parseSpicyLyrics(payload).length) throw new Error("empty lyrics");
  return {
    ...payload,
    kinesyncSpicyOrigin: {
      provider: "Spicy Lyrics", source: "spicy-lyrics-api", host: "api.spicylyrics.org",
      url: SPICY_LYRICS_API_URL + "/query", spotifyTrackId, isrc: String(payload.ids?.isrc || "").trim(),
    },
  };
}

async function fetchFromSpicyLyrics(
  track,
  { spicyLyricsPublishableKey = process.env.SPICY_LYRICS_PUBLISHABLE_KEY || "", getSpicyCommunityToken = null } = {},
) {
  track = await resolveLyricsTrackMetadata(track, ["spotifyTrackId"]);
  const profile = createSpicyFetchProfiler();
  const publishableKey = spicyLyricsPublishableKey;

  const directSpotifyId = String(track?.spotifyTrackId || "").trim();
  let spotifyTrackIds = [];
  let idResolvePath = directSpotifyId ? "direct-spotify-track-id" : "unknown";
  if (directSpotifyId) {
    spotifyTrackIds = [directSpotifyId];
    profile.mark("2-spotify-id-resolve", {
      path: idResolvePath,
      candidateCount: spotifyTrackIds.length,
    });
  } else {
    profile.mark("2-spotify-id-resolve", {
      path: "missing-spotify-track-id",
      candidateCount: 0,
    });
    profile.finish({ ok: false, failedStep: "2-spotify-id-resolve" });
    throw createSpicyNoMatch("spotify-track-lookup");
  }

  spicyDebugLog("Spicy source candidate Spotify IDs", {
    directSpotifyId,
    spotifyTrackIds,
  });

  let bestResult = null;
  let lastHardError = null;
  let lastNoMatchError = null;
  let qqReferenceFingerprintPromise = null;
  const getQqReferenceFingerprintLazy = () => {
    if (!shouldUseQqFingerprintForSpicyVariantCheck(track)) {
      return Promise.resolve("");
    }
    if (!qqReferenceFingerprintPromise) {
      qqReferenceFingerprintPromise = resolveQqReferenceFingerprint(track);
    }
    return qqReferenceFingerprintPromise;
  };

  for (const [candidateIndex, spotifyTrackId] of spotifyTrackIds.entries()) {
    let spicyLyricsData;
    try {
      if (getSpicyCommunityToken?.()) {
        try {
          spicyLyricsData = await fetchSpicyCommunity(spotifyTrackId, getSpicyCommunityToken);
        } catch (error) {
          // Never log raw fetch errors, response text, headers or tokens.
          const message = String(error?.message || "");
          const reason = /^(?:HTTP \d{3}|query status \d{1,3}|authorization changed|verification denied|verification unavailable|Spicy returned a service notice without lyrics|invalid track or bearer|track mismatch|non-community source|empty lyrics)$/.test(message)
            ? message : error?.name === "AbortError" ? "timeout" : "network or decoding error";
          console.warn("[spicy] Community query failed, trying developer API", reason);
        }
      }
      if (!spicyLyricsData) {
        spicyLyricsData = await fetchSpicyLyricsByTrackId(spotifyTrackId, publishableKey);
      }
    } catch (error) {
      lastHardError = createSourceStageError("spicy", "backend", error);
      continue;
    }
    if (!spicyLyricsData) {
      lastNoMatchError = createSpicyNoMatch("backend");
      continue;
    }

    const parseStartedAt = Date.now();
    const sourceLabel = getSpicySourceLabel(
      spicyLyricsData,
      track?.durationMs || 0,
    );

    const lyrics = parseSpicyLyrics(spicyLyricsData, track?.durationMs || 0);
    profile.mark(`4-parse-lyrics#${candidateIndex + 1}`, {
      spotifyTrackId,
      lineCount: lyrics.length,
      elapsedMs: Date.now() - parseStartedAt,
    });
    if (!lyrics.length) {
      lastHardError = createSourceStageError("spicy", "payload-parse", new Error("No parseable lyrics"));
      continue;
    }
    const songwriters = extractSpicySongwriters(spicyLyricsData);
    const spicyMetadata = extractSpicyPayloadMetadata(spicyLyricsData);
    const declaredTitleMatch = spicyDeclaredTitlesMatchPlayback(
      track,
      spicyMetadata.titles,
    );
    const { compareAuthoritativeIdentity } = require("./lyricsRecordingIdentity");
    const spicyIdentity = {
      isrc: String(spicyLyricsData?.ids?.isrc || "").trim(),
      spotifyTrackId,
    };
    const identityComparison = compareAuthoritativeIdentity(track, spicyIdentity);
    const identityMatched = identityComparison === true;
    if (identityComparison === false) {
      profile.mark(`5-variant-heuristics#${candidateIndex + 1}`, {
        spotifyTrackId,
        declaredTitleMatch,
        mismatch: true,
        identityConflict: true,
      });
      lastNoMatchError = createSpicyNoMatch("identity-conflict");
      continue;
    }
    const variantStartedAt = Date.now();
    if (
      featuredVariantLyricsMismatch(track, lyrics, {
        source: "spicy",
        spicyDeclaredTitles: spicyMetadata.titles,
        candidateIdentity: spicyIdentity,
      })
    ) {
      profile.mark(`5-variant-heuristics#${candidateIndex + 1}`, {
        spotifyTrackId,
        declaredTitleMatch,
        mismatch: true,
        elapsedMs: Date.now() - variantStartedAt,
      });
      spicyDebugLog("Spicy source rejected feat/variant lyrics mismatch", {
        spotifyTrackId,
        title: String(track?.title || ""),
        spicyVariantTitles: spicyMetadata.titles,
        spicyFingerprintPreview: buildLyricsContentFingerprint(lyrics, track).slice(
          0,
          160,
        ),
      });
      lastNoMatchError = createSpicyNoMatch("featured-variant-mismatch");
      continue;
    }
    profile.mark(`5-variant-heuristics#${candidateIndex + 1}`, {
      spotifyTrackId,
      declaredTitleMatch,
      mismatch: false,
      elapsedMs: Date.now() - variantStartedAt,
    });
    let qqReferenceFingerprint = "";
    if (
      !identityMatched &&
      shouldUseQqFingerprintForSpicyVariantCheck(track) &&
      declaredTitleMatch !== true
    ) {
      const qqStartedAt = Date.now();
      qqReferenceFingerprint = await getQqReferenceFingerprintLazy();
      profile.mark(`6-qq-fingerprint#${candidateIndex + 1}`, {
        spotifyTrackId,
        ran: true,
        hasFingerprint: Boolean(qqReferenceFingerprint),
        elapsedMs: Date.now() - qqStartedAt,
      });
      if (
        qqReferenceFingerprint &&
        !lyricsContentFingerprintsMatch(
          qqReferenceFingerprint,
          buildLyricsContentFingerprint(lyrics, track),
        )
      ) {
        spicyDebugLog("Spicy source rejected QQ fingerprint mismatch", {
          spotifyTrackId,
          title: String(track?.title || ""),
          qqReferenceFingerprintPreview: String(qqReferenceFingerprint || "").slice(
            0,
            160,
          ),
          spicyFingerprintPreview: buildLyricsContentFingerprint(
            lyrics,
            track,
          ).slice(0, 160),
        });
        lastNoMatchError = createSpicyNoMatch("featured-variant-mismatch");
        continue;
      }
    } else {
      profile.mark(`6-qq-fingerprint#${candidateIndex + 1}`, {
        spotifyTrackId,
        ran: false,
        skippedReason:
          declaredTitleMatch === true
            ? "declared-titles-matched"
            : "not-required",
      });
    }

    const fetchedAt = Date.now();
    const spicyOrigin = spicyLyricsData.kinesyncSpicyOrigin || {
      provider: "Spicy Lyrics",
      source: "spicy-lyrics-api",
      host: "api.spicylyrics.org",
      url: `${SPICY_LYRICS_API_URL}/v1/lyrics/${spotifyTrackId}`,
      spotifyTrackId,
      isrc: String(spicyLyricsData?.ids?.isrc || "").trim(),
    };
    const candidate = {
      lyrics,
      source: sourceLabel,
      metadata: {
        fetchOrigin: { ...spicyOrigin },
        spicyApi: { fetchedAt, expiresAt: fetchedAt + 30 * 24 * 60 * 60 * 1000 },
        ...(songwriters.length ? { credits: { songwriters } } : {}),
        ...(spicyMetadata.attribution
          ? { attribution: spicyMetadata.attribution }
          : {}),
        ...(spicyMetadata.titles.length
          ? { spicyVariantTitles: spicyMetadata.titles }
          : {}),
        ...(qqReferenceFingerprint
          ? { qqReferenceFingerprint }
          : {}),
      },
    };
    if (!Object.keys(candidate.metadata).length) {
      candidate.metadata = undefined;
    }
    spicyDebugLog("Spicy source parsed candidate", {
      spotifyTrackId,
      source: candidate.source,
      lineCount: Array.isArray(candidate.lyrics) ? candidate.lyrics.length : 0,
      coverageRatio: getLyricsCoverageRatio(
        candidate.lyrics,
        track?.durationMs || 0,
      ),
      firstLinePreview:
        Array.isArray(candidate.lyrics) && candidate.lyrics[0]
          ? String(
              (candidate.lyrics[0].syllables || [])
                .map((part) => part.text || "")
                .join(""),
            ).slice(0, 120)
          : "",
    });

    if (
      !bestResult ||
      shouldUpgradeLyricsCandidate(track, bestResult, candidate)
    ) {
      bestResult = candidate;
    }
    if (getLyricsTimingTier(candidate.source) >= 3) {
      break;
    }
  }

  if (bestResult?.lyrics?.length) {
    profile.finish({
      ok: true,
      source: bestResult.source,
      lineCount: bestResult.lyrics.length,
      idResolvePath,
      candidateCount: spotifyTrackIds.length,
    });
    return bestResult;
  }
  profile.finish({
    ok: false,
    idResolvePath,
    candidateCount: spotifyTrackIds.length,
    lastHardError: lastHardError?.message || null,
    lastNoMatchError: lastNoMatchError?.message || null,
  });
  if (lastHardError) {
    throw lastHardError;
  }
  if (lastNoMatchError) {
    throw lastNoMatchError;
  }
  throw createSpicyNoMatch("backend");
}

function parseLyricsFile(text) {
  // Bound the source and expanded line text in UTF-16 code units.
  const maxTextLength = 1024 * 1024;
  if (typeof text !== "string" || text.length > maxTextLength || !text.trim()) return null;

  let document;
  try {
    const { load, CORE_SCHEMA } = require("js-yaml");
    document = load(text, { schema: CORE_SCHEMA, maxDepth: 32, maxTotalMergeKeys: 0 });
  } catch {
    return null;
  }

  // Inspect only the supported record shape. Collection aliases in scalar
  // fields and recursive or unsupported structures fail these shape checks.
  const isMapping = value => value && typeof value === "object" && !Array.isArray(value);
  const hasOnlyKeys = (value, keys) => isMapping(value) &&
    Object.keys(value).every(key => keys.includes(key));
  const isTime = value => Number.isFinite(value) && value >= 0;
  if (!hasOnlyKeys(document, ["version", "metadata", "lines", "plain"]) ||
      document.version !== "1.0" ||
      (document.plain !== undefined && typeof document.plain !== "string") ||
      (document.metadata !== undefined && (!isMapping(document.metadata) ||
        Object.values(document.metadata).some(value => value !== null && typeof value === "object"))) ||
      !Array.isArray(document.lines) || !document.lines.length || document.lines.length > 4000) {
    return null;
  }

  const lyrics = [];
  let previousLineStart = 0;
  let wordCount = 0;
  let textLength = 0;
  let hasFinerTiming = false;
  for (const line of document.lines) {
    if (!hasOnlyKeys(line, ["text", "start_ms", "end_ms", "words"])) return null;
    const { text: lineText, start_ms: lineStartTime, end_ms: lineEndTime, words } = line;
    if (typeof lineText !== "string") return null;
    textLength += lineText.length;
    if (textLength > maxTextLength || !lineText.trim() ||
        !isTime(lineStartTime) || lineStartTime < previousLineStart ||
        !isTime(lineEndTime) || lineEndTime <= lineStartTime ||
        !Array.isArray(words) || !words.length) {
      return null;
    }
    wordCount += words.length;
    if (wordCount > 20000) return null;

    const syllables = [];
    let offset = 0;
    let previousEnd = lineStartTime;
    for (let index = 0; index < words.length; index++) {
      const word = words[index];
      if (!hasOnlyKeys(word, ["text", "start_ms", "end_ms"]) ||
          typeof word.text !== "string" || !word.text.length ||
          !lineText.startsWith(word.text, offset) || !word.text.trim() ||
          !isTime(word.start_ms) || word.start_ms < previousEnd) {
        return null;
      }
      const endTime = word.end_ms === undefined
        ? (index + 1 < words.length ? words[index + 1]?.start_ms : lineEndTime)
        : word.end_ms;
      if (!isTime(endTime) || endTime <= word.start_ms || endTime > lineEndTime) return null;
      syllables.push({ text: word.text, startTime: word.start_ms, endTime });
      hasFinerTiming ||= word.start_ms !== lineStartTime || endTime !== lineEndTime;
      previousEnd = endTime;
      offset += word.text.length;
    }
    if (offset !== lineText.length) return null;
    previousLineStart = lineStartTime;
    lyrics.push({ lineStartTime, lineEndTime, syllables });
  }
  return hasFinerTiming ? lyrics : null;
}

async function fetchFromLrcLib(track, { spotifyAccessToken = "" } = {}) {
  track = await resolveLyricsTrackMetadata(track, lyricsTextMatchFields, { spotifyAccessToken });
  if (!track.title?.trim() || !track.artist?.trim()) return null;
  const rawTitle = String(track?.title || "").trim();
  const rawArtist = String(track?.artist || "").trim();
  const titleWithoutCommonSuffix = rawTitle
    .replace(/\s*[-:|]\s*(single|ep|album|ost|soundtrack)\b.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const titleWithoutBrackets = rawTitle
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const primaryArtist = getPrimaryArtistName(rawArtist);
  const artistWithoutBrackets = rawArtist
    .replace(/\([^)]*\)|\[[^\]]*\]|\{[^}]*\}/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  const titleVariants = [];
  const seenTitle = new Set();
  for (const value of [
    rawTitle,
    titleWithoutBrackets,
    titleWithoutCommonSuffix,
  ]) {
    const safe = String(value || "").trim();
    const key = safe.toLowerCase();
    if (!safe || seenTitle.has(key)) {
      continue;
    }
    seenTitle.add(key);
    titleVariants.push(safe);
  }

  const parenthesizedArtistTokens = Array.from(
    rawArtist.matchAll(/\(([^)]+)\)|\[([^\]]+)\]|\{([^}]+)\}/g),
  )
    .map((match) => (match[1] || match[2] || match[3] || "").trim())
    .filter(Boolean)
    .flatMap((value) =>
      value
        .split(/[,&/|]+/)
        .map((token) => token.trim())
        .filter(Boolean),
    );

  const artistVariants = [];
  const seenArtist = new Set();
  for (const value of [
    rawArtist,
    primaryArtist,
    artistWithoutBrackets,
    ...buildMusixmatchArtistVariants(rawArtist),
    ...parenthesizedArtistTokens,
  ]) {
    const safe = String(value || "").trim();
    const key = safe.toLowerCase();
    if (!safe || seenArtist.has(key)) {
      continue;
    }
    seenArtist.add(key);
    artistVariants.push(safe);
  }

  const queryVariants = [];
  const seenQuery = new Set();
  for (const title of titleVariants) {
    for (const artist of artistVariants) {
      const key = `${title.toLowerCase()}|${artist.toLowerCase()}`;
      if (seenQuery.has(key)) {
        continue;
      }
      seenQuery.add(key);
      queryVariants.push({ track_name: title, artist_name: artist });
    }
    const titleOnlyKey = `${title.toLowerCase()}|`;
    if (!seenQuery.has(titleOnlyKey)) {
      seenQuery.add(titleOnlyKey);
      queryVariants.push({ track_name: title });
    }
  }

  for (const title of titleVariants) queryVariants.push({ q: title });

  const candidates = [];
  const seenCandidates = new Set();
  let lastError = null;

  const { recordingIdentityMatches } = require("./lyricsRecordingIdentity");
  const candidateDurationMs = item => Number(item?.durationMs || Number(item?.duration) * 1000);
  const matchesRecording = item => recordingIdentityMatches(
    track, item?.trackName || item?.name, item?.artistName, candidateDurationMs(item),
  );
  const matchedTrack = item => ({
    id: item.id, title: item.trackName || item.name, artist: item.artistName,
    durationMs: candidateDurationMs(item),
  });
  const requests = ["search", "get"].flatMap(mode => queryVariants
    .filter(query => mode === "search" || (query.track_name && query.artist_name))
    .map(query => ({ mode, query })));
  async function lookup({ mode, query }) {
    const params = mode === "get" && track.durationMs > 0
      ? { ...query, duration: track.durationMs / 1000 } : query;
    try {
      const payload = await fetchJsonWithRetry(
        `https://lrclib.net/api/${mode}`,
        { params, timeoutMs: 8_000, headers: {
          Accept: "application/json",
          "User-Agent": "KineSyncDesktopBridge/1.0 (+https://github.com)",
        } },
        { attempts: 1 },
      );
      return mode === "get" ? (payload ? [payload] : []) : Array.isArray(payload) ? payload : [];
    } catch (error) {
      if (!/^HTTP 404\b/i.test(String(error?.message))) lastError = error;
      return [];
    }
  }
  function addCandidates(batch) {
    for (const item of batch) {
      if (!item || typeof item !== "object") continue;
      const key = `${String(item.id || "")}|${normalizeText(item.trackName || item.name || "")}|${normalizeText(item.artistName || "")}|${String(item.durationMs || item.duration || "")}`;
      if (seenCandidates.has(key)) continue;
      seenCandidates.add(key);
      candidates.push(item);
    }
  }
  // Keep canonical search-before-get order for deduplication and ranking,
  // regardless of which requests finish first.
  const batches = await mapWithConcurrency(requests, 4, lookup);
  batches.forEach(addCandidates);

  const identityMatches = candidates.filter(matchesRecording).map(item => ({
    item,
    delta: Math.abs(Number(track.durationMs || 0) - candidateDurationMs(item)),
  })).sort((a, b) => Number(!a.item.syncedLyrics) - Number(!b.item.syncedLyrics) ||
    a.delta - b.delta || Number(a.item.id) - Number(b.item.id));
  const ranked = candidates.map((item) => ({
    item,
    score: scoreCandidate(track, item?.trackName || item?.name || "", item?.artistName || ""),
  })).sort((a, b) => b.score - a.score);
  const lrclibMinScore = Math.max(3.5, MATCH_ACCEPTANCE_THRESHOLD - 1);
  const scoredFallback = ranked.filter((candidate) =>
    candidate.score >= lrclibMinScore &&
    isLikelySameTrack(track, candidate.item?.trackName || candidate.item?.name || "",
      candidate.item?.artistName || "", candidateDurationMs(candidate.item)),
  ).slice(0, 8);

  const likelyLrcLibCandidates = identityMatches.length ? identityMatches : scoredFallback;
  for (const { item } of likelyLrcLibCandidates) {
    if (item.instrumental === true || String(item.instrumental || "").toLowerCase() === "true") {
      return { lyrics: [], source: "lrclib-instrumental", metadata: { instrumental: true } };
    }
    const wordLyrics = item.hasWordSync === true ? parseLyricsFile(item.lyricsfile) : null;
    const lyrics = wordLyrics || (item.syncedLyrics ? parseLrc(item.syncedLyrics) : []);
    if (lyrics.length) {
      return { lyrics, source: wordLyrics ? "lrclib-word" : "lrclib-fallback", metadata: { matchedTrack: matchedTrack(item) } };
    }
  }
  // Plain lyrics are a last-resort candidate. They stay untimed so callers can
  // keep looking for a timed result and never pass them to a timed renderer.
  for (const entry of likelyLrcLibCandidates) {
    const item = entry.item || entry;
    const plain = String(item?.plainLyrics || "").trim();
    if (!plain) continue;
    const lines = plain.split(/\r?\n/).map(text => text.trim()).filter(Boolean)
      .map(text => ({ lineStartTime: 0, lineEndTime: 0,
        syllables: [{ text, startTime: 0, endTime: 0 }] }));
    if (lines.length) {
      return { lyrics: lines, source: "lrclib-plain", metadata: { untimed: true,
        matchedTrack: { id: item.id, title: item.trackName || item.name, artist: item.artistName, durationMs: candidateDurationMs(item) } } };
    }
  }
  if (lastError) throw lastError;
  return null;
}

async function previewNeteaseSearchCandidates(track) {
  const queryVariants = buildQueryVariants(track).slice(0, MAX_QUERY_VARIANTS);
  const rawSongs = [];

  await Promise.all(
    queryVariants.map(async (query) => {
      try {
        const payload = await fetchNeteaseSearchJson(query, {
          timeoutMs: 10_000,
        });
        const songs = Array.isArray(payload?.result?.songs)
          ? payload.result.songs
          : [];
        rawSongs.push(...songs);
      } catch {
        // Try next query variant.
      }
    }),
  );

  const deduped = [];
  const seen = new Set();
  for (const song of rawSongs) {
    const id = Number(song?.id || 0);
    if (!id || seen.has(id)) {
      continue;
    }
    seen.add(id);
    deduped.push(song);
  }

  return deduped
    .map(song => {
      const { title, artist, score, durationMs } = matchNeteaseSong(track, song);
      return { title, artist, score, durationMs, songId: Number(song?.id || 0) };
    })
    .sort((a, b) => b.score - a.score);
}
