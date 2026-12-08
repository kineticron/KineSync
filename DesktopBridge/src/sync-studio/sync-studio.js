"use strict";

/*
 * Sync Studio's window. Everything that decides a timing is the phone app's
 * own code, bundled into sync-studio-shared.js (window.KineSyncStudio): the
 * engine's edits, the undo history and the session controller (Start / Commit
 * / End, "Last G: End", "Hold: End", moving between lines, rewinding). This
 * file only gives that controller the song (Spotify through the bridge, or an
 * audio file), keeps drafts and settings in this window's storage, draws the
 * lines and maps the keyboard.
 */
(() => {
  const K = window.KineSyncStudio;
  const api = window.bridgeSyncStudio;
  const $ = (id) => document.getElementById(id);
  if (!K || !api) return;

  // ---- Drafts and settings (this window's storage; the phone keeps its own) ----

  const DRAFTS_KEY = "kinesync_sync_studio_drafts_v2";
  const SETTINGS_KEY = "kinesync_sync_studio_settings_v1";
  const MAX_DRAFTS = 5;
  const readJson = (key) => {
    try { return JSON.parse(localStorage.getItem(key) || "null"); } catch { return null; }
  };
  const writeJson = (key, value) => {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage full or blocked: the session still works */ }
  };
  const validDraft = (draft) => draft && draft.version === 1 && Array.isArray(draft.lines) && draft.lines.length > 0;
  let draftCount = 0;
  const withDraftId = (project) => (project.id ? project : { ...project, id: `d${Date.now().toString(36)}${(draftCount++).toString(36)}` });
  let drafts = (Array.isArray(readJson(DRAFTS_KEY)) ? readJson(DRAFTS_KEY) : []).filter(validDraft).map(withDraftId).slice(0, MAX_DRAFTS);
  const saveDrafts = () => writeJson(DRAFTS_KEY, drafts);
  const rememberDraft = (project) => {
    const saved = withDraftId(project);
    drafts = [saved, ...drafts.filter((draft) => draft.id !== saved.id)].slice(0, MAX_DRAFTS);
    saveDrafts();
  };
  const discardDraft = (id) => {
    drafts = drafts.filter((draft) => draft.id !== id);
    saveDrafts();
  };

  // Slide mode is a touch gesture: the desktop always taps.
  let settings = { ...K.normalizeSyncStudioSettings(readJson(SETTINGS_KEY)), wordMethod: "tap" };
  const updateSettings = (patch) => {
    settings = { ...settings, ...patch, wordMethod: "tap" };
    writeJson(SETTINGS_KEY, settings);
    render();
    // The line editor shows the Hear it offset, and the Advanced tools the syllable language.
    lineEditor?.refresh();
    advancedPanel?.refresh();
  };
  let lineEditor = null;
  let advancedPanel = null;

  // ---- The song: Spotify through the bridge, or an audio file ----

  /** Spotify's position, from the same playback packets the lyrics view gets. */
  const spotify = { position: 0, at: 0, playing: false, durationMs: 0, track: null, seekHold: null };
  /** After a seek, Spotify may report the old position for a moment: keep the seek. */
  const SEEK_HOLD_MS = 2500;
  const RESYNC_MS = 300;
  const spotifyPosition = () => {
    const position = spotify.position + (spotify.playing ? Date.now() - spotify.at : 0);
    return Math.max(0, spotify.durationMs > 0 ? Math.min(position, spotify.durationMs) : position);
  };
  const applyPlayback = (packet) => {
    if (!packet) return;
    const capturedAt = Number(packet.timestamp || packet.capturedAtMs || 0) || Date.now();
    const next = Math.max(0, Number(packet.positionMs || 0)) + (packet.isPlaying ? Math.max(0, Date.now() - capturedAt) : 0);
    const trackChanged = String(packet.trackId || "") !== String(spotify.track?.trackId || "");
    spotify.track = packet;
    spotify.durationMs = Math.max(0, Number(packet.durationMs || 0));
    const hold = spotify.seekHold;
    if (hold && !trackChanged && Date.now() - hold.at < SEEK_HOLD_MS && Math.abs(next - spotifyPosition()) > 1200) return;
    spotify.seekHold = null;
    if (trackChanged || Boolean(packet.isPlaying) !== spotify.playing || Math.abs(next - spotifyPosition()) > RESYNC_MS) {
      spotify.position = next;
      spotify.at = Date.now();
      spotify.playing = Boolean(packet.isPlaying);
    }
    if (trackChanged) renderStart();
    renderMatch();
  };

  const audio = new Audio();
  audio.preservesPitch = true;
  /** An audio file playing instead of Spotify: exact timing, and it can be slowed down. */
  let local = null;

  const player = {
    position: () => (local ? audio.currentTime * 1000 : spotifyPosition()),
    seek(positionMs) {
      const target = Math.max(0, Math.round(positionMs));
      if (local) { audio.currentTime = target / 1000; return; }
      api.command({ type: "playback:seek", positionMs: target });
      spotify.position = target;
      spotify.at = Date.now();
      spotify.seekHold = { at: Date.now() };
    },
    play() {
      if (local) { if (audio.paused) void audio.play().catch(() => {}); return; }
      if (!spotify.playing) {
        api.command({ type: "playback:playPause" });
        spotify.position = spotifyPosition();
        spotify.at = Date.now();
        spotify.playing = true;
      }
    },
    isPlaying: () => (local ? !audio.paused : spotify.playing),
    toggle() {
      if (local) { if (audio.paused) void audio.play().catch(() => {}); else audio.pause(); return; }
      spotify.position = spotifyPosition();
      spotify.at = Date.now();
      spotify.playing = !spotify.playing;
      api.command({ type: "playback:playPause" });
    },
    durationMs: () => (local ? (Number.isFinite(audio.duration) ? audio.duration * 1000 : 0) : spotify.durationMs),
  };

  const openAudioFile = (file) => {
    if (!file) return;
    closeAudioFile();
    // Spotify stops, so only the file is heard.
    if (spotify.playing) player.toggle();
    local = { name: file.name, url: URL.createObjectURL(file) };
    audio.src = local.url;
    audio.playbackRate = 1;
    $("rate").value = "1";
    render();
  };
  const closeAudioFile = () => {
    if (!local) return;
    audio.pause();
    audio.removeAttribute("src");
    audio.load();
    URL.revokeObjectURL(local.url);
    local = null;
    render();
  };

  // ---- The session: the app's own controller ----

  const history = K.createStudioHistory({ save: rememberDraft });
  let pendingScroll = null;
  const controller = K.createStudioController({
    history,
    player,
    settings: () => settings,
    onShowRow: (index) => { pendingScroll = index; },
  });
  history.subscribe(() => render());
  controller.subscribe(() => render());

  const project = () => history.project();
  const songTrack = () => {
    const playing = spotify.track;
    return playing ? { id: playing.trackId, title: playing.title, spotifyTrackId: playing.spotifyTrackId } : null;
  };

  const openProject = (next) => {
    selection = [];
    const opened = withDraftId(next);
    controller.openProject(opened, { wasDraft: drafts.some((draft) => draft.id === opened.id) });
    pendingScroll = controller.getState().cursor;
  };

  const leave = (keep) => {
    const result = history.close({ keep });
    if (result && result.remember) rememberDraft(result.remember);
    else if (result && result.discard) discardDraft(result.discard);
    closeAudioFile();
    controller.setMode("edit");
    render();
  };

  // ---- Drawing ----

  const escape = (text) => String(text ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const clock = (ms, tenths = false) => {
    if (!Number.isFinite(ms) || ms < 0) ms = 0;
    const minutes = Math.floor(ms / 60000);
    const seconds = Math.floor((ms % 60000) / 1000);
    const rest = tenths ? `.${Math.floor((ms % 1000) / 100)}` : "";
    return `${minutes}:${String(seconds).padStart(2, "0")}${rest}`;
  };
  const stamp = (ms) => (ms == null ? "" : `${clock(ms)}.${String(Math.floor((ms % 1000) / 10)).padStart(2, "0")}`);

  /**
   * One line's units as spans. On the highlighted line in Words, tap mode
   * marks the unit being sung (blue), the one Start or Commit starts next
   * (underlined) and the picked one (gold). As the song plays, the line being
   * sung lights its words up (paintLive), as on the phone.
   */
  const unitsHtml = (line, { marks = false, focus = null } = {}) => {
    if (line.instrumental) return "♪ Instrumental · · ·";
    const next = marks && focus == null ? K.nextUntimedWord(line) : -1;
    const units = line.words.map((word, i) => {
      const singing = word.start != null && word.end == null;
      let kind = "";
      if (marks && i === focus) kind = "picked";
      else if (marks && singing) kind = "singing";
      else if (i === next) kind = "next";
      const separator = K.unitSeparator(line, i);
      return `<span class="unit ${kind}" data-unit="${i}">${escape(word.text.trim())}</span>${separator === "·" ? '<span class="unit sep">·</span>' : escape(separator)}`;
    }).join("");
    return line.background ? `(${units})` : units;
  };

  /** A line's state at the end of its row, as on the phone: synced, only a start, nothing yet, or marked to fix. */
  const lineState = (line) => {
    if (line.flagged) return '<span class="line-state flagged" title="Marked to fix">⚑</span>';
    if (K.isLineWordSynced(line)) return '<span class="line-state synced" title="Word-synced">✓</span>';
    if (K.rowStart(line) != null) return '<span class="line-state started" title="Has a start">◷</span>';
    return '<span class="line-state" title="Not synced yet">○</span>';
  };

  const lineClasses = (line, i, cursor) => ["line",
    i === cursor ? "current" : "",
    line.background ? "adlib" : "", line.instrumental ? "instrumental" : "",
    line.flagged ? "flagged" : "", line.oppositeAligned ? "duet" : ""].filter(Boolean).join(" ");

  const renderLines = (current, state) => {
    const picking = batch ? pickable(current) : null;
    $("lines").innerHTML = current.lines.map((line, i) => {
      const pick = picking ? (picking.has(i) ? (batch.picked.includes(i) ? " picked" : " pickable") : " unpickable") : "";
      const mark = picking && picking.has(i)
        ? `<span class="line-state pick-mark">${batch.picked.includes(i) ? "☑" : "☐"}</span>` : lineState(line);
      return `<div class="${lineClasses(line, i, picking ? -1 : state.cursor)}${pick}" data-index="${i}">
      <span class="line-time"><span class="line-number" title="Line ${i + 1}, for commands (/)">${i + 1}</span> ${line.instrumental ? stamp(line.start) : stamp(K.rowStart(line))}</span>
      <span class="line-text">${unitsHtml(line, { marks: !picking && i === state.cursor && state.stage === "words", focus: state.focus })}</span>
      ${mark}
      ${picking ? "<span></span>" : `<button type="button" class="line-more" data-menu="${i}" title="Edit this line (or right-click it)" aria-label="Edit line">⋯</button>`}
    </div>`;
    }).join("");
    live = new Set();
    if (pendingScroll != null && pendingScroll >= 0) $("lines").querySelector(`[data-index="${pendingScroll}"]`)?.scrollIntoView({ block: "center" });
    pendingScroll = null;
  };

  /**
   * The lines being sung right now light their words up as the song reaches
   * them (the word being sung is underlined); a line without word timing
   * lights up whole. Run every frame, touching only those lines.
   */
  let live = new Set();
  let windowsOf = { project: null, windows: [] };
  const paintLive = (current, position) => {
    if (windowsOf.project !== current) windowsOf = { project: current, windows: K.rowWindows(current) };
    const now = new Set();
    windowsOf.windows.forEach((window, i) => { if (window && position >= window.start && position < window.end) now.add(i); });
    for (const i of new Set([...live, ...now])) {
      const row = $("lines").querySelector(`.line[data-index="${i}"]`);
      const line = current.lines[i];
      if (!row || !line) continue;
      const singing = now.has(i);
      const wordTimed = line.words.some((word) => word.start != null);
      row.classList.toggle("playing", singing && (!wordTimed || line.instrumental));
      if (!wordTimed) continue;
      for (const unit of row.querySelectorAll(".line-text .unit[data-unit]")) {
        const word = line.words[Number(unit.dataset.unit)];
        const sung = singing && word?.start != null && word.start <= position;
        const sungNow = sung && (word.end == null || position < word.end);
        unit.classList.toggle("sung", sung && !sungNow);
        unit.classList.toggle("now", sungNow);
      }
    }
    live = now;
  };

  // ---- Picking several lines in the list, as on the phone ----

  /**
   * Picking lines in the list, as on the phone: "Select lines" for the
   * Advanced tools, and "Select multiple lines…" (copy timing). Click lines to
   * pick them, Shift+click to pick every line from the last one picked (a
   * whole verse in two clicks). Esc cancels.
   */
  let batch = null;
  /** The lines selected for the Advanced tools. */
  let selection = [];
  /** Select: any line. Timing: word-synced lines with a match elsewhere. */
  function pickable(current) {
    return new Set(current.lines.flatMap((line, i) => (batch.mode === "select" ? true
      : !line.instrumental && K.isLineWordSynced(line) && K.matchingLines(current, i).length) ? [i] : []));
  }
  const startPicking = (mode, index) => {
    batch = { mode, picked: mode === "select" ? [...selection] : [index], include: false, anchor: index ?? 0 };
    render();
  };
  const stopPicking = () => { batch = null; render(); };
  const pickLine = (index, run) => {
    const current = project();
    if (!batch || !current) return;
    const can = pickable(current);
    if (!can.has(index)) return;
    if (run) {
      const [from, to] = [Math.min(batch.anchor, index), Math.max(batch.anchor, index)];
      batch.picked = Array.from(new Set([...batch.picked, ...[...can].filter((i) => i >= from && i <= to)])).sort((a, b) => a - b);
    } else {
      batch.picked = batch.picked.includes(index) ? batch.picked.filter((i) => i !== index) : [...batch.picked, index].sort((a, b) => a - b);
    }
    batch.anchor = index;
    render();
  };
  function renderBatch(current) {
    const count = batch.picked.length;
    const lines = (n) => `${n} ${n === 1 ? "line" : "lines"}`;
    $("batch-include-row").hidden = batch.mode !== "timing";
    if (batch.mode === "select") {
      $("batch-title").textContent = `${lines(count)} selected`;
      $("batch-hint").textContent = "Click lines to select them; Shift+click selects every line from the last one. Done goes back to Advanced. Esc cancels.";
      $("batch-result").textContent = "";
      $("batch-actions").innerHTML = `<button type="button" class="chip" data-batch="cancel-select">Cancel</button>
        <button type="button" class="chip accent" data-batch="done-select">Done</button>`;
      return;
    }
    const off = K.applyTimingFromLines(current, batch.picked);
    const result = batch.include ? K.applyTimingFromLines(current, batch.picked, { includeSynced: true }) : off;
    $("batch-title").textContent = `Copy timing from ${lines(count)}`;
    $("batch-hint").textContent = "Click synced lines to pick them (Shift+click picks a run). Each copies its rhythm to the lines with exactly its words: main lines to main lines, ad-libs to ad-libs. Esc cancels.";
    $("batch-include").checked = batch.include;
    $("batch-include-label").textContent = `Include lines that are already synced${off.keptSynced ? ` (${off.keptSynced})` : ""}`;
    $("batch-result").textContent = `${result.applied ? `${lines(result.applied)} will change.` : "Nothing to change yet."}${off.skipped ? ` ${off.skipped} with no start yet will be skipped.` : ""}`;
    $("batch-actions").innerHTML = `<button type="button" class="chip" data-batch="cancel">Cancel</button>
      <button type="button" class="chip accent" data-batch="apply-timing" ${result.applied ? "" : "disabled"}>Apply</button>`;
  }

  /** What the pad says about the highlighted line (the phone's hints). */
  const tapHint = (line, focus) => {
    const word = (i) => `“${line.words[i].text.trim()}”`;
    if (focus != null && line.words[focus]) {
      const picked = line.words[focus];
      return picked.start != null && picked.end == null
        ? `Fixing ${word(focus)}: Commit or End when it ends. Click it to let go.`
        : `Fixing ${word(focus)}: Start when it starts. Click it to let go.`;
    }
    const next = K.nextUntimedWord(line);
    const open = K.openUnit(line);
    const done = line.words.length > 0 && next < 0 && line.words.at(-1)?.end != null;
    if (done) return "Already synced. Start or Commit syncs it again from the first word.";
    if (open >= 0) {
      if (next >= 0) return `Singing ${word(open)}: Commit when ${word(next)} starts (it is underlined), End if there is a pause first.`;
      return settings.lastCommitEnds
        ? `Singing ${word(open)}, the last word: End or Commit when it ends.`
        : `Singing ${word(open)}, the last word: End when it ends, or Commit if the next line starts right away.`;
    }
    return next < 0 ? "End when the line ends." : `Start (or Commit) when ${word(next)} starts.`;
  };

  const renderPad = (current, state) => {
    const line = current.lines[state.cursor];
    const preview = state.mode === "preview";
    $("batch-pad").hidden = !batch || preview;
    if (batch && !preview) { $("pad").hidden = true; $("preview-pad").hidden = true; renderBatch(current); return; }
    $("pad").hidden = preview;
    $("preview-pad").hidden = !preview;
    $("lines").hidden = preview;
    $("preview-stage").hidden = !preview;
    $("settings").hidden = preview;
    if (preview) { renderPreviewPad(current); return; }
    if (!line) return;
    const words = state.stage === "words";
    const instrumental = words && line.instrumental;
    $("pad-line").className = ["pad-line", line.background ? "adlib" : "", line.instrumental ? "instrumental" : ""].filter(Boolean).join(" ");
    $("pad-line").innerHTML = unitsHtml(line, { marks: words, focus: state.focus });
    $("word-keys").hidden = !words || instrumental;
    $("instrumental-keys").hidden = !instrumental;
    $("line-keys").hidden = words;
    $("word-tools").hidden = !words;
    $("line-tools").hidden = words;
    $("paste-line").disabled = !state.clip;
    $("hint").textContent = !words
      ? (line.background ? "Ad-libs get their timing in Words. Pick a main line, then press F when it starts and H when the singing pauses."
        : "Press F when this line starts. H marks a pause after the line being sung.")
      : instrumental ? "Press F when the instrumental break starts." : tapHint(line, state.focus);
    $("legend").textContent = words
      ? `F Start · G Commit · H End${settings.holdEnds ? " (or hold F / G)" : ""} · R restart line · W adjust words · S syllables · A advanced · ↑ ↓ lines · K play · P preview · ? all keys`
      : "F line starts · H pause · W adjust timing · E edit line · A advanced · ↑ ↓ lines · K play · Ctrl+C / X / V lines · ? all keys";
  };

  const renderMatch = () => {
    const current = project();
    if (!current) return;
    const match = local ? { ok: true, playing: local.name } : K.songMatches(current, songTrack());
    const node = $("song-match");
    node.textContent = local ? `Syncing against ${local.name}`
      : match.ok ? (match.playing ? `Spotify is playing it` : "") : match.playing ? `Spotify is playing “${match.playing}”, not this song` : "Play this song on Spotify, or open an audio file of it";
    node.classList.toggle("song-match-warning", !match.ok);
  };

  const renderSettings = () => {
    $("set-last-commit").textContent = `Last G: ${settings.lastCommitEnds ? "End" : "Carry"}`;
    $("set-last-commit").setAttribute("aria-pressed", String(settings.lastCommitEnds));
    $("set-hold").textContent = `Hold: ${settings.holdEnds ? "End" : "Off"}`;
    $("set-hold").setAttribute("aria-pressed", String(settings.holdEnds));
    $("set-rewind").textContent = `Rewind: ${settings.autoRewind ? "On" : "Off"}`;
    $("set-rewind").setAttribute("aria-pressed", String(settings.autoRewind));
    if (document.activeElement !== $("set-offset")) $("set-offset").value = String(settings.tapOffsetMs);
    $("set-lead-in").value = String(settings.leadInMs);
    $("syllable-language").value = settings.syllableLanguage;
  };

  let renderQueued = false;
  function render() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      const current = project();
      const state = controller.getState();
      $("start").hidden = Boolean(current);
      $("editor").hidden = !current;
      if (!current) { renderStart(); return; }
      $("song-title").textContent = [current.title || "Untitled", current.artist].filter(Boolean).join(" · ");
      $("undo").disabled = !history.canUndo();
      $("redo").disabled = !history.canRedo();
      for (const button of $("stage").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.stage === state.stage));
      $("stage").hidden = state.mode === "preview";
      $("preview").setAttribute("aria-pressed", String(state.mode === "preview"));
      $("audio-name").textContent = local ? local.name : "Spotify";
      $("rate").hidden = !local;
      $("use-spotify").hidden = !local;
      $("open-audio").textContent = local ? "Another file…" : "Audio file…";
      renderSettings();
      renderMatch();
      renderLines(current, state);
      renderPad(current, state);
      const notice = $("notice");
      notice.hidden = !state.notice;
      notice.textContent = state.notice;
    });
  }

  // The song clock: time, seek bar, the lines being sung, and the preview's player.
  let seeking = false;
  const frame = () => {
    const current = project();
    if (current) {
      const position = player.position();
      const duration = player.durationMs() || current.durationMs || 0;
      $("elapsed").textContent = clock(position, true);
      $("duration").textContent = clock(duration);
      if (!seeking) $("seek").value = String(duration > 0 ? Math.round((position / duration) * 1000) : 0);
      $("play-icon").innerHTML = player.isPlaying() ? '<path d="M7 5h4v14H7zM13 5h4v14h-4z" />' : '<path d="M8 5v14l11-7z" />';
      if (controller.getState().mode === "preview") previewFrameTick(current, position);
      else paintLive(current, position);
    }
    requestAnimationFrame(frame);
  };

  // Notices clear themselves.
  let noticeTimer = 0;
  let shownNotice = "";
  controller.subscribe(() => {
    const { notice } = controller.getState();
    if (notice === shownNotice) return;
    shownNotice = notice;
    clearTimeout(noticeTimer);
    if (notice) noticeTimer = setTimeout(() => controller.setNotice(""), 3500);
  });
  const say = (text) => controller.setNotice(text);

  // ---- The start screen ----

  let currentLyrics = null;
  function renderStart() {
    const playing = spotify.track;
    $("current-song").textContent = playing?.title ? [playing.title, playing.artist].filter(Boolean).join(" · ") : "Waiting for Spotify…";
    const lyrics = currentLyrics && String(currentLyrics.trackId || "") === String(playing?.trackId || "") ? currentLyrics.lyrics || [] : [];
    $("current-lyrics").textContent = lyrics.length
      ? `${lyrics.length} lines of lyrics loaded. Syncing them keeps their text, and lines already timed show their timing.`
      : playing?.title ? "No lyrics are loaded for this song. Paste them below." : "";
    $("start-current").disabled = !lyrics.length;
    if (!$("paste-title").value && playing?.title) $("paste-title").placeholder = playing.title;
    if (!$("paste-artist").value && playing?.artist) $("paste-artist").placeholder = playing.artist;
    $("start-paste").disabled = !$("paste-text").value.trim();
    $("drafts-card").hidden = !drafts.length;
    $("drafts").innerHTML = drafts.map((draft) => {
      const stats = K.progress(draft);
      return `<li class="draft" data-id="${escape(draft.id)}">
        <div class="draft-text"><p class="song-name">${escape(draft.title || "Untitled")}</p>
          <p class="muted">${escape([draft.artist, `${stats.wordTimed} of ${stats.lines} lines word-synced`].filter(Boolean).join(" · "))}</p></div>
        <button type="button" class="chip" data-action="discard">Remove</button>
        <button type="button" class="chip accent" data-action="open">Continue</button>
      </li>`;
    }).join("");
  }

  const metaOfPlaying = () => {
    const playing = spotify.track || {};
    const spotifyTrackId = /^[A-Za-z0-9]{22}$/.test(String(playing.spotifyTrackId || "")) ? playing.spotifyTrackId
      : /^[A-Za-z0-9]{22}$/.test(String(playing.trackId || "")) ? playing.trackId : undefined;
    return { title: String(playing.title || ""), artist: String(playing.artist || ""), album: String(playing.album || "") || undefined,
      spotifyTrackId, trackId: playing.trackId ? String(playing.trackId) : undefined, durationMs: Number(playing.durationMs) || undefined };
  };

  $("start-current").addEventListener("click", () => {
    const lyrics = currentLyrics?.lyrics || [];
    if (!lyrics.length) return;
    openProject(K.projectFromLyrics(lyrics, metaOfPlaying()));
  });
  $("paste-text").addEventListener("input", () => { $("start-paste").disabled = !$("paste-text").value.trim(); });
  $("start-paste").addEventListener("click", () => {
    const text = $("paste-text").value;
    if (!text.trim()) return;
    const playing = metaOfPlaying();
    const title = $("paste-title").value.trim();
    const artist = $("paste-artist").value.trim();
    // Typed a different song: it is not the one playing.
    const typed = (title && title !== playing.title) || (artist && artist !== playing.artist);
    const meta = typed ? { title: title || playing.title, artist: artist || playing.artist } : playing;
    openProject(K.projectFromPlainText(text, meta));
    $("paste-text").value = "";
  });
  $("drafts").addEventListener("click", (event) => {
    const button = event.target.closest("button[data-action]");
    const id = button?.closest(".draft")?.dataset.id;
    const draft = drafts.find((entry) => entry.id === id);
    if (!draft) return;
    if (button.dataset.action === "open") openProject(draft);
    else { discardDraft(id); renderStart(); }
  });

  // ---- The editor's buttons ----

  const leaveDialog = $("leave-dialog");
  $("back").addEventListener("click", () => {
    if (history.isDirty()) leaveDialog.showModal();
    else leave(true);
  });
  $("leave-cancel").addEventListener("click", () => leaveDialog.close());
  $("leave-discard").addEventListener("click", () => { leaveDialog.close(); leave(false); });
  $("leave-keep").addEventListener("click", () => { leaveDialog.close(); leave(true); });

  // Undo. Right after several commands ran together, the first Undo asks: all of them, or just the last one.
  const undoDialog = $("undo-dialog");
  const undo = () => {
    const steps = history.batchOnTop();
    if (steps < 2) { history.undo(); return; }
    $("undo-dialog-text").textContent = `The last Run made ${steps} steps, one per command.`;
    $("undo-all").textContent = `All ${steps} steps`;
    undoDialog.showModal();
  };
  $("undo-cancel").addEventListener("click", () => undoDialog.close());
  $("undo-last").addEventListener("click", () => { undoDialog.close(); history.undo(); });
  $("undo-all").addEventListener("click", () => { undoDialog.close(); history.undoBatch(); });
  $("undo").addEventListener("click", undo);
  $("redo").addEventListener("click", () => history.redo());
  $("stage").addEventListener("click", (event) => {
    const stage = event.target.closest("button[data-stage]")?.dataset.stage;
    const current = project();
    if (!stage || !current) return;
    controller.setStage(stage);
    const target = K.nextIndexToSync(current, -1, stage);
    if (target >= 0) { controller.moveCursor(target); pendingScroll = target; }
    render();
  });

  // ---- The preview: the app's own lyrics player, playing your sync ----

  /**
   * As on the phone, the preview is the real player (the Spicy or AMLL style,
   * the same renderer pages as the lyrics view) showing your sync, with fixes
   * for the line being sung underneath. Its style and text size are the lyrics
   * view's unless changed here.
   */
  const shared = window.KineSyncLyricsShared;
  const PREVIEW_FRAMES = { spicy: "lyrics-view/spicy-frame.html", amll: "lyrics-view/amll-frame.html" };
  const PREVIEW_STYLE_KEY = "kinesync.syncStudio.previewStyle";
  const FONT_KEY = "kinesync.lyricsView.fontScale";
  const readPreviewStyle = () => {
    try {
      const own = localStorage.getItem(PREVIEW_STYLE_KEY);
      if (own === "spicy" || own === "amll") return own;
      return JSON.parse(localStorage.getItem("kinesync.lyricsView") || "{}").style === "amll" ? "amll" : "spicy";
    } catch {
      return "spicy";
    }
  };
  const readFontScale = () => {
    try {
      const value = Number(localStorage.getItem(FONT_KEY));
      return Number.isFinite(value) && value > 0 ? Math.max(0.8, Math.min(2.6, value)) : 1.25;
    } catch {
      return 1.25;
    }
  };
  const previewFrame = $("preview-frame");
  const preview = { style: readPreviewStyle(), ready: false, loaded: "", sent: null, followTimer: 0, row: -2, project: null };
  const sendPreview = (payload) => {
    if (preview.ready && previewFrame.contentWindow) previewFrame.contentWindow.postMessage({ kinesyncLyricsHost: payload }, "*");
  };
  const previewLyrics = () => (project() ? K.lyricsFromProject(project()) : []);
  const sendPreviewLyrics = () => {
    if (!shared) return;
    const lyrics = previewLyrics();
    preview.project = project();
    sendPreview({
      type: "setLyrics",
      lines: preview.style === "amll" ? lyrics.map((line) => shared.toAmllWebLine(line)) : lyrics.map((line) => shared.toSpicyWebLine(line, false)),
      timingMode: shared.detectLyricsTimingMode(lyrics, "sync-studio"),
      emptyTitle: "Nothing synced yet",
      emptySub: "Sync some lines, then preview them.",
      songwriters: [],
      lastLyricEndTime: lyrics.length ? Number(lyrics[lyrics.length - 1]?.lineEndTime || 0) : 0,
    });
  };
  const sendPreviewOptions = (resume = false) => sendPreview({
    type: "options", showTranslatedText: false, tapToSeekEnabled: true, landscapeMode: false,
    fontScale: readFontScale(), fontScaleRange: [0.8, 2.6], selectedKeys: {}, autoFollowEnabled: true,
    ...(resume ? { resumeAutoFollowSignal: Date.now() } : {}),
  });
  const sendPreviewSync = (force) => {
    const positionMs = player.position();
    const isPlaying = player.isPlaying();
    preview.sent = { positionMs, isPlaying, at: Date.now() };
    sendPreview({ type: "sync", active: true, positionMs, previewPositionMs: null, isPlaying, durationMs: player.durationMs() || project()?.durationMs || 0, force });
  };
  const loadPreviewFrame = () => {
    if (preview.loaded === preview.style) { sendPreviewLyrics(); sendPreviewOptions(); sendPreviewSync(true); return; }
    preview.ready = false;
    preview.loaded = preview.style;
    previewFrame.src = PREVIEW_FRAMES[preview.style];
  };
  /** Every frame in the preview: the player follows the song (a jump or a pause at once), and the fixes follow the line being sung. */
  const previewFrameTick = (current, position) => {
    if (preview.ready) {
      const sent = preview.sent;
      const expected = sent ? sent.positionMs + (sent.isPlaying ? Date.now() - sent.at : 0) : -1;
      if (!sent || sent.isPlaying !== player.isPlaying() || Math.abs(position - expected) > 300) sendPreviewSync(true);
      else if (Date.now() - sent.at > 1000) sendPreviewSync(false);
      if (preview.project !== current) sendPreviewLyrics();
    }
    const row = K.lineAtTime(current, position);
    if (row !== preview.row) { preview.row = row; renderPreviewPad(current); }
  };
  window.addEventListener("message", (event) => {
    if (event.source !== previewFrame.contentWindow || typeof event.data?.kinesyncLyricsFrame !== "string") return;
    let message;
    try { message = JSON.parse(event.data.kinesyncLyricsFrame); } catch { return; }
    if (message.type === "ready") {
      preview.ready = true;
      sendPreviewLyrics();
      sendPreviewOptions();
      sendPreviewSync(true);
    } else if (message.type === "linePress") {
      // Click a line in the player: play from it.
      const line = previewLyrics()[Number(message.index)];
      if (line) { player.seek(Number(line.lineStartTime) || 0); player.play(); }
    } else if (message.type === "autoFollowChange" && message.enabled === false) {
      // Scrolled by hand: the player follows the song again a moment later.
      clearTimeout(preview.followTimer);
      preview.followTimer = setTimeout(() => sendPreviewOptions(true), 4000);
    }
  });
  window.addEventListener("storage", (event) => { if (event.key === FONT_KEY) sendPreviewOptions(); });

  /** The fixes under the player: for the line being sung, and for the whole song. */
  function renderPreviewPad(current) {
    const row = K.lineAtTime(current, player.position());
    const line = row >= 0 ? current.lines[row] : null;
    $("preview-now").textContent = line ? `Now: ${line.instrumental ? "♪ Instrumental" : K.lineText(line)}` : "Play the song to fix the line being sung.";
    for (const button of $("preview-pad").querySelectorAll("[data-nudge]")) {
      button.disabled = !line || (button.dataset.nudge === "first" && line.words[0]?.start == null);
    }
    $("preview-flag").disabled = !line;
    $("preview-flag").textContent = line?.flagged ? "⚑ Marked" : "Mark to fix";
    $("preview-flag").setAttribute("aria-pressed", String(Boolean(line?.flagged)));
    const unsynced = current.lines.filter((entry) => !entry.background && K.rowStart(entry) == null).length;
    $("preview-unsynced").hidden = !unsynced;
    $("preview-unsynced").textContent = `${unsynced} ${unsynced === 1 ? "line is" : "lines are"} not synced yet and will be left out.`;
    for (const button of $("preview-style").querySelectorAll("button")) button.setAttribute("aria-pressed", String(button.dataset.style === preview.style));
  }

  /** The local file plays at normal speed in the preview, and syncing gets its speed back. */
  let editRate = null;
  const openPreview = () => {
    editRate = local ? audio.playbackRate : null;
    if (local) audio.playbackRate = 1;
    controller.setMode("preview");
    preview.row = -2;
    loadPreviewFrame();
  };
  const backToEdit = () => {
    controller.backToEdit();
    if (editRate != null && local) audio.playbackRate = editRate;
    editRate = null;
  };
  $("preview").addEventListener("click", () => (controller.getState().mode === "preview" ? backToEdit() : openPreview()));
  $("back-to-edit").addEventListener("click", backToEdit);
  $("preview-pad").addEventListener("click", (event) => {
    const current = project();
    if (!current) return;
    const row = K.lineAtTime(current, player.position());
    const nudge = event.target.closest("button[data-nudge]");
    const style = event.target.closest("button[data-style]");
    const shift = event.target.closest("button[data-shift-all]");
    if (style) {
      preview.style = style.dataset.style;
      try { localStorage.setItem(PREVIEW_STYLE_KEY, preview.style); } catch { /* only a convenience */ }
      loadPreviewFrame();
      renderPreviewPad(current);
    } else if (shift) {
      // Everything feels early or late: move the whole song.
      history.apply((p) => K.shiftAll(p, Number(shift.dataset.shiftAll)));
    } else if (event.target.closest("#preview-flag") && row >= 0) {
      history.apply((p) => K.setFlagged(p, row, !current.lines[row].flagged));
      renderPreviewPad(project());
    } else if (nudge && row >= 0) {
      // Move the line being sung (or its first word), and hear it again.
      const ms = Number(nudge.dataset.ms);
      history.apply((p) => (nudge.dataset.nudge === "line" ? K.shiftLine(p, row, ms) : K.nudgeFirstWord(p, row, ms)));
      controller.goTo(row, true);
    }
  });

  $("save").addEventListener("click", async () => {
    const current = project();
    if (!current) return;
    const lyrics = K.lyricsFromProject(current);
    if (!lyrics.length) { say("Nothing to save yet: sync at least one line first."); return; }
    const track = { id: current.trackId, title: current.title || "Untitled", artist: current.artist, album: current.album,
      durationMs: current.durationMs || 0, spotifyTrackId: current.spotifyTrackId };
    const result = await api.saveToVault(track, lyrics).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    if (!result?.ok) { say(result?.error || "Could not save to the vault."); return; }
    // What is in the vault is now the version leaving can go back to.
    history.markSaved();
    say(result.switched ? "Saved to your vault. KineSync now plays your sync for this song." : "Saved to your vault. Vault sync takes it to your phone.");
  });

  $("export").addEventListener("change", async (event) => {
    const choice = event.target.value;
    event.target.value = "";
    const current = project();
    if (!choice || !current) return;
    const lyrics = K.lyricsFromProject(current);
    if (!lyrics.length) { say("Nothing to export yet: sync at least one line first."); return; }
    const track = { title: current.title, artist: current.artist, album: current.album, durationMs: current.durationMs || 0, spotifyTrackId: current.spotifyTrackId };
    const options = choice === "ttml" ? { format: "ttml", lyrics, track }
      : { format: "lrc", track, body: K.lyricsToLrc(lyrics, { timing: choice.slice(4), adLibs: "lines", title: current.title, artist: current.artist, album: current.album, durationMs: current.durationMs }) };
    const result = await api.exportFile(options).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    if (result?.ok) say(`Exported to ${result.filePath}`);
    else if (!result?.canceled) say(result?.error || "Could not export.");
  });

  /** The three switches, with a message saying what the new setting does (as on the phone). */
  const toggleLastCommit = () => {
    updateSettings({ lastCommitEnds: !settings.lastCommitEnds });
    say(settings.lastCommitEnds ? "Last G: End. Commit on a line's last word ends that word and the line. Commit again to start the next line."
      : "Last G: Carry. Commit on a line's last word ends it and starts the next line's first word right away.");
  };
  const toggleHold = () => {
    updateSettings({ holdEnds: !settings.holdEnds });
    say(settings.holdEnds ? "Hold: End. Hold F or G while the word is sung. Letting go ends it." : "Hold: Off. F and G only start words. H ends the word.");
  };
  const toggleRewind = () => {
    updateSettings({ autoRewind: !settings.autoRewind });
    say(settings.autoRewind ? "Song will rewind 0.5 s after each line is synced." : "Song will keep playing after you sync a line.");
  };
  $("set-last-commit").addEventListener("click", toggleLastCommit);
  $("set-hold").addEventListener("click", toggleHold);
  $("set-rewind").addEventListener("click", toggleRewind);
  $("set-offset").addEventListener("change", (event) => {
    const value = Math.max(-1000, Math.min(1000, Math.round(Number(event.target.value) || 0)));
    updateSettings({ tapOffsetMs: value });
  });
  $("set-lead-in").addEventListener("change", (event) => updateSettings({ leadInMs: Number(event.target.value) }));
  $("syllable-language").innerHTML = K.SYLLABLE_LANGUAGES.map((entry) => `<option value="${escape(entry.id)}">${escape(entry.label)}</option>`).join("");
  $("syllable-language").addEventListener("change", (event) => updateSettings({ syllableLanguage: event.target.value }));
  $("guess-syllables").addEventListener("click", () => {
    let words = 0;
    history.apply((p) => { const result = K.guessSongSyllables(p, settings.syllableLanguage); words = result.words; return result.project; });
    say(words ? `Split ${words} word${words === 1 ? "" : "s"} into syllables. Undo puts them back.` : "No words to split: they are one syllable each, or already split.");
  });

  // The song.
  $("play").addEventListener("click", () => player.toggle());
  $("seek").addEventListener("input", () => { seeking = true; });
  $("seek").addEventListener("change", (event) => {
    seeking = false;
    const duration = player.durationMs() || project()?.durationMs || 0;
    if (duration > 0) player.seek((Number(event.target.value) / 1000) * duration);
  });
  $("open-audio").addEventListener("click", () => $("audio-file").click());
  $("audio-file").addEventListener("change", (event) => { openAudioFile(event.target.files?.[0]); event.target.value = ""; });
  $("use-spotify").addEventListener("click", closeAudioFile);
  $("rate").addEventListener("change", (event) => { if (local) audio.playbackRate = Number(event.target.value) || 1; });

  /**
   * "Hear it" (Adjust words, Adjust timing), as on the phone: the range with
   * the Hear it offset, the pause timed for the moment the song reaches the
   * end once it is really playing, and how far it ran on after the pause
   * learned for "Stop earlier by" (Auto). True when no offset is on.
   */
  let hearTimer = 0;
  let settleTimer = 0;
  const hear = (start, end) => {
    const range = K.hearRange(settings, start, end);
    clearTimeout(hearTimer);
    clearTimeout(settleTimer);
    player.seek(range.start);
    player.play();
    const giveUpAt = Date.now() + Math.max(0, range.end - range.start) + 5000;
    const rate = () => (local ? audio.playbackRate || 1 : 1);
    const pauseNow = (measure) => {
      const sentAt = player.position();
      if (player.isPlaying()) player.toggle();
      if (!measure) return;
      settleTimer = setTimeout(() => {
        if (player.isPlaying()) return;
        const learned = K.learnHearEnd(settings, player.position() - sentAt);
        if (learned) updateSettings(learned);
      }, 700);
    };
    const tick = () => {
      const position = player.position();
      if (Date.now() >= giveUpAt) { pauseNow(false); return; }
      if (!player.isPlaying() || position < range.start - 50) { hearTimer = setTimeout(tick, 10); return; }
      const left = (range.end - position) / rate();
      if (left <= 4) { pauseNow(true); return; }
      hearTimer = setTimeout(tick, left);
    };
    hearTimer = setTimeout(tick, 10);
    return !settings.hearOffsetEnabled;
  };

  // The line editor, as on the phone: right-click a line or its ⋯, Edit line, or E.
  lineEditor = window.KineSyncStudioLineEditor.create({
    K, history, controller, player, say, escape, hear,
    settings: () => settings,
    updateSettings: (patch) => updateSettings(patch),
    onPickLines: startPicking,
  });
  // The Advanced tools (A).
  advancedPanel = window.KineSyncStudioAdvanced.create({
    K, history, player, say, escape,
    settings: () => settings,
    updateSettings: (patch) => updateSettings(patch),
    selection: () => selection.filter((i) => i < (project()?.lines.length ?? 0)),
    setSelection: (next) => { selection = next; render(); },
    onSelectLines: () => startPicking("select", selection.at(-1) ?? 0),
    onJump: (index) => { controller.goTo(index, true); pendingScroll = index; },
    hear,
    gemini: api.gemini ? (model, body) => api.gemini(model, body) : null,
  });
  $("advanced").addEventListener("click", () => advancedPanel.open());
  $("batch-pad").addEventListener("click", (event) => {
    const action = event.target.closest("[data-batch]")?.dataset.batch;
    if (!action || !batch) return;
    const picked = batch.picked;
    if (action === "cancel") stopPicking();
    else if (action === "cancel-select") { stopPicking(); advancedPanel.open(); }
    else if (action === "done-select") { selection = picked; stopPicking(); advancedPanel.open(); }
    else if (action === "apply-timing") {
      let applied = 0;
      const include = batch.include;
      history.apply((p) => { const out = K.applyTimingFromLines(p, picked, { includeSynced: include }); applied = out.applied; return out.project; });
      say(`Timing applied to ${applied} ${applied === 1 ? "line" : "lines"}.`);
      stopPicking();
    }
  });
  $("batch-include").addEventListener("change", (event) => { if (batch) { batch.include = event.target.checked; render(); } });
  $("lines").addEventListener("contextmenu", (event) => {
    const row = event.target.closest(".line");
    if (!row || controller.getState().mode === "preview") return;
    event.preventDefault();
    if (batch) { pickLine(Number(row.dataset.index), true); return; }
    lineEditor.open(Number(row.dataset.index));
  });
  $("edit-line").addEventListener("click", () => lineEditor.open(controller.getState().cursor));
  $("edit-line-lines").addEventListener("click", () => lineEditor.open(controller.getState().cursor));
  $("split-syllables").addEventListener("click", () => lineEditor.open(controller.getState().cursor, "syllables"));

  // The lines: click one to go to it.
  $("lines").addEventListener("click", (event) => {
    const more = event.target.closest(".line-more");
    if (more) { lineEditor.open(Number(more.dataset.menu)); return; }
    if (batch) {
      const picked = event.target.closest(".line");
      if (picked) pickLine(Number(picked.dataset.index), event.shiftKey);
      return;
    }
    const row = event.target.closest(".line");
    if (!row || controller.getState().mode === "preview") return;
    // As on the phone: the song plays from the lead-in before the clicked line, whether or not it has passed.
    controller.goTo(Number(row.dataset.index), true);
  });
  // The pad: click a unit to fix just it.
  $("pad-line").addEventListener("click", (event) => {
    const unit = event.target.closest(".unit[data-unit]");
    if (!unit || controller.getState().stage !== "words") return;
    controller.pickUnit(Number(unit.dataset.unit));
  });

  // ---- Keys: the three tap keys, by keyboard or by mouse ----

  /** The key whose press "Hold: End" is waiting on: only its own release lets go. */
  let heldKey = null;
  const press = (key) => {
    const state = controller.getState();
    const current = project();
    if (!current || state.mode !== "edit") return;
    const line = current.lines[state.cursor];
    if (state.stage === "lines") {
      if (key === "f") controller.tapLineStart();
      else if (key === "h") controller.tapPause();
      return;
    }
    if (line?.instrumental) { if (key === "f" || key === "g") controller.tapInstrumental(); return; }
    if (key === "f") { controller.tapStartKey(); heldKey = "f"; }
    else if (key === "g") { controller.tapCommitKey(); heldKey = "g"; }
    else if (key === "h") controller.tapEndKey();
    flashKey(key, true);
  };
  const release = (key) => {
    flashKey(key, false);
    if (key !== heldKey) return;
    heldKey = null;
    controller.releaseKey();
  };
  const flashKey = (key, down) => document.querySelector(`.key[data-key="${key}"]`)?.classList.toggle("down", down);

  for (const button of document.querySelectorAll(".key[data-key]")) {
    const key = button.dataset.key;
    button.addEventListener("pointerdown", (event) => { event.preventDefault(); button.setPointerCapture?.(event.pointerId); press(key); });
    button.addEventListener("pointerup", () => release(key));
    button.addEventListener("pointercancel", () => release(key));
  }
  $("tap-line").addEventListener("click", () => controller.tapLineStart());
  $("tap-pause").addEventListener("click", () => controller.tapPause());
  $("tap-instrumental").addEventListener("click", () => controller.tapInstrumental());
  $("restart-line").addEventListener("click", () => controller.restartTapLine());
  const stepLine = (by) => {
    const current = project();
    if (!current) return;
    const target = Math.max(0, Math.min(current.lines.length - 1, controller.getState().cursor + by));
    controller.goTo(target);
    pendingScroll = target;
  };
  $("previous-line").addEventListener("click", () => stepLine(-1));
  $("next-line").addEventListener("click", () => stepLine(1));
  $("copy-line").addEventListener("click", () => controller.copyLine());
  $("cut-line").addEventListener("click", () => controller.cutLine());
  $("paste-line").addEventListener("click", () => controller.pasteLine());

  const typing = (target) => target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))
    && !(target instanceof HTMLInputElement && (target.type === "range" || target.type === "button"));

  // The keys are for tapping: a clicked button or a picked option gives the focus back,
  // so F, G, H and Space never go to it.
  document.addEventListener("click", (event) => {
    const button = event.target.closest?.("button");
    if (button && !button.closest("dialog")) button.blur();
  });
  document.addEventListener("change", (event) => {
    if (event.target instanceof HTMLSelectElement) event.target.blur();
  });
  $("set-offset").addEventListener("keydown", (event) => { if (event.key === "Enter") event.target.blur(); });

  /** Every shortcut, for the ? sheet (and the legend under the keys). */
  const SHORTCUTS = [
    ["Syncing", [
      ["F", "Start (Lines: the line starts)"], ["G", "Commit"], ["H", "End (Lines: the singing pauses)"],
      ["Space", "Lines: the line starts. On a break: it starts"], ["R", "Sync the line again from its first word"],
      ["↑ ↓", "Previous or next line"], ["N", "The next line to sync"], ["Home End", "First or last line"],
      ["Esc", "Let go of a picked word, or leave the preview"],
    ]],
    ["The song", [
      ["K", "Play or pause"], ["← →", "Back or forward 2 s (5 s with Shift)"], ["[ ]", "Lead-in 0.25 s shorter or longer"],
    ]],
    ["Editing", [
      ["E", "Line menu of the highlighted line"], ["W", "Adjust words (Lines: Adjust timing)"], ["S", "Split syllables"],
      ["M", "Mark the highlighted line to fix (or clear it)"], ["A", "Advanced"], ["/", "A command (in Advanced): ↑ ↓ and Tab pick a suggestion, Enter runs it, ↑ in an empty box brings back earlier ones"], ["1 2", "Lines or Words"],
      ["Ctrl+C X V", "Lines: copy, cut, paste a line"], ["Ctrl+Z", "Undo (Shift or Ctrl+Y: redo)"],
    ]],
    ["Switches", [
      ["L", "Last G: End or Carry"], ["O", "Hold: End or Off"], ["B", "Rewind after each line"],
    ]],
    ["Song", [
      ["P", "Preview, and back"], ["Ctrl+S", "Save to vault"], ["?", "This list"],
    ]],
    ["Adjust words", [
      ["← →", "Previous or next word"], ["Q W", "Start 0.10 s earlier or later (Shift: 0.25 s)"], ["A S", "End 0.10 s earlier or later (Shift: 0.25 s)"],
      ["Z", "Commit to previous: the start to where the word before ends"], ["X", "Commit to next: the end to where the word after starts"],
      ["Shift+Z X", "The same, to the other kind (main line or ad-libs)"], ["Space", "Hear it"], ["L", "Link start and end"], ["V", "Select several words"],
      ["PageUp PageDown", "Previous or next line (also in Adjust timing)"],
    ]],
    ["Adjust timing and Split syllables", [
      ["Q W A S", "Adjust timing: start and end, as above"], ["Space", "Adjust timing: Hear it"], ["← → Enter", "Split syllables: move the cursor, split"],
    ]],
  ];
  const shortcutsDialog = $("shortcuts-dialog");
  $("shortcuts-body").innerHTML = `<h2>Keyboard shortcuts</h2>${SHORTCUTS.map(([group, keys]) => `<p class="group">${escape(group)}</p>
    <dl class="shortcuts">${keys.map(([key, what]) => `<dt>${key.split(" ").map((part) => `<kbd>${escape(part)}</kbd>`).join(" ")}</dt><dd>${escape(what)}</dd>`).join("")}</dl>`).join("")}`;
  const showShortcuts = () => { if (!shortcutsDialog.open) shortcutsDialog.showModal(); };
  $("shortcuts").addEventListener("click", showShortcuts);
  $("shortcuts-close").addEventListener("click", () => shortcutsDialog.close());
  shortcutsDialog.addEventListener("click", (event) => { if (event.target === shortcutsDialog) shortcutsDialog.close(); });

  /** Saving to the vault, from the button or Ctrl+S. */
  const saveToVault = () => $("save").click();
  /** Go to a line (and play from its lead-in), keeping it in view. */
  const goToLine = (index) => {
    const current = project();
    if (!current || index < 0 || index >= current.lines.length) return;
    controller.goTo(index);
    pendingScroll = index;
  };
  const LEAD_IN_STEP = 250;

  document.addEventListener("keydown", (event) => {
    if (!project() || leaveDialog.open || lineEditor.isOpen() || advancedPanel.isOpen() || shortcutsDialog.open || typing(event.target)) return;
    // Picking lines: only Esc (cancel) here; the tap keys wait.
    if (batch && !event.ctrlKey && !event.metaKey) {
      if (event.key === "Escape") { event.preventDefault(); stopPicking(); }
      return;
    }
    const key = event.key.toLowerCase();
    const command = event.ctrlKey || event.metaKey;
    const state = controller.getState();
    let handled = true;
    if (command && key === "z") { if (event.shiftKey) history.redo(); else undo(); }
    else if (command && key === "y") history.redo();
    else if (command && key === "s") saveToVault();
    else if (command && state.stage === "lines" && state.mode === "edit" && !window.getSelection()?.toString() && ["c", "x", "v"].includes(key)) {
      if (key === "c") controller.copyLine(); else if (key === "x") controller.cutLine(); else controller.pasteLine();
    }
    else if (command || event.altKey) handled = false;
    // Holding a key down repeats it: one press is one tap.
    else if (event.repeat && ["f", "g", "h", " "].includes(key)) handled = true;
    else if (key === "f" || key === "g" || key === "h") press(key);
    else if (key === " " && state.stage === "words" && project().lines[state.cursor]?.instrumental) controller.tapInstrumental();
    else if (key === " " && state.stage === "lines") controller.tapLineStart();
    else if (key === "r" && state.stage === "words" && state.mode === "edit") controller.restartTapLine();
    else if (key === "e" && state.mode === "edit") lineEditor.open(state.cursor);
    else if (key === "s" && state.stage === "words" && state.mode === "edit") lineEditor.open(state.cursor, "syllables");
    else if (key === "k") player.toggle();
    else if (key === "arrowleft" || key === "arrowright") player.seek(player.position() + (key === "arrowleft" ? -1 : 1) * (event.shiftKey ? 5000 : 2000));
    else if ((key === "arrowup" || key === "arrowdown") && state.mode === "edit") stepLine(key === "arrowup" ? -1 : 1);
    else if (key === "p") { if (state.mode === "preview") backToEdit(); else openPreview(); }
    else if (key === "?" || (key === "/" && event.shiftKey)) showShortcuts();
    else if (key === "a" && state.mode === "edit") advancedPanel.open();
    else if (key === "/" && !event.shiftKey && state.mode === "edit") advancedPanel.open({ command: true });
    else if (key === "w" && state.mode === "edit") lineEditor.open(state.cursor, state.stage === "words" && !project().lines[state.cursor]?.instrumental && project().lines[state.cursor]?.words.length ? "words" : "timing");
    else if ((key === "1" || key === "2") && state.mode === "edit") $("stage").querySelector(`button[data-stage="${key === "1" ? "lines" : "words"}"]`)?.click();
    else if (key === "l") toggleLastCommit();
    else if (key === "o") toggleHold();
    else if (key === "b") toggleRewind();
    else if (key === "[" || key === "]") {
      const leadInMs = Math.max(0, Math.min(2000, settings.leadInMs + (key === "[" ? -LEAD_IN_STEP : LEAD_IN_STEP)));
      updateSettings({ leadInMs });
      say(`Lead-in ${(leadInMs / 1000).toFixed(2)} s: a line you go to starts playing this long before it.`);
    }
    else if (key === "m" && state.mode === "edit") {
      const line = project().lines[state.cursor];
      if (line) { history.apply((p) => K.setFlagged(p, state.cursor, !line.flagged)); say(line.flagged ? "Fix mark cleared." : "Marked to fix."); }
    }
    else if (key === "n" && state.mode === "edit") {
      const target = K.nextIndexToSync(project(), state.cursor, state.stage);
      if (target >= 0) goToLine(target); else say("Every line is synced in this stage.");
    }
    else if (key === "home" && state.mode === "edit") goToLine(0);
    else if (key === "end" && state.mode === "edit") goToLine(project().lines.length - 1);
    else if (key === "escape" && state.mode === "preview") backToEdit();
    else if (key === "escape" && state.focus != null) controller.dropFocus();
    else handled = false;
    if (handled) event.preventDefault();
  });
  document.addEventListener("keyup", (event) => {
    const key = event.key.toLowerCase();
    if (key === "f" || key === "g" || key === "h") release(key);
  });
  // Leaving the window mid-hold: no release will come, so nothing is ended.
  window.addEventListener("blur", () => {
    heldKey = null;
    for (const key of ["f", "g", "h"]) flashKey(key, false);
  });

  // ---- Start ----

  api.onPlayback(applyPlayback);
  api.onLyrics((packet) => { currentLyrics = packet; renderStart(); });
  void api.getCurrent().then((current) => {
    if (current?.playback) applyPlayback(current.playback);
    if (current?.lyrics) currentLyrics = current.lyrics;
    renderStart();
  }).catch(() => renderStart());
  audio.addEventListener("ended", render);
  render();
  requestAnimationFrame(frame);
})();
