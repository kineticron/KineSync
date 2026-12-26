// Lyric sharing: line text with syllable ranges, picked lines, and the video's time-driven motion.
import assert from 'node:assert/strict';
import { Buffer } from 'node:buffer';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const load = async (file) => {
  const out = await build({ entryPoints: [path.join(root, file)], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent' });
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
};
const T = await load('lib/share/share-timeline.ts');
const A = await load('lib/active-lyric-line.ts');

// Text and ranges: spaces from the syllables, Spicy's isPartOfWord, or between letters.
const spicy = A.lyricTextWithRanges([
  { text: 'some', startTime: 0, endTime: 1, isPartOfWord: true }, { text: 'thing', startTime: 1, endTime: 2, isPartOfWord: false },
  { text: 'good', startTime: 2, endTime: 3 },
]);
assert.equal(spicy.text, 'something good');
assert.deepEqual(spicy.ranges, [[0, 4], [4, 9], [10, 14]]);
const spaced = A.lyricTextWithRanges([{ text: ' Hold ' }, { text: 'on' }]);
assert.deepEqual([spaced.text, spaced.ranges], ['Hold on', [[0, 4], [5, 7]]], 'ranges follow the trimmed text');
assert.equal(A.getPrimaryLineText({ syllables: [{ text: 'a' }, { text: 'b' }] }), 'a b');

const word = (text, startTime, endTime) => ({ text, startTime, endTime });
const lyrics = [
  { lineStartTime: 1000, lineEndTime: 2000, syllables: [word('Hello ', 1000, 1500), word('there', 1500, 2000)], backgroundSyllables: [word('(hey)', 1600, 1900)], translatedText: 'Hola' },
  { lineStartTime: 2500, lineEndTime: 3000, syllables: [word('♪', 2500, 3000)] },
  { lineStartTime: 3000, lineEndTime: 5000, syllables: [word('Whole line', 3000, 5000)] },
];
const picked = T.shareLines(lyrics, 0, 2, { translation: true });
assert.equal(picked.length, 2, 'instrumental marks are left off the card');
assert.deepEqual(picked[0].words.map((w) => [w.from, w.to]), [[0, 5], [6, 11]]);
assert.equal(picked[0].adLib, '(hey)');
assert.equal(picked[0].translation, 'Hola');
assert.equal(T.shareLines(lyrics, 0, 0)[0].translation, undefined, 'translations only when shown');
assert.equal(picked[1].wordSynced, false, 'a line-synced line lights at once');
assert.equal(T.shareLines(lyrics, 2, 0).length, 2, 'the range can be picked either way round');
// A background-only row (as the lrc.red import makes it) shares its background
// text, translation and timing (DesktopBridge/test/lrc-red-background.test.js had this for the GIF export).
const backing = { lineStartTime: 1000, lineEndTime: 6000, syllables: [],
  backgroundSyllables: [{ ...word('A', 2000, 3000), isPartOfWord: true }, word('side', 3000, 4000)], backgroundTranslatedText: 'Backing translation' };
const [aside] = T.shareLines([backing], 0, 0, { translation: true });
assert.equal(aside.text, 'Aside');
assert.equal(aside.translation, 'Backing translation');
assert.deepEqual([aside.start, aside.end], [2000, 4000]);
assert.deepEqual(aside.syllables.map((atom) => [atom.text, atom.startTime, atom.endTime]), [['A', 2000, 3000], ['side', 3000, 4000]]);
assert.equal(aside.adLib, undefined, 'the background is the line, not an ad-lib under it');
assert.equal(T.shareLines([backing], 0, 0)[0].translation, undefined);
assert.equal(T.shareLines([{ ...backing, backgroundSyllables: [] }], 0, 0).length, 0);

// Video timing: a lead-in, a tail, frames, and motion as a pure function of time.
const win = T.videoWindow(picked);
assert.deepEqual([win.start, win.end], [1000 - T.VIDEO_LEAD_IN_MS, 5000 + T.VIDEO_TAIL_MS]);
assert.equal(T.frameCount(1000), T.VIDEO_FPS);
assert.equal(T.activeLineAt(picked, 500), 0);
assert.equal(T.activeLineAt(picked, 3200), 1);
assert.equal(T.wordProgress(picked[0].words[0], 1250), 0.5);
assert.equal(T.lineGlow(picked[0], 1500), 1);
assert.equal(T.lineGlow(picked[0], 2000 + 250), 1, 'a line stays lit for a moment after it ends');
assert.ok(T.lineGlow(picked[0], 2000 + 300 + 450) > 0.4 && T.lineGlow(picked[0], 2000 + 300 + 450) < 0.6, 'then lets go gently');
assert.ok(T.lineGlow(picked[0], 2000 + 300 + 100) > 0.95, 'easing in, with no sudden drop');
assert.equal(T.lineGlow(picked[0], 2000 + 300 + 900), 0, 'and has let go fully');

// The share button sits with the bottom player buttons, in both layouts and the full-screen album view.
const controls = readFileSync(path.join(root, 'components/lyrics/playback-controls.tsx'), 'utf8');
assert.equal((controls.match(/accessibilityLabel="Share lyrics"/g) || []).length, 2);
const player = readFileSync(path.join(root, 'app/(tabs)/index.tsx'), 'utf8');
assert.match(player, /accessibilityLabel="Share lyrics"[^\n]*onPress=\{openShareLyrics\}/);
assert.equal((player.match(/onOpenShareMenu=\{openShareLyrics\}/g) || []).length, 1);

// The encoder module's native code must be committed (android/ folders are ignored by default).
const { execFileSync } = await import('node:child_process');
for (const file of ['modules/kinesync-video-encoder/android/build.gradle',
  'modules/kinesync-video-encoder/android/src/main/java/dev/kineticron/kinesync/videoencoder/KineSyncVideoEncoderModule.kt']) {
  let ignored = true;
  try { execFileSync('git', ['check-ignore', '-q', file], { cwd: root }); } catch { ignored = false; }
  assert.equal(ignored, false, `${file} must not be git-ignored`);
}

// Lyrics over a photo: placement as fractions of the picture, kept inside it.
const P = await load('lib/share/sticker-placement.ts');
assert.deepEqual(P.sceneSize({ width: 3000, height: 4000 }, { width: 1080, height: 1920 }), { width: 1072, height: 1440 },
  'a portrait photo keeps its shape inside the box, sides in steps of 16');
assert.deepEqual(P.sceneSize({ width: 4000, height: 3000 }, { width: 720, height: 1280 }), { width: 960, height: 720 },
  'a landscape photo turns the box on its side');
assert.deepEqual(P.sceneSize({ width: 400, height: 300 }, { width: 1080, height: 1920 }), { width: 400, height: 288 }, 'a small photo is not enlarged');
const scene = { width: 1000, height: 1000 };
const tall = { width: 1080, height: 1920 };
const fitted = P.clampPlacement({ x: 0.5, y: 0.5, scale: 1 }, scene, tall);
assert.ok(fitted.scale * scene.width * tall.height / tall.width <= scene.height * 0.96 + 1e-9, 'a tall card shrinks to fit the picture');
const corner = P.stickerRect({ x: 1, y: 1, scale: 0.5 }, scene, { width: 1000, height: 500 });
assert.deepEqual(corner, { x: 500, y: 750, width: 500, height: 250 }, 'dragged past the corner, the lyrics stop at the edge');
assert.equal(P.resizeSticker({ x: 0.5, y: 0.5, scale: 0.5 }, 0.1, scene, { width: 1000, height: 500 }).scale, P.MIN_STICKER_SCALE);
const moved = P.moveSticker({ x: 0.5, y: 0.5, scale: 0.5 }, 100, -50, scene, { width: 1000, height: 500 });
assert.deepEqual([moved.x, moved.y], [0.6, 0.45], 'a drag in picture pixels moves the lyrics by the same share');

// Placing on a photo: each drag or pinch event changes the current placement, so the two never undo each other.
const gesture = readFileSync(new URL('../components/share/use-sticker-gesture.ts', import.meta.url), 'utf8');
assert.match(gesture, /moveSticker\(current, event\.changeX \* toScene, event\.changeY \* toScene, s, c\)/);
assert.match(gesture, /resizeSticker\(current, event\.scaleChange, s, c\)/);
assert.match(gesture, /\}, \[enabled\]\);/, 'the gesture is not rebuilt while the fingers move');

// The share has its own Translation switch, starting as the player shows them, offered when the picked lines have one.
{
  const screen = readFileSync(new URL('../components/share/share-lyrics-screen.tsx', import.meta.url), 'utf8');
  assert.match(screen, /const \[withTranslation, setWithTranslation\] = useState\(translated\);/);
  assert.match(screen, /shareLines\(lyrics, range\.from, range\.to, \{ translation: withTranslation \}\)/);
  assert.match(screen, /\{hasTranslation \? <View style=\{styles\.option\}>/);
}

// Android keeps saving to a folder apart from sharing to an app: both are offered there.
const saving = readFileSync(new URL('../lib/save-to-device.ts', import.meta.url), 'utf8');
assert.match(saving, /export const CAN_SAVE_TO_DEVICE = Platform\.OS === 'android';/);
assert.match(saving, /if \(!CAN_SAVE_TO_DEVICE\) return shareFile\(file, delivery\);/, 'iOS keeps its share sheet, which can save to Files');
assert.match(saving, /\{ text: 'Save to files', onPress: settle\(\(\) => saveFile\(file, delivery\)\) \}/);
assert.match(saving, /Directory\.pickDirectoryAsync\(lastFolder \?\? undefined\)/, 'the folder picker opens where the last file went');
const shareScreen = readFileSync(new URL('../components/share/share-lyrics-screen.tsx', import.meta.url), 'utf8');
assert.match(shareScreen, /\{CAN_SAVE_TO_DEVICE \? <Button[^>]*\n?[^>]*onPress=\{\(\) => void deliver\('save'\)\}/, 'the share screen has a Save button on Android');

// A video is made in the background: one at a time, with progress, cancel, ready and failure.
// The native side (the Android foreground service) is stubbed: it records what the job asks of it.
const background = [];
let notificationCancel = null;
const J = await (async () => {
  const out = await build({ entryPoints: [path.join(root, 'lib/share/share-job.ts')], bundle: true, format: 'esm', platform: 'node', write: false, logLevel: 'silent',
    plugins: [{ name: 'stub-encoder', setup(b) {
      b.onResolve({ filter: /video-encoder$/ }, () => ({ path: 'video-encoder', namespace: 'stub' }));
      b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ loader: 'js', contents: `
        export const startBackgroundWork = (title) => globalThis.__background.push(['start', title]);
        export const updateBackgroundWork = (fraction) => globalThis.__background.push(['progress', fraction]);
        export const finishBackgroundWork = (title, message) => globalThis.__background.push(['finish', title, message]);
        export const onBackgroundCancel = (listener) => { globalThis.__cancel(listener); return () => globalThis.__cancel(null); };` }));
    } }] });
  globalThis.__background = background;
  globalThis.__cancel = (listener) => { notificationCancel = listener; };
  return import(`data:text/javascript;base64,${Buffer.from(out.outputFiles[0].text).toString('base64')}`);
})();
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
let finish;
assert.equal(J.startShareJob('video', 'share', (onProgress) => { onProgress(0.5); return new Promise((resolve) => { finish = resolve; }); }), true);
assert.equal(J.getShareJob().status, 'working');
assert.equal(J.getShareJob().progress, 0.5);
assert.equal(J.startShareJob('video', 'save', async () => 'x'), false, 'one video at a time');
finish('file:///made.mp4');
await tick();
assert.deepEqual([J.getShareJob().status, J.getShareJob().uri, J.getShareJob().action], ['ready', 'file:///made.mp4', 'share']);
assert.deepEqual(background, [['start', 'Making the lyrics video'], ['progress', 0.5], ['finish', 'Lyrics video ready', 'Open KineSync to share it.']],
  'the notification follows the video and says when it is ready');
assert.equal(notificationCancel, null, 'the notification Cancel is let go once the video is done');
J.cancelShareJob();
assert.equal(J.getShareJob(), null, 'a ready video can be dismissed');
background.length = 0;
J.startShareJob('video', 'save', async (onProgress, cancelled) => { for (;;) { if (cancelled()) return null; await tick(); } });
notificationCancel();
await tick(); await tick();
assert.equal(J.getShareJob(), null, 'Cancel in the notification drops the video');
assert.deepEqual(background.at(-1), ['finish', '', ''], 'nothing is shown after a cancelled video');
J.startShareJob('video', 'share', async () => { throw new Error('encoder broke'); });
await tick();
assert.deepEqual([J.getShareJob().status, J.getShareJob().error], ['failed', 'encoder broke']);
J.clearShareJob();
const encoderDir = path.join(root, 'modules/kinesync-video-encoder/android/src/main');
const manifest = readFileSync(path.join(encoderDir, 'AndroidManifest.xml'), 'utf8');
assert.match(manifest, /android:name="dev\.kineticron\.kinesync\.videoencoder\.VideoJobService"[\s\S]*android:foregroundServiceType="dataSync\|mediaProcessing"/, 'the video service is declared');
for (const permission of ['FOREGROUND_SERVICE', 'FOREGROUND_SERVICE_DATA_SYNC', 'FOREGROUND_SERVICE_MEDIA_PROCESSING', 'POST_NOTIFICATIONS']) {
  assert.match(manifest, new RegExp(`android\\.permission\\.${permission}"`), permission);
}
const encoderModule = readFileSync(path.join(encoderDir, 'java/dev/kineticron/kinesync/videoencoder/KineSyncVideoEncoderModule.kt'), 'utf8');
for (const name of ['startBackground', 'updateBackground', 'finishBackground']) assert.match(encoderModule, new RegExp(`Function\\("${name}"\\)`), name);
assert.match(encoderModule, /AsyncFunction\("nextStep"\)/, 'a timer-free step for the background');
assert.match(readFileSync(path.join(root, 'components/share/share-export.ts'), 'utf8'), /await nextStep\(AppState\.currentState !== 'active'\)/,
  'in the background the drawing steps aside without timers');
const screen = readFileSync(path.join(root, 'components/share/share-lyrics-screen.tsx'), 'utf8');
assert.match(screen, /startShareJob\('video', action/, 'the share screen hands the video to the background job');
assert.match(readFileSync(path.join(root, 'app/_layout.tsx'), 'utf8'), /<ShareJobPill \/>/, 'the progress pill shows over every screen');

console.log('Share checks passed: line text and ranges, picked lines, video window, time-driven word fill, share buttons, save or share on Android, lyrics placed on a photo, videos made in the background.');
