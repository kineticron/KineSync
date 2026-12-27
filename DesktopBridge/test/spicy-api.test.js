"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const test = require("node:test");

const trackId = "1QV6tiMFM6fSOKOGLMHYYg";
const key = "sl_pk_test_client";
const profile = { username: "creator", id: "123", url: "https://spicylyrics.org/uid/123" };
const body = {
  id: trackId, source: "spicy_lyrics", Type: "Syllable", StartTime: 1, EndTime: 4,
  UploadAttribution: { Maker: profile, Uploader: profile },
  SongWriters: ["Writer"],
  Content: [{ Type: "Vocal", Lead: { StartTime: 1, EndTime: 4,
    Syllables: [{ Text: "Hello", StartTime: 1, EndTime: 4, IsPartOfWord: false }] } }],
};

function load(fetch, mobile = false, native = false) {
  const src = path.resolve(__dirname, "../src");
  const module = { exports: {} };
  const context = vm.createContext({
    navigator: native ? { product: "ReactNative" } : {},
    AbortController, Buffer, clearTimeout, setTimeout, clearInterval, setInterval,
    TextDecoder, URL, URLSearchParams, console, fetch, global: {}, module,
    exports: module.exports, process: { env: {} },
    require: createRequire(path.join(src, "lyricsService.js")),
  });
  if (native) {
    const localRequire = context.require;
    context.require = id => id === "expo/fetch" ? { fetch } :
      id === "./spicy-client-check/index" ? { spicyCheck: { validation: async () => "test-validation" } } : localRequire(id);
  }
  if (mobile) {
    let source = fs.readFileSync(path.resolve(src, "../../ExpoLyrics/lib/mobile-lyrics-service.js"), "utf8");
    source = source.replace(/^import .*;\r?\n/gm, "");
    source = source.slice(0, source.indexOf("export {"));
    vm.runInContext(source, context);
  } else {
    const index = fs.readFileSync(path.join(src, "lyrics/index.js"), "utf8");
    const partList = index.match(/const partFiles = \[([\s\S]*?)\];/)[1];
    for (const match of partList.matchAll(/"([^"]+)"/g)) {
      vm.runInContext(fs.readFileSync(path.join(src, "lyrics/parts", match[1]), "utf8"), context);
    }
  }
  return context;
}

for (const mobile of [false, true]) {
  test(`${mobile ? "mobile" : "desktop"} opted-in playback tries the direct query before publishable-key fallback`, async () => {
    const token = "opaque.test+token/with-padding==";
    const { SLObjPack } = require("../src/slObjPack");
    for (const mode of ["community", "wrong-track", "queued", "notice", "non-community", "malformed", "revoked", "disabled"]) {
      const calls = [];
      const context = load(async (url, options) => {
        calls.push({ url, options });
        if (url.endsWith("/version")) {
          if (mode === "revoked") context.enabled = false;
          return new Response("6.6.10");
        }
        if (url.endsWith("/query")) {
          if (mode === "notice") return Response.json({ queries: [{ _notice: "Only official clients" }] });
          const data = mode === "malformed" ? [[], []] : new SLObjPack().pack({
            ...body, source: mode === "non-community" ? "apple_music" : "spl", id: mode === "wrong-track" ? "x".repeat(22) : trackId,
          });
          return Response.json({ queries: [{ _notice: "Service notice" }, { operation: "lyrics", operationId: 0,
            result: { httpStatus: mode === "queued" && calls.length === 2 ? 503 : 200, data } }] });
        }
        return Response.json({ Status: 200, Body: { ...body, source: "apple_music" } });
      }, mobile, mobile);
      context.track = { trackId, spotifyTrackId: trackId, title: "Hello", artist: "Artist", durationMs: 4000 };
      context.token = token;
      const warnings = [];
      context.console = { ...console, warn: (...args) => warnings.push(args.join(" ")) };
      context.enabled = mode !== "disabled";
      const result = await vm.runInContext(`
        createLyricsService({
          getSpotifyWebToken: () => token,
          getSpicyCommunityToken: () => enabled ? token : "",
          getSpicyLyricsPublishableKey: () => "${key}",
        }).fetchSyncedLyrics(track, { preferredSource: "spicy-lyrics" })
      `, context);
      assert.equal(JSON.stringify(result).includes(token), false);
      assert.equal(warnings.join(" ").includes(token), false);
      if (mode === "notice") assert.match(warnings.join(" "), /service notice without lyrics/);
      if (mode !== "disabled" && mode !== "revoked") {
        const { url, options } = calls[1];
        assert.equal(url, "https://api.spicylyrics.org/query");
        assert.equal(options.headers["SpicyLyrics-WebAuth"], "Bearer " + token);
        assert.equal(options.redirect, "error");
        assert.equal(options.method, "POST");
        assert.equal(options.headers.Authorization, undefined);
        assert.equal(options.headers["X-Mode"], "2");
        assert.equal(options.headers["SpicyLyrics-Version"], "6.6.10");
        if (mobile) {
          assert.equal(options.headers["SL-ClientValidation"], "test-validation");
          assert.equal(options.headers.Origin, undefined);
        } else {
          assert.equal(options.headers.Priority, "u=1, i");
          assert.equal(options.headers["Sec-Fetch-Site"], "cross-site");
          assert.equal(options.headers["Sec-CH-UA-Platform"], '"Windows"');
          assert.equal(options.headers["Accept-Encoding"], mobile ? undefined : "gzip, deflate, br, zstd");
          assert.equal(calls[0].options.headers.Origin, "https://xpui.app.spotify.com");
          assert.equal(calls[0].options.headers["User-Agent"], options.headers["User-Agent"]);
        }
        assert.equal(calls[0].options.headers.Accept, "text/plain,*/*");
        assert.deepEqual(JSON.parse(options.body), {
          client: { version: "6.6.10" },
          queries: [{ operation: "lyrics", variables: { id: trackId, auth: "SpicyLyrics-WebAuth" } }],
        });
      }
      if (mode === "community" || mode === "queued") {
        assert.equal(result.lyrics[0].syllables[0].text, "Hello");
        assert.equal(result.metadata.attribution.provider, "Spicy Lyrics");
        assert.equal(result.metadata.attribution.maker.username, "creator");
        assert.equal(result.metadata.fetchOrigin.url, "https://api.spicylyrics.org/query");
        assert.equal(calls.length, mode === "queued" ? 3 : 2);
      } else {
        assert.equal(result.metadata.attribution.provider, "Apple Music");
        assert.equal(calls.length, mode === "disabled" ? 1 : mode === "revoked" ? 2 : 3);
        assert.equal(calls.at(-1).options.headers.Authorization, "Bearer " + key);
        assert.equal(JSON.stringify(calls.at(-1)).includes(token), false);
      }
    }
  });

  test(`${mobile ? "mobile" : "desktop"} keeps fresh Spicy lyrics valid through publication and source-cache reuse`, async () => {
    let requests = 0;
    const context = load(async () => {
      requests++;
      return new Response(JSON.stringify({ Body: body, Status: 200 }));
    }, mobile);
    context.track = { trackId: "promise-by-slayr", spotifyTrackId: trackId, title: "promise", artist: "slayr", durationMs: 4000 };
    const packets = [];
    context.onPacket = packet => packets.push(packet);
    const result = await vm.runInContext(`
      const freshnessService = createLyricsService({ getSpicyLyricsPublishableKey: () => "${key}" });
      freshnessService.fetchSyncedLyrics(track, { preferredSource: "spicy-lyrics", onSyncedLyrics: onPacket });
    `, context);
    const { spicyLyricsExpiresAt } = require("../src/lyricsPolicy");
    assert.ok(packets.length > 0, "The test must exercise the actual publication path");
    for (const packet of [...packets, result]) {
      assert.ok(packet.metadata.spicyApi?.fetchedAt > 0, "Publication must retain the original retrieval time");
      assert.ok(spicyLyricsExpiresAt(packet) > Date.now(), "Fresh lyrics must not trigger an expiry refetch");
      assert.equal(packet.metadata.attribution.provider, "Spicy Lyrics");
    }
    const cached = await vm.runInContext('freshnessService.fetchSyncedLyrics(track, { preferredSource: "spicy-lyrics" })', context);
    assert.equal(requests, 1, "A fresh source-cache hit must not request the API again");
    assert.equal(cached.metadata.spicyApi.fetchedAt, result.metadata.spicyApi.fetchedAt);
    assert.equal(cached.metadata.spicyApi.expiresAt, result.metadata.spicyApi.expiresAt);
    context.packet = result;
    vm.runInContext('freshnessService.rememberPublishedLyrics(track.trackId, packet)', context);
    const published = vm.runInContext('freshnessService.getPublishedLyrics(track.trackId)', context);
    assert.equal(published.metadata.spicyApi.expiresAt, result.metadata.spicyApi.expiresAt);
  });

  test(`${mobile ? "mobile" : "desktop"} discards expired in-memory copies without waiting for another lookup`, () => {
    const context = load(() => { throw Error('Unexpected request'); }, mobile);
    let now = 1000;
    let scheduled;
    context.Date = { now: () => now };
    context.setTimeout = callback => { scheduled = callback; return { unref() {} }; };
    context.clearTimeout = () => {};
    vm.runInContext(`const expiryService = createLyricsService(); expiryService.rememberPublishedLyrics('song', {
      lyrics: [{}], source: 'spicy-lyrics-syllable', metadata: { spicyApi: { fetchedAt: 1000, expiresAt: 1010 } }
    });`, context);
    assert.equal(vm.runInContext('expiryService.getMusixmatchRuntimeStatus().publishedLyricsCacheEntries', context), 1);
    now = 1011;
    scheduled();
    assert.equal(vm.runInContext('expiryService.getMusixmatchRuntimeStatus().publishedLyricsCacheEntries', context), 0);
  });

  test(`${mobile ? "mobile" : "desktop"} accepts non-community provider payloads returned by Spicy Lyrics`, async () => {
    for (const source of ['apple_music', 'spotify', 'unknown']) {
      const context = load(async () => new Response(JSON.stringify({ Body: { ...body, source }, Status: 200 })), mobile);
      context.track = { spotifyTrackId: trackId, title: 'Hello', artist: 'Artist', durationMs: 4000 };
      context.key = key;
      const result = await vm.runInContext('fetchFromSpicyLyrics(track, { spicyLyricsPublishableKey: key })', context);
      assert.equal(result.lyrics[0].syllables[0].text, 'Hello');
      assert.equal(result.metadata.attribution.provider, source === 'apple_music' ? 'Apple Music' : source === 'spotify' ? 'Spotify' : 'Unknown');
    }
  });

  test(`${mobile ? "mobile" : "desktop"} manual Spicy pipeline publishes Apple Music lyrics without an lrc.red override`, async () => {
    const calls = [];
    const packets = [];
    const context = load(async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ Body: { ...body, source: 'apple_music' }, Status: 200 }));
    }, mobile);
    context.track = { trackId: 'manual-apple-song', spotifyTrackId: trackId, title: 'Hello', artist: 'Artist', durationMs: 4000 };
    context.key = key;
    context.onPacket = packet => packets.push(packet);
    const result = await vm.runInContext(`
      const appleManualService = createLyricsService({ getSpicyLyricsPublishableKey: () => key });
      appleManualService.fetchSyncedLyrics(track, { preferredSource: 'spicy-lyrics', onSyncedLyrics: onPacket });
    `, context);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://api.spicylyrics.org/v1/lyrics/${trackId}`);
    assert.match(result.source, /^spicy-lyrics-syllable/);
    assert.equal(result.lyrics[0].syllables[0].text, 'Hello');
    assert(packets.length > 0, 'manual source must publish through the actual service pipeline');
    assert(packets.every(packet => packet.source.startsWith('spicy-lyrics-syllable') && packet.lyrics[0].syllables[0].text === 'Hello'));
  });

  test(`${mobile ? "mobile" : "desktop"} uses official GET with only publishable authentication`, async () => {
    const calls = [];
    const context = load(async (url, options) => {
      calls.push({ url, options });
      return new Response(JSON.stringify({ Body: body, Status: 200, Type: "object" }), { status: 200 });
    }, mobile);
    context.track = { trackId: "test", spotifyTrackId: trackId, title: "Hello", artist: "Artist", durationMs: 4000 };
    context.key = key;
    const result = await vm.runInContext('fetchFromSpicyLyrics(track, { spicyLyricsPublishableKey: key })', context);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, `https://api.spicylyrics.org/v1/lyrics/${trackId}`);
    assert.equal(calls[0].options.method, "GET");
    assert.deepEqual(Object.keys(calls[0].options.headers).sort(), ["Accept", "Authorization"]);
    assert.equal(calls[0].options.headers.Authorization, `Bearer ${key}`);
    assert.equal(result.lyrics[0].lineStartTime, 1000);
    assert.equal(result.metadata.attribution.provider, "Spicy Lyrics");
    assert.equal(result.metadata.attribution.maker.url, profile.url);
    assert(result.metadata.spicyApi.expiresAt - result.metadata.spicyApi.fetchedAt <= 30 * 86400000 + 1);
  });
}

test("missing and secret keys are rejected before making any request", async () => {
  const context = load(() => { throw Error("Unexpected network request"); });
  context.trackId = trackId;
  for (const invalid of ["", "sl_sk_secret", "spotify-token"]) {
    context.key = invalid;
    await assert.rejects(vm.runInContext('fetchSpicyLyricsByTrackId(trackId, key)', context), /publishable client key/);
  }
});

for (const mobile of [false, true]) {
  test(`${mobile ? "mobile" : "desktop"} reports an empty client key as missing configuration`, async () => {
    const context = load(() => { throw Error("Unexpected network request"); }, mobile);
    context.track = { trackId: "test", spotifyTrackId: trackId, title: "Hello", artist: "Artist", durationMs: 4000 };
    await assert.rejects(
      vm.runInContext('fetchFromSpicyLyrics(track, { spicyLyricsPublishableKey: "" })', context),
      (error) => error.sourceFailureReason === "spicy:backend-missing-config",
    );
  });
}

test("404 is a source miss; auth, rate-limit and malformed replies remain errors", async () => {
  for (const status of [401, 403, 429, 503]) {
    const context = load(async () => new Response("{}", { status, headers: { "Retry-After": "60" } }));
    context.trackId = trackId; context.key = key;
    await assert.rejects(vm.runInContext('fetchSpicyLyricsByTrackId(trackId, key)', context), new RegExp(`HTTP ${status}`));
  }
  const missing = load(async () => new Response("{}", { status: 404 }));
  missing.trackId = trackId; missing.key = key;
  assert.equal(await vm.runInContext('fetchSpicyLyricsByTrackId(trackId, key)', missing), null);
  const malformed = load(async () => new Response(JSON.stringify({ Status: 200 })));
  malformed.trackId = trackId; malformed.key = key;
  await assert.rejects(vm.runInContext('fetchSpicyLyricsByTrackId(trackId, key)', malformed), /invalid API response/);
});

test("TTML export and import preserve provider, contributor links and API freshness", () => {
  const { lyricsToTtml } = require("../src/lyricsTtmlExport");
  const { parseTtmlToLyrics } = require("../src/lyricsTtmlImport");
  const metadata = {
    attribution: { source: "spicy_lyrics", provider: "Spicy Lyrics", community: true, maker: profile, uploader: profile },
    spicyApi: { fetchedAt: 100, expiresAt: 200 },
  };
  const xml = lyricsToTtml({ lyrics: [{ lineStartTime: 1000, lineEndTime: 4000, syllables: [{ text: "Hello", startTime: 1000, endTime: 4000 }] }], metadata });
  assert.match(xml, /Provided by: Spicy Lyrics/);
  assert.match(xml, /Made by: creator/);
  assert.deepEqual(parseTtmlToLyrics(xml).metadata.attribution, metadata.attribution);
  assert.deepEqual(parseTtmlToLyrics(xml).metadata.spicyApi, metadata.spicyApi);
});

test("each lyrics service keeps its own client key", async () => {
  const calls = [];
  const context = load(async (url, options) => {
    calls.push(options.headers.Authorization);
    return new Response(JSON.stringify({ Body: body, Status: 200 }));
  });
  context.track = { trackId: "test", spotifyTrackId: trackId, title: "Hello", artist: "Artist", durationMs: 4000 };
  await vm.runInContext(`
    const first = createLyricsService({ getSpicyLyricsPublishableKey: () => "sl_pk_first" });
    const second = createLyricsService({ getSpicyLyricsPublishableKey: () => "sl_pk_second" });
    (async () => {
      await first.fetchSyncedLyrics(track, { preferredSource: "spicy-lyrics" });
      await second.fetchSyncedLyrics(track, { preferredSource: "spicy-lyrics" });
    })();
  `, context);
  assert.deepEqual(calls, ["Bearer sl_pk_first", "Bearer sl_pk_second"]);
});

test("vault metadata and memory caches retain credits and reject expired API responses", () => {
  const { pickVaultPersistedMetadata } = require("../src/lyricsVault");
  const attribution = { source: "spicy_lyrics", provider: "Spicy Lyrics", community: true, maker: profile, uploader: profile };
  const metadata = { attribution, spicyApi: { fetchedAt: 1, expiresAt: 2 } };
  assert.deepEqual(pickVaultPersistedMetadata(metadata), metadata);
  const context = load(() => { throw Error("Unexpected request"); });
  context.metadata = metadata;
  assert.equal(vm.runInContext(`
    const service = createLyricsService();
    service.rememberPublishedLyrics("expired", { source: "spicy-lyrics-syllable", lyrics: [{}], metadata });
    service.getCachedLyrics("expired");
  `, context), null);
});
