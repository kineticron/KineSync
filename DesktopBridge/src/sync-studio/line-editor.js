"use strict";

/*
 * Sync Studio's line editor, as on the phone (hold a line there): the line
 * menu, editing its text, its start and end, each word's spelling and timing,
 * and splitting words into syllables. Every edit is the app's own engine
 * function (window.KineSyncStudio), applied as one undo step through the
 * project history; this file is only the desktop's dialog around them.
 *
 * sync-studio.js creates it with the session it edits:
 *   window.KineSyncStudioLineEditor.create({ K, history, controller, player, say, settings, updateSettings, escape, onPickLines, hear })
 *
 * onPickLines(mode, index): pick several lines in the list ("timing"), as the phone does.
 * hear(start, end): "Hear it", with the Hear it offset; true when no offset is on (a tip is shown).
 *
 * Keys in the dialog (when not typing): Adjust words: ← → word, Q / W start
 * earlier / later, A / S end earlier / later (0.10 s, Shift 0.25 s), Z start
 * to the previous word's end, X end to the next word's start (Shift: to the
 * other kind, main line or ad-libs), Space Hear it, L link, V select several,
 * Page Up / Page Down the previous or next line.
 * Adjust timing: Q W A S and Space the same. Split syllables: ← → Enter.
 */
(() => {
  const NUDGES = [-250, -100, 100, 250];
  const nudgeLabel = (ms) => `${ms < 0 ? "−" : "+"}${(Math.abs(ms) / 1000).toFixed(2)}`;
  /** m:ss.cc, as the phone shows and reads times. */
  const formatTime = (ms) => {
    if (ms == null || !Number.isFinite(ms)) return "–";
    const total = Math.max(0, ms) / 1000;
    const minutes = Math.floor(total / 60);
    return `${minutes}:${(total - minutes * 60).toFixed(2).padStart(5, "0")}`;
  };

  const HEAR_TIP = "Hear it can start or stop a little off against the sync. Adjust it with the ⚙ button next to Hear it.";

  function create({ K, history, controller, player, say, settings, updateSettings, escape, onPickLines = () => {}, hear: hearRange = null }) {
    const dialog = document.getElementById("line-dialog");
    const body = document.getElementById("line-dialog-body");
    /** What is open: the view, the line, and the view's own place (picked word, syllable cursor). */
    let view = null;
    /** "Words": link start and end, kept while the window is open (as on the phone). */
    let linked = false;
    let rangeTimer = 0;
    /** A short message inside the dialog, gone after a few seconds. */
    let toast = "";
    let toastTimer = 0;
    const showToast = (text) => {
      clearTimeout(toastTimer);
      toast = text;
      render();
      toastTimer = setTimeout(() => { toast = ""; render(); }, 3500);
    };
    /** The Hear it offset panel, opened with its button. */
    let offsetOpen = false;

    const project = () => history.project();
    const row = () => (view ? project()?.lines[view.index] : null);
    const apply = (edit) => history.apply(edit);

    /** "Hear it": play exactly a stretch of the song (with the Hear it offset), then pause. */
    const playRange = (start, end) => {
      if (hearRange) { if (hearRange(start, end)) showToast(HEAR_TIP); return; }
      clearTimeout(rangeTimer);
      player.seek(start);
      player.play();
      rangeTimer = setTimeout(() => { if (player.isPlaying()) player.toggle(); }, Math.max(200, end - start + 150));
    };

    const button = (action, label, { cls = "chip", disabled = false, title = "", data = "" } = {}) =>
      `<button type="button" class="${cls}" data-action="${action}" ${data} ${disabled ? "disabled" : ""} ${title ? `title="${escape(title)}"` : ""}>${label}</button>`;
    const item = (action, label, extra = "") => `<button type="button" class="menu-item${extra}" data-action="${action}">${label}</button>`;

    /**
     * The commit nudges under a word's time: one wide button, or for a main
     * line with ad-libs (or an ad-lib) two halves, to the main line's words
     * and to the ad-libs'.
     */
    const snapRow = (edge) => {
      const index = view.index;
      const units = selectedUnits();
      const find = edge === "start" ? K.previousEnd : K.nextStart;
      const can = (kind) => units.some((unit) => find(project(), index, unit, kind) != null);
      const arrow = edge === "start" ? "←" : "→";
      const keyHint = edge === "start" ? "Z" : "X";
      if (K.hasAdLibsAround(project(), index)) {
        const own = row().background ? "adlib" : "main";
        const half = (kind) => button("snap", `${arrow} Commit to ${kind === "main" ? "Main" : "Ad-lib"}`, { cls: "chip grow", disabled: !can(kind),
          data: `data-edge="${edge}" data-kind="${kind}"`, title: `${kind === own ? keyHint : `Shift+${keyHint}`}` });
        return `<div class="snap-row">${half("main")}${half("adlib")}</div>`;
      }
      return `<div class="snap-row">${button("snap", `${arrow} Commit to ${edge === "start" ? "Previous" : "Next"}`, { cls: "chip grow", disabled: !can(undefined), data: `data-edge="${edge}"`, title: keyHint })}</div>`;
    };
    /** The picked words in Adjust words (one, or several with Select several). */
    const selectedUnits = () => {
      const line = row();
      if (!line) return [];
      const units = (view.units && view.units.length ? view.units : [view.unit ?? 0]).filter((i) => i < line.words.length);
      return units.length ? units : [0];
    };

    /** The line before or after this one the view can show: one with words for Adjust words, any for Adjust timing. */
    const stepTarget = (by, words) => {
      const lines = project()?.lines ?? [];
      for (let i = view.index + by; i >= 0 && i < lines.length; i += by) {
        if (!words || (!lines[i].instrumental && lines[i].words.length)) return i;
      }
      return -1;
    };
    /** Previous line / Next line, under Hear it (Page Up / Page Down): the same view on the line before or after. */
    const lineSteps = (words) => `<div class="snap-row">
        ${button("step-line", "↑ Previous line", { cls: "button grow", disabled: stepTarget(-1, words) < 0, data: 'data-by="-1"', title: "Page Up" })}
        ${button("step-line", "Next line ↓", { cls: "button grow", disabled: stepTarget(1, words) < 0, data: 'data-by="1"', title: "Page Down" })}
      </div>`;

    /** Hear it, its offset button (with the offset when one is set), and the panel it opens. */
    const hearRow = (action, disabled) => {
      const s = settings();
      const offset = s.hearOffsetEnabled && s.hearOffsetMs ? ` ${s.hearOffsetMs > 0 ? "+" : ""}${s.hearOffsetMs} ms` : "";
      const panel = offsetOpen ? `<div class="offset-panel">
          <label class="check"><input type="checkbox" id="hear-offset-on" ${s.hearOffsetEnabled ? "checked" : ""} /> Hear it offset</label>
          ${s.hearOffsetEnabled ? `<label class="field">Moves by <input type="number" id="hear-offset-ms" step="10" min="-${K.HEAR_OFFSET_MAX_MS}" max="${K.HEAR_OFFSET_MAX_MS}" value="${s.hearOffsetMs}" /> ms</label>
          <label class="check"><input type="checkbox" id="hear-end-auto" ${s.hearEndAuto ? "checked" : ""} /> Stop earlier by: Auto ${s.hearEndAuto ? (s.hearEndSamples ? `(${K.hearEndTrim(s)} ms learned from your last ${Math.min(s.hearEndSamples, K.HEAR_LEARN_WINDOW)} presses)` : "(learning…)") : ""}</label>
          ${s.hearEndAuto ? (s.hearEndSamples ? button("relearn", "Relearn") : "") : `<label class="field">Stop earlier by <input type="number" id="hear-end-ms" step="10" min="0" max="${K.HEAR_OFFSET_MAX_MS}" value="${s.hearEndTrimMs}" /> ms</label>`}` : ""}
          <p class="muted small">Press Hear it again to check. Moves by: negative plays from earlier, positive from later. Stop earlier by: for an end that runs on a little. Only Hear it changes, never the timing.</p>
        </div>` : "";
      return `${panel}<div class="row">${button(action, "▶ Hear it", { cls: "button", disabled, title: "Space" })}${button("offset", `⚙${offset}`, { cls: `button${offsetOpen ? " pressed" : ""}`, title: "Hear it offset" })}`;
    };

    /** A time: nudges either side, and the time itself, which can be typed (like 1:23.45). */
    const timeField = (field, label, value) => `<div class="time-field">
      <span class="time-label">${label}</span>
      <div class="time-row">
        ${NUDGES.slice(0, 2).map((ms) => button("nudge", nudgeLabel(ms), { disabled: value == null, data: `data-field="${field}" data-ms="${ms}"` })).join("")}
        <input type="text" class="time-input" data-field="${field}" value="${escape(value == null ? "" : formatTime(value))}" placeholder="1:23.45" aria-label="${label}" />
        ${NUDGES.slice(2).map((ms) => button("nudge", nudgeLabel(ms), { disabled: value == null, data: `data-field="${field}" data-ms="${ms}"` })).join("")}
      </div>
    </div>`;

    const title = (line) => (line.instrumental ? "♪ Instrumental" : escape(K.lineText(line)));

    // ---- The views ----

    /**
     * The line menu, for the stage it was opened in (as on the phone): Lines
     * has text, duet, ad-lib, line timing and adding rows; Words has word
     * timing, syllables, copying timing and redoing the words. "… settings…"
     * shows the other stage's menu for the same line. Several lines at once
     * (duet and more) are in Advanced.
     */
    const renderMenu = (line) => {
      const instrumental = Boolean(line.instrumental);
      const lines = (view.menuStage || controller.getState().stage) === "lines";
      return `<h2>${title(line)}</h2>
        <div class="row-left">${button("shift", "Line −50 ms", { data: 'data-ms="-50"' })}${button("shift", "Line +50 ms", { data: 'data-ms="50"' })}</div>
        <div class="menu">
          ${item("edit-text", instrumental ? "Turn into a lyric line" : "Edit text")}
          ${lines && K.canBeDuet(line) ? item("duet", line.oppositeAligned ? "Back to the main singer" : "Duet: sung by the other singer") : ""}
          ${instrumental ? "" : item("adlib", line.background ? "Make it a main line" : "Make it an ad-lib (small, background)")}
          ${lines || instrumental || !line.words.length ? item("timing", "Adjust timing") : item("words", "Adjust words (timing, spelling)")}
          ${!lines && !instrumental && line.words.length ? item("syllables", "Split syllables") : ""}
          ${!lines && !instrumental && K.isLineWordSynced(line) ? item("similar-timing", "Apply timing to all similar lines") : ""}
          ${!instrumental && !line.background && line.words.length > 1 ? item("pick-adlib", "Turn some words into an ad-lib") : ""}
          ${lines ? item("add-line", "Add a line below") : ""}
          ${lines ? item("add-adlib", "Add an ad-lib below") : ""}
          ${lines ? item("add-instrumental", "Add an instrumental break below") : ""}
          ${line.flagged ? item("unflag", "Clear the fix mark") : ""}
          ${lines || instrumental ? "" : item("redo-words", "Redo this line's words")}
          ${item("other-menu", lines ? "Word by word settings…" : "Line by line settings…")}
          ${item("delete", "Delete line", " danger")}
        </div>
        <div class="row">${button("close", "Done", { cls: "button primary" })}</div>`;
    };

    const renderText = () => {
      const line = view.insert ? null : row();
      const heading = view.insert === "line" ? "New line below" : view.insert === "adlib" ? "New ad-lib below" : line?.instrumental ? "Turn into a lyric line" : "Edit text";
      return `<h2>${heading}</h2>
        <input type="text" id="line-text" class="wide" value="${escape(line && !line.instrumental ? K.lineText(line) : "")}" placeholder="The lyric line" />
        <p class="muted small">${view.insert ? "It starts untimed, ready to sync." : "Changing the words keeps the line's start. Its words are synced again (Undo brings them back)."}</p>
        <div class="row">${button("back", "Cancel", { cls: "button" })}${button("save-text", "Save", { cls: "button primary" })}</div>`;
    };

    const renderTiming = (line) => {
      const start = K.rowStart(line);
      const end = line.end ?? line.words.at(-1)?.end ?? null;
      const wordSynced = line.words.some((word) => word.start != null);
      return `<h2>${title(line)}</h2>
        ${timeField("line-start", "Starts", start)}
        ${line.instrumental ? "" : timeField("line-end", "Ends", end)}
        <p class="muted small">${wordSynced ? "This line is word-synced: a new start moves the whole line, keeping its word rhythm." : "Nudge a time, or type one (like 2:08.00) and press Enter."}</p>
        ${hearRow("hear-line", start == null)}${button("back", "Back", { cls: "button" })}${button("close", "Done", { cls: "button primary" })}</div>
        ${lineSteps(false)}
        ${toast ? `<p class="dialog-toast">${escape(toast)}</p>` : ""}`;
    };

    const renderWords = (line) => {
      const units = selectedUnits();
      const several = Boolean(view.several);
      const picked = units[0];
      const word = line.words[picked];
      const pills = K.wordGroups(line).map((group) => `<span class="word-pill">${line.words.slice(group.from, group.to + 1).map((entry, k) => {
        const i = group.from + k;
        return `${k > 0 ? '<span class="sep">·</span>' : ""}<button type="button" class="pick${units.includes(i) ? " picked" : ""}${entry.start == null ? " untimed" : ""}" data-action="pick-unit" data-unit="${i}">${escape(entry.text.trim())}</button>`;
      }).join("")}</span>`).join("");
      const head = `<div class="dialog-head"><h2>Adjust words</h2>
          ${button("several", several ? "Selecting several" : "Select several", { cls: `chip${several ? " pressed" : ""}`, title: "V" })}
          <label class="check"><input type="checkbox" id="word-linked" ${linked ? "checked" : ""} /> Link (L)</label></div>`;
      // Hear exactly the picked words: an open end runs to the next word's start, or the line's end.
      const timed = units.filter((i) => line.words[i].start != null);
      let body;
      if (units.length > 1) {
        const steps = NUDGES.map((ms) => ms);
        body = linked
          ? `<span class="time-label">${units.length} words selected: move them together (Q W)</span>
             <div class="time-row">${steps.map((ms) => button("shift-words", `${nudgeLabel(ms)} s`, { data: `data-ms="${ms}"` })).join("")}</div>`
          : ["start", "end"].map((edge) => `<span class="time-label">${units.length} words: ${edge === "start" ? "starts (Q W)" : "ends (A S)"}</span>
             <div class="time-row">${steps.map((ms) => button("shift-edges", `${nudgeLabel(ms)} s`, { data: `data-edge="${edge}" data-ms="${ms}"` })).join("")}</div>
             ${snapRow(edge)}`).join("");
      } else {
        body = `<div class="time-field">
            <span class="time-label">Word</span>
            <input type="text" id="word-text" class="wide" value="${escape(word.text.trim())}" aria-label="Word spelling" />
          </div>
          ${timeField("word-start", "Starts (Q W)", word.start)}
          ${snapRow("start")}
          ${timeField("word-end", "Ends (A S)", word.end)}
          ${snapRow("end")}`;
      }
      return `${head}
        <div class="pills">${pills}</div>
        ${body}
        ${hearRow("hear-word", !timed.length)}${button("back", "Back", { cls: "button" })}${button("close", "Done", { cls: "button primary" })}</div>
        ${lineSteps(true)}
        ${toast ? `<p class="dialog-toast">${escape(toast)}</p>` : ""}`;
    };

    const renderSyllables = (line) => {
      const groups = K.wordGroups(line);
      const g = Math.min(view.group ?? 0, groups.length - 1);
      const group = groups[g];
      const units = line.words.slice(group.from, group.to + 1).map((word) => K.characters(word.text));
      const letters = units.flat();
      const splits = new Set();
      units.reduce((sum, unit, k) => { if (k < units.length - 1) splits.add(sum + unit.length); return sum + unit.length; }, 0);
      const canSplit = letters.length > 1;
      const at = Math.max(1, Math.min(letters.length - 1, view.caret ?? 1));
      view.caret = at;
      // The cursor on a split: it can move, keeping its time (Craz·y to Cra·zy).
      const range = splits.has(at) ? K.splitRange(line, group, at) : null;
      const words = groups.map((entry, i) => {
        const text = line.words.slice(entry.from, entry.to + 1).map((word, k) => word.text.trimEnd() + (k < entry.to - entry.from ? K.unitSeparator(line, entry.from + k) : "")).join("");
        return `<button type="button" class="pick${i === g ? " picked" : ""}" data-action="pick-group" data-group="${i}">${escape(text)}</button>`;
      }).join("");
      const letterHtml = letters.map((letter, k) => `${k > 0 ? `<span class="gap${splits.has(k) ? " split" : ""}${canSplit && at === k ? " caret" : ""}">${splits.has(k) ? "·" : ""}</span>` : ""}<button type="button" class="letter" data-action="caret" data-at="${Math.min(letters.length - 1, k + 1)}">${escape(letter)}</button>`).join("");
      const languages = K.SYLLABLE_LANGUAGES.map((entry) => `<option value="${escape(entry.id)}"${entry.id === settings().syllableLanguage ? " selected" : ""}>${escape(entry.label)}</option>`).join("");
      const lineSplit = groups.some((entry) => entry.to > entry.from);
      return `<div class="dialog-head"><h2>Split syllables</h2>
          ${button("join-line", "Remove splits in line", { cls: "chip danger", disabled: !lineSplit })}</div>
        <div class="pills">${words}</div>
        <div class="letters">${letterHtml}</div>
        <div class="row-center">
          ${button("caret-left", "‹", { cls: "button", disabled: !canSplit, title: "Move left (←)" })}
          ${button("toggle-split", splits.has(at) ? "Remove split" : "Split here", { cls: "button primary", disabled: !canSplit, title: "Enter" })}
          ${button("caret-right", "›", { cls: "button", disabled: !canSplit, title: "Move right (→)" })}
        </div>
        ${range ? `<div class="row-center">
          ${button("split-left", "← Move split", { cls: "button", disabled: at <= range[0], title: "Move this split a letter left, keeping its time (Shift+←)" })}
          ${button("split-right", "Move split →", { cls: "button", disabled: at >= range[1], title: "Move this split a letter right, keeping its time (Shift+→)" })}
        </div>` : ""}
        <div class="row-left">${button("join-word", `Remove splits in word${group.to > group.from ? ` (${group.to - group.from})` : ""}`, { disabled: group.to === group.from })}</div>
        <p class="muted small">Click a letter (or use ← →) to put the cursor after it, then split. Each part is synced on its own and still exported as one word. A synced word keeps its time, shared between the parts. With the cursor on a split, Move split (Shift+← →) moves it a letter, as Craz·y to Cra·zy, and keeps its time.</p>
        <div class="row-left">
          <label class="field">Guess in <select id="syllable-guess-language">${languages}</select></label>
          ${button("guess-line", "Guess this line")}${button("guess-song", "Whole song")}
        </div>
        <div class="row">${button("similar-splits", "Split similar lines", { cls: "button" })}${button("back", "Back", { cls: "button" })}${button("close", "Done", { cls: "button primary" })}</div>`;
    };

    /** "Turn some words into an ad-lib": click each word; they all move to one ad-lib below, timing kept. */
    const renderAdLibPick = (line) => {
      const picked = view.picked || [];
      const all = picked.length >= line.words.length;
      // Lines elsewhere in the song with bracketed parts (a dry run).
      const songWide = K.extractAllBracketed(project()).lines;
      const pills = line.words.map((word, i) => `<button type="button" class="pick${picked.includes(i) ? " picked" : ""}" data-action="pick-adlib-word" data-unit="${i}">${escape(word.text.trim())}</button>`).join("");
      return `<h2>Which words are the ad-lib?</h2>
        <p class="muted small">Click each word of the ad-lib (click again to drop it). They all go to one ad-lib under the line, even when they alternate with main words. Everything keeps its timing.</p>
        <div class="pills">${pills}</div>
        ${all ? '<p class="muted small">Leave at least one word on the main line, or use “Make it an ad-lib” for the whole line.</p>' : ""}
        ${songWide ? `<div class="row-left">${button("all-bracketed", `All (brackets) in the song → ad-libs (${songWide} ${songWide === 1 ? "line" : "lines"})`)}</div>` : ""}
        <div class="row">${button("back", "Cancel", { cls: "button" })}${button("make-adlib", "Make ad-lib", { cls: "button primary", disabled: !picked.length || all })}</div>`;
    };

    /**
     * Copy this line's word timing ("Apply timing to all similar lines") or its
     * syllable splits ("Split similar lines") to every line with exactly the
     * same words, after showing what changes.
     */
    const renderSimilar = (line, index) => {
      const kind = view.kind;
      const matches = K.matchingLines(project(), index).length;
      const noun = (count) => (line.background ? (count === 1 ? "ad-lib" : "ad-libs") : (count === 1 ? "line" : "lines"));
      let changing;
      let own;
      let notes = "";
      if (kind === "timing") {
        const base = K.applyTimingToMatchingLines(project(), index);
        own = base.keptSynced;
        changing = view.include ? K.applyTimingToMatchingLines(project(), index, { includeSynced: true }).applied : base.applied;
        if (base.skipped) notes = ` ${base.skipped} with no start yet will be skipped (give them a start in the Lines stage first).`;
      } else {
        const base = K.copySplitsToMatchingLines(project(), index);
        own = base.keptDifferent;
        changing = view.include ? K.copySplitsToMatchingLines(project(), index, { includeDifferent: true }).applied : base.applied;
        if (base.same) notes = ` ${base.same} already split this way.`;
      }
      const copy = kind === "timing" ? {
        title: "Apply word-by-word timing to all lines with the same words",
        summary: `${matches} other ${noun(matches)} with exactly “${K.lineText(line)}”. Each keeps its own start and gets this line's word rhythm and syllable splits.`,
        check: "Include lines that are already synced",
        allOwn: "every match is already synced. Tick the box to overwrite them",
      } : {
        title: "Split all lines with the same words like this one",
        summary: `${matches} other ${noun(matches)} with exactly “${K.lineText(line)}”. They get this line's syllable splits; synced ones keep their timing, shared between the parts.`,
        check: "Include lines already split differently",
        allOwn: "the other matches are split differently. Tick the box to replace their splits",
      };
      return `<h2>${escape(copy.title)}</h2>
        <p class="muted small">${escape(copy.summary)}</p>
        ${kind === "timing" ? `<div class="row-left">${button("pick-timing", "Select multiple lines…")}</div>` : ""}
        <label class="check"><input type="checkbox" id="similar-include" ${view.include ? "checked" : ""} /> ${escape(copy.check)}${own ? ` (${own})` : ""}</label>
        <p class="muted small">${changing ? `${changing} ${noun(changing)} will change.` : `Nothing to change${own && !view.include ? `: ${copy.allOwn}` : ""}.`}${escape(notes)}</p>
        <div class="row">${button("back", "Cancel", { cls: "button" })}${button("apply-similar", "Apply", { cls: "button primary", disabled: !changing })}</div>`;
    };

    function render() {
      if (!view || !dialog.open) return;
      const line = row();
      if (!view.insert && !line) { close(); return; }
      const views = { menu: renderMenu, text: renderText, timing: renderTiming, words: renderWords, syllables: renderSyllables,
        "adlib-pick": renderAdLibPick, similar: renderSimilar };
      const focused = document.activeElement?.id;
      body.innerHTML = views[view.name](line, view.index);
      // Keep typing where it was (a re-render after an edit elsewhere), and
      // keep the keys (the syllable cursor) in the dialog.
      if (focused && focused !== "word-text" && focused !== "line-text") document.getElementById(focused)?.focus();
      if (!dialog.contains(document.activeElement)) body.focus();
    }
    history.subscribe(() => render());

    const open = (index, name = "menu") => {
      const line = project()?.lines[index];
      if (!line) return;
      if (name === "syllables") {
        const first = K.wordGroups(line).findIndex((group) => group.to > group.from || K.characters(line.words[group.from].text).length > 1);
        view = { name, index, group: Math.max(0, first), caret: 1 };
      } else view = { name, index, unit: 0, units: [0], several: false };
      offsetOpen = false;
      toast = "";
      if (!dialog.open) dialog.showModal();
      render();
      if (name === "text") document.getElementById("line-text")?.focus();
    };
    function close() {
      view = null;
      if (dialog.open) dialog.close();
    }
    const show = (name, extra = {}) => {
      view = { ...view, name, ...extra };
      render();
      if (name === "text") { const input = document.getElementById("line-text"); input?.focus(); input?.select(); }
    };

    /** Open "similar lines", or say there are none. */
    const openSimilar = (kind) => {
      const line = row();
      if (!K.matchingLines(project(), view.index).length) {
        say(`No other ${line.background ? "ad-lib" : "main line"} has exactly the same words.`);
        return;
      }
      show("similar", { kind, include: false });
    };

    // ---- Edits ----

    const setTime = (field, value) => {
      const index = view.index;
      const line = row();
      if (!line) return;
      if (field === "line-start") apply((p) => K.setLineTiming(p, index, { start: value }));
      else if (field === "line-end") apply((p) => K.setLineTiming(p, index, { end: value }));
      else {
        const unit = selectedUnits()[0];
        const word = line.words[unit];
        const edge = field === "word-start" ? "start" : "end";
        // Linked: a new start or end moves the whole word by the difference.
        if (linked && value != null && word[edge] != null) apply((p) => K.shiftWords(p, index, [unit], value - word[edge]));
        else apply((p) => K.setWordTiming(p, index, unit, { [edge]: value }));
      }
    };
    const currentTime = (field) => {
      const line = row();
      if (!line) return null;
      if (field === "line-start") return K.rowStart(line);
      if (field === "line-end") return line.end ?? line.words.at(-1)?.end ?? null;
      const word = line.words[selectedUnits()[0]];
      return field === "word-start" ? word.start : word.end;
    };

    const saveSpelling = (text) => {
      const line = row();
      const unit = view ? selectedUnits()[0] : 0;
      const word = line?.words[unit];
      const clean = String(text || "").replace(/\s+/g, " ").trim();
      if (!word || !clean || clean === word.text.trim()) return;
      const index = view.index;
      const others = K.sameTextLines(project(), index);
      const everywhere = others.length > 0 && window.confirm(`“${word.text.trim()}” → “${clean}”. This line appears ${others.length} more ${others.length === 1 ? "time" : "times"}. Fix it there too?`);
      apply((p) => K.setWordTextEverywhere(p, index, unit, clean, everywhere ? others : []));
    };

    const saveText = () => {
      const text = String(document.getElementById("line-text")?.value || "").trim();
      const index = view.index;
      if (view.insert) {
        if (!text) return;
        const background = view.insert === "adlib";
        apply((p) => K.insertLineAfter(p, index, text, background));
        say(background ? "Ad-lib added below, untimed." : "Line added below, untimed.");
        close();
        return;
      }
      if (!text) return;
      apply((p) => K.setLineText(p, index, text));
      show("menu");
    };

    /** Move the split under the cursor a letter left or right; its time stays (lib/sync-studio/engine.ts moveSplit). */
    const moveSplitBy = (delta) => {
      const line = row();
      const group = K.wordGroups(line)[view.group ?? 0];
      const at = view.caret;
      const range = group ? K.splitRange(line, group, at) : null;
      if (!range || at + delta < range[0] || at + delta > range[1]) return;
      view.caret = at + delta;
      apply((p) => K.moveSplit(p, view.index, group, at, at + delta));
    };
    const actions = {
      close,
      back: () => show("menu"),
      shift: (target) => apply((p) => K.shiftLine(p, view.index, Number(target.dataset.ms))),
      "edit-text": () => show("text", { insert: null }),
      duet: () => apply((p) => K.setDuet(p, [view.index], !row().oppositeAligned)),
      adlib: () => apply((p) => K.setBackground(p, view.index, !row().background)),
      timing: () => show("timing"),
      words: () => show("words", { unit: 0, units: [0], several: false }),
      syllables: () => open(view.index, "syllables"),
      "add-line": () => show("text", { insert: "line" }),
      "add-adlib": () => show("text", { insert: "adlib" }),
      "add-instrumental": () => { apply((p) => K.insertInstrumentalAfter(p, view.index)); say("Instrumental break added below."); close(); },
      unflag: () => apply((p) => K.setFlagged(p, view.index, false)),
      "redo-words": () => { const index = view.index; apply((p) => K.clearLineWords(p, index)); close(); controller.setStage("words"); controller.goTo(index, true); },
      delete: () => { const index = view.index; close(); apply((p) => K.deleteLine(p, index)); say("Line deleted. Undo brings it back."); },
      "save-text": saveText,
      nudge: (target) => {
        const value = currentTime(target.dataset.field);
        if (value != null) setTime(target.dataset.field, Math.max(0, value + Number(target.dataset.ms)));
      },
      "hear-line": () => {
        const line = row();
        const start = K.rowStart(line);
        if (start != null) playRange(start, line.end ?? line.words.at(-1)?.end ?? start + 4000);
      },
      "hear-word": () => {
        const line = row();
        const units = selectedUnits().filter((i) => line.words[i].start != null);
        if (!units.length) return;
        // Exactly the picked words: an open end runs to the next word's start, or the line's end.
        const endOf = (i) => line.words[i].end ?? line.words[i + 1]?.start ?? line.end ?? line.words[i].start + 1000;
        const start = Math.min(...units.map((i) => line.words[i].start));
        playRange(start, Math.max(start + 100, ...units.map(endOf)));
      },
      "pick-unit": (target) => {
        // Picking another word saves a spelling still being typed.
        const input = document.getElementById("word-text");
        if (input) saveSpelling(input.value);
        const i = Number(target.dataset.unit);
        if (view.several) {
          const units = selectedUnits();
          view.units = units.includes(i) ? (units.length > 1 ? units.filter((x) => x !== i) : units) : [...units, i].sort((a, b) => a - b);
        } else view.units = [i];
        view.unit = view.units[0];
        render();
      },
      several: () => {
        view.several = !view.several;
        if (!view.several) view.units = [selectedUnits()[0]];
        render();
      },
      "shift-words": (target) => { const units = selectedUnits(); apply((p) => K.shiftWords(p, view.index, units, Number(target.dataset.ms))); },
      "shift-edges": (target) => { const units = selectedUnits(); apply((p) => K.shiftWordEdges(p, view.index, units, Number(target.dataset.ms), target.dataset.edge)); },
      snap: (target) => {
        const index = view.index;
        const units = selectedUnits();
        const edge = target.dataset.edge;
        const kind = target.dataset.kind || undefined;
        apply((p) => units.reduce((next, unit) => K.snapWordEdge(next, index, unit, edge, kind), p));
      },
      offset: () => { offsetOpen = !offsetOpen; render(); },
      "step-line": (target) => stepLine(Number(target.dataset.by)),
      relearn: () => updateSettings({ hearEndLearnedMs: 0, hearEndSamples: 0 }),
      "other-menu": () => {
        const current = view.menuStage || controller.getState().stage;
        show("menu", { menuStage: current === "lines" ? "words" : "lines" });
      },
      "join-line": () => {
        const index = view.index;
        const groups = K.wordGroups(row()).filter((group) => group.to > group.from);
        apply((p) => groups.slice().reverse().reduce((next, group) => K.joinWordGroup(next, index, group), p));
        view.caret = 1;
        render();
      },
      "pick-group": (target) => {
        view.group = Number(target.dataset.group);
        const line = row();
        const group = K.wordGroups(line)[view.group];
        view.caret = Math.max(1, K.characters(line.words[group.from].text).length);
        render();
      },
      caret: (target) => { view.caret = Number(target.dataset.at); render(); },
      "split-left": () => moveSplitBy(-1),
      "split-right": () => moveSplitBy(1),
      "caret-left": () => { view.caret = Math.max(1, (view.caret ?? 1) - 1); render(); },
      "caret-right": () => { view.caret = (view.caret ?? 1) + 1; render(); },
      "toggle-split": () => {
        const group = K.wordGroups(row())[view.group ?? 0];
        const at = view.caret;
        apply((p) => K.toggleSplit(p, view.index, group, at));
      },
      "join-word": () => {
        const group = K.wordGroups(row())[view.group ?? 0];
        apply((p) => K.joinWordGroup(p, view.index, group));
        view.caret = 1;
        render();
      },
      "pick-timing": () => { const index = view.index; close(); onPickLines("timing", index); },
      "pick-adlib": () => show("adlib-pick", { picked: K.bracketedUnits(row()) }),
      "pick-adlib-word": (target) => {
        const i = Number(target.dataset.unit);
        const picked = view.picked || [];
        // Each click picks or drops one word.
        view.picked = picked.includes(i) ? picked.filter((x) => x !== i) : [...picked, i];
        render();
      },
      "make-adlib": () => {
        const { index, picked } = view;
        if (!picked || !picked.length) return;
        // The same words in the lines with exactly this text: ask whether to move them there too.
        const others = K.matchingAdLibWords(project(), index, picked);
        const all = others.length > 0 && window.confirm(`Make these ad-libs in the matching lines too? This line appears ${others.length} more ${others.length === 1 ? "time" : "times"}. OK does all ${others.length + 1} lines, Cancel only this one.`);
        apply((p) => all ? K.extractAdLibWordsInLines(p, [{ line: index, units: picked }, ...others]) : K.extractAdLibWords(p, index, picked));
        close();
        say(all ? `Moved to ad-libs in ${others.length + 1} lines. Timing kept.` : "Moved to an ad-lib below the line. Timing kept.");
      },
      "all-bracketed": () => {
        const result = K.extractAllBracketed(project());
        apply((p) => K.extractAllBracketed(p).project);
        close();
        say(`${result.adLibs} bracketed ${result.adLibs === 1 ? "part" : "parts"} in ${result.lines} ${result.lines === 1 ? "line" : "lines"} moved to ad-libs. Timing kept. Undo puts them back.`);
      },
      "similar-timing": () => openSimilar("timing"),
      "similar-splits": () => openSimilar("splits"),
      "apply-similar": () => {
        const { index, kind, include } = view;
        let applied = 0;
        let skipped = 0;
        apply((p) => {
          const out = kind === "timing" ? K.applyTimingToMatchingLines(p, index, { includeSynced: include }) : K.copySplitsToMatchingLines(p, index, { includeDifferent: include });
          applied = out.applied;
          skipped = out.skipped || 0;
          return out.project;
        });
        close();
        say(kind === "timing"
          ? `Timing applied to ${applied} ${applied === 1 ? "line" : "lines"}.${skipped ? ` ${skipped} skipped (no start yet).` : ""}`
          : `Split ${applied} ${applied === 1 ? "line" : "lines"} the same way.`);
      },
      "guess-line": () => apply((p) => K.guessLineSyllables(p, view.index, settings().syllableLanguage).project),
      "guess-song": () => {
        let words = 0;
        apply((p) => { const result = K.guessSongSyllables(p, settings().syllableLanguage); words = result.words; return result.project; });
        say(words ? `Split ${words} word${words === 1 ? "" : "s"} into syllables. Fix any here.` : "No words to split: they are one syllable each, or already split.");
      },
    };

    body.addEventListener("click", (event) => {
      const target = event.target.closest("[data-action]");
      if (!target || !view || target.disabled) return;
      actions[target.dataset.action]?.(target);
    });
    body.addEventListener("change", (event) => {
      const target = event.target;
      if (target.id === "word-linked") { linked = target.checked; render(); }
      else if (target.id === "hear-offset-on") updateSettings({ hearOffsetEnabled: target.checked });
      else if (target.id === "hear-end-auto") updateSettings({ hearEndAuto: target.checked });
      else if (target.id === "hear-offset-ms" || target.id === "hear-end-ms") {
        const max = K.HEAR_OFFSET_MAX_MS;
        const value = Math.round(Number(target.value) || 0);
        if (target.id === "hear-offset-ms") updateSettings({ hearOffsetMs: Math.max(-max, Math.min(max, value)) });
        else updateSettings({ hearEndTrimMs: Math.max(0, Math.min(max, value)) });
      }
      else if (target.id === "similar-include") { view.include = target.checked; render(); }
      else if (target.id === "syllable-guess-language") updateSettings({ syllableLanguage: target.value });
      else if (target.id === "word-text") saveSpelling(target.value);
      else if (target.classList.contains("time-input")) {
        const value = K.parseTimeInput(target.value);
        if (value != null) setTime(target.dataset.field, value);
        else render();
      }
    });
    body.addEventListener("keydown", (event) => {
      const target = event.target;
      if (event.key === "Enter" && target.id === "line-text") { event.preventDefault(); saveText(); return; }
      if (event.key === "Enter" && (target.id === "word-text" || target.classList?.contains("time-input"))) { event.preventDefault(); target.blur(); return; }
      if ((target.tagName === "INPUT" && target.type !== "checkbox") || target.tagName === "SELECT") return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      // The syllable cursor by keyboard.
      if (view?.name === "syllables") {
        if (event.key === "ArrowLeft" && event.shiftKey) { event.preventDefault(); actions["split-left"](); }
        else if (event.key === "ArrowRight" && event.shiftKey) { event.preventDefault(); actions["split-right"](); }
        else if (event.key === "ArrowLeft") { event.preventDefault(); actions["caret-left"](); }
        else if (event.key === "ArrowRight") { event.preventDefault(); actions["caret-right"](); }
        else if (event.key === "Enter") { event.preventDefault(); actions["toggle-split"](); }
        return;
      }
      if (view?.name === "words" || view?.name === "timing") {
        const key = event.key.toLowerCase();
        const step = event.shiftKey ? 250 : 100;
        const words = view.name === "words";
        const several = words && selectedUnits().length > 1;
        const nudge = (edge, ms) => {
          if (several) {
            const units = selectedUnits();
            if (linked) apply((p) => K.shiftWords(p, view.index, units, ms));
            else apply((p) => K.shiftWordEdges(p, view.index, units, ms, edge));
            return;
          }
          const field = words ? `word-${edge}` : `line-${edge}`;
          const value = currentTime(field);
          if (value != null) setTime(field, Math.max(0, value + ms));
        };
        const snap = (edge) => {
          if (!words) return;
          const own = row().background ? "adlib" : "main";
          const kind = K.hasAdLibsAround(project(), view.index) ? (event.shiftKey ? (own === "main" ? "adlib" : "main") : own) : undefined;
          const index = view.index;
          const units = selectedUnits();
          apply((p) => units.reduce((next, unit) => K.snapWordEdge(next, index, unit, edge, kind), p));
        };
        const handled = {
          q: () => nudge("start", -step), w: () => nudge("start", step),
          a: () => nudge("end", -step), s: () => nudge("end", step),
          z: () => snap("start"), x: () => snap("end"),
          " ": () => actions[words ? "hear-word" : "hear-line"](),
          l: () => { if (words) { linked = !linked; render(); } },
          v: () => { if (words) actions.several(); },
          pageup: () => stepLine(-1),
          pagedown: () => stepLine(1),
          arrowleft: () => { if (words) moveWord(-1); },
          arrowright: () => { if (words) moveWord(1); },
        }[key];
        if (handled) { event.preventDefault(); handled(); }
      }
    });
    /** Previous / Next line in Adjust words or Adjust timing: the same view on that line (a spelling being typed is saved first). */
    const stepLine = (by) => {
      if (view?.name !== "words" && view?.name !== "timing") return;
      const next = stepTarget(by, view.name === "words");
      if (next < 0) return;
      const input = document.getElementById("word-text");
      if (input) saveSpelling(input.value);
      view = { ...view, index: next, unit: 0, units: [0], several: false };
      controller.moveCursor(next);
      render();
    };

    /** ← → in Adjust words: the word before or after (a spelling being typed is saved first). */
    const moveWord = (by) => {
      const line = row();
      const input = document.getElementById("word-text");
      if (input) saveSpelling(input.value);
      const next = Math.max(0, Math.min(line.words.length - 1, selectedUnits()[0] + by));
      view.units = [next];
      view.unit = next;
      view.several = false;
      render();
    };

    // Closing with Esc or a click outside: a spelling being typed is saved.
    dialog.addEventListener("close", () => { view = null; });
    dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });
    dialog.addEventListener("cancel", () => {
      const input = document.getElementById("word-text");
      if (input && view?.name === "words") saveSpelling(input.value);
    });

    return { open, close, isOpen: () => dialog.open, refresh: render };
  }

  window.KineSyncStudioLineEditor = { create, formatTime };
})();
