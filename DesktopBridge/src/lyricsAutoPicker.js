"use strict"

// Inputs are parsed provider packets. Never invent word precision for line lyrics.
function timingRank(packet) {
  if (!packet?.lyrics?.length) return 0
  const source = String(packet.source || "").toLowerCase()
  if (/static|none|plain|untimed/.test(source)) return 0
  if (/karaoke|syllable|word/.test(source)) return 2
  if (/line/.test(source)) return 1
  return 0
}

function pickAutoLyrics(lrcRed, spicy) {
  const lrcRank = timingRank(lrcRed)
  const spicyRank = timingRank(spicy)
  const choose = (result, reason) => ({ result: result || null, reason })
  if (!lrcRank && !spicyRank) return choose(spicy?.lyrics?.length ? spicy : null, "no-synced-lyrics")
  const attribution = spicy?.metadata?.attribution
  if (spicyRank && (attribution?.community || ["spicy_lyrics", "spl"].includes(String(attribution?.source || "").trim().toLowerCase()))) {
    return choose(spicy, "spicy-community")
  }
  if (!spicyRank) return choose(lrcRed, "lrc-only-synced")
  if (!lrcRank) return choose(spicy, "spicy-only-synced")
  const a = lrcRed.lyrics
  const b = spicy.lyrics
  if (a.length !== b.length) return choose(spicy, "line-count-mismatch")
  const normalize = text => String(text || "").normalize("NFKC").toLowerCase().replace(/[\s\p{P}]/gu, "")
  const fullText = (lines, background) => normalize(lines.map(line => {
    const parts = background ? line.backgroundSyllables : line.syllables
    return Array.isArray(parts) && parts.length
      ? parts.map(part => part.text || "").join("")
      : background ? line.backgroundText || "" : line.text || ""
  }).join(""))
  if (fullText(a, false) !== fullText(b, false)) return choose(spicy, "lead-text-mismatch")
  if (fullText(a, true) !== fullText(b, true)) return choose(spicy, "background-text-mismatch")
  for (let i = 0; i < a.length; i++) {
    for (const key of ["lineStartTime", "lineEndTime"]) {
      if (!Number.isFinite(a[i][key]) || !Number.isFinite(b[i][key]) ||
          Math.abs(a[i][key] - b[i][key]) > 100) return choose(spicy, "line-timing-mismatch")
    }
  }
  if (lrcRank < spicyRank) return choose(spicy, "spicy-finer-timing")
  return choose(lrcRed, "equivalent-lrc")
}

// The community exception applies to syllable packets, independently of line priority.
const isCommunitySpicy = packet => {
  if (!String(packet?.source || "").toLowerCase().includes("spicy-lyrics-syllable")) return false
  const attribution = packet?.metadata?.attribution
  return Boolean(attribution?.community || ["spicy_lyrics", "spl"].includes(String(attribution?.source || "").trim().toLowerCase()))
}

// Mirrors getSourcePriorityBucket exactly; its existing service implementation is unchanged.
function sourcePriority(packetOrSource) {
  const source = String(typeof packetOrSource === "string" ? packetOrSource : packetOrSource?.source || "").toLowerCase()
  if (source.includes("lrc-red-karaoke")) return 700
  if (source.includes("lrc-red-line")) return 370
  if (source.includes("local-vault-karaoke")) return 720
  if (source.includes("local-vault-line")) return 380
  if (source.includes("spicy-lyrics-syllable")) return 680
  // Below every untouched online word-synced source.
  if (source.includes("-salvaged")) return 490
  if (source.includes("kugou-krc")) return 620
  if (source.includes("qq-musicu-qrc")) return 600
  if (source.includes("netease-yrc")) return 560
  if (source.includes("musixmatch-richsync")) return 520
  if (source.includes("spicy-lyrics-line")) return 360
  if (source.includes("spicy-lyrics-static")) return 180
  if (source.includes("lrclib-word")) return 500
  if (source.includes("lrclib-plain")) return 40
  if (source.includes("lrclib")) return 320
  if (source.includes("netease-lrc")) return 300
  if (source.includes("musixmatch") && !source.includes("richsync")) return 280
  if (source.includes("qq-")) return 240
  return 200
}

const isSalvaged = packet => String(packet?.source || "").toLowerCase().includes("-salvaged")
const isVault = packet => String(packet?.source || "").toLowerCase().includes("local-vault")

// Time between the first and last timed lyric. A few lines near the end of a
// song have a late last point but still cover almost none of it.
function timedSpanMs(lyrics) {
  let first = Infinity
  let last = 0
  for (const line of lyrics || []) {
    first = Math.min(first, Number(line?.lineStartTime) || 0)
    last = Math.max(last, Number(line?.lineEndTime) || 0)
  }
  return Math.max(0, last - first)
}

// Used only to keep looking. Sparse songs and long intros exist, so this never
// rejects lyrics.
function mayBePartialLyrics(lyrics, durationMs) {
  const duration = Number(durationMs) || 0
  const start = Math.min(...lyrics.map(line => Number(line?.lineStartTime) || 0))
  return timedSpanMs(lyrics) * 2 < duration || lyrics.length * 10_000 < duration || start * 5 > duration
}

/** Lyrics replace a salvage unless they are only a fragment beside it. */
function canReplaceSalvagedLyrics(candidate, salvaged) {
  return Boolean(candidate?.lyrics?.length) &&
    candidate.lyrics.length * 2 >= salvaged.lyrics.length &&
    timedSpanMs(candidate.lyrics) * 2 >= timedSpanMs(salvaged.lyrics)
}

/**
 * Drops fragments, then prefers match score, line count, span and source name.
 * Full ties keep the earlier entry, so pass candidates in rank order.
 */
function pickSalvagedLyrics(candidates) {
  const whole = candidates.filter(candidate =>
    candidates.every(other => canReplaceSalvagedLyrics(candidate, other)))
  const compare = (a, b) => Number(b.score || 0) - Number(a.score || 0) ||
    b.lyrics.length - a.lyrics.length || timedSpanMs(b.lyrics) - timedSpanMs(a.lyrics) ||
    String(a.source || "").localeCompare(String(b.source || ""))
  return [...(whole.length ? whole : candidates)].sort(compare)[0] || null
}

/** Remove what the fullest salvage rules out, whatever order it arrived in. */
function filterAutoCandidates(candidates) {
  const salvaged = pickSalvagedLyrics(candidates.filter(isSalvaged))
  if (!salvaged) return candidates
  return candidates.filter(candidate => candidate === salvaged || (!isSalvaged(candidate) &&
    (isVault(candidate) || isCommunitySpicy(candidate) || canReplaceSalvagedLyrics(candidate, salvaged))))
}

function shouldPreferAutoCandidate(track, current, candidate) {
  if (!candidate?.lyrics?.length) return false
  if (!current?.lyrics?.length) return true
  const currentSource = String(current.source || "").toLowerCase()
  const candidateSource = String(candidate.source || "").toLowerCase()
  const currentVault = currentSource.includes("local-vault")
  const candidateVault = candidateSource.includes("local-vault")
  if (currentVault || candidateVault) return sourcePriority(candidate) > sourcePriority(current)
  const currentCommunity = isCommunitySpicy(current)
  const candidateCommunity = isCommunitySpicy(candidate)
  if (currentCommunity || candidateCommunity) return candidateCommunity && !currentCommunity
  if (isSalvaged(current) || isSalvaged(candidate)) {
    const kept = filterAutoCandidates([current, candidate])
    if (kept.length === 1) return kept[0] === candidate
  }

  const currentLrcKaraoke = currentSource.includes("lrc-red-karaoke")
  const candidateLrcKaraoke = candidateSource.includes("lrc-red-karaoke")
  const currentSpicy = currentSource.includes("spicy-lyrics-syllable")
  const candidateSpicy = candidateSource.includes("spicy-lyrics-syllable")
  if ((currentLrcKaraoke && candidateSpicy) || (candidateLrcKaraoke && currentSpicy)) {
    const lrc = currentLrcKaraoke ? current : candidate
    const spicy = currentSpicy ? current : candidate
    const attribution = spicy?.metadata?.attribution || {}
    const provider = `${attribution.source || ""} ${attribution.provider || ""}`.toLowerCase()
    if (!provider.includes("apple")) return candidate === lrc
    return pickAutoLyrics(lrc, spicy).result === candidate
  }
  const karaoke = source => !source.includes("netease-lrc") &&
    /spicy-lyrics-syllable|kugou-krc|qq-musicu-qrc|richsync|lrclib-word|karaoke|yrc/.test(source)
  const currentKaraoke = karaoke(currentSource)
  const candidateKaraoke = karaoke(candidateSource)
  const currentSpicyLine = currentSource.includes("spicy-lyrics-line")
  const candidateSpicyLine = candidateSource.includes("spicy-lyrics-line")
  if (currentSpicyLine !== candidateSpicyLine) {
    if (currentKaraoke || candidateKaraoke) return candidateKaraoke
    // Preserve the existing lrc.red-line exception before Spicy's line rule.
    if (currentSource.includes("lrc-red-line") || candidateSource.includes("lrc-red-line")) return candidateSource.includes("lrc-red-line")
    return candidateSpicyLine
  }
  return sourcePriority(candidate) > sourcePriority(current)
}

function autoCandidateCouldOutrank(track, current, source) {
  if (!current?.lyrics?.length) return true
  const normalized = String(source || "").toLowerCase()
  if (isCommunitySpicy(current)) return normalized === "local-vault"
  // A pending salvage may turn out to be the only complete result.
  if ((normalized === "kugou" || normalized === "qq-direct") && !isVault(current) &&
      mayBePartialLyrics(current.lyrics, track?.durationMs)) return true
  // Pending Spicy can be community syllable, or non-equivalent Apple Music.
  if (normalized === "spicy-lyrics") return true
  const bounds = { "local-vault": 720, "lrc-red": 700, kugou: 620, "qq-direct": 600, netease: 560, musixmatch: 520, lrclib: 500 }
  return (bounds[normalized] ?? 200) >= sourcePriority(current)
}

/**
 * A pending Kugou or QQ salvage can overrule any online winner, whatever its
 * priority, because the comparison depends on lyrics that have not arrived.
 */
function pendingSalvageCouldOverrule(current, source) {
  return (source === "kugou" || source === "qq-direct") && !isVault(current) && !isCommunitySpicy(current)
}

module.exports = { pickAutoLyrics, timingRank, shouldPreferAutoCandidate, autoCandidateCouldOutrank, sourcePriority, isCommunitySpicy,
  pendingSalvageCouldOverrule, mayBePartialLyrics, canReplaceSalvagedLyrics, pickSalvagedLyrics, filterAutoCandidates }
