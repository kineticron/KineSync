const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { createSyncStudioWindow, studioBounds, studioFileName, studioTrack, STUDIO_MIN_WIDTH, STUDIO_MIN_HEIGHT } = require('../src/syncStudioWindow');

const src = (file) => fs.readFileSync(path.join(__dirname, '..', 'src', file), 'utf8');
const expo = (file) => pathToFileURL(path.join(__dirname, '..', '..', 'ExpoLyrics', file)).href;
const SHARED = path.join(__dirname, '..', 'src', 'sync-studio', 'sync-studio-shared.js');

/** The bundled app code, as the window's page gets it. */
function loadShared() {
  new Function(fs.readFileSync(SHARED, 'utf8'))();
  return globalThis.KineSyncStudio;
}

test('the desktop Sync Studio is the app\'s own code, up to date with it', async () => {
  const { buildDesktopSyncStudio } = await import(expo('scripts/build-desktop-sync-studio.mjs'));
  assert.equal(fs.readFileSync(SHARED, 'utf8'), await buildDesktopSyncStudio(),
    'sync-studio-shared.js is out of date: run node ExpoLyrics/scripts/build-desktop-sync-studio.mjs');
});

test('the desktop taps exactly as the phone: the same session scenarios pass on its bundle', async () => {
  const { runSessionScenarios } = await import(expo('scripts/sync-studio-session-scenarios.mjs'));
  runSessionScenarios(loadShared(), assert);
});

test('the bundle has what the window uses: syllables, LRC, settings', () => {
  const K = loadShared();
  const song = K.projectFromPlainText('beautiful b-b-beg', { title: 'T', artist: 'A' });
  const guessed = K.guessSongSyllables(song, 'en');
  assert.deepEqual(guessed.project.lines[0].words.map((word) => word.text.trim()), ['beau', 'ti', 'ful', 'b-', 'b-', 'beg']);
  const lrc = K.lyricsToLrc([{ lineStartTime: 1000, lineEndTime: 2000, syllables: [{ text: 'hi', startTime: 1000, endTime: 2000 }] }], { timing: 'line', adLibs: 'lines' });
  assert.match(lrc, /\[00:01\.00\]hi/);
  assert.equal(K.normalizeSyncStudioSettings(null).holdEnds, false);
  assert.ok(K.SYLLABLE_LANGUAGES.length > 3);
  assert.deepEqual(K.characters('क्षमा'), ['क्ष', 'मा'], 'the syllable editor splits between the same letters as the phone');
  let split = K.projectFromPlainText('dancing', { title: 'T', artist: 'A' });
  split = K.toggleSplit(split, 0, { from: 0, to: 0 }, 3);
  assert.deepEqual(split.lines[0].words.map((word) => word.text), ['dan', 'cing']);
});

class FakeWindow extends EventEmitter {
  static created = [];
  constructor(options) {
    super();
    this.options = options;
    this.bounds = { x: options.x ?? 50, y: options.y ?? 50, width: options.width, height: options.height };
    this.destroyed = false;
    this.webContents = Object.assign(new EventEmitter(), { setWindowOpenHandler() {}, send() {} });
    FakeWindow.created.push(this);
  }
  loadFile(file) { this.loaded = file; }
  isDestroyed() { return this.destroyed; }
  isMinimized() { return false; }
  getBounds() { return this.bounds; }
  show() {} focus() { this.focused = true; } restore() {}
  close() { this.emit('close'); this.destroyed = true; this.emit('closed'); }
}

test('the Sync Studio window: one at a time, sandboxed, remembers where it was, and exports only what it may', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kinesync-studio-'));
  try {
    const saved = path.join(root, 'out.lrc');
    let asked = null;
    const dialog = { showSaveDialog: async (_window, options) => { asked = options; return { canceled: false, filePath: saved }; } };
    const display = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
    const make = () => createSyncStudioWindow({ BrowserWindow: FakeWindow, screen: { getAllDisplays: () => [display] }, dialog, userDataPath: root,
      preloadPath: 'preload.js', htmlPath: 'sync-studio.html', iconPath: 'icon.png' });
    const studio = make();
    const window = studio.open();
    assert.equal(studio.open(), window, 'opening again brings the same window forward');
    assert.deepEqual([window.options.webPreferences.contextIsolation, window.options.webPreferences.sandbox, window.options.webPreferences.nodeIntegration], [true, true, false]);
    assert.equal(window.loaded, 'sync-studio.html');
    assert.ok(studio.isStudio(window.webContents));
    assert.ok(!studio.isStudio({}), 'another page is not Sync Studio');

    assert.deepEqual(await studio.exportFile({ format: 'exe', body: 'x' }), { ok: false, error: 'Unknown export format.' });
    assert.equal((await studio.exportFile({ format: 'lrc', body: '  ' })).ok, false, 'nothing to export');
    const result = await studio.exportFile({ format: 'lrc', body: '[00:01.00]hi', track: { title: 'Song/Name', artist: 'Art:ist' } });
    assert.deepEqual(result, { ok: true, filePath: saved });
    assert.equal(fs.readFileSync(saved, 'utf8'), '[00:01.00]hi');
    assert.equal(asked.defaultPath, 'Art ist - Song Name.lrc');

    window.bounds = { x: 200, y: 100, width: 900, height: 700 };
    window.emit('resized');
    window.close();
    assert.equal(studio.isOpen(), false);
    const again = make().open();
    assert.deepEqual([again.options.x, again.options.y, again.options.width, again.options.height], [200, 100, 900, 700]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('saved window places and tracks are made safe', () => {
  const display = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } };
  assert.deepEqual(studioBounds({ x: 10, y: 10, width: 100, height: 100 }, [display]), { x: 10, y: 10, width: STUDIO_MIN_WIDTH, height: STUDIO_MIN_HEIGHT });
  assert.equal(studioBounds({ x: 9000, y: 0, width: 800, height: 600 }, [display]), null);
  assert.equal(studioFileName({}, 'ttml'), 'Sync Studio.ttml');
  const track = studioTrack({ title: ' Song ', artist: 'Artist', spotifyTrackId: 'not-an-id', durationMs: 'x' });
  assert.deepEqual([track.title, track.spotifyTrackId, track.durationMs, track.id], ['Song', '', 0, 'sync-studio:song:artist']);
  assert.equal(studioTrack({ spotifyTrackId: '4uLU6hMCjMI75M1A2tKUQC' }).spotifyTrackId, '4uLU6hMCjMI75M1A2tKUQC');
  assert.equal(studioTrack({}).title, 'Untitled');
});

test('the page runs the bundled app code and only its own scripts', () => {
  const page = src('sync-studio.html');
  assert.match(page, /script-src 'self';/, 'no inline scripts in Sync Studio');
  assert.match(page, /media-src 'self' blob:/, 'an audio file opened from disk can play');
  const shared = page.indexOf('src="sync-studio/sync-studio-shared.js"');
  assert.ok(shared > 0 && shared < page.indexOf('src="sync-studio/sync-studio.js"'), 'the app code loads first');
  for (const id of ['start-current', 'start-paste', 'drafts', 'lines', 'pad-line', 'word-keys', 'set-hold', 'set-last-commit', 'save', 'export', 'open-audio', 'leave-dialog']) {
    assert.ok(page.includes(`id="${id}"`), id);
  }
  const view = src('sync-studio/sync-studio.js');
  assert.match(view, /K\.createStudioController\(\{/, 'the app\'s controller decides every tap');
  assert.match(view, /K\.createStudioHistory\(\{ save: rememberDraft \}\)/);
  assert.match(view, /else if \(event\.repeat && \["f", "g", "h", " "\]\.includes\(key\)\) handled = true;/, 'a key held down is one tap, not many');
  assert.match(view, /if \(key !== heldKey\) return;\s+heldKey = null;\s+controller\.releaseKey\(\);/, 'only the held key\'s own release can end a word');
  assert.match(view, /wordMethod: "tap"/, 'slide mode is touch only: the desktop taps');
  // As on the phone: clicking a line plays from its lead-in, the lines being sung light their words up,
  // and the preview is the lyrics view's own player playing the sync.
  assert.match(view, /controller\.goTo\(Number\(row\.dataset\.index\), true\);/, 'a clicked line always jumps there, played or not');
  assert.match(view, /else paintLive\(current, position\);/);
  assert.match(view, /const PREVIEW_FRAMES = \{ spicy: "lyrics-view\/spicy-frame\.html", amll: "lyrics-view\/amll-frame\.html" \};/);
  assert.match(view, /timingMode: shared\.detectLyricsTimingMode\(lyrics, "sync-studio"\)/, 'timed as the phone times its preview');
  assert.match(view, /if \(event\.source !== previewFrame\.contentWindow \|\| typeof event\.data\?\.kinesyncLyricsFrame !== "string"\) return;/, 'only the preview frame is listened to');
  assert.ok(page.indexOf('src="lyrics-view/lyrics-shared.js"') > 0 && page.indexOf('src="lyrics-view/lyrics-shared.js"') < page.indexOf('src="sync-studio/sync-studio.js"'));
  for (const id of ['preview-stage', 'preview-frame', 'preview-now', 'preview-flag', 'preview-style']) assert.ok(page.includes(`id="${id}"`), id);
  assert.match(src('sync-studio/sync-studio.css'), /\.preview-stage iframe \{[^}]*color-scheme: normal;/, 'the player frame is not painted white behind its lyrics');
  // The line editor, as on the phone: the line menu, text, timing, words and syllables, all through the app's engine.
  assert.ok(page.indexOf('src="sync-studio/line-editor.js"') > 0 && page.indexOf('src="sync-studio/line-editor.js"') < page.indexOf('src="sync-studio/sync-studio.js"'));
  for (const id of ['line-dialog', 'line-dialog-body', 'edit-line', 'split-syllables']) assert.ok(page.includes(`id="${id}"`), id);
  const editor = src('sync-studio/line-editor.js');
  for (const call of ['K.setLineText', 'K.setWordTextEverywhere', 'K.setWordTiming', 'K.setLineTiming', 'K.toggleSplit', 'K.joinWordGroup',
    'K.guessLineSyllables', 'K.insertLineAfter', 'K.insertInstrumentalAfter', 'K.setBackground', 'K.setDuet', 'K.deleteLine',
    'K.extractAdLib', 'K.extractAllBracketed', 'K.applyTimingToMatchingLines', 'K.copySplitsToMatchingLines']) {
    assert.ok(editor.includes(call), call);
  }
  assert.match(editor, /const apply = \(edit\) => history\.apply\(edit\);/, 'each edit is one undo step');
  assert.match(view, /if \(!project\(\) \|\| leaveDialog\.open \|\| lineEditor\.isOpen\(\) \|\| advancedPanel\.isOpen\(\) \|\| shortcutsDialog\.open \|\| typing\(event\.target\)\) return;/, 'typing in the editor never taps');
  assert.match(view, /\$\("lines"\)\.addEventListener\("contextmenu"/, 'right-click a line to edit it');
  // Picking several lines, as on the phone: selecting them for Advanced, or copying timing from them.
  assert.match(view, /else if \(action === "done-select"\) \{ selection = picked; stopPicking\(\); advancedPanel\.open\(\); \}/);
  assert.match(view, /K\.applyTimingFromLines\(p, picked, \{ includeSynced: include \}\)/);
  assert.match(view, /if \(picked\) pickLine\(Number\(picked\.dataset\.index\), event\.shiftKey\);/, 'Shift+click picks a run');
  assert.match(view, /if \(batch && !event\.ctrlKey && !event\.metaKey\) \{\s+if \(event\.key === "Escape"\)/, 'the tap keys wait while picking');
  assert.ok(page.includes('id="batch-pad"'));
  // Everything from the phone's Sync Studio: Advanced (the app's own tools), commit nudges (main line or ad-libs),
  // the Hear it offset with a timed stop that learns the player's delay, per-stage line menus, and the keys.
  assert.ok(page.indexOf('src="sync-studio/advanced-panel.js"') > 0 && page.indexOf('src="sync-studio/advanced-panel.js"') < page.indexOf('src="sync-studio/sync-studio.js"'));
  for (const id of ['advanced', 'advanced-dialog', 'advanced-dialog-body', 'shortcuts', 'shortcuts-dialog']) assert.ok(page.includes(`id="${id}"`), id);
  const advanced = src('sync-studio/advanced-panel.js');
  for (const call of ['A.editLyricsText', 'A.shiftLines', 'A.stretchTiming', 'A.findReplace', 'A.addBreaks', 'A.fixLastWords', 'A.checkSong',
    'A.capitalizeLineStarts', 'A.removeTrailingPunctuation', 'A.joinSplitWords', 'A.splitSyllablesIn', 'A.combineLines', 'A.splitLineAt',
    'A.spreadWordsEvenly', 'A.closeGaps', 'A.clearWordTiming', 'A.setAdLibs', 'A.deleteLines']) assert.ok(advanced.includes(call), call);
  for (const call of ['K.snapWordEdge', 'K.hasAdLibsAround', 'K.shiftWordEdges', 'Word by word settings…', 'Remove splits in line', 'Remove splits in word']) assert.ok(editor.includes(call), call);
  assert.doesNotMatch(editor, /Mark several lines as duet/, 'several lines at once are in Advanced');
  assert.match(view, /const range = K\.hearRange\(settings, start, end\);/);
  assert.match(view, /const learned = K\.learnHearEnd\(settings, player\.position\(\) - sentAt\);/);
  for (const key of ['"a"', '"w"', '"l"', '"o"', '"b"', '"m"', '"n"', '"home"', '"end"']) assert.ok(view.includes(`key === ${key}`), key);
  assert.match(view, /else if \(command && key === "s"\) saveToVault\(\);/);
  // Ask Gemini: the request is built in the window, the call goes out from the main process with the bridge's key.
  const indexSource = src('index.js');
  assert.match(indexSource, /ipcMain\.handle\("sync-studio:gemini", async \(event, \{ model, body \} = \{\}\) => \{\s+if \(!syncStudio\.isStudio\(event\.sender\)\) return/);
  assert.match(indexSource, /if \(!SYNC_STUDIO_GEMINI_MODELS\.has\(String\(model\)\)\) return/);
  assert.match(src('preload.js'), /gemini\(model, body\) \{\s+return ipcRenderer\.invoke\('sync-studio:gemini', \{ model, body \}\);/);
  assert.match(advanced, /answer = await G\.askForCommands\(project\(\), request, send, commandContext\(\)\);/);
});

test('the bridge opens Sync Studio, sends it playback, and takes only its own saves and exports', () => {
  const index = src('index.js');
  assert.match(index, /syncStudio\.webContents\(\)\?\.send\(channel, packet\)/);
  assert.match(index, /!syncStudio\.isStudio\(event\.sender\)\) return;\s+lyricsViewTransport\.receive\(packet\);/, 'its playback commands go through the lyrics view\'s');
  assert.match(index, /"sync-studio:vault:save", async \(event, \{ track, lyrics \} = \{\}\) => \{\s+if \(!syncStudio\.isStudio\(event\.sender\)\) return/);
  assert.match(index, /"sync-studio:export", async \(event, \{ format, lyrics, track, body \} = \{\}\) => \{\s+if \(!syncStudio\.isStudio\(event\.sender\)\) return/);
  assert.match(index, /store\.save\(\{ track: safeTrack, lyrics, originalSource: "sync-studio" \}\)/);
  assert.match(index, /preserveOriginal: false/);
  const preload = src('preload.js');
  assert.match(preload, /exposeInMainWorld\('bridgeSyncStudio'/);
  const html = src('index.html');
  const nav = html.indexOf('id="nav-sync-studio"');
  assert.ok(nav > html.indexOf('</ul>', html.indexOf('class="nav-list"')), 'outside the section list, so the Lyrics page stays open');
  assert.match(html, /window\.bridgeSyncStudio\?\.open\(\)/);
});
