# Sync Studio

Sync lyrics word by word on the phone by tapping or swiping along with the
song, then save them to the vault or export a TTML (for Spicy Lyrics) or an LRC
(for other players, see `docs/vault-files.md`).
Open it from the player menu (Lyrics → Sync Studio) or the Local vault screen.

## Flow

1. **Start**: the lyrics KineSync shows for the playing song (their line timing
   is kept), a vault entry, a TTML file, or pasted lyrics. In pasted lyrics a
   row written in brackets, `(yeah, yeah)`, is an ad-lib, and a row with
   `#INSTRUMENTAL` (or `[Instrumental]`, `♪`, `...`) is an instrumental break.
   Gaps of 3 s or more and empty/`♪` lines in existing lyrics show as
   instrumental rows too.
2. **Lines**: Copy, Cut and Paste under the tap box add lines quickly. Copy or
   Cut takes the highlighted row, and Paste puts an untimed copy of it (same
   words, syllable splits, ad-lib and duet) right below the highlighted row,
   ready to tap. Cut removes the row, and Undo brings it back. Then tap the pad as each line starts. "Singing stops" marks a pause.
   Ad-lib rows are skipped here. Hold a row and choose "Adjust timing" to
   type or nudge its start and end. "Hear it" plays exactly that span and
   pauses (no lead-in). A new start on a word-synced line moves the whole line.
3. **Words**: *Tap*, with three keys as in Spicy Lyrics' TTML tool:
   **Start** (F) starts the next word, **Commit** (G) ends the word being sung
   and starts the next one at once, **End** (H) ends the word being sung,
   leaving a gap before the next one. The line above the keys shows synced
   words green and the word being sung blue, and marks the next word (white
   on a faint highlight, underlined in blue),
   the one Start or Commit starts (it stays underlined while another word is
   blue). A line of text under it says what is happening ("Singing
   “night”: Commit when “falls” starts, End if there is a pause first"). Start and Commit are the same key except on a line's last word and
   on a word picked to fix. With no word blue, either one just starts the
   underlined word, so Commit on a new line's first word, after End on the
   line before, acts as Start. The last word stays blue until
   you end it: Commit (or Start) ends it and starts the next line's first word
   at the same moment, so one tap per word carries through a verse. If that
   next line was already synced, one Undo brings its old timing back and keeps
   the line you just finished. The "Last G" chip above the keys switches this:
on "End", Commit on the last word acts as End and the next line waits for
its own first tap (Start still carries on). The "Hold" chip next to it switches
on holding: hold Start or Commit for 0.3 s or more and letting go ends the
word that press started, as End would (a quick tap still only starts it). It
only ends that very word while it is still being sung, so a Commit that
ended the line ("Last G: End") leaves everything as it is when you let go. End ends
   it and moves on when there is a pause (with nothing started on the new
   line, End re-ends the line before). To fix one word, tap it in the line
   above the keys (it turns gold): Start re-times its start, then Commit or End
   sets its end. Commit carries the fix on along the line: the next word starts
   there and is being sung, picked, so each Commit fixes one more word until
   the line's last one. End stops the fix where it is. Tap the picked word
   again to let go. Hold the line above the keys to open "Adjust words" for it. Or *Slide* (like Musixmatch),
   where you hold the bar under the line and slide right. A highlighter
   lights the line letter by letter: a word (or syllable) starts when its
   first letter lights and ends when its last letter lights. Between words
   the bar has half a letter of room that lights nothing: rest there for
   150 ms or more and the words get a gap (as End then Start in tap mode),
   slide straight through and they join (as Commit). Syllables of one word
   always join. The whole bar always
   spans the whole line, measured from where your finger lands, so long
   lines and wrapped lines take one slide. The shaded first stretch of the
   bar syncs nothing, so you can get moving before a short first word ("I").
   Sliding back undoes words as their letters go dark, and sliding forward
   redoes them. A new slide starts the line over once it lights its first
   letter. Letting go early keeps what you synced and plays the line again
   from the Lead-in before it, with the bar back at the start: slide it
   again, or switch to Tap and carry on from where the slide stopped (both
   modes keep the same timing). Once the last letter is lit, letting go moves
   to the next line at
   once. The "Rewind 0.5 s / Keep playing" toggle chooses whether moving on
   jumps to 0.5 s before the next line or lets the song continue. Switching it,
   "Last G" or "Hold" shows a short message saying what the new setting does,
   gone after a few seconds.
4. **Preview** in KineSync's own renderer, nudge everything earlier/later,
   then **Save** (KineSync plays your sync for that song from then on) or
   **Export** a TTML or an LRC.

Leaving the editor on purpose (the back arrow or Android back) with changes
since you opened the song, or since you last saved it to the vault, asks
"Keep your changes?": Keep, Discard (back to the version you opened, or the
one in the vault, a new song leaves "Continue") or Cancel. So you can try
buttons without changing your sync. If the app is closed or restarted any
other way, nothing is lost: each finished edit (a synced line, a nudge, a menu action, undo) is saved on
the device straight away. Nothing is written during a slide. Backing out
never loses work: "Continue" lists up to five songs in progress (newest first, each with its progress and when it was last edited) and reopens the latest version of any of them. A sixth song replaces the oldest. Back from the preview returns to
the editor, scrolled to the line playing. While the song plays, the editor
lights each word (main lines and ad-libs) as it is sung. The lead-in chip
(a timer and the seconds) sets how early (0–2 s) a tapped line starts
playing. A tapped line scrolls to the middle of the list, with the lines
before and after it in view. In the Words stage an
instrumental break can be re-tapped too.

In the preview, the line playing can be nudged ±50 ms, its first word alone
±50 ms (slide syncs often catch it late), or marked to fix: marked lines show
red in the editor until they are synced again. Each nudge replays the line
from just before it, so you hear the change at once, and the buttons stay on
that line while it replays.

Tap mode has a "Restart line" button that clears the line and replays it
from the Lead-in before it (the same lead-in as going to a line), and "Syllables" (also in the line menu as "Split
syllables"): pick a word, move the cursor with the arrows or tap a letter, and
press "Split here" to make some·thing. "Remove splits in word" makes the picked word whole again (from its first
syllable's start to its last one's end), to undo a guess or start that word over. The red
"Remove splits in line" at the top does that for every word in the line. Each part is then synced on its own by
tap or slide, shows with a "·" between parts, and is exported as one word
(Spicy's syllable spans, no space between them). Splitting a synced word
shares its time between the parts by letter count. With the cursor on a
split, "Move split" (left or right) moves it a letter at a time, as Craz·y to
Cra·zy, within the two syllables around it. Only letters change hands: the
times stay, so a split sung at 15.11 s is still at 15.11 s. "Split similar lines" gives
every line with exactly the same words (main lines with main lines, ad-libs
with ad-libs) the same splits. Lines already split differently are left alone
unless you tick "Include lines already split differently".

"Guess this line" and "Whole song" (in the Syllables menu) split words for
you, offline, in the language picked under "Guess in" (remembered). Each
language only touches words in its own script, so a mixed song is done one
language at a time (for example Hindi, then English). In every language a
hyphen always splits, and each piece is then guessed on its own:
b-b-b-beg becomes b-·b-·b-·beg, self-destruction becomes self-·de·struc·tion.
Languages:
- English: the US English TeX hyphenation patterns (the `hyphen` package,
  ISC) for dependable breaks, then spelling rules up to the syllable count
  from the `syllable` package (MIT): sing·ing, some·bo·dy.
- Spanish, Portuguese, French, Italian, German, Indonesian/Malay, Turkish,
  Polish and Russian: each language's TeX hyphenation patterns, which follow
  syllables closely there, plus a lone first vowel as its own syllable
  (co·ra·zón, a·mor, a·mo·re, zu·sam·men, на·все·гда).
- Hindi (Devanagari) and Punjabi (Gurmukhi): breaks between aksharas, except
  where the inherent "a" is not said: दिल and ਦਿਲ stay whole, समझना becomes
  स·मझ·ना, ਮਿਲਣਾ becomes ਮਿਲ·ਣਾ.
- Korean: every Hangul block is a syllable (사·랑·해).
Romanized lyrics (Hindi or Punjabi written in English letters) are Latin
script, so pick the language whose rules fit best and expect some fixing.
The other way, "Join short syllables" in Advanced joins syllables too short to
light up cleanly (common in auto-split lrc.red syncs), in the selected lines or
the whole song. A word sung in less than the time you set (300 ms to start)
becomes one syllable, from its first start to its last end. Longer words keep
their syllables. "Keep English compound words split" leaves a split between two
English words (some·thing, flat·line) in place and joins each side on its own.
Words you already split are never changed, synced words keep their timing,
and Undo takes a guess back. Hold a row and choose "Adjust words" to fix single
words: tap a word, correct its spelling (timing kept), nudge its start or end
by 0.25 s or 0.10 s, or tap a time to type an exact one (1:23.45). "Previous line" and "Next line" under Hear it move the sheet to the line
before or after without closing it (Adjust timing has them too). The commit
nudges under each time snap an edge to its neighbour: "← Commit to Previous"
starts the word where the word or syllable before it ends, and "→ Commit to
Next" ends it where the next one starts (for the
line's first or last word, the line before or after). On a main line with ad-libs,
or an ad-lib, each is split in two: "Commit to Main" and "Commit to Ad-lib".
The line's own kind snaps as above. The other kind goes by time: the start
goes to the end of that kind's word that started last before it, and the end
to the start of that kind's first word after it. A spelling fix is saved on Enter, on
leaving the field, or with Done. If the same line appears elsewhere, you are
asked whether to fix it in all of them. "Select
several" picks more than one word of the line to move them together. The link
button next to it ties a word's start and end: on, changing either moves the
whole word (it keeps its length). Off, they move separately (with several
words picked, separate Starts and Ends rows move just those edges). "Hear it"
plays exactly the picked words and pauses (no lead-in, Spotify may run a
moment past the end because it pauses a little late). If Hear it sounds
right but the preview is off, turn on "Hear it offset" in Sync settings and
set how far Hear it moves its range (negative plays from earlier, positive
from later, up to 1 s either way), and "Stop earlier by" for an end that runs
on a little (the player pauses a moment late). "Stop earlier by" is on Auto
by default: every Hear it press measures how far the song ran on after its
pause, and the average of the recent presses is used ("Relearn" starts over).
Turn Auto off to set it by hand. Hear it times its pause from the moment the
song is really playing, so it stops at the same point each press. It only
changes what Hear it plays, never the timing. The same offset can be set right in Adjust words and Adjust
timing: the settings button next to Hear it opens it, so you can set it and
press Hear it again to check. While no offset is on, Hear it shows a short
tip pointing to that button. In Sync settings, tap a number (tap delay,
Hear it offset) to type any value instead of stepping to it.
"Apply timing to all similar lines" copies a word-synced line's rhythm to every
other line with exactly the same words (main lines match main lines, ad-libs
match ad-libs, however they are split). Each keeps its own start and also gets
this line's syllable splits. Lines already synced word by word are
left alone unless you tick "Include lines that are already synced". "Select multiple lines" closes the sheet and lets you pick synced lines
right in the lyrics list (tap to tick, lines that cannot lend timing are
dimmed). The bar at the bottom shows what will change and applies them all
at once. Each still only reaches lines of its own kind, main lines or
ad-libs, and picked lines are never overwritten. Back cancels picking. A main line's end always covers its ad-lib, so the
player never treats the end of the main words as an instrumental gap.

Duets: hold a main line and choose "Duet: sung by the other singer" (or
"Back to the main singer") in the Lines stage. Several lines at once: select
them in Advanced, then Duet or Main singer. Duet lines show "DUET" and sit on the right.
Their ad-libs go with them, a line added below a duet line is sung by the
same singer, and the TTML marks them as the second singer (`ttm:agent="v2"`).

Hindi and English script: in Advanced (below), "Hindi / English script".
"English words in English letters" turns English words written in Devanagari
back into English (बेबी आई लव यू becomes baby I love you), and "Hindi words
in Devanagari" turns Hindi written in English letters into Devanagari (tera
dil becomes तेरा दिल). It works on the lines selected in Advanced, or on the
whole song with none selected. Gemini (the Gemini API key in Settings, the same one used for
translations) decides which words are English and which are Hindi. Its answer
is only used where it is safe: the line must keep the same number of words,
a changed word must end up in the other script, very common Hindi or English
words must not change, and a word split into syllables is never touched.
Otherwise that line stays as it was. Every word keeps its timing, and Undo
puts the old spelling back.

Holding a row opens the menu for the stage you are in. Lines: edit the text,
duet, ad-lib, Adjust timing and adding rows below. Words: Adjust words, Split
syllables, Apply timing to all similar lines and Redo this line's words. Both
have "Turn some words into an ad-lib", Delete, and "Word by word settings…" or
"Line by line settings…" to show the other stage's menu for the same line
without switching stage.

In short: hold a row to edit its text, make it an ad-lib, add a line, ad-lib or
instrumental break below, turn some of its words into ad-libs (tap each
word, bracketed words are pre-selected, and all the picked words make one
ad-lib under the line, even when they alternate with main words. Every
word keeps its timing, including the main-line words around them. When the
same line appears elsewhere in the song, you are asked whether to make the
same words ad-libs there too),
nudge it, redo its words or delete it. The ad-lib sheet also has "All
(brackets) in the song → ad-libs", which does the same for every bracketed part
of every line at once: a part inside a line becomes an ad-lib below it, a whole
line in brackets becomes an ad-lib itself, and each word keeps its timing.
Undo/redo cover every edit. The draft
is kept on the device.

## Advanced

### Commands

Every target, filter and action, with examples by task, is in
[Sync Studio commands](sync-studio-commands.md).

The Command box at the top of Advanced changes lines or words by a typed
line, a target, a colon and an action:

```
lines 3-7: shift +0.25s
ad-libs containing "oh": shift -100ms
last word of lines with last word under 350ms: move end +200ms
words "yeah" in all lines: make ad-lib
lines 4-6: combine with ","
selected lines: replace "gonna" with "going to"
first word of lines 10-12: commit to previous
```

- Lines: `all lines`, `lines 3-7` (or `lines 1, 4, 9-12`), `line 5`,
  `selected lines`, `marked lines` (the ones marked to fix), `main lines`,
  `ad-libs`, `duet lines`, `unsynced lines`. Line numbers are the numbers shown on each row. A star
  picks lines by their text: `lines *5*` is every line with line 5's text
  (5 too), `lines *5` those up to line 5, and `lines 5*` those from line 5
  on, line 5 itself included each time.
  They mix with numbers, as in `lines *5, 9`. Narrow
  them with `containing "text"`, `matching /pattern/` or `with last word
  under 350ms`.
- Words in those lines: `first word of`, `last word of`, `word 2 of`,
  `words "yeah" in`, `every word of`, before the lines.
- Actions on lines: `shift`, `move start`, `move end` (a time like +0.25s,
  -100ms or 200ms), `make ad-libs`, `make main lines`, `make duet`, `make main
  singer`, `delete`, `combine` (or `combine with ","`), `capitalize first
  word`, `remove end punctuation`, `replace "a" with "b"`, `split syllables`,
  `join syllables`, `fix last word`, `lengthen last word`, `lengthen line`,
  `close gaps`, `spread words`, `clear word timing`, `add breaks`, `flag`,
  `unflag`. On words: `shift`, `move start`, `move end`, `make ad-lib`,
  `join syllables`, `commit to previous`, `commit to next`.

Suggestions for what can come next show under the box as you type, the
actions grouped by Timing, Lines and singers, Text, Syllables and Marks (tap
one to put it in). **Lines affected** shows as soon as the lines part is
typed: tap it for the list, and once the command is whole, what each line
gets. Or the box says what is wrong (with "did you mean" for a misspelt
word). Several commands go one per line: each shows its own lines affected,
Run does them in order (each its own undo step), and the first Undo after
them asks whether to undo all of them or just the last. **ⓘ** explains
commands and lists examples to tap. Recent commands are listed while the box
is empty. Capitals do not matter.

The Advanced button (the tools icon, next to the eye icon for Preview, on
the row with Rewind and the lead-in) opens quick edits for many lines at
once. "Select lines" picks lines in the list (tap each, or hold a line to pick
every line from the last one picked to it), and Done brings them back. Tools
that work on lines use the selected ones, the rest work on the whole song or
on the selection when there is one. Undo takes any of them back.

- Edit lyrics as text: the whole song in one box, a line per row ("(…)" is an
  ad-lib, "♪" a break). Lines left as they were keep everything. A changed
  line in the same place keeps its line timing, and its word timing when it
  has as many words (otherwise it is marked to fix). New lines are unsynced.
- Shift timing: the selection (or the whole song) earlier or later by a time
  typed in, like 0.5 or 250ms.
- Stretch between two points: what is at one time should be at another, for
  two points, and everything between moves in proportion. For lyrics that
  drift because the recording is a little faster or slower. "Now" fills in
  the song's position.
- Find and replace, with whole words and capitals options. A find without
  spaces changes words in place and keeps their timing. One with spaces
  changes the line, keeping word timing when the word count stays the same.
- Add instrumental breaks wherever lines are at least a chosen time apart.
- Fix instant last words: lrc.red syncs light a line's last word (or last
  syllables) at once and move straight on, its end the line's end tag. This
  finds the lines whose last word is shorter than a threshold you set (0.35 s
  to start with, raise it to find more). Then, for all of them: "Natural
  length for all" (from the line's own pace, its other words' time per
  letter or the song's, between 0.18 and 1.5 s, never shorter than it was,
  and before the next line starts, with syllables lit together laid out one
  after another), "Lengthen all last words" (a set amount more on each last
  word's end, never into the next line) or "Lengthen all lines" (a set amount
  more on each line's end, up to the next line's start, the words staying).
  "Hear and adjust each" lists them. Each has its last word (Hear it, start
  and end 0.10 s earlier or later) and its line (Hear line, the line's own
  start and end 0.10 s earlier or later, its words staying). A line stays in
  the list while you adjust it. An instrumental break that starts where a
  line ends moves along when the line or its last word gets longer. When the
  word already ends just before the next line, End +0.10 asks whether to
  start the next line later (its first word's start moves, to make room) or
  let the word run over the next line (both are lit for a moment). Starts and the rest of the line stay. On the selection, or the whole
  song.
- Check the song: overlapping lines, words out of order, very short or very
  long words and unsynced lines. Tapping one goes to its line.
- Tidy capitals and punctuation: capitalise each line's first word, lowercase
  every other word (except "I" and words in capitals), or remove a line's end
  comma or full stop (an ellipsis stays).
- Hindi / English script, and split syllables (by guess, in the language
  picked right there, one of the languages syllables can be guessed in).
- Remove / edit syllables in words: a list of every word split into syllables
  (most lines first). Tap one to see each line it is split in, all ticked.
  Untick the lines where the split makes sense, and the word becomes whole
  again in the rest, from its first syllable's start to its last one's end.
  Or tap the gaps between its letters to choose a new split, and use it in
  the ticked lines: each line keeps the word's start and end, shared out by
  letters.
- The tools for selected lines open without a selection. Their buttons then
  ask you to select lines first.
- For selected lines: combine them into one line (every word keeps its timing,
  later lines' first words lose their capital except "I", and an optional ","
  where they meet), split one at a word (each part keeps its timing, the new
  line's first word capitalised or not), spread words over the line (a first
  word sync for line-synced lines, by word length), close gaps (each line ends
  when the next starts, not before a break), clear word timing, make ad-libs
  or main lines, duet or main singer, and delete.

## Timing

Taps use the song position KineSync follows (Spotify via the detector or
notification access, or the desktop bridge). Settings has a tap delay
correction, the rewind length, and an option to play an audio file of the
song instead, which gives exact positions and a speed setting from 0.25× to 1.5× (tap the speed button by the file name to show or hide the slider, 0.05 steps, 1× resets). The preview plays at normal speed, and going back to syncing puts the speed you set back. The file is
played with `expo-video`, which KineSync already ships.

## Output

An instrumental row is not a lyric line: it ends the line before it at its
start, which leaves the gap the player shows as "…" (3 s or longer).
Ad-lib rows become the background vocals (`ttm:role="x-bg"`) of the main
line above them, so they may overlap it. An ad-lib that opens the song belongs
to the first line, which then starts when the ad-lib does. The TTML has word spans
(`itunes:timing="Word"`), title, artist, and `<amll:meta key="spotifyId">`
when the Spotify track ID is known. Rows that were never synced are left out.

## Code

The parts are kept apart so another front end can reuse them as they are:

- `lib/sync-studio/engine.ts`: every edit, as pure functions that take a
  project and return a new one (`extractAllBracketed`, `tapWord`,
  `markLineStart` and the rest). No React.
- `lib/sync-studio/advanced.ts`: the Advanced tools, as pure functions of a
  project that return a new one and a summary (`editLyricsText`,
  `stretchTiming`, `combineLines`, `splitLineAt`, `findReplace`,
  `checkSong` and the rest). No React. `components/sync-studio/advanced-panel.tsx`
  is only their screen.
- `lib/sync-studio/history.ts`: the open project with undo and redo, and
  what leaving it does to the drafts (`createStudioHistory`). No React.
- `lib/sync-studio/session.ts`: a whole session without any UI
  (`createStudioController`). It holds the stage, the highlighted line, the
  unit picked to resync and every action the keys and buttons call: line
  starts and pauses, Start / Commit / End with "Last G: End" and "Hold: End",
  slide passes, copy / cut / paste. A front end gives it the song (position,
  seek, play), its settings and, optionally, a tap feel. No React.
- `lib/sync-studio/settings.ts`: the settings and their defaults, read back
  safely by `normalizeSyncStudioSettings`.
- `lib/sync-studio/` also holds swipe hit-testing, playback, storage (on the
  phone), syllables and the script conversion.
- `components/sync-studio/use-sync-studio.ts`: the phone's hook over the
  history, with drafts and settings kept in AsyncStorage.
- `components/sync-studio/use-studio-session.ts`: the phone's hook over the
  controller. It adds what is the phone's own: Spotify or a local file as the
  song, haptics, the song clock, the local file's speed around the preview,
  saving to the vault and TTML or LRC export with `exportLyrics`.
  `saveToVault` and `exportLyrics` throw when there is nothing to save, so a
  front end shows the message its own way.
- `components/sync-studio/sync-studio-screen.tsx`: the current layout. It
  only arranges the session and keeps track of which sheet is open. A new
  design can replace it and call `useStudioSession()` directly.

The engine, history, controller and settings have no phone code, so another
front end (the Desktop Bridge, for one) can drive the same session and tap
exactly the same way.

Checks: `node scripts/check-sync-studio.mjs` (it runs the controller's tap
scenarios in `scripts/sync-studio-session-scenarios.mjs` too).
