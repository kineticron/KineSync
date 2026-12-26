/**
 * "Ask Gemini" in Sync Studio's command box: a request in plain words ("make
 * every yeah in the chorus an ad-lib") becomes commands in the command
 * language (lib/sync-studio/commands.ts). Gemini sees the request, the
 * command language and the song's lines (numbers, text, kind and start
 * times), never audio, and answers only with commands. Every command it
 * gives is checked by the same parser as a typed one, a command that does not
 * parse goes back once with what is wrong, and nothing runs until you choose
 * to: the commands come back for the box, with their previews.
 *
 * No network code of its own: `send` asks Gemini (the phone calls it with the
 * phone's key, the Desktop Bridge through its main process with the bridge's
 * key), so this file is pure and tested with a stand-in.
 */
import { previewCommand, type CommandContext, type CommandPreview } from '@/lib/sync-studio/commands';
import { isLineWordSynced, lineText, rowStart, type StudioProject } from '@/lib/sync-studio/engine';

/** Ask one model: the request body for generateContent, the answer's text. */
export type GeminiSend = (model: string, body: unknown) => Promise<string>;

/** A fast model first, then a stronger one if the first fails. */
export const ASK_MODELS = ['gemini-3.5-flash', 'gemini-3.1-flash-lite'];
/** Lines sent at most (a song is rarely longer). */
const MAX_LINES = 400;

const GUIDE = `You turn a request about a song's synced lyrics into commands for a lyrics editor.
Answer only with commands in this language, one per entry, each exactly:
  [word part of] lines [filters] : action
Lines (numbers are the "n" of the lines you are given):
  all lines | lines 3-7 | lines 1, 4, 9-12 | line 12 | selected lines | main lines | ad-libs | duet lines | unsynced lines | marked lines (marked to fix, same as flagged lines)
  lines *5* = every line with the same text as line 5, *5 = those up to line 5, 5* = those from line 5 on (line 5 included). Use these for choruses and repeated lines.
Filters (optional, any number): containing "text" | matching /regex/ | with last word under 350ms
Word parts (optional, before the lines): first word of | last word of | word 2 of | words "yeah" in | every word of
Times: 200ms, +0.25s, -100ms, 1.5 (seconds). Minus is earlier.
Actions on lines: shift T | move start T | move end T | make ad-libs | make main lines | make duet | make main singer | delete | combine | combine with "," | capitalize first word | remove end punctuation | replace "a" with "b" | split syllables | join syllables | fix last word | lengthen last word T | lengthen line T | close gaps | spread words | clear word timing | add breaks T | flag | unflag
Actions on words (after a word part): shift T | move start T | move end T | commit to previous | commit to next | make ad-lib | join syllables
Rules:
- Only use line numbers that exist. Prefer ranges and *N* over long lists.
- Commands run one after another. Put commands that add or remove lines (delete, combine, make ad-lib on words, add breaks) last, and several of them from the highest line number down, so earlier numbers stay right.
- If the request cannot be done with these commands, give no commands and say why in "note".
- "note" is one short sentence for the user about what the commands do, or why there are none.`;

const SCHEMA = {
  type: 'OBJECT',
  properties: { commands: { type: 'ARRAY', items: { type: 'STRING' } }, note: { type: 'STRING' } },
  required: ['commands', 'note'],
};

const clock = (ms: number | null) => {
  if (ms == null) return null;
  const total = Math.max(0, ms) / 1000;
  const minutes = Math.floor(total / 60);
  return `${minutes}:${(total - minutes * 60).toFixed(2).padStart(5, '0')}`;
};

/** What Gemini is told about the song: each line's number, text, kind and start. */
export function describeSong(project: StudioProject, context: CommandContext = {}) {
  return {
    title: project.title || null,
    artist: project.artist || null,
    selected: (context.selection ?? []).map((i) => i + 1),
    lines: project.lines.slice(0, MAX_LINES).map((row, i) => ({
      n: i + 1,
      text: row.instrumental ? '(instrumental break)' : lineText(row),
      kind: row.instrumental ? 'break' : row.background ? 'ad-lib' : 'main',
      ...(row.oppositeAligned ? { duet: true } : {}),
      ...(row.flagged ? { flagged: true } : {}),
      synced: !row.instrumental && isLineWordSynced(row),
      start: clock(rowStart(row)),
    })),
  };
}

const requestBody = (contents: { role: 'user' | 'model'; text: string }[]) => ({
  systemInstruction: { parts: [{ text: GUIDE }] },
  contents: contents.map((entry) => ({ role: entry.role, parts: [{ text: entry.text }] })),
  generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA, thinkingConfig: { thinkingBudget: 0 } },
});

/** The answer's commands and note, from its JSON. */
function readAnswer(text: string): { commands: string[]; note: string } {
  const parsed = JSON.parse(text) as { commands?: unknown; note?: unknown };
  const commands = Array.isArray(parsed.commands) ? parsed.commands.map((entry) => String(entry).trim()).filter(Boolean).slice(0, 20) : [];
  return { commands, note: typeof parsed.note === 'string' ? parsed.note.trim() : '' };
}

async function askModels(send: GeminiSend, body: unknown) {
  let last: unknown = null;
  for (const model of ASK_MODELS) {
    try { return readAnswer(await send(model, body)); } catch (error) { last = error; }
  }
  throw last instanceof Error ? last : new Error('Gemini did not answer.');
}

export type AskedCommand = { text: string; preview: CommandPreview };
export type AskResult = { commands: AskedCommand[]; note: string };

/**
 * Ask Gemini for commands that do `request` on this song. Each comes back with
 * its preview (what it reaches, or what is wrong). Commands that did not parse
 * are sent back once with the errors, and the corrected ones replace them.
 */
export async function askForCommands(project: StudioProject, request: string, send: GeminiSend, context: CommandContext = {}): Promise<AskResult> {
  const wanted = request.trim();
  if (!wanted) throw new Error('Say what to change, like: make every "yeah" in the chorus an ad-lib.');
  const ask = JSON.stringify({ request: wanted, song: describeSong(project, context) });
  const check = (text: string): AskedCommand => ({ text, preview: previewCommand(project, text, context) });
  let answer = await askModels(send, requestBody([{ role: 'user', text: ask }]));
  let commands = answer.commands.map(check);
  // A command that does not parse (not one that just reaches no lines) goes back once.
  const broken = commands.filter((entry) => !entry.preview.ok && !/^No (lines|words) match/.test(entry.preview.error));
  if (broken.length) {
    const errors = broken.map((entry) => `${entry.text}  ->  ${entry.preview.ok ? '' : entry.preview.error}`).join('\n');
    try {
      const retry = await askModels(send, requestBody([
        { role: 'user', text: ask },
        { role: 'model', text: JSON.stringify(answer) },
        { role: 'user', text: `These commands are not valid in the language:\n${errors}\nAnswer again with every command, fixed.` },
      ]));
      const again = retry.commands.map(check);
      if (again.filter((entry) => entry.preview.ok).length >= commands.filter((entry) => entry.preview.ok).length) {
        answer = retry;
        commands = again;
      }
    } catch {
      // Keep the first answer: its broken commands show their errors.
    }
  }
  return { commands, note: answer.note };
}

/** The phone's way to ask: Gemini's REST API with the key from Settings. */
export function geminiOverHttp(apiKey: string, fetcher: typeof fetch = fetch): GeminiSend {
  return async (model, body) => {
    const response = await fetcher(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`Gemini answered ${response.status}.`);
    const json = await response.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
    return json.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? '';
  };
}

/**
 * Run several commands one after another as one edit (one undo step). A
 * command that fails is skipped and named; the rest still run.
 */
export function runCommands(project: StudioProject, texts: string[], context: CommandContext, run: typeof import('@/lib/sync-studio/commands').runCommand) {
  let next = project;
  const done: string[] = [];
  const failed: string[] = [];
  for (const text of texts) {
    const out = run(next, text, context);
    if (out.ok) { next = out.project; done.push(out.message); } else failed.push(`${text}: ${out.error}`);
  }
  return { project: next, done, failed };
}
