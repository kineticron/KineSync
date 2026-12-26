"use strict";

/*
 * Sync Studio's Advanced tools, as on the phone (the Advanced button there):
 * quick edits across many lines. Every tool is the app's own pure function
 * (lib/sync-studio/advanced.ts, window.KineSyncStudio.advanced), applied as
 * one undo step; this file is only the desktop's dialog around them.
 *
 * sync-studio.js creates it:
 *   window.KineSyncStudioAdvanced.create({ K, history, player, say, settings, escape, selection, setSelection, onSelectLines, onJump, hear })
 *
 * selection(): the lines selected in the list for these tools (indices).
 * onSelectLines(): close and pick lines in the list (Done comes back here).
 * onJump(index): close and go to a line.
 * hear(start, end): Hear it (with the Hear it offset), for the last words' list.
 * gemini(model, body): "Ask Gemini", through the bridge's main process (its key stays there).
 *
 * Hindi / English script is the phone's only (it asks Gemini with the
 * phone's key).
 */
(() => {
  const plural = (count, word) => `${count} ${word}${count === 1 ? "" : "s"}`;
  /** m:ss.cc, as the phone shows and reads times. */
  const clock = (ms) => {
    const total = Math.max(0, ms) / 1000;
    const minutes = Math.floor(total / 60);
    return `${minutes}:${(total - minutes * 60).toFixed(2).padStart(5, "0")}`;
  };

  function create({ K, history, player, say, settings, updateSettings = () => {}, escape, selection, setSelection, onSelectLines, onJump, hear = () => {}, gemini = null }) {
    const A = K.advanced;
    const dialog = document.getElementById("advanced-dialog");
    const body = document.getElementById("advanced-dialog-body");
    /** The open tool, the last result, and what is typed in the tools (kept across redraws). */
    let tool = null;
    let result = "";
    const fields = { shift: "0.5", stretch: ["", "", "", ""], find: "", replace: "", matchCase: false, wholeWord: true, onlySelected: true,
      resplit: null, breaks: "8", joinMs: "300", keepCompounds: true, threshold: "350", wordMore: "200", lineMore: "500", listing: null, asking: null, comma: false, capitalize: true, splitWord: null, unsplitKey: null, unticked: new Set(), editing: null };

    const project = () => history.project();
    const done = (message) => { result = message; render(); };
    const apply = (edit) => history.apply(edit);
    const button = (action, label, { cls = "button", disabled = false, data = "" } = {}) =>
      `<button type="button" class="${cls}" data-action="${action}" ${data} ${disabled ? "disabled" : ""}>${label}</button>`;
    const check = (id, label, checked) => `<label class="check"><input type="checkbox" data-field="${id}" ${checked ? "checked" : ""} /> ${escape(label)}</label>`;

    const section = (id, title, hint, content, enabled = true) => `<details class="tool${enabled ? "" : " off"}" data-tool="${id}" ${tool === id && enabled ? "open" : ""}>
      <summary><span class="tool-title">${escape(title)}</span><span class="muted small">${escape(hint)}</span></summary>
      ${enabled ? `<div class="tool-body">${content}</div>` : ""}
    </details>`;

    const scope = () => { const picked = selection(); return picked.length ? picked : null; };

    // ---- The tools' bodies ----

    const unsplitBody = (current_) => {
      const current = current_;
      const words = A.splitWordsInSong(current);
      if (!words.length) return '<p class="muted small">No words are split into syllables.</p>';
      const word = fields.unsplitKey ? words.find((entry) => entry.key === fields.unsplitKey) : null;
      if (!word) {
        return `<p class="muted small">${plural(words.length, "word")} split into syllables. Click one.</p>
          <div class="scroll-list">${words.map((entry) => `<button type="button" class="list-item" data-action="unsplit-word" data-key="${escape(entry.key)}">
            <span>${escape(entry.shown)}</span><span class="muted small">${plural(entry.places.length, "line")} ›</span></button>`).join("")}</div>`;
      }
      const id = (place) => `${place.line}:${place.from}`;
      const picked = word.places.filter((place) => !fields.unticked.has(id(place)));
      // The word's letters, and where it is split now (in its first place) or in the edit.
      const letters = Array.from(word.shown.replace(/·/g, ""));
      const currentSplit = A.splitPositions(current_.lines[word.places[0].line], word.places[0]);
      const positions = fields.resplit ?? currentSplit;
      const changedSplit = fields.resplit != null && fields.resplit.join(",") !== currentSplit.join(",");
      const letterHtml = letters.map((letter, k) => `${k > 0 ? `<button type="button" class="gap-button${positions.includes(k) ? " on" : ""}" data-action="resplit-gap" data-at="${k}" title="Split after ${escape(letters[k - 1])}">${positions.includes(k) ? "·" : ""}</button>` : ""}<span class="letter">${escape(letter)}</span>`).join("");
      return `${button("unsplit-back", "‹ All words", { cls: "chip" })}
        <p class="muted small">“${escape(word.shown)}” is split in these lines. Untick the ones where the split should stay.</p>
        <div class="scroll-list">${word.places.map((place) => `<label class="check"><input type="checkbox" data-place="${id(place)}" ${fields.unticked.has(id(place)) ? "" : "checked"} />
          ${escape(K.lineText(current.lines[place.line]) || "")}</label>`).join("")}</div>
        <p class="muted small">Edit the split: click between two letters to add or remove a split.</p>
        <div class="letters">${letterHtml}</div>
        <div class="row-left">${button("resplit-apply", `Use this split${picked.length ? ` (${plural(picked.length, "line")})` : ""}`, { cls: "button primary", disabled: !picked.length || !changedSplit || !positions.length })}
          ${button("unsplit-apply", `Remove syllables${picked.length ? ` (${plural(picked.length, "line")})` : ""}`, { disabled: !picked.length })}</div>`;
    };

    /** A selected-lines tool with no (or the wrong number of) lines selected: its button picks them first. */
    const selectFirst = (label) => `<p class="muted small">Click lines in the list to select them (Shift+click selects every line up to it), then Done brings you back here.</p>
      ${button("select-lines", `☑ ${label}`, { cls: "button primary" })}`;

    const splitBody = (current, index) => {
      const line = index != null ? current.lines[index] : null;
      if (!line || line.instrumental || line.words.length < 2) return '<p class="muted small">This line has nothing to split.</p>';
      return `<p class="muted small">Click the word the new line starts with.</p>
        <div class="pills">${line.words.map((word, i) => `<button type="button" class="pick${fields.splitWord === i ? " picked" : ""}" data-action="split-word" data-word="${i}" ${i === 0 ? "disabled" : ""}>${escape(word.text.trim())}</button>`).join("")}</div>
        ${check("capitalize", "Capitalise the new line’s first word", fields.capitalize)}
        ${button("split", "Split here", { cls: "button primary", disabled: fields.splitWord == null })}`;
    };

    const checkBody = (current) => {
      const issues = A.checkSong(current);
      if (!issues.length) return "<p>Nothing to look at: every line is synced and in order.</p>";
      return `<p class="muted small">${issues.length} to look at. Click one to go to its line.</p>
        <div class="scroll-list">${issues.slice(0, 80).map((issue) => `<button type="button" class="list-item" data-action="jump" data-index="${issue.index}">
          <span>${escape(current.lines[issue.index] ? K.lineText(current.lines[issue.index]) || "♪" : "")}</span><span class="muted small">${escape(issue.message)}</span></button>`).join("")}</div>
        ${issues.length > 80 ? `<p class="muted small">And ${issues.length - 80} more.</p>` : ""}`;
    };

    /** A number of milliseconds typed in a tool, or `fallback`. */
    const msValue = (text, fallback) => { const value = Math.round(Number(String(text).replace(/[^0-9-]/g, ""))); return Number.isFinite(value) && value > 0 ? value : fallback; };
    const seconds = (ms) => `${(ms / 1000).toFixed(2)} s`;
    const msField = (field, label) => `<div class="time-row"><span class="time-label grow">${label}</span>
      <input type="number" step="50" min="10" data-field="${field}" value="${escape(fields[field])}" /> ms</div>`;

    /**
     * "Fix instant last words": the last words (or syllables) shorter than a
     * threshold, then a natural length for all, a set amount more on all their
     * ends or on their lines' ends, or each one in a list to hear and nudge.
     */
    const lastWordsBody = (current, found) => {
      const none = !found.length;
      const list = fields.listing ? fields.listing.map((index) => {
        const row = current.lines[index];
        // The line's last word (and its syllables), however long it is now.
        const units = row ? A.instantLastUnits(current, index, Number.MAX_SAFE_INTEGER) : null;
        if (!units) return "";
        const start = row.words[units.from].start ?? 0;
        const end = row.words[units.to].end ?? start;
        const before = row.words.slice(0, units.from).map((word) => word.text).join("").trim();
        const word = row.words.slice(units.from).map((unit) => unit.text.trim()).join("·");
        const lineStart = A.lineStartOf(row) ?? start;
        const lineEnd = A.rowEnd(row) ?? end;
        const data = `data-index="${index}"`;
        return `<div class="list-item column"><span>${escape(before)} <b class="last-word">${escape(word)}</b></span>
          <span class="muted small">Last word ${clock(start)} → ${clock(end)} (${seconds(end - start)})</span>
          <div class="row-left">${button("lw-hear", "▶ Hear it", { cls: "chip", data })}
            ${button("lw-start", "Start −0.10", { cls: "chip", data: `${data} data-ms="-100"` })}
            ${button("lw-start", "Start +0.10", { cls: "chip", data: `${data} data-ms="100"` })}
            ${button("lw-shorter", "End −0.10", { cls: "chip", data: `data-index="${index}"` })}
            ${button("lw-longer", "End +0.10", { cls: "chip", data: `data-index="${index}"` })}</div>
          <span class="muted small">Line ${clock(lineStart)} → ${clock(lineEnd)}</span>
          <div class="row-left">${button("lw-hear-line", "▶ Hear line", { cls: "chip", data })}
            ${button("lw-line", "Start −0.10", { cls: "chip", data: `${data} data-edge="start" data-ms="-100"` })}
            ${button("lw-line", "Start +0.10", { cls: "chip", data: `${data} data-edge="start" data-ms="100"` })}
            ${button("lw-line", "End −0.10", { cls: "chip", data: `${data} data-edge="end" data-ms="-100"` })}
            ${button("lw-line", "End +0.10", { cls: "chip", data: `${data} data-edge="end" data-ms="100"` })}</div>
          ${fields.asking === index ? `<p class="muted small">The next line starts right after this word. Make room by starting the next line later, or let this word run over it (both are lit for a moment).</p>
            <div class="row-left">${button("lw-push", "Move the next line later", { cls: "chip accent", data: `data-index="${index}"` })}
              ${button("lw-overlap", "Let it overlap", { cls: "chip", data: `data-index="${index}"` })}
              ${button("lw-ask-cancel", "Cancel", { cls: "chip" })}</div>` : ""}</div>`;
      }).join("") : "";
      return `${msField("threshold", "Last words shorter than")}
        <p class="muted small">${found.length ? `${plural(found.length, "line")} found.` : "None found. Raise the threshold to find more."}</p>
        ${button("lastwords", "Natural length for all", { cls: "button primary", disabled: none })}
        ${msField("wordMore", "Add to their last words' ends")}
        ${button("lw-words", "Lengthen all last words", { disabled: none })}
        ${msField("lineMore", "Add to their lines' ends")}
        ${button("lw-lines", "Lengthen all lines", { disabled: none })}
        ${button("lw-list", fields.listing ? "Hide the list" : "Hear and adjust each", { disabled: none && !fields.listing })}
        ${fields.listing ? `<div class="scroll-list">${list}</div>` : ""}`;
    };
    const found = () => A.instantLastWordLines(project(), scope(), msValue(fields.threshold, A.INSTANT_MS));
    const lastUnits = (index) => A.instantLastUnits(project(), index, Number.MAX_SAFE_INTEGER);

    const timeInput = (i, label) => `<div class="time-row"><span class="time-label">${label}</span>
      <input type="text" class="time-input" data-stretch="${i}" value="${escape(fields.stretch[i])}" placeholder="1:23.45" />
      ${button("now", "Now", { cls: "chip", data: `data-stretch="${i}"` })}</div>`;

    function render() {
      if (!dialog.open) return;
      const current = project();
      if (!current) { close(); return; }
      if (fields.editing != null) {
        body.innerHTML = `<h2>Edit lyrics as text</h2>
          <p class="muted small">A line per row. “(…)” is an ad-lib, “♪” an instrumental break. Unchanged lines keep their timing.</p>
          <textarea id="advanced-text" class="lyrics-text" spellcheck="false">${escape(fields.editing)}</textarea>
          <div class="row">${button("edit-cancel", "Cancel")}${button("edit-save", "Save lyrics", { cls: "button primary" })}</div>`;
        return;
      }
      const picked = selection();
      const sc = scope();
      const scopeLabel = sc ? plural(sc.length, "selected line") : "the whole song";
      const threshold = msValue(fields.threshold, A.INSTANT_MS);
      body.innerHTML = `<div class="dialog-head"><h2>Advanced</h2>${button("close", "Done (Esc)", { cls: "button primary" })}</div>
        <div class="selection-card">
          <span>${picked.length ? `☑ ${plural(picked.length, "line")} selected` : "☐ No lines selected"}</span>
          <span class="spacer"></span>
          ${picked.length ? button("clear-selection", "Clear", { cls: "chip" }) : ""}
          ${button("select-lines", picked.length ? "Change" : "Select lines", { cls: "chip accent" })}
        </div>
        ${result ? `<p class="result">${escape(result)}</p>` : ""}
        <p class="group">Whole song</p>
        ${section("edit", "Edit lyrics as text", "Add, remove or change lines anywhere. Unchanged lines keep their timing.",
          button("edit-open", "Open the lyrics", { cls: "button primary" }))}
        ${section("shift", "Shift timing", `Move ${scopeLabel} earlier or later.`,
          `<input type="text" class="wide" data-field="shift" value="${escape(fields.shift)}" placeholder="0.5 (seconds), 250ms" />
           <div class="row">${button("shift-earlier", "← Earlier")}${button("shift-later", "Later →")}</div>`)}
        ${section("stretch", "Stretch between two points", "When lyrics drift because the recording is a little faster or slower.",
          `<p class="muted small">Play to a line and press Now to use its time. What is at the first time moves to the second.</p>
           ${timeInput(0, "Point 1 is at")}${timeInput(1, "should be at")}${timeInput(2, "Point 2 is at")}${timeInput(3, "should be at")}
           ${button("stretch", "Stretch", { cls: "button primary" })}`)}
        ${section("find", "Find and replace", `In ${scopeLabel}. Timing stays.`,
          `<input type="text" class="wide" data-field="find" value="${escape(fields.find)}" placeholder="Find" />
           <input type="text" class="wide" data-field="replace" value="${escape(fields.replace)}" placeholder="Replace with" />
           ${check("wholeWord", "Whole words only", fields.wholeWord)}${check("matchCase", "Match capitals", fields.matchCase)}
           ${sc ? check("onlySelected", "Only the selected lines", fields.onlySelected) : ""}
           ${button("replace", "Replace all", { cls: "button primary" })}`)}
        ${section("breaks", "Add instrumental breaks", "Wherever lines are far apart and there is no break yet.",
          `<div class="time-row"><span class="time-label">Gaps of at least</span><input type="text" data-field="breaks" value="${escape(fields.breaks)}" /> seconds</div>
           ${button("breaks", "Add breaks", { cls: "button primary" })}`)}
        ${section("lastwords", "Fix instant last words", `lrc.red syncs light a line's last word (or syllables) at once and move on. Find them in ${scopeLabel}, then fix, lengthen or check each one.`,
          lastWordsBody(current, A.instantLastWordLines(current, sc, threshold)))}
        ${section("check", "Check the song", "Overlapping lines, words out of order, very short or long words, unsynced lines.", checkBody(current))}
        ${section("tidy", "Tidy capitals and punctuation", `In ${scopeLabel}. Timing stays.`,
          `<div class="row">${button("capitalize", "Capitalise first words")}${button("punctuation", "Remove end , and .")}${button("lowercase", "Lowercase other words")}</div>`)}
        ${section("unsplit", "Remove / edit syllables in words", "Pick a word split into syllables, then make it whole again or split it another way, in the lines you pick.", unsplitBody(current))}
        ${section("joinsyllables", "Join short syllables", `Auto-split words (common on lrc.red) can have syllables too short to light up cleanly. In ${scopeLabel}, a word sung in less than this becomes one syllable, from its first start to its last end. Longer words keep their syllables.`,
          `<div class="time-row"><span class="time-label">Syllables under</span><input type="number" step="10" min="1" max="2000" data-field="joinMs" value="${escape(fields.joinMs)}" /> ms</div>
           ${check("keepCompounds", "Keep English compound words split (some·thing, flat·line)", fields.keepCompounds)}
           ${fields.keepCompounds ? '<p class="muted small">A split between two English words stays, and each side is joined on its own. A few ordinary words made of two words (car·pet, sea·son) keep their split too.</p>' : ""}
           ${button("joinsyllables", "Join syllables", { cls: "button primary" })}`)}
        ${section("syllables", "Split syllables", `Guess syllables in ${scopeLabel}. Words you split already stay.`,
          `<label class="field">Language <select data-field="syllable-language">${K.SYLLABLE_LANGUAGES.map((entry) => `<option value="${escape(entry.id)}"${entry.id === settings().syllableLanguage ? " selected" : ""}>${escape(entry.label)}</option>`).join("")}</select></label>
           ${button("syllables", "Split syllables", { cls: "button primary" })}`)}
        <p class="group">Selected lines</p>
        ${!sc ? '<p class="muted small">These work on lines you select. Open one to see it: its buttons take you to the list to select lines first.</p>' : ""}
        ${section("combine", "Combine into one line", "Every word keeps its timing.",
          `<p class="muted small">The later lines’ first words lose their capital (not “I”).</p>
           ${check("comma", "Add “,” where the lines meet", fields.comma)}${picked.length >= 2 ? button("combine", "Combine", { cls: "button primary" }) : selectFirst("Select lines to combine")}`)}
        ${section("split", "Split a line at a word", "Select one line, then pick the word the new line starts with.", picked.length === 1 ? splitBody(current, picked[0]) : selectFirst(picked.length ? "Select just one line" : "Select a line"))}
        ${section("spread", "Spread words over the line", "A first word sync for line-synced lines, by word length, to fine-tune after.",
          sc ? button("spread", "Spread words", { cls: "button primary" }) : selectFirst("Select lines"))}
        ${section("gaps", "Close gaps", "Each line ends when the next one starts (not before a break).",
          sc ? button("gaps", "Close gaps", { cls: "button primary" }) : selectFirst("Select lines"))}
        ${section("bulk", "More for selected lines", "Clear word timing, ad-libs, duet, delete.",
          !sc ? selectFirst("Select lines") : `${button("clear-words", "Clear word timing")}
           <div class="row">${button("adlibs", "Make ad-libs")}${button("mains", "Make main lines")}</div>
           <div class="row">${button("duet", "Duet: other singer", { disabled: !picked.some((i) => K.canBeDuet(current.lines[i])) })}${button("main-singer", "Main singer", { disabled: !picked.some((i) => K.canBeDuet(current.lines[i])) })}</div>
           ${button("delete", "Delete lines", { cls: "button danger" })}`)}`;
    }

    // ---- What the buttons do ----

    const actions = {
      close,
      "select-lines": () => { close(); onSelectLines(); },
      "clear-selection": () => { setSelection([]); render(); },
      "edit-open": () => { fields.editing = A.projectAsText(project()); render(); document.getElementById("advanced-text")?.focus(); },
      "edit-cancel": () => { fields.editing = null; render(); },
      "edit-save": () => {
        const text = document.getElementById("advanced-text")?.value ?? "";
        const out = A.editLyricsText(project(), text);
        apply((p) => A.editLyricsText(p, text).project);
        fields.editing = null;
        setSelection([]);
        done(`Lyrics updated: ${out.kept} kept, ${out.changed} changed, ${out.added} added, ${out.removed} removed.${out.changed ? " Changed lines with new words are marked to fix." : ""}`);
      },
      "shift-earlier": () => shiftBy(-1),
      "shift-later": () => shiftBy(1),
      now: (target) => { fields.stretch[Number(target.dataset.stretch)] = clock(player.position()); render(); },
      stretch: () => {
        const times = fields.stretch.map((value) => K.parseTimeInput(value));
        if (times.some((value) => value == null)) { done("Fill in all four times (like 1:23.45)."); return; }
        const out = A.stretchTiming(project(), ...times);
        if (!out) { done("The second point must come after the first, before and after."); return; }
        apply((p) => A.stretchTiming(p, ...times) ?? p);
        done(`Stretched: ${fields.stretch[0]} → ${fields.stretch[1]}, ${fields.stretch[2]} → ${fields.stretch[3]}, everything between in proportion.`);
      },
      replace: () => {
        const find = fields.find;
        if (!find.trim()) return;
        const run = (p) => A.findReplace(p, find, fields.replace, { matchCase: fields.matchCase, wholeWord: fields.wholeWord, indices: scope() && fields.onlySelected ? scope() : null });
        const out = run(project());
        if (!out.replaced) { done(`“${find}” was not found.`); return; }
        apply((p) => run(p).project);
        done(`Replaced ${plural(out.replaced, "time")} in ${plural(out.lines, "line")}.${out.retimed ? ` ${plural(out.retimed, "line")} got a different word count and ${out.retimed === 1 ? "is" : "are"} marked to fix.` : ""}`);
      },
      breaks: () => {
        const gap = A.parseSignedTime(fields.breaks);
        if (gap == null || gap < 3000) { done("At least 3 seconds (KineSync shows shorter gaps without a break)."); return; }
        const out = A.addBreaks(project(), gap);
        apply((p) => A.addBreaks(p, gap).project);
        if (out.added) setSelection([]);
        done(out.added ? `Added ${plural(out.added, "break")}.` : `No gaps of ${gap / 1000} s or more without a break.`);
      },
      lastwords: () => {
        const lines = found();
        const threshold = msValue(fields.threshold, A.INSTANT_MS);
        const out = A.fixLastWords(project(), lines, threshold);
        apply((p) => A.fixLastWords(p, lines, threshold).project);
        done(`Gave the last word of ${plural(out.fixed, "line")} a natural length (from each line's pace). Undo takes it back.`);
      },
      "lw-words": () => {
        const lines = found();
        const ms = msValue(fields.wordMore, 200);
        const out = A.extendLastWords(project(), lines, ms);
        apply((p) => A.extendLastWords(p, lines, ms).project);
        done(`Added up to ${seconds(ms)} to the last word of ${plural(out.changed, "line")} (never into the next line).`);
      },
      "lw-lines": () => {
        const lines = found();
        const ms = msValue(fields.lineMore, 500);
        const out = A.extendLineEnds(project(), lines, ms);
        apply((p) => A.extendLineEnds(p, lines, ms).project);
        done(`Added up to ${seconds(ms)} to the end of ${plural(out.changed, "line")} (up to where the next line starts). The words stay.`);
      },
      "lw-list": () => { fields.listing = fields.listing ? null : found(); render(); },
      "lw-hear": (target) => {
        const index = Number(target.dataset.index);
        const units = lastUnits(index);
        const row = project().lines[index];
        if (!units || !row) return;
        const start = row.words[units.from].start ?? 0;
        hear(start, Math.max(start + 100, row.words[units.to].end ?? start));
      },
      "lw-shorter": (target) => {
        const index = Number(target.dataset.index);
        const units = lastUnits(index);
        const row = project().lines[index];
        if (!units || !row) return;
        const start = row.words[units.to].start ?? 0;
        const end = row.words[units.to].end ?? start;
        apply((p) => K.setWordTiming(p, index, units.to, { end: Math.max(start + 60, end - 100) }));
      },
      // End +0.10 on one word; with no room left before the next line, ask (under it) what to do.
      "lw-longer": (target) => {
        const index = Number(target.dataset.index);
        if (A.lastWordRoom(project(), index) >= 100) { fields.asking = null; apply((p) => A.extendLastWords(p, [index], 100).project); return; }
        fields.asking = index;
        render();
      },
      "lw-push": (target) => {
        const index = Number(target.dataset.index);
        const room = A.lastWordRoom(project(), index);
        fields.asking = null;
        apply((p) => A.extendLastWords(A.pushNextLine(p, index, 100 - room), [index], 100).project);
      },
      "lw-overlap": (target) => { const index = Number(target.dataset.index); fields.asking = null; apply((p) => A.extendLastWords(p, [index], 100, { overlap: true }).project); },
      "lw-ask-cancel": () => { fields.asking = null; render(); },
      // The last word's start: never before the word before it starts, never past its own end.
      "lw-start": (target) => {
        const index = Number(target.dataset.index);
        const units = lastUnits(index);
        const row = project().lines[index];
        const word = units && row ? row.words[units.from] : null;
        if (!word || word.start == null) return;
        const floor = (row.words[units.from - 1]?.start ?? -Infinity) + 60;
        const ceiling = word.end != null ? word.end - 60 : Infinity;
        const start = Math.max(0, floor, Math.min(ceiling, word.start + Number(target.dataset.ms)));
        if (start !== word.start) apply((p) => K.setWordTiming(p, index, units.from, { start }));
      },
      "lw-hear-line": (target) => {
        const row = project().lines[Number(target.dataset.index)];
        const start = row ? A.lineStartOf(row) : null;
        if (start == null) return;
        hear(start, Math.max(start + 100, A.rowEnd(row) ?? start + 4000));
      },
      "lw-line": (target) => { const index = Number(target.dataset.index); apply((p) => A.nudgeLineEdge(p, index, target.dataset.edge, Number(target.dataset.ms))); },
      jump: (target) => { close(); onJump(Number(target.dataset.index)); },
      capitalize: () => {
        const sc = scope();
        const out = A.capitalizeLineStarts(project(), sc);
        apply((p) => A.capitalizeLineStarts(p, sc).project);
        done(out.changed ? `Capitalised ${plural(out.changed, "line")}.` : "Every line already starts with a capital.");
      },
      punctuation: () => {
        const sc = scope();
        const out = A.removeTrailingPunctuation(project(), sc);
        apply((p) => A.removeTrailingPunctuation(p, sc).project);
        done(out.changed ? `Removed the end comma or full stop from ${plural(out.changed, "line")}.` : "No lines end in a comma or full stop.");
      },
      "unsplit-word": (target) => { fields.unsplitKey = target.dataset.key; fields.unticked = new Set(); fields.resplit = null; render(); },
      "resplit-gap": (target) => {
        const word = A.splitWordsInSong(project()).find((entry) => entry.key === fields.unsplitKey);
        if (!word) return;
        const at = Number(target.dataset.at);
        const base = fields.resplit ?? A.splitPositions(project().lines[word.places[0].line], word.places[0]);
        fields.resplit = base.includes(at) ? base.filter((n) => n !== at) : [...base, at].sort((a, b) => a - b);
        render();
      },
      "resplit-apply": () => {
        const word = A.splitWordsInSong(project()).find((entry) => entry.key === fields.unsplitKey);
        if (!word || !fields.resplit) return;
        const places = word.places.filter((place) => !fields.unticked.has(`${place.line}:${place.from}`));
        const positions = fields.resplit;
        const out = A.resplitSplitWords(project(), places, positions);
        apply((p) => A.resplitSplitWords(p, places, positions).project);
        fields.unsplitKey = null;
        fields.resplit = null;
        done(`“${word.shown.replace(/·/g, "")}” split the new way in ${plural(out.changed, "line")}. Timing kept.`);
      },
      lowercase: () => {
        const sc = scope();
        const out = A.lowercaseInnerWords(project(), sc);
        apply((p) => A.lowercaseInnerWords(p, sc).project);
        done(out.changed ? `Lowercased the other words of ${plural(out.changed, "line")} (I, I'm and words in capitals stay).` : "No capitals after the first word.");
      },
      "unsplit-back": () => { fields.unsplitKey = null; render(); },
      "unsplit-apply": () => {
        const word = A.splitWordsInSong(project()).find((entry) => entry.key === fields.unsplitKey);
        if (!word) return;
        const places = word.places.filter((place) => !fields.unticked.has(`${place.line}:${place.from}`));
        apply((p) => A.joinSplitWords(p, places).project);
        fields.unsplitKey = null;
        done(`“${word.shown.replace(/·/g, "")}” is whole again in ${plural(places.length, "line")}. Timing kept.`);
      },
      joinsyllables: () => {
        const sc = scope();
        const ms = Math.min(2000, Math.round(Number(fields.joinMs)));
        if (!(ms > 0)) { done("Enter how many milliseconds, like 150."); return; }
        const options = { keepCompounds: fields.keepCompounds };
        const out = A.joinShortSyllablesIn(project(), sc, ms, options);
        if (!out.joins) { done(`No synced syllables under ${ms} ms to join in ${sc ? plural(sc.length, "selected line") : "the whole song"}.`); return; }
        apply((p) => A.joinShortSyllablesIn(p, sc, ms, options).project);
        done(`Joined ${plural(out.joins, "syllable")} in ${plural(out.words, "word")}.`);
      },
      syllables: () => {
        const sc = scope();
        const language = settings().syllableLanguage;
        const out = A.splitSyllablesIn(project(), sc, language);
        apply((p) => A.splitSyllablesIn(p, sc, language).project);
        done(out.words ? `Split ${plural(out.words, "word")} into syllables.` : "No words to split.");
      },
      combine: () => {
        const picked = selection();
        const out = A.combineLines(project(), picked, { comma: fields.comma });
        if (!out.combined) { done(out.reason); return; }
        apply((p) => A.combineLines(p, picked, { comma: fields.comma }).project);
        setSelection([]);
        done(`Combined ${plural(out.combined, "line")} into one.`);
      },
      "split-word": (target) => { fields.splitWord = Number(target.dataset.word); render(); },
      split: () => {
        const index = selection()[0];
        const word = fields.splitWord;
        if (index == null || word == null) return;
        apply((p) => A.splitLineAt(p, index, word, { capitalize: fields.capitalize }));
        fields.splitWord = null;
        setSelection([]);
        done("Split into two lines. Timing kept.");
      },
      spread: () => {
        const picked = selection();
        const out = A.spreadWordsEvenly(project(), picked);
        apply((p) => A.spreadWordsEvenly(p, picked).project);
        done(`${out.spread ? `Spread the words of ${plural(out.spread, "line")}.` : "Nothing to spread."}${out.skipped ? ` ${plural(out.skipped, "line")} skipped: already word-synced or no start yet.` : ""}`);
      },
      gaps: () => {
        const picked = selection();
        const out = A.closeGaps(project(), picked);
        apply((p) => A.closeGaps(p, picked).project);
        done(out.closed ? `Closed the gap after ${plural(out.closed, "line")}.` : "No gaps to close.");
      },
      "clear-words": () => { const picked = selection(); apply((p) => A.clearWordTiming(p, picked)); done(`Cleared the word timing of ${plural(picked.length, "line")}. Sync them again in Words.`); },
      adlibs: () => { const picked = selection(); apply((p) => A.setAdLibs(p, picked, true)); done(`${plural(picked.length, "line")} made ad-libs.`); },
      mains: () => { const picked = selection(); apply((p) => A.setAdLibs(p, picked, false)); done(`${plural(picked.length, "line")} made main lines.`); },
      duet: () => { const picked = selection(); apply((p) => K.setDuet(p, picked, true)); done("Marked as duet: the other singer."); },
      "main-singer": () => { const picked = selection(); apply((p) => K.setDuet(p, picked, false)); done("Back to the main singer."); },
      delete: () => {
        const picked = selection();
        if (!window.confirm(`Delete ${plural(picked.length, "line")}? Undo brings them back.`)) return;
        apply((p) => A.deleteLines(p, picked));
        setSelection([]);
        done(`Deleted ${plural(picked.length, "line")}.`);
      },
    };
    const shiftBy = (sign) => {
      const amount = A.parseSignedTime(fields.shift);
      if (amount == null || amount === 0) { done("Type how much to move, like 0.5 or 250ms."); return; }
      const delta = sign * Math.abs(amount);
      const sc = scope();
      apply((p) => A.shiftLines(p, sc, delta));
      done(`Moved ${sc ? plural(sc.length, "selected line") : "the whole song"} ${Math.abs(delta) / 1000} s ${delta < 0 ? "earlier" : "later"}.`);
    };

    body.addEventListener("click", (event) => {
      const target = event.target.closest("[data-action]");
      if (!target || target.disabled) return;
      actions[target.dataset.action]?.(target);
    });
    body.addEventListener("toggle", (event) => {
      const details = event.target.closest?.("details[data-tool]");
      if (!details) return;
      if (details.open) tool = details.dataset.tool;
      else if (tool === details.dataset.tool) tool = null;
    }, true);
    body.addEventListener("input", (event) => {
      const target = event.target;
      if (target.dataset.field && target.type !== "checkbox") fields[target.dataset.field] = target.value;
      if (target.dataset.stretch != null && target.classList.contains("time-input")) fields.stretch[Number(target.dataset.stretch)] = target.value;
    });
    body.addEventListener("change", (event) => {
      const target = event.target;
      if (target.dataset.field === "syllable-language") { updateSettings({ syllableLanguage: target.value }); return; }
      if (target.type === "checkbox" && target.dataset.field) {
        fields[target.dataset.field] = target.checked;
        // Its note shows only while it is ticked.
        if (target.dataset.field === "keepCompounds") render();
      }
      else if (target.dataset.field === "threshold") render();
      else if (target.type === "checkbox" && target.dataset.place) {
        if (target.checked) fields.unticked.delete(target.dataset.place); else fields.unticked.add(target.dataset.place);
        render();
      }
    });
    dialog.addEventListener("click", (event) => { if (event.target === dialog) close(); });
    dialog.addEventListener("cancel", (event) => {
      if (document.activeElement === input && !list.hidden) { event.preventDefault(); list.hidden = true; return; }
      // Esc in the text editor goes back to the tools first.
      if (fields.editing != null) { event.preventDefault(); fields.editing = null; render(); }
    });
    history.subscribe(() => { if (dialog.open && fields.editing == null) { render(); renderCommand(); } });

    // ---- The command box (K.commands): type a change, with suggestions as you type ----

    const C = K.commands;
    const input = document.getElementById("command-input");
    const list = document.getElementById("command-suggestions");
    const previewNode = document.getElementById("command-preview");
    /** The suggestions shown, the highlighted one (-1: none), and earlier commands (↑ in an empty box). */
    let shown = [];
    let active = -1;
    const recent = [];
    let recall = -1;
    const commandContext = () => ({ selection: selection(), language: settings().syllableLanguage });

    const runButton = document.getElementById("command-run");
    /** Which "Lines affected" lists are open, by step (they stay open while you type). */
    const openLists = new Set();
    let script = null;

    /** "Lines affected": click to open; once the command is whole, what each line gets. */
    function affectedList(key, label, lines, changes) {
      const byLine = new Map((changes || []).map((change) => [change.n - 1, change]));
      return `<details class="affected" data-key="${key}" ${openLists.has(key) ? "open" : ""}>
        <summary>${escape(label)}</summary>
        <ol class="affected-list">${lines.map((index) => {
          const change = byLine.get(index);
          const row = project().lines[index];
          return `<li><span class="affected-line"><b>${index + 1}</b> ${escape(change ? change.before : (row ? K.lineText(row) || "♪" : ""))}</span>
            ${change && change.after ? `<span class="affected-change">→ ${escape(change.after)}</span>` : ""}
            ${change && change.changes.length ? `<span class="affected-change">${escape(change.changes.join(" · "))}</span>` : ""}</li>`;
        }).join("")}</ol></details>`;
    }

    function renderCommand() {
      const text = input.value;
      const cursor = input.selectionEnd ?? text.length;
      shown = C.completeAt(text, cursor).suggestions;
      if (active >= shown.length) active = shown.length - 1;
      list.hidden = !shown.length || document.activeElement !== input;
      // By group (timing, text, ...) when there are several.
      const groups = new Set(shown.map((suggestion) => suggestion.group).filter(Boolean));
      let lastGroup = null;
      list.innerHTML = shown.map((suggestion, i) => {
        const heading = groups.size > 1 && suggestion.group && suggestion.group !== lastGroup && !suggestion.hint
          ? `<li class="group" role="presentation">${escape(suggestion.group)}</li>` : "";
        if (!suggestion.hint) lastGroup = suggestion.group;
        return heading + (suggestion.hint
          ? `<li class="hint" role="option" aria-disabled="true">${escape(suggestion.label)}</li>`
          : `<li role="option" data-index="${i}" class="${i === active ? "active" : ""}" aria-selected="${i === active}">
            <span class="label">${escape(suggestion.label)}</span><span class="muted small">${escape(suggestion.detail)}</span></li>`);
      }).join("");
      const lines = C.scriptLines(text);
      script = lines.length ? C.previewScript(project(), text, commandContext()) : null;
      runButton.disabled = !script || !script.ok;
      runButton.textContent = lines.length > 1 ? `Run ${lines.length} commands (Enter)` : "Run (Enter)";
      if (!lines.length) {
        previewNode.innerHTML = "ⓘ for how commands work and examples. Line numbers are the rows in the list, from 1. ↑ for earlier commands.";
        return;
      }
      // One command, or each of several: lines affected (and what each gets), the lines reached so far, or what is wrong.
      const stepHtml = (step, key) => {
        if (step.preview.ok && step.changes) return affectedList(key, `Lines affected: ${step.preview.summary}`, step.preview.lines, step.changes);
        const error = step.preview.ok ? "" : step.preview.error;
        return (step.target && step.target.ok ? affectedList(key, `Lines affected: ${step.target.summary}`, step.target.lines) : "")
          + (step.target && step.target.ok && /^Unfinished/.test(error) ? '<p class="muted small">Then pick what to do with them.</p>'
            : `<p class="${step.blocked ? "muted small" : "command-error"}">${escape(error)}</p>`);
      };
      previewNode.innerHTML = lines.length === 1 ? stepHtml(script.steps[0], "0")
        : script.steps.map((step, i) => `<div class="script-step"><code>${i + 1}. ${escape(step.text)}</code>${stepHtml(step, String(i))}</div>`).join("");
    }
    previewNode.addEventListener("toggle", (event) => {
      const key = event.target.dataset?.key;
      if (key == null) return;
      if (event.target.open) openLists.add(key); else openLists.delete(key);
    }, true);
    const accept = (index) => {
      const suggestion = shown[index];
      if (!suggestion || suggestion.hint) return false;
      const out = C.applySuggestionAt(input.value, input.selectionEnd ?? input.value.length, suggestion);
      input.value = out.text;
      active = -1;
      input.focus();
      input.setSelectionRange(out.cursor, out.cursor);
      renderCommand();
      return true;
    };
    const runTyped = () => {
      const text = input.value;
      renderCommand();
      if (!script || !script.ok) return;
      const before = project().lines.length;
      const steps = script.steps;
      if (steps.length === 1) {
        let outcome = null;
        apply((p) => {
          outcome = C.runCommand(p, steps[0].text, commandContext());
          return outcome.ok ? outcome.project : p;
        });
        if (!outcome?.ok) { renderCommand(); return; }
        done(outcome.message);
      } else {
        const out = history.applySteps(C.scriptEdits(text, commandContext()));
        done(`Ran ${steps.length} commands (${plural(out.steps, "undo step")}): ${steps.map((step) => step.message).join(" ")}`);
      }
      // Lines added or removed: a selection by row would point at other lines now.
      if (project().lines.length !== before) setSelection([]);
      for (const step of [...steps].reverse()) if (recent[0] !== step.text) recent.unshift(step.text);
      recent.length = Math.min(recent.length, 20);
      recall = -1;
      input.value = "";
      openLists.clear();
      renderCommand();
    };
    runButton.addEventListener("click", runTyped);
    input.addEventListener("input", () => { active = -1; recall = -1; renderCommand(); });
    input.addEventListener("click", () => { active = -1; renderCommand(); });
    input.addEventListener("focus", renderCommand);
    input.addEventListener("blur", () => setTimeout(() => { list.hidden = true; }, 150));
    list.addEventListener("mousedown", (event) => {
      const item = event.target.closest("li[data-index]");
      if (!item) return;
      event.preventDefault();
      accept(Number(item.dataset.index));
    });
    input.addEventListener("keydown", (event) => {
      const choices = shown.map((suggestion, i) => (suggestion.hint ? -1 : i)).filter((i) => i >= 0);
      const listOpen = !list.hidden && choices.length;
      if (event.key === "ArrowDown" && listOpen) {
        event.preventDefault();
        active = choices[(choices.indexOf(active) + 1) % choices.length];
        renderCommand();
      } else if (event.key === "ArrowUp" && !input.value.trim() && recent.length) {
        // An empty box: earlier commands, newest first.
        event.preventDefault();
        recall = Math.min(recent.length - 1, recall + 1);
        input.value = recent[recall];
        renderCommand();
      } else if (event.key === "ArrowUp" && listOpen && active >= 0) {
        event.preventDefault();
        active = choices[(choices.indexOf(active) - 1 + choices.length) % choices.length];
        renderCommand();
      } else if (event.key === "Tab" && listOpen) {
        event.preventDefault();
        accept(active >= 0 ? active : choices[0]);
      } else if (event.key === "Enter" && event.shiftKey) {
        // Another command on a new line (the textarea does it).
        active = -1;
      } else if (event.key === "Enter") {
        event.preventDefault();
        if (active >= 0 && accept(active)) return;
        runTyped();
      } else if (event.key === "Escape" && !list.hidden) {
        event.preventDefault();
        event.stopPropagation();
        list.hidden = true;
      } else if (event.key === "ArrowLeft" || event.key === "ArrowRight" || event.key === "Home" || event.key === "End") {
        setTimeout(renderCommand, 0);
      }
    });

    // ---- ⓘ: how commands work, with examples to click ----

    const helpDialog = document.getElementById("command-help-dialog");
    document.getElementById("command-help-body").innerHTML = `
      <h2>Commands</h2>
      <p><code>[words of] lines [filters] : action</code></p>
      <p class="muted">A command says which lines to change, then a colon, then what to do. Line numbers are the numbers on the rows in the list, from 1. Capitals do not matter. Nothing changes until you run it, and Undo takes it back.</p>
      <h3>Which lines</h3>
      <p class="muted">all lines · lines 3-7 · lines 1, 4, 9-12 · line 12 · selected lines · marked lines (the ones marked to fix) · main lines · ad-libs · duet lines · unsynced lines. <code>lines *5*</code> is every line with line 5's text (<code>*5</code> up to it, <code>5*</code> from it on).</p>
      <h3>Filters and words</h3>
      <p class="muted">After the lines: <code>containing "baby"</code>, <code>matching /pattern/</code>, <code>with last word under 350ms</code>. Before them, to work on words: first word of, last word of, word 2 of, words "yeah" in, every word of.</p>
      <h3>Several at once</h3>
      <p class="muted">Shift+Enter starts another command on a new line. Run does them in order, each on the song as the ones before it leave it, and each shows its lines affected and what every line gets. The first Undo afterwards asks whether to undo all of them or just the last one. Lines starting with # are notes.</p>
      <p class="muted">While you type, suggestions show what can come next: ↑ ↓ pick, Tab or Enter puts one in. Click an example to put it in the box:</p>
      ${C.COMMAND_EXAMPLE_GROUPS.map(({ group, examples }) => `<h3>${escape(group)}</h3>
        <div class="example-list">${examples.map((example) => `<button type="button" class="list-item example" data-example="${escape(example)}"><code>${escape(example).replace(/\n/g, "<br>")}</code></button>`).join("")}</div>`).join("")}`;
    document.getElementById("command-help-open").addEventListener("click", () => helpDialog.showModal());
    document.getElementById("command-help-close").addEventListener("click", () => helpDialog.close());
    helpDialog.addEventListener("click", (event) => {
      const example = event.target.closest("[data-example]")?.dataset.example;
      if (example == null) return;
      helpDialog.close();
      if (asking) setMode(false);
      input.value = input.value.trim() ? `${input.value.replace(/\s+$/, "")}\n${example}` : example;
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
      renderCommand();
    });

    // ---- Ask Gemini: plain words in, commands out (K.askGemini), nothing run until chosen ----

    const G = K.askGemini;
    const askArea = document.getElementById("ask-area");
    const askInput = document.getElementById("ask-input");
    const askResult = document.getElementById("ask-result");
    const commandField = document.getElementById("command-field");
    let asking = false;
    let answer = null;
    let busy = false;
    const setMode = (ask) => {
      asking = ask;
      askArea.hidden = !ask;
      commandField.hidden = ask;
      previewNode.hidden = ask;
      document.getElementById("command-mode-type").classList.toggle("pressed", !ask);
      document.getElementById("command-mode-ask").classList.toggle("pressed", ask);
      (ask ? askInput : input).focus();
    };
    document.getElementById("command-mode-type").addEventListener("click", () => setMode(false));
    document.getElementById("command-mode-ask").addEventListener("click", () => setMode(true));

    function renderAnswer(problem = "") {
      if (busy) { askResult.innerHTML = '<p class="muted small">Asking Gemini…</p>'; return; }
      if (problem) { askResult.innerHTML = `<p class="command-error">${escape(problem)}</p>`; return; }
      if (!answer) { askResult.innerHTML = '<p class="muted small">Gemini gets the lines\' text, numbers and start times (never the song), and answers with commands. Nothing changes until you run them.</p>'; return; }
      const runnable = answer.commands.filter((entry) => entry.preview.ok);
      askResult.innerHTML = `${answer.note ? `<p class="muted small">${escape(answer.note)}</p>` : ""}
        ${answer.commands.length ? "" : '<p class="muted small">No commands. Try saying it another way.</p>'}
        ${answer.commands.map((entry, i) => `<div class="list-item column">
          <code>${escape(entry.text)}</code>
          ${entry.preview.ok
            ? `<span class="muted small">Reaches ${escape(entry.preview.summary)}: lines ${entry.preview.lines.slice(0, 10).map((index) => index + 1).join(", ")}${entry.preview.lines.length > 10 ? "…" : ""}</span>`
            : `<span class="command-error">${escape(entry.preview.error)}</span>`}
          <div class="row-left">${button("ask-edit", "Edit", { cls: "chip", data: `data-index="${i}"` })}${entry.preview.ok ? button("ask-run", "Run", { cls: "chip", data: `data-index="${i}"` }) : ""}</div>
        </div>`).join("")}
        ${runnable.length > 1 ? button("ask-run-all", `Run all ${runnable.length} (one undo)`, { cls: "button primary" }) : ""}`;
    }
    const askNow = async () => {
      const request = askInput.value.trim();
      if (busy || !request) return;
      if (!gemini) { renderAnswer("Ask Gemini is not available here."); return; }
      busy = true;
      answer = null;
      renderAnswer();
      try {
        const send = async (model, body) => {
          const reply = await gemini(model, body);
          if (!reply?.ok) throw new Error(reply?.error || "Gemini did not answer.");
          return reply.text;
        };
        answer = await G.askForCommands(project(), request, send, commandContext());
        busy = false;
        renderAnswer();
      } catch (error) {
        busy = false;
        renderAnswer(String(error?.message || error));
      }
    };
    /** Run some of Gemini's commands, one after another, as one undo step. */
    const runAsked = (texts) => {
      let out = null;
      let restructured = false;
      apply((p) => {
        out = G.runCommands(p, texts, commandContext(), C.runCommand);
        restructured = out.project.lines.length !== p.lines.length;
        return out.project;
      });
      if (!out) return;
      if (restructured) setSelection([]);
      // The previews were for the song as it was: ask again for more.
      answer = null;
      renderAnswer();
      done([...out.done, ...out.failed.map((entry) => `Skipped ${entry}`)].join(" "));
    };
    document.getElementById("ask-send").addEventListener("click", () => void askNow());
    askInput.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) { event.preventDefault(); void askNow(); }
    });
    askResult.addEventListener("click", (event) => {
      const target = event.target.closest("[data-action]");
      if (!target || target.disabled || !answer) return;
      const entry = answer.commands[Number(target.dataset.index)];
      if (target.dataset.action === "ask-edit" && entry) { input.value = entry.text; setMode(false); renderCommand(); }
      else if (target.dataset.action === "ask-run" && entry) runAsked([entry.text]);
      else if (target.dataset.action === "ask-run-all") runAsked(answer.commands.filter((item) => item.preview.ok).map((item) => item.text));
    });
    renderAnswer();

    function open({ command = false } = {}) {
      result = "";
      if (!dialog.open) dialog.showModal();
      render();
      renderCommand();
      if (command) input.focus();
    }
    function close() { if (dialog.open) dialog.close(); }
    return { open, close, isOpen: () => dialog.open, refresh: render };
  }

  window.KineSyncStudioAdvanced = { create };
})();
