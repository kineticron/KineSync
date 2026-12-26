// Tap scenarios for the shared Sync Studio session controller
// (lib/sync-studio/session.ts and history.ts). The app runs them on its own
// build (check-sync-studio-session.mjs); the Desktop Bridge runs the very same
// ones on its bundle (DesktopBridge/test/sync-studio.test.js), so both front
// ends tap the same way.
//
// `api` holds createStudioHistory, createStudioController, projectFromPlainText,
// normalizeSyncStudioSettings and HOLD_END_MS.
export function runSessionScenarios(api, assert) {
  const { createStudioHistory, createStudioController, projectFromPlainText, normalizeSyncStudioSettings, HOLD_END_MS } = api;
  const timings = (project, row) => project.lines[row].words.map((word) => [word.start, word.end]);

  function studio(text, settings = {}) {
    const song = { position: 0, playing: false, seeks: [] };
    const clock = { now: 0 };
    const saved = [];
    const history = createStudioHistory({ save: (project) => saved.push(project) });
    const current = { ...normalizeSyncStudioSettings(null), ...settings };
    let taps = 0;
    const controller = createStudioController({
      history,
      player: { position: () => song.position, seek: (ms) => { song.position = ms; song.seeks.push(ms); }, play: () => { song.playing = true; } },
      settings: () => current,
      feedback: { tap: () => { taps += 1; } },
      now: () => clock.now,
    });
    const project = projectFromPlainText(text, { title: 'Song', artist: 'Artist' });
    // Every line already has a start: Sync Studio opens on the words.
    project.lines = project.lines.map((line, i) => ({ ...line, start: i * 4000 }));
    controller.openProject({ ...project, id: 'draft' });
    /** Press a key at song time `at`, let go `held` ms later. */
    const press = (key, at, held = 50) => {
      song.position = at;
      clock.now = at;
      (key === 'F' ? controller.tapStartKey : key === 'G' ? controller.tapCommitKey : controller.tapEndKey)();
      song.position = at + held;
      clock.now = at + held;
      if (key !== 'H') controller.releaseKey();
    };
    return { controller, history, song, saved, settings: current, press, project: () => history.project(), taps: () => taps };
  }

  // Opening: words stage on the first line, saved as a draft.
  {
    const s = studio('one two\nthree four');
    assert.equal(s.controller.getState().stage, 'words');
    assert.equal(s.controller.getState().cursor, 0);
    assert.equal(s.saved.length, 1, 'opening saves the draft (it moves to the top of Continue)');
  }

  // One tap per word carries straight into the next line.
  {
    const s = studio('one two\nthree four');
    s.press('F', 1000); s.press('G', 1500); s.press('G', 2000);
    assert.deepEqual(timings(s.project(), 0), [[1000, 1500], [1500, 2000]]);
    assert.deepEqual(timings(s.project(), 1), [[2000, null], [null, null]], 'Commit on the last word starts the next line');
    assert.equal(s.controller.getState().cursor, 1);
    assert.equal(s.song.seeks.length, 0, 'carrying on never rewinds');
    s.history.undo();
    assert.deepEqual(timings(s.project(), 1), [[null, null], [null, null]], 'one Undo takes back only the next line\'s start');
    assert.deepEqual(timings(s.project(), 0), [[1000, 1500], [1500, 2000]]);
    assert.equal(s.taps(), 3);
  }

  // "Last G: End": Commit on the last word ends the line; the next waits for its own tap.
  {
    const s = studio('one two\nthree four', { lastCommitEnds: true, autoRewind: false });
    s.press('F', 1000); s.press('G', 1500); s.press('G', 2000, 600);
    assert.deepEqual(timings(s.project(), 0), [[1000, 1500], [1500, 2000]]);
    assert.deepEqual(timings(s.project(), 1), [[null, null], [null, null]], 'nothing started, and a long hold on that Commit ends nothing either');
    assert.equal(s.controller.getState().cursor, 1);
  }

  // "Hold: End": a held key ends its word when let go; a tap does not.
  {
    const s = studio('hold this\nnext line', { holdEnds: true });
    s.press('F', 1000, HOLD_END_MS + 300);
    assert.deepEqual(timings(s.project(), 0)[0], [1000, 1600], 'held Start: the word ends on release');
    s.press('F', 2000, HOLD_END_MS - 100);
    assert.deepEqual(timings(s.project(), 0)[1], [2000, null], 'a quick tap leaves the word going');
  }
  {
    // Holding Commit to start the last word ends it on release, and that finishes the line.
    const s = studio('one two\nthree four', { holdEnds: true, autoRewind: false });
    s.press('F', 1000); s.press('G', 1500, 800);
    assert.deepEqual(timings(s.project(), 0), [[1000, 1500], [1500, 2300]]);
    assert.equal(s.controller.getState().cursor, 1, 'the line is finished and the next one comes up');
    assert.deepEqual(timings(s.project(), 1), [[null, null], [null, null]]);
  }
  {
    // Carry plus hold: Commit on the last word starts the next line's first word; holding it ends that word.
    const s = studio('one two\nthree four', { holdEnds: true });
    s.press('F', 1000); s.press('G', 1500); s.press('G', 2000, 500);
    assert.deepEqual(timings(s.project(), 1), [[2000, 2500], [null, null]]);
  }
  {
    // Off: holding changes nothing.
    const s = studio('hold this');
    s.press('F', 1000, 900);
    assert.deepEqual(timings(s.project(), 0)[0], [1000, null]);
  }
  {
    // A picked unit: Commit ends it and carries the fix on along the line, as
    // tapping does: the next word starts there and is being sung, picked, for
    // the next Commit. After the line's last word the fix is done.
    const s = studio('a b c');
    s.press('F', 1000); s.press('F', 1500); s.press('F', 2000); s.press('H', 2500);
    s.controller.pickUnit(0);
    s.press('F', 3000);              // restart the picked unit
    s.press('G', 3400);
    assert.deepEqual(timings(s.project(), 0).slice(0, 2), [[3000, 3400], [3400, null]], 'the next word starts and is being sung');
    assert.equal(s.controller.getState().focus, 1, 'the fix moves on to it');
    s.press('G', 3900);
    assert.deepEqual(timings(s.project(), 0).slice(1), [[3400, 3900], [3900, null]]);
    assert.equal(s.controller.getState().focus, 2);
    s.press('G', 4300);
    assert.deepEqual(timings(s.project(), 0)[2], [3900, 4300], 'the last word ends the line');
    assert.equal(s.controller.getState().focus, null, 'and the fix is done');
  }
  {
    // With "Hold: End", holding Commit on a picked unit ends the word it carried on into when let go.
    const s = studio('a b c', { holdEnds: true });
    s.press('F', 1000); s.press('F', 1500); s.press('F', 2000);
    s.controller.pickUnit(0);
    s.press('F', 3000);
    s.press('G', 3400, 800);
    assert.deepEqual(timings(s.project(), 0)[0], [3000, 3400]);
    assert.deepEqual(timings(s.project(), 0)[1], [3400, 4200], 'the hold ends the word Commit started');
    assert.deepEqual(timings(s.project(), 0)[2], [2000, null], 'the word being sung is left alone');
  }

  // End: a gap; the last word finishes the line; with nothing started, it re-ends the line just finished.
  {
    const s = studio('one two\nthree four', { autoRewind: false });
    s.press('F', 1000); s.press('H', 1300); s.press('F', 1500); s.press('H', 2000);
    assert.deepEqual(timings(s.project(), 0), [[1000, 1300], [1500, 2000]]);
    assert.equal(s.controller.getState().cursor, 1);
    s.press('H', 2200);
    assert.deepEqual(timings(s.project(), 0)[1], [1500, 2200], 'End again moves the finished line\'s last word end');
  }

  // Tapping a line that already has timing starts it over (one Undo brings the old timing back).
  {
    const s = studio('one two\nthree four', { autoRewind: false });
    s.press('F', 1000); s.press('G', 1500); s.press('H', 2000);
    s.controller.moveCursor(0);
    s.press('F', 5000);
    assert.deepEqual(timings(s.project(), 0), [[5000, null], [null, null]]);
    assert.match(s.controller.getState().notice, /Syncing this line again/);
    s.history.undo();
    assert.deepEqual(timings(s.project(), 0), [[1000, 1500], [1500, 2000]]);
  }

  // Rewind: finishing a line with a timed next line jumps to just before it.
  {
    const s = studio('one\ntwo');
    s.press('F', 1000); s.press('H', 1500);
    assert.deepEqual(s.song.seeks, [4000 - 500], 'the next line plays from 0.5 s before it');
    s.controller.restartTapLine();
    assert.equal(s.song.seeks.at(-1), 4000 - 1000, 'Restart line plays from the Lead-in (1 s by default) before the line');
    s.settings.leadInMs = 2000;
    s.controller.restartTapLine();
    assert.equal(s.song.seeks.at(-1), 4000 - 2000, 'and follows the Lead-in setting');
    s.settings.leadInMs = 0;
    s.controller.restartTapLine();
    assert.equal(s.song.seeks.at(-1), 4000);
  }

  // Tap offset: every tap lands earlier by it.
  {
    const s = studio('one', { tapOffsetMs: 120 });
    s.press('F', 1000);
    assert.deepEqual(timings(s.project(), 0)[0], [880, null]);
  }

  // Lines stage: line starts and pauses, copy, cut and paste.
  {
    const s = studio('first\nsecond');
    s.controller.setStage('lines');
    s.controller.moveCursor(0);
    s.song.position = 900; s.controller.tapLineStart();
    assert.equal(s.project().lines[0].start, 900);
    assert.equal(s.controller.getState().cursor, 1, 'the next line comes up');
    s.controller.moveCursor(0);
    s.song.position = 1800; s.controller.tapPause();
    assert.equal(s.project().lines[0].end, 1800, 'a pause ends the line being sung');
    s.controller.copyLine();
    s.controller.pasteLine();
    assert.equal(s.project().lines.length, 3);
    s.controller.cutLine();
    assert.equal(s.project().lines.length, 2);
    assert.ok(s.controller.getState().clip);
  }

  // Slide passes (like Musixmatch): first letter lit starts a unit, last letter lit ends it.
  // "a " and "b" are one letter each, with half a letter of room between them: "b" from 1.5, 2.5 in all.
  {
    const s = studio('a b\nnext line', { autoRewind: false });
    const slide = (lit, at) => { s.song.position = at; s.controller.swipeTo(lit); };
    const before = s.saved.length;
    // Letting go early keeps what was synced and plays the line again from its lead-in.
    s.song.position = 1000; s.controller.swipeBegin();
    slide(0.5, 1000);
    slide(1, 1300);
    assert.equal(s.saved.length, before, 'sliding never writes a draft');
    s.song.seeks.length = 0;
    s.controller.swipeEnd();
    assert.deepEqual(timings(s.project(), 0), [[1000, 1300], [null, null]], 'letting go early keeps what was synced');
    assert.ok(s.saved.length > before, 'and saves it');
    assert.equal(s.controller.getState().cursor, 0, 'the line stays, ready for another pass');
    assert.deepEqual(s.song.seeks, [0], 'played again from the lead-in before the line (1 s before 1000)');
    // Tap mode carries on from there: both modes keep the same timing.
    s.press('F', 1500);
    s.press('H', 1800);
    assert.deepEqual(timings(s.project(), 0), [[1000, 1300], [1500, 1800]], 'Start and End finish what the slide began');
    assert.equal(s.controller.getState().cursor, 1, 'and the line is done');
    s.history.undo(); s.history.undo();
    assert.deepEqual(timings(s.project(), 0), [[1000, 1300], [null, null]]);
    s.controller.moveCursor(0);
    // A new pass starts the line over once it lights its first letter; a full pass moves on.
    s.song.position = 2000; s.controller.swipeBegin();
    slide(0.5, 2000);
    assert.deepEqual(timings(s.project(), 0), [[2000, null], [null, null]], 'the earlier pass is replaced');
    slide(1, 2400);
    slide(1.3, 2500);
    slide(1.7, 2650);
    slide(2.5, 2900);
    assert.deepEqual(timings(s.project(), 0), [[2000, 2400], [2625, 2900]], 'resting between "a" and "b" for 150 ms or more is a gap');
    s.controller.swipeEnd();
    assert.equal(s.controller.getState().cursor, 1, 'a finished line moves on');
    s.history.undo();
    assert.deepEqual(timings(s.project(), 0), [[1000, 1300], [null, null]], 'the whole pass undoes in one step');
    // Sliding back undoes, forward again redoes.
    s.controller.moveCursor(0);
    s.song.position = 3000; s.controller.swipeBegin();
    slide(2.5, 3200);
    assert.deepEqual(timings(s.project(), 0), [[3150, 3210], [3210, 3270]], 'sliding straight through joins them (as Commit; a unit lasts at least 60 ms)');
    slide(0.5, 3300);
    assert.deepEqual(timings(s.project(), 0), [[3150, null], [null, null]], 'back to the first letter: only "a" is started');
    slide(2.5, 3600);
    assert.deepEqual(timings(s.project(), 0), [[3150, 3563], [3563, 3623]], 'forward again: synced again');
    s.controller.swipeEnd();
    // Touching the bar without sliding changes nothing, not even the undo history.
    s.controller.moveCursor(0);
    const project = s.project();
    const undoable = s.history.canUndo();
    s.controller.swipeBegin();
    s.controller.swipeEnd();
    assert.equal(s.project(), project);
    assert.equal(s.history.canUndo(), undoable);
  }

  // Leaving: keep it, or put back the version it was opened with.
  {
    const s = studio('a b');
    s.press('F', 1000);
    assert.ok(s.history.isDirty());
    const kept = s.history.close();
    assert.equal(kept.remember.lines[0].words[0].start, 1000);
    const t = studio('a b');
    t.press('F', 1000);
    assert.deepEqual(t.history.close({ keep: false }), { discard: 'draft' }, 'a new project leaves "Continue" again');
    const u = createStudioHistory();
    const opened = projectFromPlainText('x', { title: 'T', artist: 'A' });
    u.open({ ...opened, id: 'old' }, { wasDraft: true });
    u.apply((p) => ({ ...p, title: 'Changed' }));
    assert.equal(u.close({ keep: false }).remember.title, 'T', 'a draft goes back to how it was opened');
  }

  // Settings read back safely.
  {
    const settings = normalizeSyncStudioSettings({ leadInMs: 1130, holdEnds: 'yes', lastCommitEnds: true, wordMethod: 'other', syllableLanguage: 'xx' });
    assert.deepEqual([settings.leadInMs, settings.holdEnds, settings.lastCommitEnds, settings.wordMethod, settings.syllableLanguage],
      [1250, false, true, 'tap', 'en']);
    assert.equal(normalizeSyncStudioSettings(null).holdEnds, false);
  }
}
