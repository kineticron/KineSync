import Ionicons from '@react-native-vector-icons/ionicons';
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Alert, KeyboardAvoidingView, Platform, StyleSheet, Text, TextInput, View } from 'react-native';
import { ScrollView } from 'react-native-gesture-handler';
import { SafeAreaView } from 'react-native-safe-area-context';

import { GestureModal } from '@/components/ui/gesture-modal';
import { MotionPressable as Button } from '@/components/ui/motion-pressable';
import { Design } from '@/constants/design';
import {
  addBreaks, capitalizeLineStarts, checkSong, clearWordTiming, closeGaps, combineLines, deleteLines, editLyricsText, extendLastWords, extendLineEnds, findReplace, fixLastWords, INSTANT_MS, instantLastUnits, instantLastWordLines, lastWordRoom, lineStartOf, nudgeLineEdge, pushNextLine, rowEnd, joinSplitWords, splitWordsInSong,
  type SplitWordPlace,
  parseSignedTime, projectAsText, removeTrailingPunctuation, setAdLibs, shiftLines, splitLineAt, splitSyllablesIn, spreadWordsEvenly,
  lowercaseInnerWords, resplitSplitWords, splitPositions, stretchTiming, joinShortSyllablesIn,
} from '@/lib/sync-studio/advanced';
import { canBeDuet, lineText, parseTimeInput, setDuet, setWordTiming, type StudioProject } from '@/lib/sync-studio/engine';
import {
  applySuggestionAt, COMMAND_EXAMPLE_GROUPS, COMMAND_GROUPS, completeAt, previewScript, runCommand, scriptEdits, scriptLines,
  type LineChange, type ScriptStep, type Suggestion,
} from '@/lib/sync-studio/commands';
import { askForCommands, geminiOverHttp, runCommands, type AskResult } from '@/lib/sync-studio/ask-gemini';
import { getMobileLyricsSettings } from '@/lib/mobile-lyrics-settings';
import { SYLLABLE_LANGUAGES, syllableLanguageLabel, type SyllableLanguage } from '@/lib/sync-studio/syllables';

type Apply = (edit: (p: StudioProject) => StudioProject) => unknown;
/** Several edits, each its own undo step (lib/sync-studio/history.ts). */
type ApplySteps = (edits: ((p: StudioProject) => StudioProject)[]) => { project: StudioProject | null; steps: number };
type Props = {
  open: boolean;
  project: StudioProject;
  /** Rows picked in the lyrics list (Select lines), for the tools that work on lines. */
  selection: number[];
  /** The song's position now, for "Now" in time fields. */
  position: number;
  syllableLanguage: SyllableLanguage;
  apply: Apply;
  applySteps: ApplySteps;
  onClose: () => void;
  /** Close and pick lines in the lyrics list; the panel comes back with them. */
  onSelectLines: () => void;
  onClearSelection: () => void;
  onNotice: (message: string) => void;
  /** Open "Hindi / English script" for these rows (null: the whole song). */
  onScript: (indices: number[] | null) => void;
  /** Close and go to this row (from "Check the song"). */
  onJump: (index: number) => void;
  /** Hear it (with the Hear it offset), for the last words' list. */
  onHear: (start: number, end: number) => void;
  /** Pick the language syllables are guessed in (saved in the settings). */
  onSyllableLanguage: (language: SyllableLanguage) => void;
};

const plural = (count: number, word: string, many = `${word}s`) => `${count} ${count === 1 ? word : many}`;
const clock = (ms: number) => {
  const total = Math.max(0, ms) / 1000;
  const minutes = Math.floor(total / 60);
  return `${minutes}:${(total - minutes * 60).toFixed(2).padStart(5, '0')}`;
};

/**
 * Sync Studio's Advanced tools (lib/sync-studio/advanced.ts does the work):
 * edits across the whole song or the lines picked in the list. Each tool says
 * what it changed; Undo takes any of them back.
 */
export function AdvancedPanel({ open, project, selection, position, syllableLanguage, apply, applySteps, onClose, onSelectLines, onClearSelection, onNotice, onScript, onJump, onHear, onSyllableLanguage }: Props) {
  const [tool, setTool] = useState<string | null>(null);
  const [result, setResult] = useState('');
  const [editing, setEditing] = useState<string | null>(null);
  useEffect(() => { if (open) setResult(''); }, [open]);
  const picked = selection.filter((index) => project.lines[index]);
  const scope = picked.length ? picked : null;
  const scopeLabel = scope ? plural(scope.length, 'selected line') : 'the whole song';

  /** Run a tool: apply it, tell what happened, and drop a selection the edit made stale. */
  const done = (message: string, { restructured = false }: { restructured?: boolean } = {}) => {
    setResult(message);
    onNotice(message);
    if (restructured) onClearSelection();
  };

  const section = (id: string, icon: React.ComponentProps<typeof Ionicons>['name'], title: string, hint: string, body: ReactNode, enabled = true) => (
    <View key={id} style={[styles.card, !enabled && styles.disabled]}>
      <Button style={styles.cardHead} disabled={!enabled} onPress={() => setTool(tool === id ? null : id)}
        accessibilityRole="button" accessibilityState={{ expanded: tool === id, disabled: !enabled }}>
        <Ionicons name={icon} size={20} color={Design.accent} />
        <View style={styles.flex}>
          <Text style={styles.cardTitle}>{title}</Text>
          <Text style={styles.hint}>{hint}</Text>
        </View>
        <Ionicons name={tool === id ? 'chevron-up' : 'chevron-down'} size={18} color={Design.muted} />
      </Button>
      {tool === id && enabled ? <View style={styles.cardBody}>{body}</View> : null}
    </View>
  );

  return <GestureModal visible={open} animationType="slide" onRequestClose={editing != null ? () => setEditing(null) : onClose}>
    <SafeAreaView style={styles.screen} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.header}>
        <Button style={styles.iconButton} onPress={editing != null ? () => setEditing(null) : onClose} accessibilityLabel="Close">
          <Ionicons name={editing != null ? 'arrow-back' : 'close'} size={22} color={Design.text} />
        </Button>
        <Text style={styles.title}>{editing != null ? 'Edit lyrics' : 'Advanced'}</Text>
      </View>

      {editing != null ? <KeyboardAvoidingView style={styles.flex} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <View style={[styles.flex, styles.editBody]}>
          <Text style={styles.hint}>A line per row. Lines you leave as they are keep their timing; a changed line keeps its line timing. “(…)” is an ad-lib, “♪” an instrumental break.</Text>
          <TextInput style={[styles.input, styles.editor]} value={editing} onChangeText={setEditing} multiline textAlignVertical="top"
            autoCorrect={false} autoCapitalize="none" placeholderTextColor={Design.muted} accessibilityLabel="The lyrics, a line per row" />
          <View style={styles.row}>
            <Button style={[styles.secondary, styles.flex]} onPress={() => setEditing(null)}><Text style={styles.buttonText}>Cancel</Text></Button>
            <Button style={[styles.primary, styles.flex]} onPress={() => {
              const out = editLyricsText(project, editing);
              apply((p) => editLyricsText(p, editing).project);
              setEditing(null);
              done(`Lyrics updated: ${out.kept} kept, ${out.changed} changed, ${out.added} added, ${out.removed} removed.${out.changed ? ' Changed lines with new words are marked to fix.' : ''}`, { restructured: true });
            }}><Text style={styles.primaryText}>Save lyrics</Text></Button>
          </View>
        </View>
      </KeyboardAvoidingView> : <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        <View style={styles.selection}>
          <Ionicons name={scope ? 'checkbox' : 'square-outline'} size={20} color={scope ? Design.accent : Design.muted} />
          <Text style={[styles.buttonText, styles.flex]}>{scope ? `${plural(scope.length, 'line')} selected` : 'No lines selected'}</Text>
          {scope ? <Button style={styles.chip} onPress={onClearSelection}><Text style={styles.chipText}>Clear</Text></Button> : null}
          <Button style={[styles.chip, styles.chipAccent]} onPress={onSelectLines}><Text style={styles.chipText}>{scope ? 'Change' : 'Select lines'}</Text></Button>
        </View>
        {result ? <Text style={styles.result}>{result}</Text> : null}

        <CommandTool project={project} selection={picked} language={syllableLanguage} apply={apply} applySteps={applySteps} done={done} />

        <Text style={styles.group}>Whole song</Text>
        {section('edit', 'document-text-outline', 'Edit lyrics as text', 'Add, remove or change lines anywhere. Unchanged lines keep their timing.',
          <Button style={styles.primary} onPress={() => setEditing(projectAsText(project))}><Text style={styles.primaryText}>Open the lyrics</Text></Button>)}
        {section('shift', 'swap-vertical-outline', 'Shift timing', `Move ${scopeLabel} earlier or later.`,
          <ShiftTool onShift={(delta) => {
            apply((p) => shiftLines(p, scope, delta));
            done(`Moved ${scopeLabel} ${Math.abs(delta) / 1000} s ${delta < 0 ? 'earlier' : 'later'}.`);
          }} />)}
        {section('stretch', 'resize-outline', 'Stretch between two points', 'When lyrics drift because the recording is a little faster or slower.',
          <StretchTool position={position} onStretch={(fromA, toA, fromB, toB) => {
            const out = stretchTiming(project, fromA, toA, fromB, toB);
            if (!out) { Alert.alert('Stretch', 'The second point must come after the first, before and after.'); return; }
            apply((p) => stretchTiming(p, fromA, toA, fromB, toB) ?? p);
            done(`Stretched: ${clock(fromA)} → ${clock(toA)}, ${clock(fromB)} → ${clock(toB)}, everything between in proportion.`);
          }} />)}
        {section('find', 'search-outline', 'Find and replace', `In ${scopeLabel}. Timing stays.`,
          <FindTool scoped={Boolean(scope)} onReplace={(find, replace, options) => {
            const run = (p: StudioProject) => findReplace(p, find, replace, { ...options, indices: options.onlySelected ? scope : null });
            const out = run(project);
            if (!out.replaced) { done(`“${find}” was not found.`); return; }
            apply((p) => run(p).project);
            done(`Replaced ${plural(out.replaced, 'time')} in ${plural(out.lines, 'line')}.${out.retimed ? ` ${plural(out.retimed, 'line')} got a different word count and ${out.retimed === 1 ? 'is' : 'are'} marked to fix.` : ''}`);
          }} />)}
        {section('breaks', 'pause-circle-outline', 'Add instrumental breaks', 'Wherever lines are far apart and there is no break yet.',
          <BreaksTool onAdd={(gap) => {
            const out = addBreaks(project, gap);
            apply((p) => addBreaks(p, gap).project);
            done(out.added ? `Added ${plural(out.added, 'break')}.` : `No gaps of ${gap / 1000} s or more without a break.`, { restructured: out.added > 0 });
          }} />)}
        {section('lastwords', 'hourglass-outline', 'Fix instant last words', `lrc.red syncs light a line's last word (or syllables) at once and move on. Find them in ${scopeLabel}, then fix, lengthen or check each one.`,
          <LastWordsTool project={project} scope={scope} apply={apply} done={done} onHear={onHear} />)}
        {section('check', 'medkit-outline', 'Check the song', 'Overlapping lines, words out of order, very short or long words, unsynced lines.',
          <CheckTool project={project} onJump={onJump} />)}
        {section('tidy', 'text-outline', 'Tidy capitals and punctuation', `In ${scopeLabel}. Timing stays.`, <View style={styles.row}>
          <Button style={[styles.secondary, styles.flex]} onPress={() => {
            const out = capitalizeLineStarts(project, scope);
            apply((p) => capitalizeLineStarts(p, scope).project);
            done(out.changed ? `Capitalised ${plural(out.changed, 'line')}.` : 'Every line already starts with a capital.');
          }}><Text style={styles.buttonText}>Capitalise first words</Text></Button>
          <Button style={[styles.secondary, styles.flex]} onPress={() => {
            const out = removeTrailingPunctuation(project, scope);
            apply((p) => removeTrailingPunctuation(p, scope).project);
            done(out.changed ? `Removed the end comma or full stop from ${plural(out.changed, 'line')}.` : 'No lines end in a comma or full stop.');
          }}><Text style={styles.buttonText}>Remove end , and .</Text></Button>
          <Button style={[styles.secondary, styles.flex]} onPress={() => {
            const out = lowercaseInnerWords(project, scope);
            apply((p) => lowercaseInnerWords(p, scope).project);
            done(out.changed ? `Lowercased the other words of ${plural(out.changed, 'line')} (I, I'm and words in capitals stay).` : 'No capitals after the first word.');
          }}><Text style={styles.buttonText}>Lowercase other words</Text></Button>
        </View>)}
        {section('script', 'language-outline', 'Hindi / English script', `English words in English letters, or Hindi in Devanagari, in ${scopeLabel}.`,
          <Button style={styles.primary} onPress={() => onScript(scope)}><Text style={styles.primaryText}>Choose and convert</Text></Button>)}
        {section('unsplit', 'remove-circle-outline', 'Remove / edit syllables in words', 'Pick a word split into syllables, then make it whole again or split it another way, in the lines you pick.',
          <UnsplitTool project={project} onJoin={(shown, places) => {
            apply((p) => joinSplitWords(p, places).project);
            done(`“${shown.replace(/·/g, '')}” is whole again in ${plural(places.length, 'line')}. Timing kept.`);
          }} onResplit={(shown, places, positions) => {
            const out = resplitSplitWords(project, places, positions);
            apply((p) => resplitSplitWords(p, places, positions).project);
            done(`“${shown.replace(/·/g, '')}” split the new way in ${plural(out.changed, 'line')}. Timing kept.`);
          }} />)}
        {section('joinsyllables', 'git-merge-outline', 'Join short syllables', `Auto-split words (common on lrc.red) can have syllables too short to light up cleanly. In ${scopeLabel}, a word sung in less than this becomes one syllable, from its first start to its last end. Longer words keep their syllables.`,
          <JoinSyllablesTool onJoin={(ms, keepCompounds) => {
            const out = joinShortSyllablesIn(project, scope, ms, { keepCompounds });
            if (!out.joins) { done(`No synced syllables under ${ms} ms to join in ${scopeLabel}.`); return; }
            apply((p) => joinShortSyllablesIn(p, scope, ms, { keepCompounds }).project);
            done(`Joined ${plural(out.joins, 'syllable')} in ${plural(out.words, 'word')}.`);
          }} />)}
        {section('syllables', 'cut-outline', 'Split syllables', `Guess ${syllableLanguageLabel(syllableLanguage).split(' · ')[0]} syllables in ${scopeLabel}. Words you split already stay.`,
          <View style={styles.stack}>
            <Text style={styles.hint}>Language</Text>
            <View style={styles.row}>
              {SYLLABLE_LANGUAGES.map((entry) => <Button key={entry.id} style={[styles.chip, entry.id === syllableLanguage && styles.chipAccent]}
                onPress={() => onSyllableLanguage(entry.id)} accessibilityState={{ selected: entry.id === syllableLanguage }}>
                <Text style={styles.chipText}>{entry.label}</Text></Button>)}
            </View>
            <Button style={styles.primary} onPress={() => {
              const out = splitSyllablesIn(project, scope, syllableLanguage);
              apply((p) => splitSyllablesIn(p, scope, syllableLanguage).project);
              done(out.words ? `Split ${plural(out.words, 'word')} into syllables.` : 'No words to split.');
            }}><Text style={styles.primaryText}>Split syllables</Text></Button>
          </View>)}

        <Text style={styles.group}>Selected lines</Text>
        {!scope ? <Text style={styles.hint}>These work on lines you select. Open one to see it: its buttons take you to the list to select lines first.</Text> : null}
        {section('combine', 'git-merge-outline', 'Combine into one line', 'Every word keeps its timing.',
          <CombineTool onCombine={(comma) => {
            if (picked.length < 2) { onSelectLines(); return; }
            const out = combineLines(project, picked, { comma });
            if (!out.combined) { done(out.reason); return; }
            apply((p) => combineLines(p, picked, { comma }).project);
            done(`Combined ${plural(out.combined, 'line')} into one.`, { restructured: true });
          }} />)}
        {section('split', 'git-branch-outline', 'Split a line at a word', 'Select one line, then pick the word the new line starts with.',
          picked.length === 1 ? <SplitTool project={project} index={picked[0]} onSplit={(word, capitalize) => {
            apply((p) => splitLineAt(p, picked[0], word, { capitalize }));
            done('Split into two lines. Timing kept.', { restructured: true });
          }} /> : <SelectFirst label={picked.length ? 'Select just one line' : 'Select a line'} onSelect={onSelectLines} />)}
        {section('spread', 'git-commit-outline', 'Spread words over the line', 'A first word sync for line-synced lines, by word length, to fine-tune after.',
          <Button style={styles.primary} onPress={() => {
            if (!scope) { onSelectLines(); return; }
            const out = spreadWordsEvenly(project, picked);
            apply((p) => spreadWordsEvenly(p, picked).project);
            done(`${out.spread ? `Spread the words of ${plural(out.spread, 'line')}.` : 'Nothing to spread.'}${out.skipped ? ` ${plural(out.skipped, 'line')} skipped: already word-synced or no start yet.` : ''}`);
          }}><Text style={styles.primaryText}>{scope ? 'Spread words' : 'Select lines'}</Text></Button>)}
        {section('gaps', 'arrow-forward-outline', 'Close gaps', 'Each line ends when the next one starts (not before a break).',
          <Button style={styles.primary} onPress={() => {
            if (!scope) { onSelectLines(); return; }
            const out = closeGaps(project, picked);
            apply((p) => closeGaps(p, picked).project);
            done(out.closed ? `Closed the gap after ${plural(out.closed, 'line')}.` : 'No gaps to close.');
          }}><Text style={styles.primaryText}>{scope ? 'Close gaps' : 'Select lines'}</Text></Button>)}
        {section('bulk', 'layers-outline', 'More for selected lines', 'Clear word timing, ad-libs, duet, delete.', !scope ? <SelectFirst label="Select lines" onSelect={onSelectLines} /> : <View style={styles.stack}>
          <Button style={styles.secondary} onPress={() => {
            apply((p) => clearWordTiming(p, picked));
            done(`Cleared the word timing of ${plural(picked.length, 'line')}. Sync them again in 2 · Words.`);
          }}><Ionicons name="refresh" size={18} color={Design.text} /><Text style={styles.buttonText}>Clear word timing</Text></Button>
          <View style={styles.row}>
            <Button style={[styles.secondary, styles.flex]} onPress={() => { apply((p) => setAdLibs(p, picked, true)); done(`${plural(picked.length, 'line')} made ad-libs.`); }}>
              <Text style={styles.buttonText}>Make ad-libs</Text></Button>
            <Button style={[styles.secondary, styles.flex]} onPress={() => { apply((p) => setAdLibs(p, picked, false)); done(`${plural(picked.length, 'line')} made main lines.`); }}>
              <Text style={styles.buttonText}>Make main lines</Text></Button>
          </View>
          <View style={styles.row}>
            <Button style={[styles.secondary, styles.flex]} onPress={() => { apply((p) => setDuet(p, picked, true)); done('Marked as duet: the other singer.'); }}
              disabled={!picked.some((i) => canBeDuet(project.lines[i]))}><Text style={styles.buttonText}>Duet: other singer</Text></Button>
            <Button style={[styles.secondary, styles.flex]} onPress={() => { apply((p) => setDuet(p, picked, false)); done('Back to the main singer.'); }}
              disabled={!picked.some((i) => canBeDuet(project.lines[i]))}><Text style={styles.buttonText}>Main singer</Text></Button>
          </View>
          <Button style={styles.secondary} onPress={() => Alert.alert(`Delete ${plural(picked.length, 'line')}?`, 'Undo brings them back.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Delete', style: 'destructive', onPress: () => { apply((p) => deleteLines(p, picked)); done(`Deleted ${plural(picked.length, 'line')}.`, { restructured: true }); } },
          ])}><Ionicons name="trash-outline" size={18} color="#FF93A4" /><Text style={[styles.buttonText, styles.danger]}>Delete lines</Text></Button>
        </View>)}
      </ScrollView>}
    </SafeAreaView>
  </GestureModal>;
}

/** A selected-lines tool with no (or the wrong number of) lines selected: its button picks them first. */
function SelectFirst({ label, onSelect }: { label: string; onSelect: () => void }) {
  return <View style={styles.stack}>
    <Text style={styles.hint}>Tap lines in the list to select them (hold one to select every line up to it), then Done brings you back here.</Text>
    <Button style={styles.primary} onPress={onSelect}><Ionicons name="checkbox-outline" size={18} color={Design.accentInk} /><Text style={styles.primaryText}>{label}</Text></Button>
  </View>;
}

function Check({ label, checked, onChange }: { label: string; checked: boolean; onChange: (value: boolean) => void }) {
  return <Button style={styles.checkRow} onPress={() => onChange(!checked)} accessibilityRole="checkbox" accessibilityState={{ checked }}>
    <Ionicons name={checked ? 'checkbox' : 'square-outline'} size={22} color={checked ? Design.accent : Design.muted} />
    <Text style={[styles.buttonText, styles.flex]}>{label}</Text>
  </Button>;
}

function ShiftTool({ onShift }: { onShift: (deltaMs: number) => void }) {
  const [text, setText] = useState('0.5');
  const amount = parseSignedTime(text);
  const valid = amount != null && amount !== 0;
  return <View style={styles.stack}>
    <TextInput style={styles.input} value={text} onChangeText={setText} keyboardType="numbers-and-punctuation" placeholder="0.5 (seconds), 250ms"
      placeholderTextColor={Design.muted} accessibilityLabel="How much to move, in seconds" />
    <View style={styles.row}>
      <Button style={[styles.secondary, styles.flex, !valid && styles.disabled]} disabled={!valid} onPress={() => onShift(-Math.abs(amount!))}>
        <Ionicons name="arrow-back" size={18} color={Design.text} /><Text style={styles.buttonText}>Earlier</Text></Button>
      <Button style={[styles.secondary, styles.flex, !valid && styles.disabled]} disabled={!valid} onPress={() => onShift(Math.abs(amount!))}>
        <Text style={styles.buttonText}>Later</Text><Ionicons name="arrow-forward" size={18} color={Design.text} /></Button>
    </View>
  </View>;
}

function TimeInput({ label, value, onChange, position }: { label: string; value: string; onChange: (value: string) => void; position: number }) {
  return <View style={styles.timeRow}>
    <Text style={[styles.hint, styles.timeLabel]}>{label}</Text>
    <TextInput style={[styles.input, styles.flex]} value={value} onChangeText={onChange} keyboardType="numbers-and-punctuation"
      placeholder="1:23.45" placeholderTextColor={Design.muted} accessibilityLabel={label} />
    <Button style={styles.chip} onPress={() => onChange(clock(position))} accessibilityLabel={`${label}: the song's position now`}>
      <Text style={styles.chipText}>Now</Text></Button>
  </View>;
}

function StretchTool({ position, onStretch }: { position: number; onStretch: (fromA: number, toA: number, fromB: number, toB: number) => void }) {
  const [fields, setFields] = useState(['', '', '', '']);
  const set = (i: number) => (value: string) => setFields((current) => current.map((old, k) => (k === i ? value : old)));
  const times = fields.map((value) => parseTimeInput(value));
  const ready = times.every((value) => value != null);
  return <View style={styles.stack}>
    <Text style={styles.hint}>Play to a line and press Now to use its time. What is at the first time moves to the second.</Text>
    <TimeInput label="Point 1 is at" value={fields[0]} onChange={set(0)} position={position} />
    <TimeInput label="should be at" value={fields[1]} onChange={set(1)} position={position} />
    <TimeInput label="Point 2 is at" value={fields[2]} onChange={set(2)} position={position} />
    <TimeInput label="should be at" value={fields[3]} onChange={set(3)} position={position} />
    <Button style={[styles.primary, !ready && styles.disabled]} disabled={!ready} onPress={() => onStretch(times[0]!, times[1]!, times[2]!, times[3]!)}>
      <Text style={styles.primaryText}>Stretch</Text></Button>
  </View>;
}

function FindTool({ scoped, onReplace }: { scoped: boolean; onReplace: (find: string, replace: string, options: { matchCase: boolean; wholeWord: boolean; onlySelected: boolean }) => void }) {
  const [find, setFind] = useState('');
  const [replace, setReplace] = useState('');
  const [matchCase, setMatchCase] = useState(false);
  const [wholeWord, setWholeWord] = useState(true);
  const [onlySelected, setOnlySelected] = useState(true);
  return <View style={styles.stack}>
    <TextInput style={styles.input} value={find} onChangeText={setFind} placeholder="Find" placeholderTextColor={Design.muted} autoCapitalize="none" autoCorrect={false} />
    <TextInput style={styles.input} value={replace} onChangeText={setReplace} placeholder="Replace with" placeholderTextColor={Design.muted} autoCapitalize="none" autoCorrect={false} />
    <Check label="Whole words only" checked={wholeWord} onChange={setWholeWord} />
    <Check label="Match capitals" checked={matchCase} onChange={setMatchCase} />
    {scoped ? <Check label="Only the selected lines" checked={onlySelected} onChange={setOnlySelected} /> : null}
    <Button style={[styles.primary, !find.trim() && styles.disabled]} disabled={!find.trim()}
      onPress={() => onReplace(find, replace, { matchCase, wholeWord, onlySelected: scoped && onlySelected })}>
      <Text style={styles.primaryText}>Replace all</Text></Button>
  </View>;
}

function BreaksTool({ onAdd }: { onAdd: (gapMs: number) => void }) {
  const [text, setText] = useState('8');
  const gap = parseSignedTime(text);
  const valid = gap != null && gap >= 3000;
  return <View style={styles.stack}>
    <View style={styles.timeRow}>
      <Text style={[styles.hint, styles.timeLabel]}>Gaps of at least</Text>
      <TextInput style={[styles.input, styles.flex]} value={text} onChangeText={setText} keyboardType="numbers-and-punctuation"
        accessibilityLabel="Shortest gap, in seconds" />
      <Text style={styles.hint}>seconds</Text>
    </View>
    {!valid ? <Text style={styles.hint}>At least 3 seconds (KineSync shows shorter gaps without a break).</Text> : null}
    <Button style={[styles.primary, !valid && styles.disabled]} disabled={!valid} onPress={() => onAdd(gap!)}><Text style={styles.primaryText}>Add breaks</Text></Button>
  </View>;
}

function JoinSyllablesTool({ onJoin }: { onJoin: (ms: number, keepCompounds: boolean) => void }) {
  const [text, setText] = useState('300');
  const [keepCompounds, setKeepCompounds] = useState(true);
  const typed = Math.round(Number(text));
  const ms = typed > 0 ? Math.min(2000, typed) : 0;
  return <View style={styles.stack}>
    <View style={styles.timeRow}>
      <Text style={[styles.hint, styles.timeLabel]}>Syllables under</Text>
      <TextInput style={[styles.input, styles.flex]} value={text} onChangeText={setText} keyboardType="numbers-and-punctuation"
        accessibilityLabel="Shortest syllable, in milliseconds" />
      <Text style={styles.hint}>ms</Text>
    </View>
    <Button style={styles.secondary} onPress={() => setKeepCompounds((on) => !on)} accessibilityRole="checkbox" accessibilityState={{ checked: keepCompounds }}>
      <Ionicons name={keepCompounds ? 'checkbox' : 'square-outline'} size={18} color={keepCompounds ? Design.accent : Design.text} />
      <Text style={[styles.buttonText, styles.flex]}>Keep English compound words split (some·thing, flat·line)</Text>
    </Button>
    {keepCompounds ? <Text style={styles.hint}>A split between two English words stays, and each side is joined on its own. A few ordinary words made of two words (car·pet, sea·son) keep their split too.</Text> : null}
    <Button style={[styles.primary, !ms && styles.disabled]} disabled={!ms} onPress={() => onJoin(ms, keepCompounds)}><Text style={styles.primaryText}>Join syllables</Text></Button>
  </View>;
}

function CheckTool({ project, onJump }: { project: StudioProject; onJump: (index: number) => void }) {
  const issues = useMemo(() => checkSong(project), [project]);
  if (!issues.length) return <Text style={styles.buttonText}>Nothing to look at: every line is synced and in order.</Text>;
  return <View style={styles.stack}>
    <Text style={styles.hint}>{issues.length} to look at. Tap one to go to its line.</Text>
    {issues.slice(0, 60).map((issue, i) => <Button key={`${issue.index}-${i}`} style={styles.issue} onPress={() => onJump(issue.index)}>
      <Text style={styles.issueLine} numberOfLines={1}>{project.lines[issue.index] ? lineText(project.lines[issue.index]) || '♪' : ''}</Text>
      <Text style={styles.hint}>{issue.message}</Text>
    </Button>)}
    {issues.length > 60 ? <Text style={styles.hint}>And {issues.length - 60} more.</Text> : null}
  </View>;
}

/**
 * "Remove syllables from words": every word split into syllables, most places
 * first; pick one to see each line it is split in (all ticked), untick the
 * lines where the split makes sense, and join it in the rest.
 */
function UnsplitTool({ project, onJoin, onResplit }: {
  project: StudioProject; onJoin: (shown: string, places: SplitWordPlace[]) => void;
  onResplit: (shown: string, places: SplitWordPlace[], positions: number[]) => void;
}) {
  const words = useMemo(() => splitWordsInSong(project), [project]);
  const [key, setKey] = useState<string | null>(null);
  /** The new split being edited: after which letters (null until a gap is tapped). */
  const [positions, setPositions] = useState<number[] | null>(null);
  /** The places left out ("line:from"); everything else is ticked. */
  const [unticked, setUnticked] = useState<Set<string>>(new Set());
  const word = key != null ? words.find((entry) => entry.key === key) : undefined;
  if (!words.length) return <Text style={styles.hint}>No words are split into syllables.</Text>;
  if (!word) {
    return <View style={styles.stack}>
      <Text style={styles.hint}>{plural(words.length, 'word')} split into syllables. Tap one.</Text>
      <ScrollView style={styles.wordList} nestedScrollEnabled contentContainerStyle={styles.stack}>
        {words.map((entry) => <Button key={entry.key} style={styles.issue} onPress={() => { setKey(entry.key); setUnticked(new Set()); setPositions(null); }}
          accessibilityLabel={`${entry.shown}, split in ${plural(entry.places.length, 'line')}`}>
          <View style={styles.timeRow}>
            <Text style={[styles.issueLine, styles.flex]}>{entry.shown}</Text>
            <Text style={styles.hint}>{plural(entry.places.length, 'line')}</Text>
            <Ionicons name="chevron-forward" size={16} color={Design.muted} />
          </View>
        </Button>)}
      </ScrollView>
    </View>;
  }
  const id = (place: SplitWordPlace) => `${place.line}:${place.from}`;
  const picked = word.places.filter((place) => !unticked.has(id(place)));
  // The word's letters, and where it is split now (in its first place) or in the edit.
  const letters = Array.from(word.shown.replace(/·/g, ''));
  const firstRow = project.lines[word.places[0].line];
  const current = firstRow ? splitPositions(firstRow, word.places[0]) : [];
  const shownPositions = positions ?? current;
  const toggle = (at: number) => setPositions((existing) => {
    const base = existing ?? current;
    return base.includes(at) ? base.filter((n) => n !== at) : [...base, at].sort((a, b) => a - b);
  });
  const changedSplit = positions != null && positions.join(',') !== current.join(',');
  return <View style={styles.stack}>
    <Button style={styles.chip} onPress={() => setKey(null)} accessibilityLabel="Back to the words">
      <Text style={styles.chipText}>‹ All words</Text>
    </Button>
    <Text style={styles.hint}>“{word.shown}” is split in these lines. Untick the ones where the split should stay.</Text>
    <ScrollView style={styles.wordList} nestedScrollEnabled contentContainerStyle={styles.stack}>
      {word.places.map((place) => {
        const row = project.lines[place.line];
        const on = !unticked.has(id(place));
        return <Check key={id(place)} label={row ? lineText(row) : ''} checked={on} onChange={(value) => setUnticked((current) => {
          const next = new Set(current);
          if (value) next.delete(id(place)); else next.add(id(place));
          return next;
        })} />;
      })}
    </ScrollView>
    <Text style={styles.hint}>Edit the split: tap between two letters to add or remove a split.</Text>
    <View style={styles.letterRow}>
      {letters.map((letter, k) => <View key={k} style={styles.letterCell}>
        {k > 0 ? <Button style={[styles.letterGap, shownPositions.includes(k) && styles.letterGapOn]} onPress={() => toggle(k)}
          accessibilityLabel={`${shownPositions.includes(k) ? 'Remove the split' : 'Split'} after ${letters[k - 1]}`}>
          <Text style={styles.letterDot}>{shownPositions.includes(k) ? '·' : ' '}</Text></Button> : null}
        <Text style={styles.letter}>{letter}</Text>
      </View>)}
    </View>
    <Button style={[styles.primary, (!picked.length || !changedSplit || !shownPositions.length) && styles.disabled]} disabled={!picked.length || !changedSplit || !shownPositions.length}
      onPress={() => { onResplit(word.shown, picked, shownPositions); setKey(null); setUnticked(new Set()); setPositions(null); }}>
      <Text style={styles.primaryText}>Use this split{picked.length ? ` (${plural(picked.length, 'line')})` : ''}</Text>
    </Button>
    <Button style={[styles.secondary, !picked.length && styles.disabled]} disabled={!picked.length}
      onPress={() => { onJoin(word.shown, picked); setKey(null); setUnticked(new Set()); setPositions(null); }}>
      <Text style={styles.buttonText}>Remove syllables{picked.length ? ` (${plural(picked.length, 'line')})` : ''}</Text>
    </Button>
  </View>;
}

/** Commands typed this session, newest first (kept while the app is open). */
let recentCommands: string[] = [];
const rememberCommands = (entries: string[]) => {
  recentCommands = [...entries, ...recentCommands.filter((entry) => !entries.includes(entry))].slice(0, 10);
  return recentCommands;
};

type Done = (message: string, options?: { restructured?: boolean }) => void;

/**
 * The command box (lib/sync-studio/commands.ts): type what to change, like
 * "lines 3-7: shift +0.25s", one command per line. Suggestions for what can
 * come next show as you type, grouped (tap one to put it in). The lines a
 * command reaches show as soon as its lines part is typed, and once it is
 * whole, what each line gets. Several commands run one after another, each
 * its own undo step; the first Undo after them asks whether to undo them all.
 */
function CommandTool({ project, selection, language, apply, applySteps, done }: {
  project: StudioProject; selection: number[]; language: SyllableLanguage; apply: Apply; applySteps: ApplySteps; done: Done;
}) {
  const [text, setText] = useState('');
  const [cursor, setCursor] = useState(0);
  const input = useRef<TextInput>(null);
  const [recent, setRecent] = useState(recentCommands);
  /** Typing a command, or asking Gemini for some in plain words. */
  const [asking, setAsking] = useState(false);
  const [help, setHelp] = useState(false);
  const context = useMemo(() => ({ selection, language }), [selection, language]);
  const steps = useMemo(() => scriptLines(text), [text]);
  const script = useMemo(() => (steps.length ? previewScript(project, text, context) : null), [project, text, context, steps.length]);
  const { suggestions } = completeAt(text, cursor);
  const single = steps.length === 1;

  const put = (next: string, at = next.length) => {
    setText(next);
    setCursor(at);
    // Move the caret to where the text was put in (after React sets the text).
    requestAnimationFrame(() => input.current?.setSelection?.(at, at));
  };
  const run = () => {
    if (!script?.ok) return;
    const before = project.lines.length;
    if (script.steps.length === 1) {
      let message = '';
      let after = before;
      apply((p) => {
        const out = runCommand(p, script.steps[0].text, context);
        message = out.ok ? out.message : out.error;
        after = out.ok ? out.project.lines.length : before;
        return out.ok ? out.project : p;
      });
      // Lines added or removed: a selection by row would point at other lines now.
      done(message, { restructured: after !== before });
    } else {
      const out = applySteps(scriptEdits(text, context));
      done(`Ran ${script.steps.length} commands (${plural(out.steps, 'undo step')}): ${script.steps.map((step) => step.message).join(' ')}`,
        { restructured: (out.project?.lines.length ?? before) !== before });
    }
    setRecent(rememberCommands(script.steps.map((step) => step.text)));
    put('');
  };
  // Suggestions by group (timing, text, ...), each group under its name.
  const hints = suggestions.filter((suggestion) => suggestion.hint);
  const picks = suggestions.filter((suggestion) => !suggestion.hint);
  const groups = COMMAND_GROUPS.map((group) => ({ group, items: picks.filter((suggestion) => suggestion.group === group) })).filter((entry) => entry.items.length);
  const ungrouped = picks.filter((suggestion) => !suggestion.group);
  const grouped = groups.length > 1;
  const chip = (suggestion: Suggestion) => <Button key={`${suggestion.group}-${suggestion.label}`} style={styles.chip}
    onPress={() => { const out = applySuggestionAt(text, cursor, suggestion); put(out.text, out.cursor); }}
    accessibilityLabel={`${suggestion.label}: ${suggestion.detail}`}>
    <Text style={styles.chipText}>{suggestion.label}</Text>
  </Button>;
  const firstStep = script?.steps[0];

  return <View style={styles.commandCard}>
    <View style={styles.timeRow}>
      <Text style={styles.cardTitle}>Command</Text>
      <Button style={styles.infoButton} onPress={() => setHelp(true)} accessibilityLabel="How commands work, with examples" hitSlop={8}>
        <Ionicons name="information-circle-outline" size={20} color={Design.muted} /></Button>
      <View style={styles.flex} />
      <Button style={[styles.chip, styles.modeChip, !asking && styles.chipAccent]} onPress={() => setAsking(false)} accessibilityState={{ selected: !asking }}>
        <Text style={styles.chipText}>Type</Text></Button>
      <Button style={[styles.chip, styles.modeChip, styles.askChip, asking && styles.chipAccent]} onPress={() => setAsking(true)} accessibilityState={{ selected: asking }}>
        <Ionicons name="sparkles-outline" size={14} color={Design.text} /><Text style={styles.chipText} numberOfLines={1}>Ask Gemini</Text></Button>
    </View>
    <CommandHelp open={help} onClose={() => setHelp(false)}
      onPick={(example) => { setHelp(false); setAsking(false); put(text.trim() ? `${text.replace(/\s+$/, '')}\n${example}` : example); }} />
    {asking ? <AskGemini project={project} context={context} apply={apply} done={done}
      onEdit={(command) => { put(command); setAsking(false); }} /> : <>
    <TextInput ref={input} style={[styles.input, styles.commandInput]} value={text} multiline
      onChangeText={(next) => { setText(next); }}
      onSelectionChange={(event) => setCursor(event.nativeEvent.selection.end)}
      placeholder={'lines 3-7: shift +0.25s\n(one command per line)'} placeholderTextColor={Design.muted} autoCapitalize="none" autoCorrect={false}
      spellCheck={false} textAlignVertical="top" accessibilityLabel="Commands, one per line" />
    {hints.map((hint) => <Text key={hint.label} style={styles.hint}>{hint.label}</Text>)}
    {grouped ? groups.map(({ group, items }) => <View key={group} style={styles.stack}>
      <Text style={styles.groupLabel}>{group}</Text>
      <View style={styles.row}>{items.map(chip)}</View>
    </View>) : picks.length ? <View style={styles.row}>{[...groups.flatMap((entry) => entry.items), ...ungrouped].map(chip)}</View> : null}
    {single && firstStep ? <StepPreview step={firstStep} project={project} /> : null}
    {script && steps.length > 1 ? <View style={styles.stack}>
      {script.steps.map((step, i) => <View key={`${i}-${step.text}`} style={styles.issue}>
        <Text style={styles.commandText}>{i + 1}. {step.text}</Text>
        <StepPreview step={step} project={project} />
      </View>)}
    </View> : null}
    <Button style={[styles.primary, !script?.ok && styles.disabled]} disabled={!script?.ok} onPress={run}>
      <Text style={styles.primaryText}>{steps.length > 1 ? `Run ${steps.length} commands` : 'Run'}</Text></Button>
    {!text && recent.length ? <View style={styles.stack}>
      <Text style={styles.hint}>Recent (tap to put it in)</Text>
      {recent.map((entry) => <Button key={entry} style={styles.issue} onPress={() => put(entry)}><Text style={styles.commandText}>{entry}</Text></Button>)}
    </View> : null}
    {!text && !recent.length ? <Text style={styles.hint}>Tap ⓘ for how commands work and examples to try.</Text> : null}
    </>}
  </View>;
}

/** One command's lines affected (and what each gets), or the lines its lines part reaches so far, or what is wrong. */
function StepPreview({ step, project }: { step: ScriptStep; project: StudioProject }) {
  if (step.preview.ok && step.changes) {
    return <LinesAffected label={`Lines affected: ${step.preview.summary}`} project={project} lines={step.preview.lines} changes={step.changes} />;
  }
  const error = step.preview.ok ? '' : step.preview.error;
  return <>
    {step.target?.ok ? <LinesAffected label={`Lines affected: ${step.target.summary}`} project={project} lines={step.target.lines} /> : null}
    {step.target?.ok && /^Unfinished/.test(error) ? <Text style={styles.hint}>Then pick what to do with them.</Text>
      : <Text style={step.blocked ? styles.hint : styles.commandError}>{error}</Text>}
  </>;
}

/** "Lines affected": tap to see each line, and once the command is whole, what it gets. */
function LinesAffected({ label, project, lines, changes }: { label: string; project: StudioProject; lines: number[]; changes?: LineChange[] }) {
  const [open, setOpen] = useState(false);
  const byLine = new Map((changes ?? []).map((change) => [change.n - 1, change]));
  return <View style={styles.affected}>
    <Button style={styles.affectedHeader} onPress={() => setOpen((value) => !value)} accessibilityState={{ expanded: open }} accessibilityLabel={label}>
      <Text style={[styles.affectedLabel, styles.flex]}>{label}</Text>
      <Ionicons name={open ? 'chevron-up' : 'chevron-down'} size={16} color={Design.muted} />
    </Button>
    {open ? <ScrollView style={styles.affectedList} nestedScrollEnabled>
      {lines.map((index) => {
        const change = byLine.get(index);
        const row = project.lines[index];
        return <View key={index} style={styles.affectedRow}>
          <Text style={styles.commandText} numberOfLines={2}>{index + 1} · {change?.before ?? (row ? lineText(row) || '♪' : '')}</Text>
          {change?.after ? <Text style={styles.affectedChange} numberOfLines={2}>→ {change.after}</Text> : null}
          {change?.changes.length ? <Text style={styles.affectedChange}>{change.changes.join(' · ')}</Text> : null}
        </View>;
      })}
    </ScrollView> : null}
  </View>;
}

/** How commands work, with examples by group: tap one to put it in the box. */
function CommandHelp({ open, onClose, onPick }: { open: boolean; onClose: () => void; onPick: (example: string) => void }) {
  return <GestureModal visible={open} animationType="slide" onRequestClose={onClose}>
    <SafeAreaView style={styles.screen} edges={['top', 'bottom', 'left', 'right']}>
      <View style={styles.header}>
        <Text style={[styles.title, styles.flex]}>Commands</Text>
        <Button style={styles.chip} onPress={onClose} accessibilityLabel="Close"><Text style={styles.chipText}>Done</Text></Button>
      </View>
      <ScrollView contentContainerStyle={styles.helpContent}>
        <Text style={styles.commandText}>[words of] lines [filters] : action</Text>
        <Text style={styles.helpText}>
          A command says which lines to change, then a colon, then what to do. Line numbers are the numbers on the rows in the list, from 1.
          Capitals do not matter. Nothing changes until you press Run, and Undo takes it back.
        </Text>
        <Text style={styles.groupLabel}>Which lines</Text>
        <Text style={styles.helpText}>
          all lines · lines 3-7 · lines 1, 4, 9-12 · line 12 · selected lines · marked lines (the ones marked to fix) · main lines · ad-libs ·
          duet lines · unsynced lines. Lines *5* means every line with line 5&apos;s text (*5 up to it, 5* from it on).
        </Text>
        <Text style={styles.groupLabel}>Filters and words</Text>
        <Text style={styles.helpText}>
          After the lines: containing &quot;baby&quot;, matching /pattern/, with last word under 350ms. Before them, to work on words:
          first word of, last word of, word 2 of, words &quot;yeah&quot; in, every word of.
        </Text>
        <Text style={styles.groupLabel}>Several at once</Text>
        <Text style={styles.helpText}>
          Put one command on each line and Run does them in order, each on the song as the ones before it leave it. Every command shows
          its lines affected and what each line gets. The first Undo afterwards asks whether to undo all of them or just the last one.
          Lines starting with # are notes.
        </Text>
        <Text style={styles.helpText}>As you type, the suggestions show what can come next. Tap one to put it in. Tap an example to try it:</Text>
        {COMMAND_EXAMPLE_GROUPS.map(({ group, examples }) => <View key={group} style={styles.stack}>
          <Text style={styles.groupLabel}>{group}</Text>
          {examples.map((example) => <Button key={example} style={styles.issue} onPress={() => onPick(example)} accessibilityLabel={`Use: ${example}`}>
            <Text style={styles.commandText}>{example}</Text></Button>)}
        </View>)}
      </ScrollView>
    </SafeAreaView>
  </GestureModal>;
}

/**
 * "Ask Gemini" (lib/sync-studio/ask-gemini.ts): say the change in plain
 * words, Gemini answers with commands, and each shows what it reaches before
 * anything changes. Run one, run them all (one undo step), or Edit one in the
 * command box. Gemini gets the lines' text, numbers and start times, never audio.
 */
function AskGemini({ project, context, apply, done, onEdit }: {
  project: StudioProject; context: { selection: number[]; language: SyllableLanguage }; apply: Apply;
  done: (message: string, options?: { restructured?: boolean }) => void; onEdit: (command: string) => void;
}) {
  const [request, setRequest] = useState('');
  const [busy, setBusy] = useState(false);
  const [answer, setAnswer] = useState<AskResult | null>(null);
  const [problem, setProblem] = useState('');
  const ask = async () => {
    if (busy || !request.trim()) return;
    setBusy(true);
    setProblem('');
    setAnswer(null);
    try {
      const settings = await getMobileLyricsSettings().catch(() => null);
      const key = String(settings?.geminiApiKey || process.env.EXPO_PUBLIC_GEMINI_API_KEY || '').trim();
      if (!key) throw new Error('Needs a Gemini API key on this phone: Settings > Gemini API Key (the one used for translations).');
      setAnswer(await askForCommands(project, request, geminiOverHttp(key), context));
    } catch (error) {
      setProblem(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };
  const runSome = (texts: string[]) => {
    let result: ReturnType<typeof runCommands> | null = null;
    let restructured = false;
    apply((p) => {
      result = runCommands(p, texts, context, runCommand);
      restructured = result.project.lines.length !== p.lines.length;
      return result.project;
    });
    const out = result as ReturnType<typeof runCommands> | null;
    if (!out) return;
    done([...out.done, ...out.failed.map((entry) => `Skipped ${entry}`)].join(' '), { restructured });
    // The previews are for the song as it was: ask again for more.
    setAnswer(null);
  };
  const runnable = answer?.commands.filter((entry) => entry.preview.ok).map((entry) => entry.text) ?? [];
  return <View style={styles.stack}>
    <TextInput style={[styles.input, styles.askInput]} value={request} onChangeText={setRequest} multiline
      placeholder={'Say what to change, like: make every "yeah" in the chorus an ad-lib, and move the second verse a quarter second later'}
      placeholderTextColor={Design.muted} accessibilityLabel="What to change, in plain words" />
    <Button style={[styles.primary, (busy || !request.trim()) && styles.disabled]} disabled={busy || !request.trim()} onPress={() => void ask()}>
      <Ionicons name="sparkles" size={16} color={Design.accentInk} /><Text style={styles.primaryText}>{busy ? 'Asking Gemini…' : 'Ask'}</Text></Button>
    {problem ? <Text style={styles.commandError}>{problem}</Text> : null}
    {answer ? <View style={styles.stack}>
      {answer.note ? <Text style={styles.hint}>{answer.note}</Text> : null}
      {!answer.commands.length ? <Text style={styles.hint}>No commands. Try saying it another way.</Text> : null}
      {answer.commands.map((entry, i) => <View key={`${i}-${entry.text}`} style={styles.issue}>
        <Text style={styles.commandText}>{entry.text}</Text>
        {entry.preview.ok
          ? <Text style={styles.hint}>Reaches {entry.preview.summary}: lines {entry.preview.lines.slice(0, 8).map((index) => index + 1).join(', ')}{entry.preview.lines.length > 8 ? '…' : ''}</Text>
          : <Text style={styles.commandError}>{entry.preview.error}</Text>}
        <View style={styles.row}>
          <Button style={styles.chip} onPress={() => onEdit(entry.text)}><Text style={styles.chipText}>Edit</Text></Button>
          {entry.preview.ok ? <Button style={styles.chip} onPress={() => runSome([entry.text])}><Text style={styles.chipText}>Run</Text></Button> : null}
        </View>
      </View>)}
      {runnable.length > 1 ? <Button style={styles.primary} onPress={() => runSome(runnable)}>
        <Text style={styles.primaryText}>Run all {runnable.length} (one undo)</Text></Button> : null}
    </View> : <Text style={styles.hint}>Gemini gets the lines&apos; text, numbers and start times (never the song), and answers with commands. Nothing changes until you run them.</Text>}
  </View>;
}

const seconds = (ms: number) => `${(ms / 1000).toFixed(2)} s`;
/** Start and end −0.10 / +0.10 in the last words' list. */
const STEP_MS = 100;

/**
 * The last word's start, earlier or later: never before the word before it
 * starts, and never so late that the word is shorter than a sliver (its end stays).
 */
function moveLastWordStart(project: StudioProject, index: number, unit: number, ms: number) {
  const row = project.lines[index];
  const word = row?.words[unit];
  if (!word || word.start == null) return project;
  const floor = (row.words[unit - 1]?.start ?? -Infinity) + 60;
  const ceiling = word.end != null ? word.end - 60 : Infinity;
  const start = Math.max(0, floor, Math.min(ceiling, word.start + ms));
  return start === word.start ? project : setWordTiming(project, index, unit, { start });
}

/** A number of milliseconds with − and +, typed or stepped. */
function MsField({ label, value, step, min, max, onChange }: { label: string; value: number; step: number; min: number; max: number; onChange: (value: number) => void }) {
  const [text, setText] = useState<string | null>(null);
  const commit = () => {
    if (text == null) return;
    const parsed = Number(text.replace(/[^0-9-]/g, ''));
    setText(null);
    if (text.trim() && Number.isFinite(parsed)) onChange(Math.min(max, Math.max(min, Math.round(parsed))));
  };
  return <View style={styles.timeRow}>
    <Text style={[styles.hint, styles.flex]}>{label}</Text>
    <Button style={styles.chip} onPress={() => onChange(Math.max(min, value - step))} accessibilityLabel={`${label}: less`}><Text style={styles.chipText}>−</Text></Button>
    <TextInput style={[styles.input, styles.msInput]} value={text ?? String(value)} onFocus={() => setText(String(value))} onChangeText={setText}
      onSubmitEditing={commit} onBlur={commit} keyboardType="numbers-and-punctuation" selectTextOnFocus accessibilityLabel={`${label}, in milliseconds`} />
    <Text style={styles.hint}>ms</Text>
    <Button style={styles.chip} onPress={() => onChange(Math.min(max, value + step))} accessibilityLabel={`${label}: more`}><Text style={styles.chipText}>+</Text></Button>
  </View>;
}

/**
 * "Fix instant last words": the last words (or syllables) shorter than a
 * threshold you set, then a natural length for all of them, a fixed amount
 * more on all their ends or on their lines' ends, or each one in a list to
 * hear and nudge.
 */
function LastWordsTool({ project, scope, apply, done, onHear }: {
  project: StudioProject; scope: number[] | null; apply: Apply; done: (message: string) => void; onHear: (start: number, end: number) => void;
}) {
  const [threshold, setThreshold] = useState(INSTANT_MS);
  const [wordMore, setWordMore] = useState(200);
  const [lineMore, setLineMore] = useState(500);
  /** The lines in the list, kept while it is open, so a word you lengthen does not drop out of it. */
  const [listing, setListing] = useState<number[] | null>(null);
  const found = instantLastWordLines(project, scope, threshold);
  const none = !found.length;
  /**
   * End +0.10 on one word. With no room left before the next line, ask:
   * start the next line later to make room, or let this word run over it.
   */
  const longer = (index: number) => {
    const room = lastWordRoom(project, index);
    if (room >= STEP_MS) { apply((p) => extendLastWords(p, [index], STEP_MS).project); return; }
    Alert.alert('The next line starts right after this word',
      'Make room by starting the next line later, or let this word run over the next line (both are lit for a moment).',
      [{ text: 'Cancel', style: 'cancel' },
        { text: 'Let it overlap', onPress: () => apply((p) => extendLastWords(p, [index], STEP_MS, { overlap: true }).project) },
        { text: 'Move the next line later', onPress: () => apply((p) => extendLastWords(pushNextLine(p, index, STEP_MS - room), [index], STEP_MS).project) }]);
  };
  return <View style={styles.stack}>
    <MsField label="Last words shorter than" value={threshold} step={50} min={50} max={2000} onChange={setThreshold} />
    <Text style={styles.hint}>{found.length ? `${plural(found.length, 'line')} found.` : 'None found. Raise the threshold to find more.'}</Text>
    <Button style={[styles.primary, none && styles.disabled]} disabled={none} onPress={() => {
      const out = fixLastWords(project, found, threshold);
      apply((p) => fixLastWords(p, found, threshold).project);
      done(`Gave the last word of ${plural(out.fixed, 'line')} a natural length (from each line's pace). Undo takes it back.`);
    }}><Text style={styles.primaryText}>Natural length for all</Text></Button>
    <MsField label="Add to their last words' ends" value={wordMore} step={50} min={10} max={3000} onChange={setWordMore} />
    <Button style={[styles.secondary, none && styles.disabled]} disabled={none} onPress={() => {
      const out = extendLastWords(project, found, wordMore);
      apply((p) => extendLastWords(p, found, wordMore).project);
      done(`Added up to ${seconds(wordMore)} to the last word of ${plural(out.changed, 'line')} (never into the next line).`);
    }}><Text style={styles.buttonText}>Lengthen all last words</Text></Button>
    <MsField label="Add to their lines' ends" value={lineMore} step={50} min={10} max={5000} onChange={setLineMore} />
    <Button style={[styles.secondary, none && styles.disabled]} disabled={none} onPress={() => {
      const out = extendLineEnds(project, found, lineMore);
      apply((p) => extendLineEnds(p, found, lineMore).project);
      done(`Added up to ${seconds(lineMore)} to the end of ${plural(out.changed, 'line')} (up to where the next line starts). The words stay.`);
    }}><Text style={styles.buttonText}>Lengthen all lines</Text></Button>
    <Button style={[styles.secondary, none && !listing && styles.disabled]} disabled={none && !listing} onPress={() => setListing((open) => (open ? null : found))}
      accessibilityState={{ expanded: Boolean(listing) }}>
      <Ionicons name={listing ? 'chevron-up' : 'list-outline'} size={18} color={Design.text} />
      <Text style={styles.buttonText}>{listing ? 'Hide the list' : 'Hear and adjust each'}</Text>
    </Button>
    {listing ? listing.map((index) => {
      const row = project.lines[index];
      // The line's last word (and its syllables), however long it is now.
      const units = instantLastUnits(project, index, Number.MAX_SAFE_INTEGER);
      if (!row || !units) return null;
      const last = row.words[units.to];
      const first = row.words[units.from];
      const start = first.start ?? 0;
      const end = last.end ?? start;
      const before = row.words.slice(0, units.from).map((word) => word.text).join('').trim();
      const word = row.words.slice(units.from).map((unit) => unit.text.trim()).join('·');
      const lineStart = lineStartOf(row) ?? start;
      const lineEnd = rowEnd(row) ?? end;
      return <View key={row.id} style={styles.issue}>
        <Text style={styles.issueLine} numberOfLines={2}>{before ? `${before} ` : ''}<Text style={styles.lastWord}>{word}</Text></Text>
        <Text style={styles.hint}>Last word {clock(start)} → {clock(end)} ({seconds(end - start)})</Text>
        <View style={styles.row}>
          <Button style={styles.chip} onPress={() => onHear(start, Math.max(start + 100, end))} accessibilityLabel={`Hear ${word}`}>
            <Text style={styles.chipText}>▶ Hear it</Text></Button>
          <Button style={styles.chip} onPress={() => apply((p) => moveLastWordStart(p, index, units.from, -STEP_MS))}>
            <Text style={styles.chipText}>Start −0.10</Text></Button>
          <Button style={styles.chip} onPress={() => apply((p) => moveLastWordStart(p, index, units.from, STEP_MS))}>
            <Text style={styles.chipText}>Start +0.10</Text></Button>
          <Button style={styles.chip} onPress={() => apply((p) => setWordTiming(p, index, units.to, { end: Math.max(start + 60, end - STEP_MS) }))}>
            <Text style={styles.chipText}>End −0.10</Text></Button>
          <Button style={styles.chip} onPress={() => longer(index)}>
            <Text style={styles.chipText}>End +0.10</Text></Button>
        </View>
        {/* The line's own start and end (its words stay), and hearing the whole line. */}
        <Text style={styles.hint}>Line {clock(lineStart)} → {clock(lineEnd)}</Text>
        <View style={styles.row}>
          <Button style={styles.chip} onPress={() => onHear(lineStart, Math.max(lineStart + 100, lineEnd))} accessibilityLabel="Hear the whole line">
            <Text style={styles.chipText}>▶ Hear line</Text></Button>
          <Button style={styles.chip} onPress={() => apply((p) => nudgeLineEdge(p, index, 'start', -STEP_MS))}><Text style={styles.chipText}>Start −0.10</Text></Button>
          <Button style={styles.chip} onPress={() => apply((p) => nudgeLineEdge(p, index, 'start', STEP_MS))}><Text style={styles.chipText}>Start +0.10</Text></Button>
          <Button style={styles.chip} onPress={() => apply((p) => nudgeLineEdge(p, index, 'end', -STEP_MS))}><Text style={styles.chipText}>End −0.10</Text></Button>
          <Button style={styles.chip} onPress={() => apply((p) => nudgeLineEdge(p, index, 'end', STEP_MS))}><Text style={styles.chipText}>End +0.10</Text></Button>
        </View>
      </View>;
    }) : null}
  </View>;
}

function CombineTool({ onCombine }: { onCombine: (comma: boolean) => void }) {
  const [comma, setComma] = useState(false);
  return <View style={styles.stack}>
    <Text style={styles.hint}>The later lines’ first words lose their capital (not “I”).</Text>
    <Check label="Add “,” where the lines meet" checked={comma} onChange={setComma} />
    <Button style={styles.primary} onPress={() => onCombine(comma)}><Text style={styles.primaryText}>Combine</Text></Button>
  </View>;
}

function SplitTool({ project, index, onSplit }: { project: StudioProject; index: number | undefined; onSplit: (word: number, capitalize: boolean) => void }) {
  const [word, setWord] = useState<number | null>(null);
  const [capitalize, setCapitalize] = useState(true);
  useEffect(() => setWord(null), [index]);
  const row = index != null ? project.lines[index] : undefined;
  if (!row || row.instrumental || row.words.length < 2) return <Text style={styles.hint}>This line has nothing to split.</Text>;
  return <View style={styles.stack}>
    <Text style={styles.hint}>Tap the word the new line starts with.</Text>
    <View style={styles.row}>
      {row.words.map((entry, i) => i === 0 ? <View key={i} style={[styles.chip, styles.disabled]}><Text style={styles.chipText}>{entry.text.trim()}</Text></View>
        : <Button key={i} style={[styles.chip, word === i && styles.chipAccent]} onPress={() => setWord(i)} accessibilityState={{ selected: word === i }}>
          <Text style={styles.chipText}>{word === i ? '| ' : ''}{entry.text.trim()}</Text></Button>)}
    </View>
    <Check label="Capitalise the new line’s first word" checked={capitalize} onChange={setCapitalize} />
    <Button style={[styles.primary, word == null && styles.disabled]} disabled={word == null} onPress={() => word != null && onSplit(word, capitalize)}>
      <Text style={styles.primaryText}>Split here</Text></Button>
  </View>;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: Design.background },
  flex: { flex: 1 },
  header: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 12, paddingVertical: 6 },
  iconButton: { width: 44, height: 44, borderRadius: 14, alignItems: 'center', justifyContent: 'center' },
  title: { color: Design.text, fontSize: 20, fontWeight: '700' },
  content: { paddingHorizontal: 16, paddingBottom: 40, gap: 10 },
  selection: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 12, borderRadius: 16, backgroundColor: 'rgba(255,255,255,0.05)', borderWidth: 1, borderColor: Design.border },
  result: { color: Design.accent, fontSize: 13, lineHeight: 18 },
  group: { color: Design.muted, fontSize: 12, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.6, marginTop: 10 },
  card: { borderRadius: 18, backgroundColor: Design.surface, borderWidth: 1, borderColor: Design.border, overflow: 'hidden' },
  cardHead: { flexDirection: 'row', alignItems: 'center', gap: 12, padding: 14 },
  cardTitle: { color: Design.text, fontSize: 15, fontWeight: '700' },
  cardBody: { paddingHorizontal: 14, paddingBottom: 14, gap: 8 },
  hint: { color: Design.muted, fontSize: 12, lineHeight: 17 },
  wordList: { maxHeight: 300 },
  letterRow: { flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'center', paddingVertical: 8 },
  letterCell: { flexDirection: 'row', alignItems: 'center' },
  letter: { color: Design.text, fontSize: 26, fontWeight: '800' },
  letterGap: { width: 18, height: 40, alignItems: 'center', justifyContent: 'center', borderRadius: 6 },
  letterGapOn: { backgroundColor: 'rgba(168,240,207,0.18)' },
  letterDot: { color: Design.accent, fontSize: 24, fontWeight: '900' },
  commandCard: { gap: 8, padding: 12, borderRadius: 18, backgroundColor: Design.surface, borderWidth: 1, borderColor: Design.accent },
  commandInput: { fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontSize: 14 },
  commandText: { color: Design.text, fontFamily: Platform.OS === 'ios' ? 'Menlo' : 'monospace', fontSize: 13 },
  askInput: { minHeight: 72, textAlignVertical: 'top' },
  commandError: { color: '#FFB4A8', fontSize: 13, lineHeight: 18 },
  msInput: { width: 72, textAlign: 'center', paddingVertical: 6 },
  lastWord: { color: Design.accent, fontWeight: '800' },
  stack: { gap: 8 },
  row: { flexDirection: 'row', gap: 8, alignItems: 'center', flexWrap: 'wrap' },
  timeRow: { flexDirection: 'row', gap: 8, alignItems: 'center' },
  timeLabel: { width: 96 },
  primary: { minHeight: 46, paddingHorizontal: 14, borderRadius: 15, backgroundColor: Design.accent, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 },
  primaryText: { color: Design.accentInk, fontSize: 14, fontWeight: '700' },
  secondary: { minHeight: 46, paddingHorizontal: 14, borderRadius: 15, backgroundColor: 'rgba(255,255,255,0.06)', borderWidth: 1, borderColor: Design.border, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 },
  buttonText: { color: Design.text, fontSize: 14, fontWeight: '600' },
  danger: { color: '#FF93A4' },
  chip: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.08)' },
  chipAccent: { backgroundColor: 'rgba(168,240,207,0.25)' },
  chipText: { color: Design.text, fontSize: 13, fontWeight: '600' },
  modeChip: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 6, flexShrink: 0, minHeight: 36 },
  askChip: { paddingHorizontal: 16 },
  infoButton: { padding: 2 },
  groupLabel: { color: Design.muted, fontSize: 11, fontWeight: '700', letterSpacing: 0.6, textTransform: 'uppercase' },
  affected: { borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.04)' },
  affectedHeader: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingVertical: 8, paddingHorizontal: 10 },
  affectedLabel: { color: Design.text, fontSize: 13, fontWeight: '600' },
  affectedList: { maxHeight: 260, paddingHorizontal: 10, paddingBottom: 6 },
  affectedRow: { paddingVertical: 6, gap: 2, borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: 'rgba(255,255,255,0.1)' },
  affectedChange: { color: Design.accent, fontSize: 12, lineHeight: 16 },
  helpContent: { padding: 16, gap: 10, paddingBottom: 40 },
  helpText: { color: Design.text, fontSize: 14, lineHeight: 20 },
  checkRow: { flexDirection: 'row', alignItems: 'center', gap: 10, paddingVertical: 8 },
  input: { minHeight: 46, paddingHorizontal: 13, paddingVertical: 10, color: Design.text, fontSize: 15, backgroundColor: 'rgba(3,8,15,0.4)', borderRadius: 12, borderWidth: 1, borderColor: 'rgba(255,255,255,0.12)' },
  editBody: { paddingHorizontal: 16, paddingBottom: 12, gap: 10 },
  editor: { flex: 1, fontSize: 16, lineHeight: 24 },
  issue: { paddingVertical: 8, paddingHorizontal: 10, borderRadius: 12, backgroundColor: 'rgba(255,255,255,0.04)', gap: 2 },
  issueLine: { color: Design.text, fontSize: 14, fontWeight: '600' },
  disabled: { opacity: 0.4 },
});
