# Sync Studio commands

[← Sync Studio](sync-studio.md) · [Desktop Sync Studio](../../docs/desktop-sync-studio.md)

The Command box at the top of **Advanced** changes many lines, or words in
them, from one typed line. It runs the same Advanced tools as the buttons,
so a command does exactly what the matching button does. Nothing changes
until you press **Run** (or Enter on the desktop), and Undo takes a whole
command back.

**ⓘ** next to "Command" explains commands and lists examples by task. Tap
one to put it in the box (under what is already there).

On the desktop, **/** opens Advanced with the box ready to type in.

## How a command reads

```
[words of] lines [filters] : action
```

- **lines**: which lines, by number, by kind or by their text.
- **filters** (optional): keep only some of those lines.
- **words of** (optional): work on words in those lines instead of whole lines.
- **:** then the **action**: what to do with them.

Capitals do not matter. `Lines 3-7: SHIFT +0.25s` is the same command.

## Which lines

| Write | Lines |
| --- | --- |
| `all lines` or `lines` | every lyric line |
| `lines 3-7` | lines 3 to 7 |
| `lines 1, 4, 9-12` | a list, ranges allowed |
| `line 12` | one line |
| `lines *5*` | every line with the same text as line 5 |
| `lines *5` | lines with line 5's text, from the start up to line 5 |
| `lines 5*` | lines with line 5's text, from line 5 to the end |
| `selected lines` | the lines selected in the list (Advanced, Select lines) |
| `main lines` | lines that are not ad-libs |
| `ad-libs` | ad-lib lines |
| `duet lines` | lines sung by the other singer |
| `unsynced lines` | lines without word timing yet |
| `marked lines` or `lines marked` | the lines you marked to fix |
| `flagged lines` | the same |

Line numbers are the numbers on each row of the list. They count every row,
ad-libs and instrumental breaks too. The starred forms always include the
line itself, and mix with plain numbers: `lines *5, 9`.

## Filters

Add any number after the lines, in any order:

| Write | Keeps lines |
| --- | --- |
| `containing "baby"` | whose text has this (capitals ignored) |
| `matching /^\(.*\)$/` | whose text matches this pattern (a JavaScript regular expression, capitals ignored) |
| `with last word under 350ms` | whose last word is shorter than this |

```
main lines containing "yeah": make duet
lines 10-40 containing "oh" with last word under 250ms: lengthen last word 150ms
```

## Words in the lines

Start with one of these to work on words instead of whole lines:

| Write | Words |
| --- | --- |
| `first word of …` | the first word of each line |
| `last word of …` | the last word of each line |
| `word 2 of …` | the second word of each line |
| `words "yeah" in …` | every word spelled like this (capitals and punctuation ignored) |
| `every word of …` | all the words |

`first word`, `last word`, `word 2` and `every word` take `of` or `in`,
and `words "…"` takes `in`. A word split into syllables counts as one word,
and all its syllables move together.

## Times

A time is a number with `ms` or `s`, or just seconds: `200ms`, `+0.25s`,
`-100ms`, `1.5`. A minus moves earlier, a plus (or nothing) later.

## Actions on lines

| Action | What it does |
| --- | --- |
| `shift +0.25s` | moves the lines, words and all, earlier or later |
| `move start -50ms` | moves only the line's own start (never past its first word) |
| `move end +200ms` | moves only the line's own end (never before its last word, never into the next line) |
| `make ad-libs` | makes them ad-lib lines |
| `make main lines` | makes them main lines |
| `make duet` | sung by the other singer |
| `make main singer` | back to the main singer |
| `delete` | deletes the lines |
| `combine` | joins them into one line, every word keeping its timing |
| `combine with ","` | the same, with a comma where they meet |
| `capitalize first word` | a capital at the start of each line |
| `remove end punctuation` | drops a final comma or full stop (an ellipsis stays) |
| `replace "gonna" with "going to"` | changes text, timing kept |
| `split syllables` | guesses syllables (in the Syllables language) |
| `join syllables` | makes split words whole again |
| `fix last word` | gives the last word a natural length from the line's pace |
| `lengthen last word 200ms` | more on the last word's end (never into the next line) |
| `lengthen line 400ms` | more on the line's end, the words staying |
| `close gaps` | each line ends where the next one starts |
| `spread words` | a first word sync over line-synced lines |
| `clear word timing` | clears the words' timing, to sync them again |
| `add breaks 8s` | instrumental breaks wherever lines are this far apart (whole song) |
| `flag` | marks them to fix |
| `unflag` | clears the fix mark |

## Actions on words

| Action | What it does |
| --- | --- |
| `shift -50ms` | moves the words, start and end together |
| `move start -80ms` | moves only their starts |
| `move end +100ms` | moves only their ends |
| `commit to previous` | each word starts where the word before it ends |
| `commit to next` | each word ends where the next word starts |
| `make ad-lib` | moves the words to an ad-lib under their line |
| `join syllables` | makes those words whole again |

## Several commands

Put one command on each line (on the desktop, **Shift+Enter** starts a new
line). **Run** does them in order, each on the song as the ones before it
leave it, so line numbers in a later command mean the rows as they will be
by then. Blank lines and lines starting with `#` are skipped.

```
lines 3-7: shift +0.25s
lines 3-7: close gaps
marked lines: unflag
```

- Each command shows its own **Lines affected** before anything changes.
- A command that cannot run says why, and the ones after it wait.
- Each command is its own undo step. The first **Undo** after a run of
  several asks whether to undo **all of them** or **just the last step**.
  After that, Undo works one step at a time as usual. Redo brings the steps
  back one at a time.

## While you type

- **Suggestions** show what can come next: the lines, then a filter or `:`,
  then the actions that fit (word actions after a word part). The actions
  come grouped: Timing, Lines and singers, Text, Syllables and Marks. With a
  word half typed, only what starts with it. Where a value goes, a hint says
  what to type. Suggestions follow the line the cursor is on.
- **Phone**: tap a suggestion to put it in.
- **Desktop**: **↑ ↓** pick a suggestion, **Tab** puts it in, **Enter** runs
  the commands (or puts in the picked suggestion), **Shift+Enter** starts
  another command, **Esc** hides the list, and **↑** in an empty box brings
  back earlier commands. Click **Lines affected** to open it.
- **Lines affected** shows as soon as the lines part is typed (`lines 3-7:`
  already shows lines 3 to 7). Tap it to open the list of lines. Once the
  command is whole, each line also says what it gets: `start +250 ms
  (0:12.55)`, `now duet`, `marked to fix`, the new text, or `removed`.
- Otherwise it says what is wrong, with "did you mean" for a misspelt word:
  `Unexpected “shfit”: expected "shift", "move", "make", "delete". Did you
  mean “shift”?`
- **Recent commands** show while the box is empty (phone).

## Examples by task

Timing:

```
all lines: shift +0.25s
lines 3-7: shift -100ms
lines *5*: shift +100ms
ad-libs: shift -150ms
lines 20-30: move start +100ms
duet lines: move end +200ms
first word of lines 3-9: move start -80ms
word 2 of line 4: shift +120ms
every word of line 6: shift -50ms
```

lrc.red's instant last words:

```
lines with last word under 350ms: fix last word
lines with last word under 300ms: lengthen last word 200ms
lines with last word under 300ms: lengthen line 400ms
last word of lines with last word under 350ms: move end +200ms
last word of lines *7*: move start -100ms
```

Snapping words together:

```
first word of all lines: commit to previous
last word of all lines: commit to next
first word of main lines containing "I": commit to previous
```

Ad-libs and duets:

```
words "yeah" in all lines: make ad-lib
words "oh" in lines 10-20: make ad-lib
lines matching /^\(.*\)$/: make ad-libs
ad-libs: make main lines
main lines containing "yeah": make duet
duet lines: make main singer
```

Text:

```
all lines: replace "gonna" with "going to"
all lines: capitalize first word
all lines: remove end punctuation
lines 30-31: combine with ","
lines 40-44: delete
```

Syllables, breaks and checking:

```
marked lines: shift +100ms
all lines: split syllables
lines *12*: join syllables
words "baby" in all lines: join syllables
all lines: add breaks 8s
main lines: close gaps
unsynced lines: spread words
lines matching /\?$/: flag
marked lines: unflag
```

## Ask Gemini

**Ask Gemini** (next to Type in the Command box) takes the change in plain
words, like *make every "yeah" in the chorus an ad-lib and move the second
verse a quarter second later*, and Gemini answers with commands:

```
words "yeah" in lines *9*: make ad-lib
lines 14-21: shift +0.25s
```

- Each command shows the lines it reaches before anything changes, the same
  preview as a typed one. **Run** runs one, **Run all** runs every valid one
  as a single undo step, and **Edit** puts one in the box to change first.
- Gemini's commands go through the same checks as typed ones. A command that
  is not valid goes back to Gemini once with what is wrong, and one still
  wrong shows its error and is never run.
- Gemini gets the request and the song's lines (numbers, text, kind,
  whether synced, start times). Never the song itself. It needs the Gemini API
  key from Settings (the one used for translations): on the phone the phone's,
  on the desktop the bridge's, which stays in the bridge.
- Commands run one after another, so Gemini is told to put the ones that add
  or remove lines last. After running, ask again for more: the line numbers
  may have moved.
- On the desktop, **Ctrl+Enter** asks.

## How it is built

`ExpoLyrics/lib/sync-studio/commands.ts` reads, completes, previews and runs
commands (and several at once: `previewScript`, `scriptEdits`,
`describeChanges`), with the undo steps in `history.ts` (`applySteps`,
`batchOnTop`, `undoBatch`), using the Advanced tools in `advanced.ts` and the engine. It is
tested in `ExpoLyrics/scripts/check-sync-studio-commands.mjs`.
`ExpoLyrics/lib/sync-studio/ask-gemini.ts` asks Gemini (tested with a
stand-in in `check-sync-studio-ask.mjs`). The desktop's call goes through
`sync-studio:gemini` in `DesktopBridge/src/index.js`. The phone's
box is `CommandTool` in `components/sync-studio/advanced-panel.tsx`, and the
desktop's is in `DesktopBridge/src/sync-studio/advanced-panel.js`.
