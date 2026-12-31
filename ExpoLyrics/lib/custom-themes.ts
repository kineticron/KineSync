import AsyncStorage from '@react-native-async-storage/async-storage';
import { decodeStoredTheme, encodeTheme, type Theme } from './lyric-theme';

const CUSTOM_THEMES_KEY = 'kinesync_custom_themes_v1';

export type SavedTheme = {
  id: string;
  name: string;
  description: string;
  code: string;
  theme: Theme;
  createdAt: number;
};

type StoredTheme = Omit<SavedTheme, 'theme'>;

/** Serialize read-modify-write storage ops so concurrent save/rename/delete never clobber. */
let writeQueue: Promise<unknown> = Promise.resolve();
function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = writeQueue.then(task, task);
  writeQueue = run.catch(() => {});
  return run;
}

/**
 * Load saved custom themes.
 * Throws on storage read failure or unparseable JSON so callers NEVER overwrite
 * an unreadable library with an empty list.
 * Individual malformed entries inside a valid array are skipped safely.
 */
export function loadCustomThemes() {
  return enqueue(() => readLibrary());
}

async function readLibrary(strict = false): Promise<SavedTheme[]> {
  const raw = await AsyncStorage.getItem(CUSTOM_THEMES_KEY);
  if (raw === null) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error('Saved themes data is corrupted.');
  }
  const valid: SavedTheme[] = [];
  for (const item of parsed) {
    if (
      !item ||
      typeof item !== 'object' ||
      typeof (item as StoredTheme).id !== 'string' ||
      typeof (item as StoredTheme).name !== 'string' ||
      typeof (item as StoredTheme).code !== 'string'
    ) {
      continue;
    }
    try {
      const theme = decodeStoredTheme((item as StoredTheme).code);
      valid.push({
        id: (item as StoredTheme).id,
        name: (item as StoredTheme).name.trim() || 'Custom',
        description:
          typeof (item as StoredTheme).description === 'string' &&
          (item as StoredTheme).description.trim()
            ? (item as StoredTheme).description.trim()
            : 'Saved look',
        code: (item as StoredTheme).code,
        theme,
        createdAt: typeof (item as StoredTheme).createdAt === 'number' ? (item as StoredTheme).createdAt : Date.now(),
      });
    } catch {
      // Isolate individual malformed records without dropping healthy entries.
    }
  }
  if (strict && valid.length !== parsed.length) throw new Error('Unreadable saved theme');
  return valid;
}

async function persistCustomThemes(themes: SavedTheme[]): Promise<void> {
  const payload: StoredTheme[] = themes.map(({ id, name, description, code, createdAt }) => ({
    id,
    name,
    description,
    code,
    createdAt,
  }));
  await AsyncStorage.setItem(CUSTOM_THEMES_KEY, JSON.stringify(payload));
}

export function saveCustomTheme(
  theme: Theme,
  name = 'Custom',
  description = 'Your saved vibe',
): Promise<SavedTheme[]> {
  return enqueue(async () => {
    const existing = await readLibrary(true);
    const next: SavedTheme = {
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name: name.trim().slice(0, 24) || 'Custom',
      description: description.trim().slice(0, 32) || 'Your saved vibe',
      code: encodeTheme(theme),
      theme,
      createdAt: Date.now(),
    };
    const updated = [next, ...existing];
    await persistCustomThemes(updated);
    return updated;
  });
}

export function renameCustomTheme(
  id: string,
  name: string,
  description?: string,
): Promise<SavedTheme[]> {
  return enqueue(async () => {
    const existing = await readLibrary(true);
    const updated = existing.map((item) =>
      item.id === id
        ? {
            ...item,
            name: name.trim().slice(0, 24) || item.name,
            description:
              description !== undefined ? description.trim().slice(0, 32) || item.description : item.description,
          }
        : item,
    );
    await persistCustomThemes(updated);
    return updated;
  });
}

export function deleteCustomTheme(id: string): Promise<SavedTheme[]> {
  return enqueue(async () => {
    const existing = await readLibrary(true);
    const updated = existing.filter((item) => item.id !== id);
    await persistCustomThemes(updated);
    return updated;
  });
}
