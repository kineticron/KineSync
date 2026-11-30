import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';
import { create } from 'zustand';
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

async function writeLogoutBarrier() {
  try {
    await AsyncStorage.setItem(SPOTIFY_LOGOUT_KEY, 'true');
  } catch {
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
  const cleanup = await Promise.allSettled([
    saveSpotifyBearer(null),
    ...(Platform.OS === 'web' ? [] : [clearSpotifyCookie()]),
  ]);
  if (cleanup.some(result => result.status === 'rejected')) throw new Error('Spotify credentials could not be cleared.');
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

export function prepareSpotifyLogin() {
  const loginRevision = blockSession();
  loginAttemptRevision = loginRevision;
  return transact(async () => {
    if (loginRevision !== revision) throw new Error('Spotify login interrupted.');
    await writeLogoutBarrier();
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

export function finishSpotifyLogin(loginRevision: number, bearer: SpotifyBearer | null, signal?: AbortSignal) {
  return transact(async () => {
    if (signal?.aborted || loginRevision !== revision || loginRevision !== preparedRevision ||
        (!bearer && Platform.OS !== 'web')) return false;

    // This is the last cancellable boundary. After it, Close and Retry are
    // disabled and unmount cannot cancel the serialized commit. A later
    // explicit logout is a separate transaction ordered after this one.
    useSpotifySessionStore.setState({ loginCommitting: true });
    try {
      if (bearer) await saveSpotifyBearer(bearer);
      // This write is the durable commit point. Until it succeeds, both
      // credential readers remain behind the earlier logout marker.
      await AsyncStorage.setItem(SPOTIFY_LOGOUT_KEY, 'false');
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
