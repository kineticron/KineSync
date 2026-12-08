/**
 * The script of Hindi and English words in lyrics, word by word. Shared by
 * Sync Studio's "Hindi / English script" (lib/sync-studio/script-convert.ts)
 * and the "Bilingual songs" display option (lib/script-display), which don't
 * depend on each other.
 *
 * Targets:
 * - 'english': English words written in Devanagari ("बेबी") back to English
 *   letters ("baby"). Hindi words stay in Devanagari.
 * - 'devanagari': Hindi words written in Latin letters ("dil") to Devanagari
 *   ("दिल"). English words stay as they are.
 * - 'roman': every word in Latin letters. Hindi in the usual Hinglish spelling
 *   ("दिल है" becomes "dil hai"), English words in English spelling.
 *
 * Telling an English loanword from a Hindi word needs a language model, so
 * Gemini (the translation key) picks the words. Its answer is only trusted
 * where it is safe (acceptLine): the same number of words, changed words now
 * in the target script, and very common words of the language that should
 * stay left alone.
 */
export type ScriptTarget = 'english' | 'devanagari' | 'roman';

export const DEVANAGARI = /[ऀ-ॿ]/;
const LATIN = /[A-Za-z]/;
/** The script each target converts words from, and to. */
const FROM: Record<ScriptTarget, RegExp> = { english: DEVANAGARI, devanagari: LATIN, roman: DEVANAGARI };
const TO: Record<ScriptTarget, RegExp> = { english: LATIN, devanagari: DEVANAGARI, roman: LATIN };

/** Whether a word is in the script a target converts from. */
export const convertible = (word: string, target: ScriptTarget) => FROM[target].test(word);

/**
 * Words that are never the ones to convert: very common Hindi words (which
 * must stay in Devanagari) and very common English words (which must stay in
 * Latin letters). If the model changes one of them, it has misread the line.
 * Full romanization converts every Hindi word, so it has no such list.
 */
const KEEP: Record<ScriptTarget, Set<string>> = {
  english: new Set(('है हैं था थी थे हो हूँ हूं मैं मै तू तुम तुझे तुझको मुझे मुझको मेरा मेरी मेरे तेरा तेरी तेरे हम हमें हमारा '
    + 'वो वह ये यह का की के को से में पे पर ने ना न नहीं और भी तो ही जो क्या कैसे कहाँ कब यहाँ वहाँ दिल जान प्यार '
    + 'इश्क़ इश्क रात दिन बात साथ आज कल अब फिर सब कुछ कोई एक दो हाँ जब तक बस यार सोना').split(' ')),
  // Not here: English words that are also common Hinglish spellings, which a
  // Hinglish song means in Hindi (me = में, to = तो, the = थे, he = है,
  // is = इस, are = अरे, do = दो, so = सो, in = इन, a = आ).
  devanagari: new Set(('i my you your we our they she it am was were be an and or but of on at '
    + 'for with love baby oh yeah no yes don\'t can just like all this that what when where why how night '
    + 'heart girl boy one time').split(' ')),
  roman: new Set(),
};
const bare = (word: string) => word.toLowerCase().replace(/[^\p{L}\p{M}']/gu, '');
/** ॉ (vowel sign) and ऑ (letter): Devanagari's spelling of the English "aw" sound, as in कॉल (call) or ऑन (on). */
const ENGLISH_VOWEL = /[\u0949\u0911]/;

/**
 * Very common Hindi, Urdu and Punjabi words as they are usually romanized,
 * and only ones that are not also everyday English words ("main", "the",
 * "to", "so", "me", "do" and the like are left out on purpose).
 */
const ROMAN_HINDI = new Set(('hai hain mera meri mere tera teri tere tu tum tujhe tujhko mujhe mujhko hum humein hamara '
  + 'dil pyaar pyar ishq nahi nahin nai kya kyun kyon kaise kahan kahaan jab tab sab kuch kuchh koi aur bhi toh '
  + 'ke ki ka ko se mein mai ne raat baat saath aaj phir yaar jaana jaan zindagi mohabbat sanam chal karo '
  + 'hoga hogi tha thi kabhi tujhse mujhse humko tumko apna apni apne yahan wahan sapna sapne ankhein aankhein '
  + 'hoon hun rahi raha rahe gaya gayi diya liya kar ke liye bina jaise waise mujhpe tujhpe').split(' '));

/**
 * Whether a song in Latin letters is Hindi (Hinglish) rather than English:
 * enough lines each hold at least two common romanized Hindi words. Lines are
 * given as words; Devanagari lines are not counted.
 */
export function looksLikeRomanHindi(lines: string[][]) {
  let latinLines = 0;
  let hindiLines = 0;
  for (const words of lines) {
    if (!words.some((word) => LATIN.test(word)) || words.some((word) => DEVANAGARI.test(word))) continue;
    latinLines++;
    const found = new Set(words.map(bare).filter((word) => ROMAN_HINDI.has(word)));
    if (found.size >= 2) hindiLines++;
  }
  return hindiLines >= 3 && hindiLines >= latinLines * 0.25;
}

/** Sounds sung in any language, which say nothing about how English is written. */
const VOCABLES = new Set('oh ohh ooh oo woah whoa ah aah aa ha hey ho yeah yeh ya yo uh huh mm mmm hmm na la da'.split(' '));

/** How many English words in Latin letters a Devanagari song needs to count as already Mixed. */
export const ALREADY_MIXED = { minWords: 4, minShare: 0.05 };

/**
 * Whether a song in Devanagari is already written the Mixed way: its English
 * words are in English letters. It needs at least ALREADY_MIXED.minWords
 * English words in Latin letters (not sung sounds like "oh" or "yeah", and not
 * romanized Hindi) making up ALREADY_MIXED.minShare of the song's words, and
 * fewer English-sounding Devanagari words (with ॉ or ऑ, like कॉल) than those,
 * since many of them mean the English was mostly written in Devanagari.
 */
export function looksAlreadyMixed(lines: string[][]) {
  let total = 0;
  let english = 0;
  let englishInDevanagari = 0;
  for (const words of lines) for (const word of words) {
    const plain = bare(word);
    if (!plain) continue;
    total++;
    if (DEVANAGARI.test(word)) { if (ENGLISH_VOWEL.test(word)) englishInDevanagari++; continue; }
    if (LATIN.test(word) && !VOCABLES.has(plain) && !ROMAN_HINDI.has(plain)) english++;
  }
  return english >= ALREADY_MIXED.minWords && english >= total * ALREADY_MIXED.minShare && englishInDevanagari < english;
}

/**
 * Check one line's answer. Returns the words to use (same length as
 * `before`), or null when the answer does not line up with the line (missing,
 * or a different number of words). A word whose change is not safe keeps its
 * original spelling; the rest of the line is still used.
 */
export function acceptLine(before: string[], after: string[] | undefined, target: ScriptTarget): string[] | null {
  if (!after || after.length !== before.length) return null;
  const out: string[] = [];
  for (let i = 0; i < before.length; i++) {
    const old = before[i];
    const next = String(after[i] ?? '').replace(/\s+/g, ' ').trim();
    // Only words in the script being converted may change, only into the other
    // script, and never one of the language's common words.
    const ok = next !== old && FROM[target].test(old) && next && TO[target].test(next) && !FROM[target].test(next) && !KEEP[target].has(bare(old));
    out.push(ok ? next : old);
  }
  return out;
}

/**
 * Whether a line still looks unconverted after its answer (null: no usable
 * answer), so it is worth asking again: Devanagari left when romanizing,
 * common romanized Hindi words left when writing Hindi in Devanagari, or a
 * Devanagari word with ॉ or ऑ (almost always English) left in Mixed.
 */
export function needsRetry(words: string[] | null, target: ScriptTarget) {
  if (!words) return true;
  // ॉ and ऑ write the English "aw" sound: a word with them is almost always English.
  if (target === 'english') return words.some((word) => ENGLISH_VOWEL.test(word));
  if (target === 'roman') return words.some((word) => DEVANAGARI.test(word));
  if (target === 'devanagari') return words.some((word) => ROMAN_HINDI.has(bare(word)) && !DEVANAGARI.test(word));
  return false;
}

const PROMPTS: Record<ScriptTarget, string> = {
  english: [
    'Each item is one line of a Hindi or Hinglish song, given as a list of words.',
    'Some words are English words written in Devanagari script (for example बेबी = baby, लव = love, आई = I, फ़ोन = phone, पार्टी = party).',
    'Words with the vowel sign ॉ or the letter ऑ are almost always English words (कॉल = call, बॉडी = body, शॉट = shot, ऑन = on, डॉक्टर = doctor): convert every one of them.',
    'Rewrite only those English words in normal English spelling with Latin letters.',
    'Leave every Hindi, Urdu or Punjabi word exactly as it is, in Devanagari, even if it sounds like an English word.',
    'Keep any punctuation that is attached to a word.',
  ].join(' '),
  devanagari: [
    'Each item is one line of a Hindi or Hinglish song, given as a list of words.',
    'Some words are Hindi, Urdu or Punjabi words written in Latin letters (for example dil = दिल, hai = है, pyaar = प्यार, tujhe = तुझे).',
    'Rewrite only those words in standard Hindi Devanagari spelling.',
    'Use chandrabindu (ँ) for a nasalized vowel, not bindu (ं): हूँ, माँ, यहाँ, वहाँ, कहाँ, जहाँ, आँखें, आँसू, चाँद, गाँव, पाँच, साँस, हँसी, जाँ (not हूं, मां, यहां, कहां, आंखें).',
    'Use bindu (ं) only where standard spelling does: when the vowel sign goes above the letter (मैं, में, हैं, नहीं, तुम्हें, क्यों) and for a nasal consonant before another consonant (रंग, अंदर, संग, ज़िंदगी).',
    'Leave every English word exactly as it is, in Latin letters, and leave words already in Devanagari unchanged.',
    'Keep any punctuation that is attached to a word.',
  ].join(' '),
  roman: [
    'Each item is one line of a Hindi or Hinglish song, given as a list of words.',
    'Write every word in Latin letters.',
    'English words written in Devanagari get their normal English spelling (बेबी = baby, लव = love).',
    'Hindi, Urdu or Punjabi words get the romanization Indian listeners commonly use, without diacritics (दिल = dil, है = hai, प्यार = pyaar, मैं = main, क्या = kya).',
    'Words already in Latin letters stay as they are. Keep any punctuation that is attached to a word.',
  ].join(' '),
};
const RULES = 'Return the same number of words for every line, in the same order. Never translate, merge, split, add or remove words. Return JSON only: {"lines":[{"i":0,"words":["..."]}]}.';

const SCHEMA = {
  type: 'OBJECT',
  properties: { lines: { type: 'ARRAY', items: { type: 'OBJECT', properties: { i: { type: 'INTEGER' }, words: { type: 'ARRAY', items: { type: 'STRING' } } }, required: ['i', 'words'] } } },
  required: ['lines'],
};
/** The same Gemini models the translations use, in order. */
const MODELS = ['gemini-3.1-flash-lite', 'gemini-3.5-flash'];
const BATCH = 40;
/** Lines asked again, a few at a time, so none gets skipped. */
const CAREFUL_BATCH = 8;

/** Ask Gemini for converted words, one array per line (undefined where it gave none). Check each with acceptLine. */
/**
 * Ask Gemini for the converted words of each line. `careful` is for lines that
 * came back unconverted: smaller batches, the stronger model first.
 */
export async function convertWords(lines: string[][], target: ScriptTarget, apiKey: string,
  context: { title?: string; artist?: string } = {}, { careful = false }: { careful?: boolean } = {}): Promise<(string[] | undefined)[]> {
  if (!apiKey) throw new Error('Add a Gemini API key in Settings first (the one used for translations).');
  const out: (string[] | undefined)[] = [];
  const size = careful ? CAREFUL_BATCH : BATCH;
  for (let start = 0; start < lines.length; start += size) {
    const batch = lines.slice(start, start + size);
    const payload = { song: { title: context.title || null, artist: context.artist || null },
      lines: batch.map((words, i) => ({ i, words })) };
    const result = await requestGemini(apiKey, payload, target, careful ? [...MODELS].reverse() : MODELS);
    const byIndex = new Map(result.map((line) => [line.i, line.words]));
    batch.forEach((_, i) => out.push(byIndex.get(i)));
  }
  return out;
}

async function requestGemini(key: string, payload: unknown, target: ScriptTarget, models: string[]) {
  let lastError: unknown = null;
  for (const model of models) {
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: `${PROMPTS[target]} ${RULES}` }] },
          contents: [{ role: 'user', parts: [{ text: JSON.stringify(payload) }] }],
          generationConfig: { temperature: 0, responseMimeType: 'application/json', responseSchema: SCHEMA, thinkingConfig: { thinkingBudget: 0 } },
        }),
      });
      if (!response.ok) throw new Error(`Gemini answered ${response.status}.`);
      const body = await response.json() as { candidates?: { content?: { parts?: { text?: string }[] } }[] };
      const text = body.candidates?.[0]?.content?.parts?.map((part) => part.text ?? '').join('') ?? '';
      const parsed = JSON.parse(text) as { lines?: { i: number; words: string[] }[] };
      return Array.isArray(parsed.lines) ? parsed.lines.filter((line) => Number.isInteger(line.i) && Array.isArray(line.words)) : [];
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Gemini did not answer.');
}
