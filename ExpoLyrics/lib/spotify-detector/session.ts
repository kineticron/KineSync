import CryptoJS from 'crypto-js';
import { fetch as nativeFetch } from 'expo/fetch';
import * as SecureStore from 'expo-secure-store';
import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo-modules-core';
import type { AuthObserver, AuthPhase } from '../device-diagnostics';
import {
  readSpotifyCredentialBarrier, saveMobileLyricsSettings,
  SPOTIFY_LOGOUT_TOMBSTONE, SPOTIFY_VERIFIED_BEARER_KEY,
} from '../mobile-lyrics-settings';

const TOKEN_URL = 'https://open.spotify.com/api/token';
export const SPOTIFY_COOKIE_CHECK_URL = 'https://open.spotify.com/api/server-time';
const RENEWAL_MARGIN_MS = 60_000;
const COOKIE_DEADLINE_MS = 5_000;
const ROUTE_DEADLINE_MS = 5_000;

// Versioned material from Spotify's mobile web-player bundle. A rejected version
// is a protocol failure and must not be reported as an expired user login.
const TOTP_VERSION = '61';
const TOTP_SEED = ',7/*F("rLJ2oxaKL^f+E1xvP@N';
const totpKey = CryptoJS.enc.Utf8.parse(
  Array.from(TOTP_SEED, (char, index) => char.charCodeAt(0) ^ (index % 33 + 9)).join(''),
);

function totp(seconds: number) {
  const counter = Math.floor(seconds / 30);
  const digest = CryptoJS.HmacSHA1(CryptoJS.lib.WordArray.create([0, counter]), totpKey);
  const byte = (index: number) => (digest.words[index >>> 2] >>> (24 - (index % 4) * 8)) & 255;
  const offset = byte(19) & 15;
  const value = ((byte(offset) & 127) << 24) | (byte(offset + 1) << 16) | (byte(offset + 2) << 8) | byte(offset + 3);
  return String(value % 1_000_000).padStart(6, '0');
}

type SpotifyCookieModule = {
  spotifyLoginCookie?: () => Promise<string | null>;
  clearSpotifyLoginCookie?: () => Promise<void>;
};

function spotifyCookieModule() {
  return requireOptionalNativeModule<SpotifyCookieModule>('KineSyncRustLyrics');
}

type CookieRead = { promise: Promise<string | null>; signal?: AbortSignal };
let cookie: CookieRead | undefined;
let cookieRevision = 0;
let clearingCookie: Promise<void> | undefined;
let nativeCookieClear: Promise<void> | undefined;

function boundedCookieOperation<T>(work: Promise<T>, operation: 'read' | 'cleanup', signal?: AbortSignal) {
  let timeout: ReturnType<typeof setTimeout>;
  let abort: () => void;
  return new Promise<T>((resolve, reject) => {
    timeout = setTimeout(() => reject(new Error(`Spotify cookie ${operation} timed out.`)), COOKIE_DEADLINE_MS);
    abort = () => reject(new Error(`Spotify cookie ${operation} interrupted.`));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    work.then(resolve, reject);
  }).finally(() => {
    clearTimeout(timeout);
    signal?.removeEventListener('abort', abort);
  });
}

export function invalidateSpotifyCredentials() {
  cookieRevision++;
  cookie = undefined;
  verifiedBearer = Promise.resolve(null);
}

export function clearSpotifyCookie() {
  cookieRevision++;
  cookie = undefined;
  // A timed-out native clear can still complete. Share it with later cleanup
  // attempts so login cannot race a second clear against the original one.
  nativeCookieClear ??= (async () => {
    const native = spotifyCookieModule();
    if (!native?.clearSpotifyLoginCookie) throw new Error('Spotify logout requires an updated native app.');
    await native.clearSpotifyLoginCookie();
  })().finally(() => { nativeCookieClear = undefined; });
  clearingCookie = boundedCookieOperation(nativeCookieClear, 'cleanup');
  return clearingCookie;
}

export function readSpotifyCookie(reload = false, signal?: AbortSignal) {
  if (reload || cookie?.signal?.aborted) cookie = undefined;
  if (cookie) return cookie.promise;
  const work = (clearingCookie ?? Promise.resolve()).then(() => {
    if (cookie !== pending || signal?.aborted) throw new Error('Spotify cookie read interrupted.');
    const native = spotifyCookieModule();
    if (!native?.spotifyLoginCookie) throw new Error('Spotify login requires an updated native app.');
    return native.spotifyLoginCookie();
  });
  const pending: CookieRead = {
    signal,
    promise: boundedCookieOperation(work, 'read', signal).then(value => {
      if (cookie !== pending || signal?.aborted) throw new Error('Spotify cookie read interrupted.');
      if (value) pending.signal = undefined;
      else cookie = undefined;
      return value;
    }).catch(error => {
      if (cookie === pending) cookie = undefined;
      throw error;
    }),
  };
  cookie = pending;
  return pending.promise;
}

export type SpotifyBearer = { token: string; expiresAt: number };
export type AcquiredSpotifyBearer = SpotifyBearer & { fromCache: boolean };

let verifiedBearer: Promise<SpotifyBearer | null> | undefined;
let bearerWrites = Promise.resolve();
let initialRecord: Promise<string | null> | undefined;

function readInitialRecord() {
  return initialRecord ??= SecureStore.getItemAsync(SPOTIFY_VERIFIED_BEARER_KEY);
}

export function persistSpotifyLogoutTombstone() {
  const write = bearerWrites.then(() => SecureStore.setItemAsync(SPOTIFY_VERIFIED_BEARER_KEY, SPOTIFY_LOGOUT_TOMBSTONE));
  bearerWrites = write.catch(() => {});
  return write;
}

function readVerifiedBearer() {
  return verifiedBearer ??= readInitialRecord().then(value => {
    const bearer = value && value !== SPOTIFY_LOGOUT_TOMBSTONE ? JSON.parse(value) : null;
    return bearer && typeof bearer.token === 'string' && bearer.token && Number.isFinite(bearer.expiresAt)
      && validToken(bearer.token) ? bearer as SpotifyBearer : null;
  }).catch(() => null);
}

export async function cachedSpotifyBearer(margin = 0): Promise<SpotifyBearer | null> {
  if (Platform.OS === 'web' || await readSpotifyCredentialBarrier()) return null;
  const pending = readVerifiedBearer();
  const bearer = await pending;
  return !await readSpotifyCredentialBarrier() && pending === verifiedBearer && bearer && bearer.expiresAt > Date.now() + margin ? bearer : null;
}

export async function writeSpotifySettingsBearer(bearer: SpotifyBearer | null) {
  const result = await saveMobileLyricsSettings({
    spotifyWebToken: bearer?.token ?? '',
    spotifyWebTokenExpiresAt: bearer?.expiresAt ?? 0,
  });
  if (result.persistence !== 'durable') throw new Error('Spotify lyrics credentials could not be saved.');
}

export function saveSpotifyBearer(bearer: SpotifyBearer | null) {
  const credential = bearer && { token: bearer.token, expiresAt: bearer.expiresAt };
  verifiedBearer = Promise.resolve(credential);
  // The old settings field also serves lyrics requests and historically could
  // hold guest or manually entered tokens. Keep authentication proof separate.
  const settingsWrite = writeSpotifySettingsBearer(credential);
  if (Platform.OS === 'web') return settingsWrite;
  const secureWrite = bearerWrites.then(() => bearer
    ? SecureStore.setItemAsync(SPOTIFY_VERIFIED_BEARER_KEY, JSON.stringify(credential))
    : SecureStore.deleteItemAsync(SPOTIFY_VERIFIED_BEARER_KEY));
  bearerWrites = secureWrite.catch(() => {});
  return Promise.all([secureWrite, settingsWrite]);
}

export class SpotifySessionRateLimit extends Error {
  readonly response: { headers: { get(name: string): string | null } };

  constructor(response: { headers: { get(name: string): string | null } }) {
    super('Spotify session rate limited.');
    const retryAfter = response.headers.get('retry-after');
    const date = response.headers.get('date');
    this.response = { headers: { get: name => name === 'retry-after' ? retryAfter : name === 'date' ? date : null } };
  }
}

function checkResponse(response: { status: number; ok: boolean; headers: { get(name: string): string | null } }) {
  if (response.status === 429) throw new SpotifySessionRateLimit(response);
  if (!response.ok) throw new Error('Spotify session request failed.');
}

function validToken(token: unknown): token is string {
  return typeof token === 'string' && token.length < 4096 && /^[A-Za-z0-9._~+/-]+=*$/.test(token);
}

function assertActive(signal: AbortSignal, revision: number) {
  if (signal.aborted || revision !== cookieRevision) throw new Error('Spotify session request interrupted.');
}

export async function fetchSpotifyBearer(signal: AbortSignal, force: boolean, interactive = false, observer?: AuthObserver): Promise<AcquiredSpotifyBearer | null> {
  function observe(phase: AuthPhase) {
    try { if (interactive) observer?.(phase); } catch { /* Diagnostics cannot affect credentials. */ }
  }
  assertActive(signal, cookieRevision);
  const revision = cookieRevision;
  if (!interactive && await readSpotifyCredentialBarrier()) throw new Error('Spotify credentials are blocked.');
  assertActive(signal, revision);
  const cached = interactive ? null : await cachedSpotifyBearer();
  assertActive(signal, revision);
  if (!force && cached && cached.expiresAt > Date.now() + RENEWAL_MARGIN_MS) return { ...cached, fromCache: true };
  observe('cookie-start');
  let spDc: Awaited<ReturnType<typeof readSpotifyCookie>>;
  try {
    spDc = await readSpotifyCookie(force || interactive, signal);
  } catch (error) {
    observe('cookie-failed');
    throw error;
  }
  assertActive(signal, revision);
  observe(spDc ? 'cookie-present' : 'cookie-empty');
  if (!spDc) return null;
  if (!/^[\x21\x23-\x2B\x2D-\x3A\x3C-\x5B\x5D-\x7E]+$/.test(spDc)) {
    throw new Error('Invalid Spotify cookie.');
  }

  const renewal = !interactive && (force || !!cached);
  let serverTime: number | undefined;
  if (renewal) {
    const clock = await fetch(SPOTIFY_COOKIE_CHECK_URL, { signal, credentials: 'omit' });
    assertActive(signal, revision);
    checkResponse(clock);
    const body = await clock.json();
    assertActive(signal, revision);
    if (!Number.isFinite(body.serverTime) || body.serverTime <= 0) throw new Error('Invalid Spotify server clock.');
    serverTime = body.serverTime;
  }
  const query = new URLSearchParams({
    reason: renewal ? 'transport' : 'init',
    productType: 'web-player',
    totp: totp(Date.now() / 1000),
    totpServer: serverTime === undefined ? 'unavailable' : totp(serverTime),
    totpVer: TOTP_VERSION,
  });
  observe('exchange-start');
  const response = await nativeFetch(`${TOKEN_URL}?${query}`, {
    signal,
    credentials: 'omit',
    redirect: 'error',
    headers: { Accept: 'application/json', Cookie: `sp_dc=${spDc}` },
  });
  assertActive(signal, revision);
  if (response.redirected || (response.url && new URL(response.url).origin !== new URL(TOKEN_URL).origin)) {
    throw new Error('Invalid Spotify token response origin.');
  }
  checkResponse(response);
  const { isAnonymous, accessToken: token, accessTokenExpirationTimestampMs: expiresAt } = await response.json();
  assertActive(signal, revision);
  if (isAnonymous === true) return null;
  if (isAnonymous !== false || !validToken(token) ||
      !Number.isFinite(expiresAt) || expiresAt <= Date.now() + 30_000) {
    throw new Error('Invalid Spotify token response.');
  }
  return { token, expiresAt, fromCache: false };
}

export class SpotifyRouteTransportError extends Error {
  constructor(readonly stage: 'headers' | 'body', readonly reason: 'timeout' | 'transport') {
    super(reason === 'timeout' ? 'Spotify route discovery timed out.' : 'Spotify route discovery could not connect.');
  }
}

// Compare account scope only after bearer acquisition has verified the credential.
// Opaque tokens can prove continuity only when the credential itself matches.
export function spotifyRouteIdentity(token: string): string {
  try {
    const { Buffer } = require('buffer') as typeof import('buffer');
    const subject: unknown = JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString()).sub;
    if (typeof subject === 'string' && subject) return `account:${subject}`;
  } catch { /* The bearer may be opaque. */ }
  return `bearer:${CryptoJS.SHA256(token)}`;
}

export type SpotifyRoutes = { dealer: string; spclient: string };

export async function resolveSpotifyRoutes(signal: AbortSignal): Promise<SpotifyRoutes> {
  const revision = cookieRevision;
  assertActive(signal, revision);
  const route = new AbortController();
  let stage: 'headers' | 'body' = 'headers';
  let stop!: (error: Error) => void;
  const stopped = new Promise<never>((_, reject) => { stop = reject; });
  const interrupt = () => {
    stop(new Error('Spotify session request interrupted.'));
    route.abort();
  };
  const deadline = setTimeout(() => {
    stop(new SpotifyRouteTransportError(stage, 'timeout'));
    route.abort();
  }, ROUTE_DEADLINE_MS);
  signal.addEventListener('abort', interrupt, { once: true });
  try {
    const discover = async () => {
      const response = await fetch('https://apresolve.spotify.com/?type=dealer-g2&type=spclient', { signal: route.signal })
        .catch(error => {
          assertActive(route.signal, revision);
          if (error?.name === 'AbortError') throw error;
          throw new SpotifyRouteTransportError('headers', 'transport');
        });
      assertActive(route.signal, revision);
      checkResponse(response);
      stage = 'body';
      const data = await response.json();
      assertActive(route.signal, revision);
      const dealerHost = data?.['dealer-g2']?.[0];
      const spclientHost = data?.spclient?.[0];
      if (typeof dealerHost !== 'string' || !/^[a-z0-9-]+-dealer\.g2\.spotify\.com:443$/.test(dealerHost) ||
          typeof spclientHost !== 'string' || !/^[a-z0-9-]+-spclient\.spotify\.com:443$/.test(spclientHost)) {
        throw new Error('Invalid Spotify service routes.');
      }
      return {
        dealer: `wss://${dealerHost.slice(0, -4)}/`,
        spclient: `https://${spclientHost.slice(0, -4)}`,
      };
    };
    const endpoints = await Promise.race([stopped, discover()]);
    assertActive(signal, revision);
    return endpoints;
  } catch (error) {
    assertActive(signal, revision);
    throw error;
  } finally {
    clearTimeout(deadline);
    signal.removeEventListener('abort', interrupt);
  }
}
