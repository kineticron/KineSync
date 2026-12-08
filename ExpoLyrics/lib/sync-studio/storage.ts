import AsyncStorage from '@react-native-async-storage/async-storage';
import type { StudioProject } from '@/lib/sync-studio/engine';
import { DEFAULT_SYNC_STUDIO_SETTINGS, normalizeSyncStudioSettings, type SyncStudioSettings } from '@/lib/sync-studio/settings';

export { DEFAULT_SYNC_STUDIO_SETTINGS, normalizeSyncStudioSettings, type SyncStudioSettings };

/** Before drafts were a list: one draft, carried over into the list once. */
const LEGACY_DRAFT_KEY = 'kinesync_sync_studio_draft_v1';
const DRAFTS_KEY = 'kinesync_sync_studio_drafts_v2';
/** How many songs "Continue" keeps. */
export const MAX_SYNC_STUDIO_DRAFTS = 5;
const SETTINGS_KEY = 'kinesync_sync_studio_settings_v1';

async function readJson<T>(key: string): Promise<T | null> {
  try {
    const raw = await AsyncStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : null;
  } catch {
    return null;
  }
}

const validDraft = (draft: StudioProject | null | undefined): draft is StudioProject =>
  draft?.version === 1 && Array.isArray(draft.lines) && draft.lines.length > 0;
let draftIds = 0;
/** Every draft has an id, so renaming a song keeps it one draft. */
export const withDraftId = (project: StudioProject): StudioProject => project.id ? project
  : { ...project, id: `d${Date.now().toString(36)}${(draftIds++).toString(36)}` };

// The list in memory, so quick saves never read a stale copy; writes go out in order.
let drafts: StudioProject[] | null = null;
let writing: Promise<unknown> = Promise.resolve();

/**
 * The songs in progress, newest first (up to five), so closing the app never
 * loses a sync. The older single draft is carried over the first time.
 */
export async function loadSyncStudioDrafts(): Promise<StudioProject[]> {
  if (drafts) return drafts;
  const stored = await readJson<StudioProject[]>(DRAFTS_KEY);
  if (Array.isArray(stored)) {
    drafts = stored.filter(validDraft).map(withDraftId).slice(0, MAX_SYNC_STUDIO_DRAFTS);
  } else {
    const legacy = await readJson<StudioProject>(LEGACY_DRAFT_KEY);
    drafts = validDraft(legacy) ? [withDraftId(legacy)] : [];
    if (drafts.length) await persist();
    await AsyncStorage.removeItem(LEGACY_DRAFT_KEY).catch(() => {});
  }
  return drafts;
}

function persist() {
  const snapshot = JSON.stringify(drafts ?? []);
  writing = writing.then(() => AsyncStorage.setItem(DRAFTS_KEY, snapshot)).catch(() => {});
  return writing;
}

/** Saved once per finished edit (a line synced, a nudge, a menu action), never during a slide. Moves the song to the top. */
export async function saveSyncStudioDraft(project: StudioProject) {
  const list = await loadSyncStudioDrafts();
  const saved = withDraftId(project);
  drafts = [saved, ...list.filter((draft) => draft.id !== saved.id)].slice(0, MAX_SYNC_STUDIO_DRAFTS);
  await persist();
  return drafts;
}

export async function discardSyncStudioDraft(id: string) {
  const list = await loadSyncStudioDrafts();
  drafts = list.filter((draft) => draft.id !== id);
  await persist();
  return drafts;
}

export async function loadSyncStudioSettings(): Promise<SyncStudioSettings> {
  return normalizeSyncStudioSettings(await readJson<Partial<SyncStudioSettings>>(SETTINGS_KEY));
}
export function saveSyncStudioSettings(settings: SyncStudioSettings) {
  return AsyncStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)).catch(() => {});
}
