import { Directory, File, Paths } from 'expo-file-system';
import { Image, Platform, type ImageSourcePropType } from 'react-native';
import type { BuiltinPresetId, CardData, Frames } from './preset-frames';

const CACHE_DIR_NAME = 'preset-frames-v1';
const MAX_MEMORY_ENTRIES = 24;
const MAX_PREFETCH_ENTRIES = 64;
const PNG_BASE64_PREFIX = 'iVBORw0KGgo';
const MIN_PNG_BYTES = 24;

const memoryCache = new Map<string, string>();
const durableKeys = new Set<string>();
const pendingDeletes = new Set<string>();
const prefetchedUris = new Set<string>();

/**
 * Bundled real Rust-renderer PNG previews for built-in presets, indexed strictly
 * by explicit `builtinId` so custom saved themes can never impersonate built-ins.
 */
const BUNDLED_PRESET_MODULES: Record<BuiltinPresetId, ImageSourcePropType> = {
  'default-amll': require('@/assets/preset-previews/default-amll.png'),
  'default-spicy': require('@/assets/preset-previews/default-spicy.png'),
  Tide: require('@/assets/preset-previews/tide.png'),
  Dusk: require('@/assets/preset-previews/dusk.png'),
  Moon: require('@/assets/preset-previews/moon.png'),
  Ember: require('@/assets/preset-previews/ember.png'),
  Orchid: require('@/assets/preset-previews/orchid.png'),
  Pure: require('@/assets/preset-previews/pure.png'),
};

function resolveBundledUri(source: ImageSourcePropType): string | undefined {
  try {
    const resolved = Image.resolveAssetSource(source);
    return resolved?.uri || undefined;
  } catch {
    return undefined;
  }
}

export function getBundledPresetFrame(card: CardData): string | undefined {
  if (!card.builtinId) return undefined;
  const mod = BUNDLED_PRESET_MODULES[card.builtinId];
  if (!mod) return undefined;
  return resolveBundledUri(mod);
}

function setBoundedMemory(key: string, uri: string): void {
  memoryCache.delete(key);
  if (memoryCache.size >= MAX_MEMORY_ENTRIES) {
    const oldest = memoryCache.keys().next().value;
    if (oldest !== undefined) memoryCache.delete(oldest);
  }
  memoryCache.set(key, uri);
}

function isValidPngBase64(base64: string): boolean {
  // The fixed IEND chunk has three possible alignments in a base64 stream.
  return base64.length >= 32 && base64.length % 4 === 0 && base64.startsWith(PNG_BASE64_PREFIX)
    && /(?:AAAAAElFTkSuQmCC|AAAAASUVORK5CYII=|AAAABJRU5ErkJggg==)$/.test(base64);
}

function hashKey(key: string): string {
  let h1 = 0xdeadbeef ^ key.length;
  let h2 = 0x41c6ce57 ^ key.length;
  for (let i = 0; i < key.length; i += 1) {
    const ch = key.charCodeAt(i);
    h1 = Math.imul(h1 ^ ch, 2654435761);
    h2 = Math.imul(h2 ^ ch, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return `${(h2 >>> 0).toString(16).padStart(8, '0')}${(h1 >>> 0).toString(16).padStart(8, '0')}`;
}

function isDiskStorageSupported(): boolean {
  if (Platform.OS === 'web') return false;
  return Paths != null && typeof Directory === 'function' && typeof File === 'function';
}

type FramePaths = (ext: 'png' | 'tmp' | 'bak' | 'del') => File;
type StorageResult =
  | { supported: false }
  | { supported: true; paths: FramePaths };

/**
 * Distinguish unsupported environments (web / missing API) from real directory
 * or `Paths.document` getter failures on a supported platform.
 */
function openFramePaths(key: string): StorageResult {
  if (!isDiskStorageSupported()) return { supported: false };
  const base = Paths.document ?? Paths.cache;
  if (!base) return { supported: false };
  const dir = new Directory(base, CACHE_DIR_NAME);
  if (!dir.exists) {
    dir.create({ intermediates: true, idempotent: true });
  }
  const stem = hashKey(key);
  // A File that has been moved follows its new URI. Keep path factories, never
  // a moved handle, for validation, cleanup and rollback.
  return { supported: true, paths: (ext) => new File(dir, `${stem}.${ext}`) };
}

const operations = new Map<string, Promise<void>>();
function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = operations.get(key) ?? Promise.resolve();
  const result = previous.then(task);
  const tail = result.then(() => {}, () => {});
  operations.set(key, tail);
  void tail.then(() => {
    if (operations.get(key) === tail) operations.delete(key);
  });
  return result;
}

function forget(key: string) {
  const uri = memoryCache.get(key);
  if (uri) prefetchedUris.delete(uri);
  memoryCache.delete(key);
  durableKeys.delete(key);
}

function publish(key: string, file: File) {
  durableKeys.add(key);
  setBoundedMemory(key, file.uri);
  return file.uri;
}

function remove(file: File) {
  if (file.exists) file.delete();
}

function discard(file: File) {
  try { remove(file); } catch { /* Retry stale artifact cleanup on the next access. */ }
}

function writeTombstone(paths: FramePaths): { persisted: boolean; error?: unknown } {
  try {
    const marker = paths('del');
    if (!marker.exists) marker.create({ overwrite: true });
    return { persisted: marker.exists };
  } catch (error) {
    return { persisted: false, error };
  }
}

function removeMarkerStrict(paths: FramePaths): { cleared: boolean; error?: unknown } {
  try {
    remove(paths('del'));
  } catch (error) {
    return { cleared: false, error };
  }
  try {
    if (paths('del').exists) {
      return { cleared: false, error: new Error('Deletion tombstone remains on disk') };
    }
  } catch (error) {
    return { cleared: false, error };
  }
  return { cleared: true };
}

function removeArtifactsStrict(paths: FramePaths): { error?: unknown } {
  let firstError: unknown;
  for (const ext of ['tmp', 'bak', 'png'] as const) {
    try {
      remove(paths(ext));
    } catch (error) {
      if (firstError === undefined) firstError = error;
    }
  }
  const remaining = (['tmp', 'bak', 'png'] as const).some((ext) => {
    try {
      return paths(ext).exists;
    } catch {
      return true;
    }
  });
  if (remaining) {
    return { error: firstError ?? new Error('Preview artifacts remain on disk') };
  }
  return {};
}

function isDeletionPending(key: string, paths: FramePaths): boolean {
  if (pendingDeletes.has(key)) return true;
  try {
    return paths('del').exists;
  } catch {
    return true;
  }
}

function retryPendingDelete(
  key: string,
  paths: FramePaths,
): { cleared: boolean; tombstonePersisted: boolean; error?: unknown } {
  const result = removeArtifactsStrict(paths);
  if (result.error !== undefined) {
    pendingDeletes.add(key);
    const marker = writeTombstone(paths);
    return { cleared: false, tombstonePersisted: marker.persisted, error: result.error };
  }
  const marker = removeMarkerStrict(paths);
  if (!marker.cleared) {
    pendingDeletes.add(key);
    return { cleared: false, tombstonePersisted: true, error: marker.error };
  }
  pendingDeletes.delete(key);
  return { cleared: true, tombstonePersisted: false };
}

async function readPng(file: File): Promise<string | undefined> {
  if (!file.exists || file.size < MIN_PNG_BYTES) return undefined;
  const bytes = await file.base64();
  return isValidPngBase64(bytes) ? bytes : undefined;
}

// A process can stop between the two renames. Prefer a complete final file,
// otherwise restore the previous image. Never promote an uncommitted temp.
async function recover(paths: FramePaths) {
  const target = paths('png');
  const backup = paths('bak');
  discard(paths('tmp'));
  const current = await readPng(target);
  if (current) {
    discard(backup);
    return current;
  }
  remove(target);
  const previous = await readPng(backup);
  if (!previous) {
    discard(backup);
    return undefined;
  }
  await backup.move(paths('png'));
  if (await readPng(paths('png')) !== previous) throw new Error('Preview restoration failed');
  return previous;
}

export function isPresetFrameDurable(key: string): boolean {
  return durableKeys.has(key);
}

export function getCachedPresetFrame(key: string): Promise<string | undefined> {
  return enqueue(key, async () => {
    try {
      const storage = openFramePaths(key);
      if (!storage.supported) {
        forget(key);
        return undefined;
      }
      const { paths } = storage;
      if (isDeletionPending(key, paths)) {
        forget(key);
        retryPendingDelete(key, paths);
        return undefined;
      }
      if (await recover(paths)) return publish(key, paths('png'));
    } catch {
      // A failed restore or directory access can leave a valid file or backup.
    }
    forget(key);
    return undefined;
  });
}

export async function hydratePresetFrames(keys: string[]): Promise<{ frames: Frames; durable: Set<string> }> {
  const frames: Frames = new Map();
  const durable = new Set<string>();
  for (const key of new Set(keys)) {
    if (!key) continue;
    const uri = await getCachedPresetFrame(key);
    if (!uri) continue;
    durable.add(key);
    if (frames.size < MAX_MEMORY_ENTRIES) frames.set(key, { uri, failures: 0 });
  }
  return { frames, durable };
}

export async function savePresetFrame(key: string, dataUriOrBase64: string): Promise<string | undefined> {
  const base64 = dataUriOrBase64.replace(/^data:image\/png;base64,/, '');
  if (!key || !isValidPngBase64(base64)) return undefined;
  return enqueue(key, async () => {
    let storage: StorageResult;
    try {
      storage = openFramePaths(key);
    } catch {
      forget(key);
      return undefined;
    }
    if (!storage.supported) return undefined;
    const { paths } = storage;
    let publishing = false;
    try {
      if (isDeletionPending(key, paths)) {
        const retried = retryPendingDelete(key, paths);
        if (!retried.cleared) throw retried.error ?? new Error('Pending preview deletion failed');
      }
      const previous = await recover(paths);
      const tmp = paths('tmp');
      tmp.create({ overwrite: true });
      await tmp.write(base64, { encoding: 'base64' });
      if (await readPng(tmp) !== base64) throw new Error('Incomplete preview write');
      forget(key);
      if (previous) {
        remove(paths('bak'));
        await paths('png').move(paths('bak'));
      }
      publishing = true;
      await tmp.move(paths('png'));
      const target = paths('png');
      if (await readPng(target) !== base64) throw new Error('Incomplete preview publication');
      discard(paths('bak'));
      // Require confirmed tombstone absence before reporting replacement success.
      const marker = removeMarkerStrict(paths);
      if (!marker.cleared) {
        pendingDeletes.add(key);
        forget(key);
        return undefined;
      }
      pendingDeletes.delete(key);
      return publish(key, target);
    } catch {
      forget(key);
      try {
        if (!isDeletionPending(key, paths)) {
          if (publishing) remove(paths('png'));
          if (await recover(paths)) publish(key, paths('png'));
        }
      } catch {
        // Leave the backup intact if the filesystem still refuses restoration.
      }
      return undefined;
    } finally {
      discard(paths('tmp'));
    }
  });
}

export function deletePresetFrame(key: string): Promise<void> {
  return enqueue(key, async () => {
    if (!key) return;
    forget(key);
    let storage: StorageResult;
    try {
      storage = openFramePaths(key);
    } catch (error) {
      pendingDeletes.add(key);
      const detail = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to delete preview frame (directory unavailable, session-only suppression): ${detail}`);
    }
    if (!storage.supported) return;
    const { paths } = storage;
    prefetchedUris.delete(paths('png').uri);
    const result = retryPendingDelete(key, paths);
    if (!result.cleared) {
      const detail = result.error instanceof Error ? result.error.message : String(result.error);
      const scope = result.tombstonePersisted
        ? 'tombstone persisted for cold reload retry'
        : 'deletion intent is session-only; tombstone write failed';
      throw new Error(`Failed to delete preview frame (${scope}): ${detail}`);
    }
  });
}

export function prefetchPresetFrames(uris: string[]): void {
  if (Platform.OS === 'web') return;
  for (const uri of uris) {
    if (!uri || uri.startsWith('data:') || prefetchedUris.has(uri)) continue;
    if (prefetchedUris.size >= MAX_PREFETCH_ENTRIES) {
      const oldest = prefetchedUris.values().next().value;
      if (oldest !== undefined) prefetchedUris.delete(oldest);
    }
    prefetchedUris.add(uri);
    try {
      void Image.prefetch(uri).catch(() => {
        prefetchedUris.delete(uri);
      });
    } catch {
      prefetchedUris.delete(uri);
    }
  }
}
