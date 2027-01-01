const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

const compile = file => ts.transpileModule(fs.readFileSync(path.join(__dirname, '..', file), 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true },
}).outputText;
const sessionScript = compile('lib/spotify-detector/session.ts');
const reconnectScript = compile('lib/spotify-detector/reconnect.ts');
const storeScript = compile('store/spotify-session-store.ts');
const settingsScript = compile('lib/mobile-lyrics-settings.ts');
const lyricsScript = compile('lib/mobile-lyrics-client.ts');
const settingsKey = 'kinesync_mobile_lyrics_secure_v1';
const markerKey = 'kinesync_spotify_logged_out';
const now = 1_900_000_000_000;
const good = { token: 'private-fixture-bearer', expiresAt: now + 3_600_000 };
const cookie = 'private-fixture-cookie';
const tokenUrl = 'https://open.spotify.com/api/token';
const clockUrl = 'https://open.spotify.com/api/server-time';
const routesUrl = 'https://apresolve.spotify.com/?type=dealer-g2&type=spclient';
const routeBody = { 'dealer-g2': ['edge-dealer.g2.spotify.com:443'], spclient: ['edge-spclient.spotify.com:443'] };
const authBody = { isAnonymous: false, accessToken: good.token, accessTokenExpirationTimestampMs: good.expiresAt };
const signal = () => new AbortController().signal;
const flush = () => new Promise(resolve => setImmediate(resolve));
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function response(body, { status = 200, headers, url = tokenUrl, redirected = false } = {}) {
  return { status, ok: status >= 200 && status < 300, url, redirected, headers: new Headers(headers),
    json: async () => typeof body === 'function' ? body() : body };
}
function harness({
  stored, settingsStored = JSON.stringify({ spotifyWebToken: 'legacy-fixture', spotifyWebTokenExpiresAt: good.expiresAt }),
  persistedLogout = null, cookieValue = cookie, clear, readBearer, deleteBearer, writeMarker, afterMarker, writeBearer, writeSettings,
} = {}) {
  const requests = [], events = [], logs = [];
  let reads = 0;
  const h = {
    requests, events, logs,
    tokenResponse: () => response(authBody),
    routeResponse: () => response(routeBody, { url: routesUrl }),
    cookieResponse: () => cookieValue,
    get cookieReads() { return reads; },
    get stored() { return stored; },
    get settingsStored() { return settingsStored; },
    get persistedLogout() { return persistedLogout; },
  };
  const modules = {
    'crypto-js': require('crypto-js'),
    'expo/fetch': { fetch: async (url, options) => { requests.push({ url, options }); return h.tokenResponse(); } },
    'expo-secure-store': {
      getItemAsync: async key => key === settingsKey ? settingsStored : readBearer ? readBearer() : stored,
      setItemAsync: async (key, value) => {
        if (key === settingsKey) {
          events.push('settings:write');
          await writeSettings?.(value);
          settingsStored = value;
          return;
        }
        await writeBearer?.(value);
        stored = value;
        events.push('save');
      },
      deleteItemAsync: async () => { if (deleteBearer) await deleteBearer(); stored = null; events.push('delete'); },
    },
    'react-native': { Platform: { OS: 'ios' }, AppState: { addEventListener() {} } },
    'expo-modules-core': {
      requireOptionalNativeModule: name => {
        assert.equal(name, 'KineSyncRustLyrics');
        return {
          spotifyLoginCookie: async () => { reads++; return h.cookieResponse(); },
          clearSpotifyLoginCookie: async () => { events.push('clear'); await clear?.(); cookieValue = null; },
        };
      },
    },
    '@react-native-async-storage/async-storage': {
      getItem: async key => key === markerKey ? persistedLogout : null,
      removeItem: async () => {},
      setItem: async (key, value) => {
        assert.equal(key, markerKey);
        if (writeMarker) await writeMarker(value);
        persistedLogout = value;
        events.push(`marker:${value}`);
        await afterMarker?.(value);
      },
    },
    zustand: {
      create: initialize => {
        const setState = update => {
          const next = typeof update === 'function' ? update(state) : update;
          state = { ...state, ...next };
        };
        let state = initialize(setState);
        return { setState, getState: () => state };
      },
    },
  };
  const context = {
    exports: {}, URL, URLSearchParams, AbortController, setTimeout, clearTimeout, Date: { now: () => now },
    fetch: async (url, options) => {
      requests.push({ url, options });
      if (url === clockUrl) return response({ serverTime: now / 1000 });
      assert.equal(url, routesUrl);
      return h.routeResponse();
    },
    require: name => { assert(name in modules, name); return modules[name]; },
    console: Object.fromEntries(['log', 'warn', 'error', 'debug', 'info'].map(level => [level, (...args) => logs.push(args)])),
  };
  const settings = {};
  vm.runInNewContext(settingsScript, { ...context, exports: settings });
  h.settings = modules['../mobile-lyrics-settings'] = modules['@/lib/mobile-lyrics-settings'] = settings;
  const reconnect = {};
  vm.runInNewContext(reconnectScript, { ...context, exports: reconnect });
  modules['./reconnect'] = reconnect;
  vm.runInNewContext(sessionScript, context);
  h.api = modules['@/lib/spotify-detector/session'] = context.exports;
  h.loadStore = () => {
    const exports = {};
    vm.runInNewContext(storeScript, { ...context, exports });
    return Object.assign(exports.useSpotifySessionStore, {
      prepare: exports.prepareSpotifyLogin, finish: exports.finishSpotifyLogin, cancel: exports.cancelSpotifyLogin,
    });
  };
  h.loadLyricsReaders = () => {
    let readers;
    Object.assign(modules, {
      '@/lib/mobile-lyrics-service': { createLyricsService: options => { readers = options; return {}; } },
      '@/lib/mobile-lyrics-vault': { startMobileVaultRefresh() {} },
      '@/store/playback-store': {},
      '../../DesktopBridge/src/spicyLyricsConfig.json': {},
      './track-identity-resolver': {},
      '@/lib/spotify-player-actions': {},
      '@/lib/mobile-musixmatch-token': {},
    });
    vm.runInNewContext(lyricsScript, { ...context, exports: {}, process: { env: {} } });
    return readers;
  };
  return h;
}

function coldRelaunch(snapshot) {
  return harness({
    stored: snapshot.stored, settingsStored: snapshot.settingsStored, persistedLogout: snapshot.persistedLogout,
  });
}

async function assertColdReadersBlocked(snapshot) {
  const cold = coldRelaunch(snapshot);
  const readers = cold.loadLyricsReaders();
  assert.equal(readers.getSpotifyWebToken(), '', 'lyrics callbacks fail closed before hydration');
  const settings = await cold.settings.getMobileLyricsSettings();
  assert.equal(settings.spotifyWebToken, '', 'settings read hides revoked durable credentials');
  assert.equal(cold.settings.getCachedMobileLyricsSettings().spotifyWebToken, '');
  const saved = await cold.settings.saveMobileLyricsSettings({ geminiApiKey: 'fixture-key' });
  assert.equal(saved.spotifyWebToken, '', 'saving unrelated settings cannot expose a revoked bearer');
  assert.equal(readers.getSpotifyWebToken(), '');
  assert.equal(readers.getSpotifyAccessToken(), '');
  assert.equal(await cold.api.cachedSpotifyBearer(), null);
  await assert.rejects(cold.api.fetchSpotifyBearer(signal(), false), /blocked/);
  assert.equal(cold.cookieReads, 0, 'revoked detector credentials cannot trigger cookie acquisition');
  const store = cold.loadStore();
  await flush();
  assert.equal(store.getState().status, 'signedOut');
}

function checkNativeCookieBridgeWiring() {
  const modulePath = path.join(__dirname, '../modules/kinesync-rust-lyrics');
  const ios = fs.readFileSync(path.join(modulePath, 'ios/KineSyncRustLyricsModule.swift'), 'utf8');
  const android = fs.readFileSync(path.join(modulePath,
    'android/src/main/java/dev/kineticron/rustlyrics/KineSyncRustLyricsModule.kt'), 'utf8');
  assert(ios.includes(tokenUrl) && android.includes(tokenUrl), 'cookie selection targets the token request URL');
  assert.match(ios, /matchesSpotifyTokenURL[\s\S]*?cookie\.isSecure[\s\S]*?cookie\.expiresDate[\s\S]*?cookie\.path/);
  assert.match(ios, /clearSpotifyLoginCookie[\s\S]*?httpCookieStore[\s\S]*?HTTPCookieStorage\.shared/);
  assert.match(ios, /shared\.deleteCookie[\s\S]*?webKit\.delete[\s\S]*?ERR_SPOTIFY_COOKIE_CLEAR/);
  assert.match(android, /manager\.setCookie\(url, expired\) \{ success ->[\s\S]*?success != true/);
  assert.match(android, /if \(failed \|\| remains\)[\s\S]*?promise\.reject/);
}

async function main() {
  checkNativeCookieBridgeWiring();
  const cached = harness({ stored: JSON.stringify(good) });
  const store = cached.loadStore();
  assert.equal(store.getState().status, 'connecting');
  assert.equal(store.getState().hydrated, false);
  await flush();
  assert.equal(store.getState().status, 'signedIn');
  assert.equal(store.getState().hydrated, true);
  assert.equal((await cached.api.fetchSpotifyBearer(signal(), false)).fromCache, true);
  assert.equal(cached.requests.length, 0, 'cached startup avoids the token endpoint');
  assert.equal(cached.cookieReads, 0, 'cached startup avoids reading the native cookie');

  const loggedOut = harness({ stored: JSON.stringify(good), persistedLogout: 'true' });
  const loggedOutStore = loggedOut.loadStore();
  await flush();
  assert.equal(loggedOutStore.getState().status, 'signedOut');
  assert.equal(loggedOutStore.getState().loggedOut, true);
  const legacy = harness();
  const legacyStore = legacy.loadStore();
  await flush();
  assert.equal(legacyStore.getState().status, 'connecting', 'legacy bearer has no authenticated provenance');

  const soon = harness({ stored: JSON.stringify({ ...good, expiresAt: now + 50_000 }) });
  assert.equal((await soon.api.fetchSpotifyBearer(signal(), false)).expiresAt, good.expiresAt);
  assert.equal(soon.requests[0].url, clockUrl);
  const token = soon.requests[1];
  const url = new URL(token.url);
  assert.equal(url.origin + url.pathname, tokenUrl);
  assert.equal(url.searchParams.get('reason'), 'transport');
  assert.equal(url.searchParams.get('productType'), 'web-player');
  assert.match(url.searchParams.get('totp'), /^\d{6}$/);
  assert.match(url.searchParams.get('totpServer'), /^\d{6}$/);
  assert.match(url.searchParams.get('totpVer'), /^\d+$/);
  assert.equal(token.options.headers.Cookie, `sp_dc=${cookie}`);
  assert.equal(token.options.credentials, 'omit');
  assert.equal(token.options.redirect, 'error');
  assert(!token.url.includes(cookie));
  assert(!token.url.includes(good.token));
  soon.cookieResponse = () => 'rotated-cookie-fixture';
  await soon.api.fetchSpotifyBearer(signal(), true);
  assert.equal(soon.cookieReads, 2, 'forced recovery rereads the native cookie');
  assert.equal(soon.requests.at(-1).options.headers.Cookie, 'sp_dc=rotated-cookie-fixture');
  const expired = harness({ stored: JSON.stringify({ ...good, expiresAt: now - 1 }) });
  assert.equal(await expired.api.cachedSpotifyBearer(), null);
  await expired.api.fetchSpotifyBearer(signal(), false);
  assert.equal(new URL(expired.requests[0].url).searchParams.get('reason'), 'init');

  const interactive = harness({ stored: JSON.stringify(good) });
  const interactiveResult = await interactive.api.fetchSpotifyBearer(signal(), true, true);
  assert.equal(interactive.cookieReads, 1);
  assert.equal(new URL(interactive.requests[0].url).searchParams.get('reason'), 'init');
  await interactive.api.saveSpotifyBearer(interactiveResult);
  assert.equal(JSON.parse(interactive.stored).token, good.token);

  const guest = harness();
  guest.tokenResponse = () => response({ isAnonymous: true });
  assert.equal(await guest.api.fetchSpotifyBearer(signal(), false), null);
  for (const status of [401, 403]) {
    const h = harness();
    h.tokenResponse = () => response({ isAnonymous: true }, { status });
    await assert.rejects(h.api.fetchSpotifyBearer(signal(), false), /request failed/);
  }
  const noCookie = harness({ cookieValue: null });
  assert.equal(await noCookie.api.fetchSpotifyBearer(signal(), false), null);
  assert.equal(noCookie.requests.length, 0);
  noCookie.cookieResponse = () => cookie;
  assert.equal((await noCookie.api.fetchSpotifyBearer(signal(), false)).token, good.token);
  assert.equal(noCookie.cookieReads, 2, 'an absent cookie does not poison later acquisition');
  for (const invalid of ['a;b', 'a\r\nb', 'a b', '"quoted"']) {
    const h = harness({ cookieValue: invalid });
    await assert.rejects(h.api.fetchSpotifyBearer(signal(), false), /Invalid Spotify cookie/);
    assert.equal(h.requests.length, 0);
  }
  for (const [status, body, wanted] of [
    [400, { isAnonymous: true }, /request failed/],
    [503, null, /request failed/],
    [302, null, /request failed/],
    [200, { ...authBody, isAnonymous: undefined }, /Invalid Spotify token/],
    [200, { ...authBody, accessToken: 'a\r\nb' }, /Invalid Spotify token/],
    [200, { ...authBody, accessTokenExpirationTimestampMs: now }, /Invalid Spotify token/],
    [200, () => { throw new SyntaxError('malformed JSON'); }, /malformed JSON/],
  ]) {
    const h = harness();
    h.tokenResponse = () => response(body, { status });
    await assert.rejects(h.api.fetchSpotifyBearer(signal(), false), wanted);
  }
  const timeout = harness();
  timeout.tokenResponse = () => { throw new Error('simulated timeout'); };
  await assert.rejects(timeout.api.fetchSpotifyBearer(signal(), false), /simulated timeout/);
  for (const unexpected of [
    { status: 403, redirected: true },
    { status: 403, url: 'https://open.spotify.com.evil.invalid/api/token' },
  ]) {
    const h = harness();
    h.tokenResponse = () => response(null, unexpected);
    await assert.rejects(h.api.fetchSpotifyBearer(signal(), false), /response origin/);
  }

  const limited = harness();
  limited.tokenResponse = () => response(null, { status: 429, headers: { 'retry-after': '17', cookie } });
  await assert.rejects(limited.api.fetchSpotifyBearer(signal(), false), error => {
    assert(error instanceof limited.api.SpotifySessionRateLimit);
    assert.equal(error.response.headers.get('retry-after'), '17');
    assert.equal(error.response.headers.get('cookie'), null);
    return true;
  });
  const routed = harness();
  const resolved = await routed.api.resolveSpotifyRoutes(signal());
  assert.equal(resolved.dealer, 'wss://edge-dealer.g2.spotify.com/');
  assert.equal(resolved.spclient, 'https://edge-spclient.spotify.com');
  assert.equal(routed.requests[0].options.headers, undefined);
  for (const body of [
    { ...routeBody, spclient: ['edge-spclient.spotify.com.evil.invalid:443'] },
    { ...routeBody, 'dealer-g2': ['user@edge-dealer.g2.spotify.com:443'] },
    { ...routeBody, 'dealer-g2': ['edge-dealer.g2.spotify.com:1234'] },
  ]) {
    routed.routeResponse = () => response(body);
    await assert.rejects(routed.api.resolveSpotifyRoutes(signal()), /Invalid Spotify service routes/);
  }

  for (const stage of ['headers', 'body', 'native cookie']) {
    const h = harness();
    const pending = deferred();
    if (stage === 'headers') h.tokenResponse = () => pending.promise;
    if (stage === 'body') h.tokenResponse = () => response(() => pending.promise);
    if (stage === 'native cookie') h.cookieResponse = () => pending.promise;
    const controller = new AbortController();
    const work = h.api.fetchSpotifyBearer(controller.signal, false);
    const rejected = assert.rejects(work, /interrupted/);
    await flush();
    controller.abort();
    pending.resolve(stage === 'headers' ? response(authBody) : stage === 'body' ? authBody : cookie);
    await rejected;
    if (stage === 'native cookie') assert.equal(h.requests.length, 0);
    assert.deepEqual(h.logs, []);
    assert.equal(h.stored, undefined);
  }

  const transfer = deferred(), deletion = deferred();
  const race = harness({ clear: () => deletion.promise });
  const raceStore = race.loadStore();
  await flush();
  race.tokenResponse = () => response(() => transfer.promise);
  const retired = assert.rejects(race.api.fetchSpotifyBearer(signal(), false), /interrupted/);
  await flush();
  const write = race.api.saveSpotifyBearer(good);
  raceStore.getState().setLoggedOut(true);
  assert.equal(raceStore.getState().status, 'signedOut');
  raceStore.getState().setSignedIn(true);
  assert.equal(raceStore.getState().status, 'signedOut');
  await flush();
  const replacement = assert.rejects(race.api.fetchSpotifyBearer(signal(), false), /blocked/);
  await flush();
  assert.equal(race.cookieReads, 1, 'background acquisition cannot read the cookie after logout');
  transfer.resolve(authBody);
  deletion.resolve();
  await retired;
  await write;
  await replacement;
  await flush();
  assert.equal(race.stored, null, 'logout deletion wins over an earlier queued secure write');
  assert(race.events.indexOf('marker:true') < race.events.indexOf('clear'));
  assert(race.events.indexOf('marker:true') < race.events.indexOf('delete'));
  assert(race.events.indexOf('save') < race.events.indexOf('delete'));
  assert.deepEqual(race.logs, []);

  const deletionFailure = harness({ stored: JSON.stringify(good), deleteBearer: () => { throw new Error('disk failure'); } });
  const failedStore = deletionFailure.loadStore();
  await flush();
  failedStore.getState().setLoggedOut(true);
  await flush();
  assert.equal(failedStore.getState().cleanupFailed, true);
  assert.equal(deletionFailure.persistedLogout, 'true');
  assert.equal(deletionFailure.stored, JSON.stringify(good));
  const reboot = harness({ stored: deletionFailure.stored, persistedLogout: deletionFailure.persistedLogout });
  const rebootStore = reboot.loadStore();
  await flush();
  assert.equal(rebootStore.getState().loggedOut, true);
  assert.equal(await reboot.api.cachedSpotifyBearer(), null, 'durable barrier blocks the surviving bearer after restart');
  await assert.rejects(failedStore.prepare(), /credentials could not be cleared/);
  assert.equal(failedStore.getState().signedIn, false);

  const markerFailure = harness({ stored: JSON.stringify(good), writeMarker: () => { throw new Error('disk failure'); } });
  const markerStore = markerFailure.loadStore();
  await flush();
  markerStore.getState().setLoggedOut(true);
  await flush();
  assert.equal(markerStore.getState().cleanupFailed, true);
  const fallbackReboot = harness({ stored: markerFailure.stored });
  const fallbackStore = fallbackReboot.loadStore();
  await flush();
  assert.equal(fallbackStore.getState().loggedOut, true, 'secure tombstone survives a primary marker write failure');

  assert(!markerFailure.events.includes('delete'), 'cleanup preserves a successfully written tombstone');

  const bothMarkerWritesFail = harness({
    stored: JSON.stringify(good),
    settingsStored: JSON.stringify({ spotifyWebToken: good.token, spotifyWebTokenExpiresAt: good.expiresAt }),
    writeMarker: () => { throw new Error('primary marker write failed'); },
    writeBearer: () => { throw new Error('secure tombstone write failed'); },
  });
  const failedMarkersStore = bothMarkerWritesFail.loadStore();
  await flush();
  assert.equal(failedMarkersStore.getState().status, 'signedIn');
  failedMarkersStore.getState().setLoggedOut(true);
  await flush();
  assert.equal(failedMarkersStore.getState().cleanupFailed, true);
  assert.equal(bothMarkerWritesFail.persistedLogout, null);
  assert.equal(bothMarkerWritesFail.stored, null, 'delete is attempted even when both marker writes fail');
  assert(bothMarkerWritesFail.events.includes('delete'));
  assert.equal(bothMarkerWritesFail.cookieResponse(), null);
  assert.equal(JSON.parse(bothMarkerWritesFail.settingsStored).spotifyWebToken, '');

  const deletedBearerReboot = harness({
    stored: bothMarkerWritesFail.stored,
    settingsStored: bothMarkerWritesFail.settingsStored,
    persistedLogout: bothMarkerWritesFail.persistedLogout,
    cookieValue: bothMarkerWritesFail.cookieResponse(),
  });
  const deletedBearerStore = deletedBearerReboot.loadStore();
  const deletedBearerReaders = deletedBearerReboot.loadLyricsReaders();
  await deletedBearerReboot.settings.getMobileLyricsSettings();
  await flush();
  assert.equal(deletedBearerStore.getState().signedIn, false, 'cold launch cannot trust the deleted bearer');
  assert.equal(await deletedBearerReboot.api.cachedSpotifyBearer(), null);
  assert.equal(await deletedBearerReboot.api.fetchSpotifyBearer(signal(), false), null);
  assert.equal(deletedBearerReboot.requests.length, 0);
  assert.equal(deletedBearerReaders.getSpotifyWebToken(), '');
  assert.equal(deletedBearerReaders.getSpotifyAccessToken(), '');

  const commitGate = deferred();
  const signin = harness({ persistedLogout: 'true', writeBearer: () => commitGate.promise });
  const signinStore = signin.loadStore();
  await flush();
  const oldAttempt = await signinStore.prepare();
  const oldCommit = signinStore.finish(oldAttempt, good);
  await flush();
  assert.equal(signin.persistedLogout, 'true', 'durable logout remains while a new bearer write is pending');
  signinStore.getState().setLoggedOut(true);
  commitGate.resolve();
  assert.equal(await oldCommit, true, 'an explicit logout queues after the already-started commit');
  await flush();
  assert.equal(signinStore.getState().loggedOut, true);
  assert.equal(signin.persistedLogout, 'true');
  assert.equal(signin.stored, null);
  await assertColdReadersBlocked(signin);
  const newAttempt = await signinStore.prepare();
  assert.equal(await signinStore.finish(oldAttempt, good), false);
  assert.equal(await signinStore.finish(newAttempt, null), false);
  assert.equal(await signinStore.finish(newAttempt, good), true);
  assert.equal(signin.persistedLogout, 'false');
  assert.equal(signinStore.getState().status, 'signedIn');
  assert.equal(signinStore.getState().loginVersion, 1);

  const interruptedMarker = deferred(), acknowledgement = deferred();
  const interrupted = harness({
    persistedLogout: 'true',
    writeSettings: value => {
      if (JSON.parse(value).spotifyWebToken) assert.equal(interruptedStore.getState().loginCommitting, true);
    },
    writeBearer: () => assert.equal(interruptedStore.getState().loginCommitting, true),
    writeMarker: value => value === 'false' ? interruptedMarker.promise : undefined,
    afterMarker: value => value === 'false' ? acknowledgement.promise : undefined,
  });
  const interruptedStore = interrupted.loadStore();
  await flush();
  const dismissedAttempt = await interruptedStore.prepare();
  assert.equal(interruptedStore.cancel(), true);
  assert.equal(await interruptedStore.finish(dismissedAttempt, good), false, 'dismissal cancels a staged attempt synchronously');
  const interruptionAttempt = await interruptedStore.prepare();
  const cancelledBefore = new AbortController();
  cancelledBefore.abort();
  assert.equal(await interruptedStore.finish(interruptionAttempt, good, cancelledBefore.signal), false);
  assert.equal(interrupted.stored, null, 'cancelling before commit writes no bearer');

  const cancellation = new AbortController();
  const committing = interruptedStore.finish(interruptionAttempt, good, cancellation.signal);
  await flush();
  assert.equal(interruptedStore.getState().loginCommitting, true);
  assert.equal(interruptedStore.cancel(), false);
  assert.equal(interrupted.persistedLogout, 'true');
  assert.equal(JSON.parse(interrupted.stored).token, good.token);
  await assertColdReadersBlocked(interrupted);
  cancellation.abort(); // Programmatic unmount can occur after the UI locks dismissal.
  interruptedMarker.resolve();
  await flush();
  assert.equal(interrupted.persistedLogout, 'false');
  assert.equal(interruptedStore.getState().loginCommitting, true);
  assert.equal(interruptedStore.getState().loginVersion, 0, 'the caller has not received the durable write acknowledgment');
  const committed = coldRelaunch(interrupted);
  const committedStore = committed.loadStore();
  const committedReaders = committed.loadLyricsReaders();
  await flush();
  assert.equal(committedStore.getState().status, 'signedIn');
  assert.equal((await committed.api.cachedSpotifyBearer()).token, good.token);
  assert.equal(committedReaders.getSpotifyWebToken(), good.token);
  assert.equal(committedReaders.getSpotifyAccessToken(), good.token);
  acknowledgement.resolve();
  assert.equal(await committing, true, 'once locked, commit succeeds despite unmount');
  assert.equal(interruptedStore.getState().loginCommitting, false);
  assert.equal(interruptedStore.getState().loginVersion, 1);

  const leaked = JSON.stringify({ spotifyWebToken: good.token, spotifyWebTokenExpiresAt: good.expiresAt });
  for (const failMarker of [false, true]) {
    const diskFailure = () => { throw new Error('simulated disk failure'); };
    const stale = harness({
      stored: JSON.stringify(good), settingsStored: leaked,
      writeSettings: diskFailure, writeMarker: failMarker ? diskFailure : undefined,
    });
    const staleStore = stale.loadStore();
    await flush();
    staleStore.getState().setLoggedOut(true);
    await flush();
    assert.equal(staleStore.getState().cleanupFailed, true);
    assert.equal(stale.settingsStored, leaked, 'fixture preserves the leaked durable settings bearer');
    assert(stale.events.includes('settings:write'), 'logout attempts to clean settings even on primary marker failure');
    await assertColdReadersBlocked(stale);
  }

  const failedCommit = harness({ persistedLogout: 'true', writeMarker: value => {
    if (value === 'false') throw new Error('commit marker write failed');
  } });
  const failedCommitStore = failedCommit.loadStore();
  await flush();
  const failedAttempt = await failedCommitStore.prepare();
  await assert.rejects(failedCommitStore.finish(failedAttempt, good), /commit marker write failed/);
  assert.equal(failedCommitStore.getState().loginCommitting, false);
  await assertColdReadersBlocked(failedCommit);

  const pendingHydration = deferred();
  const hydration = harness({ readBearer: () => pendingHydration.promise });
  const hydrationStore = hydration.loadStore();
  hydrationStore.getState().setLoggedOut(true);
  pendingHydration.resolve(JSON.stringify(good));
  await flush();
  assert.equal(hydrationStore.getState().hydrated, true);
  assert.equal(hydrationStore.getState().status, 'signedOut');
  assert.equal(await hydration.api.cachedSpotifyBearer(), null);

  for (const h of [cached, loggedOut, legacy, soon, expired, interactive, limited, routed, hydration]) {
    assert.deepEqual(h.logs, [], 'session code never logs credential-bearing requests or responses');
  }
  console.log('Spotify HTTP session checks passed.');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
