# Desktop Sync Studio

[← Documentation](README.md) · [Desktop Bridge](../DesktopBridge/README.md) · [Sync Studio on the phone](../ExpoLyrics/docs/sync-studio.md)

The Desktop Bridge has the phone app's Sync Studio in its own window. Open
**Sync Studio** in the bridge's sidebar. It times lyrics the same way the
phone does, because it runs the phone's own code. Only the window and the
keys are the desktop's.

## Starting

- **Now playing**: sync the lyrics loaded for the song playing in Spotify. Their
  text is kept, and lines that already have timing show it.
- **Paste lyrics**: one lyric line per line. A whole line in brackets becomes
  an ad-lib. The title and artist default to the song playing.
- **Continue**: your last five songs in progress. Every change is saved as you
  make it, so closing the window loses nothing.

## Syncing

The song is Spotify through the bridge, or an audio file (**Audio file…**),
which is exact and can be slowed down to 0.5×.

**Lines** gives each line its start: press **F** (or Space) when a line starts,
and **H** where the singing pauses. **Words** times each word or syllable:

| Key | |
| --- | --- |
| **F** Start | Starts the underlined word (and ends the one being sung) |
| **G** Commit | The same, and on a line's last word it carries straight into the next line |
| **H** End | Ends the word being sung, leaving a gap. On the last word it finishes the line |
| **R** | Syncs the line again from its first word, playing from the Lead-in before it |
| **E**, **S** | Edit the highlighted line, split its syllables |
| **W** | Adjust words (Lines: Adjust timing) of the highlighted line |
| **A** | Advanced |
| **1**, **2** | Lines, Words |
| **↑ ↓**, **N**, **Home End** | Previous and next line, the next line to sync, the first and last line |
| **M** | Mark the highlighted line to fix (or clear it) |
| **K** | Play or pause |
| **← →** | Back or forward 2 s (5 s with Shift) |
| **[ ]** | Lead-in 0.25 s shorter or longer |
| **L**, **O**, **B** | Switch Last G, Hold and Rewind |
| **P**, Esc | Preview, and back to editing |
| **Ctrl+Z**, **Ctrl+Shift+Z** | Undo, redo |
| **Ctrl+S** | Save to vault |
| **Ctrl+C / X / V** | Lines stage: copy, cut and paste a line |
| **?** | Every shortcut (also the ? button) |

In Adjust words: **← →** the word before or after, **Q W** the start 0.10 s
earlier or later and **A S** the end (Shift: 0.25 s), **Z** "Commit to
Previous" and **X** "Commit to Next" (Shift: to the other kind, main line or
ad-libs), **Space** Hear it, **L** link, **V** select several words, and **Page Up /
Page Down** (or the Previous line and Next line buttons) the line before or
after without closing it. In
Adjust timing, **Q W A S** and **Space** do the same for the line.

Click a line to play the song from just before it (the Lead-in). As the song
plays, the line being sung lights its words up in green, the word being sung
underlined, as on the phone.

Holding a key down counts as one press. Click a word in the pad to fix just
that word (it turns gold), and click it again to let go. The three keys on
screen work with the mouse too.

The chips above the song:

Switching Last G, Hold or Rewind shows a short message saying what the new
setting does.

- **Last G: End / Carry**: what Commit does on a line's last word.
- **Hold: End / Off**: with End, holding F or G for 0.3 s or more ends that
  word when you let go. Quick taps are unchanged.
- **Rewind**: after a line, jump to just before the next one.
- **Tap offset**: taken off every tap, for your reaction time.
- **Lead-in**: how far before a line playback starts when you go to it.
- **Guess syllables** splits every word into syllables in the chosen language.

## Editing lines

Right-click a line (or click its ⋯, **Edit line**, or press **E** for the
highlighted line) for the phone's line menu. As on the phone, it shows what
fits the stage it was opened in, and "Word by word settings…" or "Line by line
settings…" shows the other stage's menu for the same line:

- Move the line 50 ms earlier or later.
- **Edit text**, make it a duet line or an ad-lib (or back), and add a line,
  an ad-lib or an instrumental break below it.
- **Adjust timing** (Lines) or **Adjust words** (Words): each word's
  spelling, start and end. Nudge a time or type one (like 1:23.45) and press
  Enter. Linked, a new start or end moves the whole word. **Select several**
  moves the starts or ends (or, linked, the whole words) of several at once.
  **Commit to Previous** starts a word where the word before ends and
  **Commit to Next** ends it where the next starts. On a main line with
  ad-libs, or an ad-lib, each is split into "Commit to Main" and "Commit to
  Ad-lib". A spelling fix can go to every matching line, and **Hear it**
  plays just that stretch. The ⚙ next to it is the Hear it offset: move what
  Hear it plays, and stop it earlier (Auto learns how late the player stops,
  from your presses). It never changes the timing.
- **Split syllables** (or **Syllables**, or **S**): pick a word, click a
  letter or use ← → to place the cursor, then **Split here** (Enter). Guess
  the line or the whole song in the chosen language, or remove the splits of
  the word ("Remove splits in word") or of the whole line ("Remove splits in
  line"). With the cursor on a split, **Move split** (**Shift+← →**) moves it a
  letter, as Craz·y to Cra·zy, and keeps its time: only letters change hands.
- **Turn some words into an ad-lib**: click each word (bracketed words are
  picked already). They all move to one ad-lib below, even when they
  alternate with main words, timing kept. When the line appears elsewhere,
  you are asked whether to do the same words there too. Or turn every bracketed part of the song into ad-libs at once.
- **Apply timing to all similar lines** and, in Split syllables, **Split
  similar lines**: copy a line's word rhythm or its syllable splits to every
  line with exactly the same words, after showing how many change.
- **Select multiple lines** (copy timing from several lines): click lines in
  the list to pick them, Shift+click to pick every line from the last one
  picked. Esc cancels.
- Clear the fix mark, redo the line's words, or delete it.

Each change is one undo step.

## Advanced

**Advanced** (or **A**) has the phone's quick edits for many lines, the
app's own tools: edit the lyrics as text (unchanged lines keep their timing),
shift timing, stretch between two points, find and replace, add instrumental
breaks, fix instant last words (lrc.red: a threshold you set, then a natural length, a set amount more on the last words or the lines, or each one to hear and nudge, the last word's start and end and the line's start and end, where the word's End +0.10 asks, right under the word, whether to start the next line later or let it overlap when there is no room left), check the song, tidy capitals and
punctuation (and lowercase every word but the first), remove or edit the
syllables of a word in the lines you pick (click the gaps between its
letters for a new split), split syllables in the language picked there, and join short syllables (under a time you set, keeping English compound words such as some·thing split if ticked, as on the phone). For lines selected in the list (**Select lines**, then Done):
combine, split at a word, spread words, close gaps, clear word timing,
ad-libs, duet (several lines at once) and delete. Hindi / English script is
the phone's only, as it uses the phone's Gemini key.

### Commands

The Command box at the top of Advanced (or **/** to go straight to it) takes
the phone's command language, like `lines 3-7: shift +0.25s` or `last word of
lines with last word under 350ms: move end +200ms`, or `lines *5*: shift
+100ms` for every line with line 5's text (`*5` up to it, `5*` from it on, line 5 included) (see [Sync Studio commands](../ExpoLyrics/docs/sync-studio-commands.md) for the whole language). As in an editor, suggestions for what
can come next show under the box as you type, grouped by kind: **↑ ↓** pick
one, **Tab** puts it in, and **Enter** runs the commands (or puts in the
picked suggestion). **Shift+Enter** starts another command on a new line,
and Run does them in order. **Lines affected** shows as soon as the lines
part is typed (click it for the list, and what each line gets once the
command is whole), or the box says what is wrong, before anything changes.
**ⓘ** explains commands, with examples to click. **↑** in an empty box
brings back earlier commands. Each command is one undo step, and the first
Undo after several asks whether to undo all of them or just the last.

## Preview

**Preview** plays your sync in the real lyrics player, in the Spicy or AMLL
style (Spicy unless another is picked in the preview). Click a line
in it to play from there. Under it are the phone's fixes: move the line being
sung, or its first word, by 50 ms (it plays again from just before it), mark
it to fix later, or move the whole song if everything feels early or late.
Lines with no timing yet are left out, and the preview says how many.

## Saving

**Save to vault** puts the sync in the desktop vault. If Spotify is playing that
song, the bridge switches its lyrics to your sync. **Export** writes TTML
(word by word, with ad-libs) or LRC (word, syllable or line timing).

## How it is built

- `ExpoLyrics/lib/sync-studio/` holds the engine, the undo history
  (`history.ts`) and the session controller (`session.ts`). The phone and the
  bridge both drive that controller.
- `ExpoLyrics/scripts/build-desktop-sync-studio.mjs` bundles it into
  `DesktopBridge/src/sync-studio/sync-studio-shared.js`. Run it after changing
  anything in `lib/sync-studio` or `lib/lyrics-lrc-export.ts`. The bridge's
  tests fail while that copy is out of date.
- `DesktopBridge/src/sync-studio.html` and `src/sync-studio/sync-studio.js` are
  the window and its keys, `src/sync-studio/line-editor.js` the line editor and
  `src/sync-studio/advanced-panel.js` the Advanced tools
  (`ExpoLyrics/lib/sync-studio/advanced.ts`, in the bundle as `advanced`). `src/syncStudioWindow.js` opens it and writes
  exports, and `src/index.js` saves to the vault.
- `DesktopBridge/test/sync-studio.test.js` runs the phone's own tap scenarios
  (`ExpoLyrics/scripts/sync-studio-session-scenarios.mjs`) on the desktop
  bundle, so the two cannot drift apart.
