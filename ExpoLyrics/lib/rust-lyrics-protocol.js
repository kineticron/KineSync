// Live-track transport only. No animation tick or network work belongs here.
function getBackgroundEnd(line) {
  let end = line.lineEndTime;
  for (const syllable of line.backgroundSyllables ?? []) end = Math.max(end, syllable.endTime);
  for (const background of line.spicyBackgrounds ?? []) {
    end = Math.max(end, background.lineEndTime);
    for (const syllable of background.syllables ?? []) end = Math.max(end, syllable.endTime);
  }
  return end;
}
function invalidVoiceTiming(voice) {
  if (!voice || !Array.isArray(voice.words) || !voice.words.length) return true;
  for (const word of voice.words) {
    if (!Number.isFinite(word.start) || !Number.isFinite(word.end) || word.end < word.start || !word.text) return true;
  }
  return false;
}
function buildRustTrackBody(trackId, lines, prepared) {
  if (!trackId || (!lines.length && !prepared?.empty)) throw new Error('Waiting for current-track timed lyrics');
  if (lines.length && prepared?.empty) throw new Error('Empty state requires no lyric rows');
  for (const line of lines) {
    if (!Number.isFinite(line.lineStartTime) || !Number.isFinite(line.lineEndTime) || line.lineEndTime <= line.lineStartTime || !line.syllables.length) throw new Error('Rust requires timed lyric lines');
    for (const atom of line.syllables) {
      if (!Number.isFinite(atom.startTime) || !Number.isFinite(atom.endTime) || atom.endTime < atom.startTime || !atom.text) throw new Error('Rust received invalid syllable timing');
    }
  }
  return { schema: 6, ...(prepared ? { settings: prepared.settings } : {}), ...(prepared?.credits && !prepared.empty ? { credits: prepared.credits } : {}), ...(prepared?.empty ? { empty: prepared.empty } : {}), track_id: trackId, lines: lines.map((line, lineIndex) => {
    const backgroundEnd = getBackgroundEnd(line);
    const backgrounds = prepared?.backgrounds?.[lineIndex] ?? [];
    if (backgrounds.some(invalidVoiceTiming)) throw new Error('Rust received invalid background vocal timing');
    return {
      start: line.lineStartTime, end: line.lineEndTime,
      ...(backgroundEnd > line.lineEndTime ? { background_end: backgroundEnd } : {}),
      ...(prepared ? { paint: prepared.paints[lineIndex] } : {}),
      ...(backgrounds.length ? { backgrounds } : {}),
      atoms: line.syllables.map((atom, index) => {
        const next = line.syllables[index + 1];
        const gap = atom.isPartOfWord === false && next && !/\s$/u.test(atom.text) && !/^\s/u.test(next.text);
        return { text: atom.text + (!prepared && gap ? ' ' : ''), start: atom.startTime, end: atom.endTime };
      }),
    };
  }) };
}
function rustTrackContentKey(body) {
  // Empty scenes paint only their title and subtitle. Viewport resize is
  // handled by the native surface, independently of the packet.
  return JSON.stringify(body.empty ?? body);
}
function encodeRustTrack(body, generation, transition) {
  const serialized = JSON.stringify({
    ...body, generation,
    ...(transition ? { render_epoch: transition.epoch, reduce_motion: transition.reducedMotion } : {}),
  });
  let bytes = 0;
  for (const character of serialized) {
    const code = character.codePointAt(0);
    bytes += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
  }
  if (bytes > 2000000) throw new Error('Rust track payload exceeds 2 MB');
  return serialized;
}
function buildRustTrack(trackId, generation, lines, prepared) {
  return encodeRustTrack(buildRustTrackBody(trackId, lines, prepared), generation);
}
function createRustRenderIdentity(readId, listen, nextEpoch) {
  let snapshot = { id: readId(), epoch: nextEpoch() };
  const getSnapshot = () => {
    const id = readId();
    if (id !== snapshot.id) snapshot = { id, epoch: nextEpoch() };
    return snapshot;
  };
  return {
    getSnapshot,
    subscribe(change) {
      // Zustand publishes synchronously, even when React batches A → B → A.
      let delivered = getSnapshot();
      return listen(() => {
        const current = getSnapshot();
        if (current !== delivered) {
          delivered = current;
          change();
        }
      });
    },
  };
}
function anchorChanged(state, previous) {
  return state.playbackRate !== previous.playbackRate || state.anchorPositionMs !== previous.anchorPositionMs || state.anchorMonotonicMs !== previous.anchorMonotonicMs ||
    state.isPlaying !== previous.isPlaying || state.currentTrack?.id !== previous.currentTrack?.id;
}
function projectPosition(state, now) {
  return Math.max(0, Math.min(state.currentTrack?.durationMs || 86400000,
    state.anchorPositionMs + (state.isPlaying ? Math.max(0, now - state.anchorMonotonicMs) * (state.playbackRate ?? 1) : 0)));
}
module.exports = { buildRustTrack, buildRustTrackBody, encodeRustTrack, rustTrackContentKey, createRustRenderIdentity, anchorChanged, projectPosition };

// Preserve visual-rate time across rate changes, pause/resume and ordinary
// resyncs. A scrub preview or >250ms source discontinuity explicitly snaps.
function nextVisualAnchor(state, now, nativeMs, rate, previous, previewPositionMs) {
  const sourcePosition = projectPosition(state, now);
  const sameTrack = previous?.source.currentTrack?.id === state.currentTrack?.id;
  const correction = sameTrack ? sourcePosition - projectPosition(previous.source, now) : 0;
  const snap = previewPositionMs != null || !sameTrack || Math.abs(correction) > 250 || previous?.preview === true;
  const elapsed = previous?.playing ? Math.max(0, nativeMs - previous.nativeMs) * previous.rate : 0;
  const positionMs = previewPositionMs ?? (!snap && previous ? Math.max(0, previous.positionMs + elapsed + correction) : sourcePosition);
  return { positionMs, nativeMs, playing: previewPositionMs == null && state.isPlaying, rate, snap,
    source: { playbackRate: state.playbackRate, anchorPositionMs: state.anchorPositionMs, anchorMonotonicMs: state.anchorMonotonicMs,
      isPlaying: state.isPlaying, currentTrack: state.currentTrack }, preview: previewPositionMs != null };
}

module.exports.nextVisualAnchor = nextVisualAnchor;
