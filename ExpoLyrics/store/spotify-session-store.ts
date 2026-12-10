import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { create } from 'zustand';
import type { AuthObserver, AuthPhase } from '@/lib/device-diagnostics';
import {
  readSpotifyCredentialBarrier, setSpotifyCredentialBarrier, SPOTIFY_LOGOUT_KEY,
} from '@/lib/mobile-lyrics-settings';
import {
  cachedSpotifyBearer, clearSpotifyCookie, invalidateSpotifyCredentials,
  persistSpotifyLogoutTombstone, saveSpotifyBearer, writeSpotifySettingsBearer, type SpotifyBearer,
} from '@/lib/spotify-detector/session';

export type SpotifySessionStatus = 'connecting' | 'signedIn' | 'signedOut';
let revision = 0;
let transactions = Promise.resolve();
let loginAttemptRevision: number | undefined;
let preparedRevision: number | undefined;

function transact<T>(work: () => Promise<T>) {
  const result = transactions.then(work);
  transactions = result.then(() => {}, () => {});
  return result;
}

function observe(observer: AuthObserver | undefined, phase: AuthPhase) {
  try { observer?.(phase); } catch { /* Diagnostics cannot affect credentials. */ }
}

async function writeLogoutBarrier(observer?: AuthObserver) {
  observe(observer, 'marker-start');
  try {
    await AsyncStorage.setItem(SPOTIFY_LOGOUT_KEY, 'true');
  } catch {
    observe(observer, 'marker-failed');
    // Both writes use the verified bearer slot. Keep a successful tombstone,
    // or delete the old bearer if writing the tombstone failed.
    const hasTombstone = Platform.OS !== 'web' &&
      await persistSpotifyLogoutTombstone().then(() => true, () => false);
    await Promise.allSettled([
      hasTombstone ? writeSpotifySettingsBearer(null) : saveSpotifyBearer(null),
      ...(Platform.OS === 'web' ? [] : [clearSpotifyCookie()]),
    ]);
    // Keep login gated until the primary marker is writable again.
    throw new Error('Spotify logout state could not be saved.');
  }
  observe(observer, 'marker-ok');
  observe(observer, 'cleanup-start');
  const cleanup = await Promise.allSettled([
    saveSpotifyBearer(null),
    ...(Platform.OS === 'web' ? [] : [clearSpotifyCookie()]),
  ]);
  if (cleanup.some(result => result.status === 'rejected')) {
    observe(observer, 'cleanup-failed');
    throw new Error('Spotify credentials could not be cleared.');
  }
  observe(observer, 'cleanup-ok');
}

function blockSession() {
  const blockedRevision = ++revision;
  loginAttemptRevision = undefined;
  preparedRevision = undefined;
  setSpotifyCredentialBarrier(true);
  invalidateSpotifyCredentials();
  useSpotifySessionStore.setState({ loggedOut: true, signedIn: false, status: 'signedOut', cleanupFailed: false });
  return blockedRevision;
}

export const useSpotifySessionStore = create<{
  status: SpotifySessionStatus;
  signedIn: boolean;
  loggedOut: boolean;
  hydrated: boolean;
  loginVersion: number;
  loginCommitting: boolean;
  cleanupFailed: boolean;
  setLoggedOut: (value: true) => void;
  setSignedIn: (signedIn: boolean) => void;
}>((set) => ({
  status: 'connecting',
  signedIn: false,
  loggedOut: false,
  hydrated: false,
  loginVersion: 0,
  loginCommitting: false,
  cleanupFailed: false,
  setLoggedOut: () => {
    const logoutRevision = blockSession();
    void transact(writeLogoutBarrier).catch(() => {
      if (logoutRevision === revision) set({ cleanupFailed: true });
    });
  },
  setSignedIn: signedIn => {
    if (useSpotifySessionStore.getState().loggedOut) return;
    revision++;
    set({ signedIn, status: signedIn ? 'signedIn' : 'signedOut' });
  },
}));

export function prepareSpotifyLogin(observer?: AuthObserver) {
  const loginRevision = blockSession();
  loginAttemptRevision = loginRevision;
  return transact(async () => {
    observe(observer, 'prepare-entered');
    if (loginRevision !== revision) throw new Error('Spotify login interrupted.');
    await writeLogoutBarrier(observer);
    if (loginRevision !== revision) throw new Error('Spotify login interrupted.');
    preparedRevision = loginRevision;
    return loginRevision;
  }).catch(error => {
    if (loginRevision === revision) useSpotifySessionStore.setState({ cleanupFailed: true });
    throw error;
  });
}

export function cancelSpotifyLogin() {
  if (useSpotifySessionStore.getState().loginCommitting) return false;
  if (loginAttemptRevision === revision) {
    revision++;
    loginAttemptRevision = undefined;
    preparedRevision = undefined;
    invalidateSpotifyCredentials();
  }
  return true;
}

export function finishSpotifyLogin(loginRevision: number, bearer: SpotifyBearer | null, signal?: AbortSignal, observer?: AuthObserver) {
  return transact(async () => {
    if (signal?.aborted || loginRevision !== revision || loginRevision !== preparedRevision ||
        (!bearer && Platform.OS !== 'web')) {
      observe(observer, 'commit-declined');
      return false;
    }

    // This is the last cancellable boundary. After it, Close and Retry are
    // disabled and unmount cannot cancel the serialized commit. A later
    // explicit logout is a separate transaction ordered after this one.
    useSpotifySessionStore.setState({ loginCommitting: true });
    observe(observer, 'commit-start');
    try {
      if (bearer) await saveSpotifyBearer(bearer);
      // This write is the durable commit point. Until it succeeds, both
      // credential readers remain behind the earlier logout marker.
      await AsyncStorage.setItem(SPOTIFY_LOGOUT_KEY, 'false');
      observe(observer, 'commit-durable');
      if (loginRevision === revision) {
        setSpotifyCredentialBarrier(false);
        loginAttemptRevision = undefined;
        preparedRevision = undefined;
        revision++;
        useSpotifySessionStore.setState(state => ({
          loggedOut: false, signedIn: true, status: 'signedIn', loginVersion: state.loginVersion + 1,
        }));
      }
      return true;
    } catch (error) {
      observe(observer, 'commit-failed');
      throw error;
    } finally {
      useSpotifySessionStore.setState({ loginCommitting: false });
    }
  });
}

void Promise.all([readSpotifyCredentialBarrier(), cachedSpotifyBearer()]).then(([loggedOut, bearer]) => {
  if (revision !== 0) {
    useSpotifySessionStore.setState({ hydrated: true });
    return;
  }
  if (loggedOut) invalidateSpotifyCredentials();
  const signedIn = !loggedOut && !!bearer;
  useSpotifySessionStore.setState({
    hydrated: true, loggedOut, signedIn,
    status: loggedOut ? 'signedOut' : signedIn ? 'signedIn' : 'connecting',
  });
}).catch(() => {
  if (revision === 0) blockSession();
  useSpotifySessionStore.setState({ hydrated: true });
});
