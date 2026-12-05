/* global __dirname */
"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const { syncText } = require("./sync-musixmatch-core.cjs");

const root = path.resolve(__dirname, "../..");
const mobilePath = path.join(root, "ExpoLyrics/lib/mobile-lyrics-service.js");

test("Musixmatch sync updates only declared source functions and constants", () => {
  const mobile = fs.readFileSync(mobilePath, "utf8");
  const adapterStart = mobile.indexOf("function makeMobileSafeHeaders");
  const adapterEnd = mobile.indexOf("function wordArrayToBase64", adapterStart);
  const adapter = mobile.slice(adapterStart, adapterEnd);
  const drifted = mobile.replace('profileId: "mac-ios-v2.0@apic-appmobile"', 'profileId: "drifted-profile"');
  assert.notEqual(drifted, mobile, "test fixture contains a deliberate Musixmatch profile drift");
  const output = syncText(drifted, (file) => fs.readFileSync(path.join(root, "DesktopBridge/src/lyrics/parts", file), "utf8"));
  assert.equal(output, mobile, "scoped sync restores the generated declarations");
  assert.equal(syncText(output, (file) => fs.readFileSync(path.join(root, "DesktopBridge/src/lyrics/parts", file), "utf8")), output, "generation is deterministic and idempotent");
  assert.ok(output.includes("baseUrls: [MUSIXMATCH_APP_MOBILE_PROFILE.baseUrl]"));
  assert.ok(output.includes("namespace: \"lyrics_richsynched\""));
  assert.ok(output.includes("function makeMobileSafeHeaders"));
  assert.ok(output.includes("function fetchMusixmatchText"));
  assert.ok(output.includes("headers: makeMobileSafeHeaders({"));
  assert.equal(output.slice(adapterStart, adapterStart + adapter.length), adapter, "mobile request adapter stays byte-for-byte unchanged");
});


const vm = require("node:vm");
const { buildSync } = require("esbuild");
const { createRequire } = require("node:module");

function loadMobile(globals = {}) {
  const code = buildSync({
    entryPoints: [mobilePath], bundle: true, platform: "node", format: "cjs",
    packages: "external", write: false, define: { __DEV__: "false" },
  }).outputFiles[0].text;
  const module = { exports: {} };
  const context = vm.createContext({
    module, exports: module.exports, require: createRequire(mobilePath), Buffer, URL, URLSearchParams,
    AbortController, TextDecoder, setTimeout, clearTimeout, setInterval, clearInterval,
    console: { log() {}, warn() {}, debug() {}, error() {} },
    fetch() { throw new Error("unexpected network"); },
    ...globals,
  });
  vm.runInContext(code, context);
  return { api: module.exports, context };
}

test("mobile transport strips React Native unsafe headers and releases request deadlines", async () => {
  let deadline, handle;
  const { context } = loadMobile({
    navigator: { product: "ReactNative" },
    setTimeout(callback) { deadline = callback; handle = {}; return handle; },
    clearTimeout(timer) { assert.equal(timer, handle); handle = undefined; },
    async fetch(url, { method, headers, signal }) {
      assert.equal(url, "https://example.invalid/lyrics");
      assert.equal(method, "GET");
      assert.deepEqual({ ...headers }, { Accept: "application/json" });
      if (mode === "timeout") {
        return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted"))));
      }
      return { ok: mode === "success", status: 403, text: async () => "fixture body" };
    },
  });
  const request = vm.runInContext("fetchMusixmatchText", context);
  const send = () => request("https://example.invalid/lyrics", {
    headers: { Host: "other.invalid", " SEC-Fetch-Site ": "same-origin", "Content-Length": "1",
      Connection: "close", Priority: "u=1", "Accept-Encoding": "gzip", Accept: "application/json" },
  });
  let mode = "success";
  assert.equal(await send(), "fixture body");
  assert.equal(handle, undefined);
  mode = "error";
  await assert.rejects(send(), error => error.httpStatus === 403 && error.responseText === "fixture body");
  assert.equal(handle, undefined);
  mode = "timeout";
  const pending = send();
  deadline();
  await assert.rejects(pending, /aborted/);
  assert.equal(handle, undefined);
});

const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};

test("auto requests share pending providers, cache the final winner, and retire stale credential setup", async () => {
  const deadlines = new Map();
  const { api, context } = loadMobile({
    setTimeout(callback, ms) {
      const timer = {};
      deadlines.set(timer, { callback, ms });
      return timer;
    },
    clearTimeout(timer) { deadlines.delete(timer); },
  });
  const fetchers = vm.runInContext("SOURCE_FETCHERS", context);
  for (const key of Object.keys(fetchers)) fetchers[key] = async () => null;
  const late = deferred(), credentials = deferred();
  let lrcCalls = 0, spicyCalls = 0, setupCalls = 0;
  const packet = (source, text) => ({ source, lyrics: [{
    lineStartTime: 1000, lineEndTime: 9000,
    syllables: [{ text, startTime: 1000, endTime: 9000 }],
  }] });
  fetchers["lrc-red"] = async () => { lrcCalls++; return packet("lrc-red-line", "First"); };
  fetchers["spicy-lyrics"] = () => { spicyCalls++; return late.promise; };
  const service = api.createLyricsService({
    getSpicyLyricsPublishableKey: () => ++setupCalls === 1 ? credentials.promise : "sl_pk_fixture",
  });
  const track = { trackId: "fixture", title: "Fixture", artist: "Artist", durationMs: 10000,
    spotifyTrackId: "0000000000000000000001" };
  try {
    const stale = service.fetchSyncedLyrics(track);
    const first = await service.fetchSyncedLyrics(track, { force: true });
    assert.match(first.source, /lrc-red-line/);
    credentials.resolve("sl_pk_fixture");
    assert.equal((await stale).source, "stale-lyrics-request");
    // Expire the picker's bounded deadline while the raw superior provider
    // is still pending. A subsequent caller must continue sharing that flight.
    for (const [timer, { callback, ms }] of deadlines) {
      if (ms !== 3000) continue;
      deadlines.delete(timer);
      callback();
    }
    assert.equal(service.getCachedSourceLyricsPacket(track.trackId, "auto"), null);
    const second = await service.fetchSyncedLyrics(track);
    assert.equal(second.source, first.source);
    assert.deepEqual([lrcCalls, spicyCalls], [1, 1], "superseded setup cannot start a provider flight");
    late.resolve(packet("spicy-lyrics-syllable", "Winner"));
    for (let n = 0; n < 40; n++) await Promise.resolve();
    const final = service.getCachedSourceLyricsPacket(track.trackId, "auto");
    assert.match(final?.source ?? "", /spicy-lyrics-syllable/, "final winner is available under the auto key");
    assert.match((await service.fetchSyncedLyrics(track)).source, /spicy-lyrics-syllable/);
    assert.deepEqual([lrcCalls, spicyCalls], [1, 1], "final cache does not refetch providers");

    // A transient failure of a potential winner deliberately leaves no final
    // cache entry. Once raw work settles, the next caller must start a retry.
    const retryTrack = { ...track, trackId: "retry" };
    const failure = deferred();
    fetchers["spicy-lyrics"] = async () => {
      spicyCalls++;
      await failure.promise;
      if (spicyCalls === 2) throw new Error("temporary provider failure");
      return packet("spicy-lyrics-syllable", "Retry winner");
    };
    await service.fetchSyncedLyrics(retryTrack);
    failure.resolve();
    for (let n = 0; n < 40; n++) await Promise.resolve();
    assert.equal(service.getCachedSourceLyricsPacket(retryTrack.trackId, "auto"), null);
    await service.fetchSyncedLyrics(retryTrack);
    assert.equal(spicyCalls, 3, "a settled flight with a transient failure releases deduplication");
  } finally {
    service.clearCache();
  }
});

test("only a Musixmatch authorization failure can renew its token", async () => {
  const { api, context } = loadMobile();
  const fetchers = vm.runInContext("SOURCE_FETCHERS", context);
  const unauthorized = () => Object.assign(new Error("HTTP 401 Unauthorized"), { httpStatus: 401 });
  const tokenEvents = [];
  const attempts = [];
  fetchers["lrc-red"] = async () => { throw unauthorized(); };
  fetchers.musixmatch = async (_track, { musixmatchUserToken }) => {
    attempts.push(musixmatchUserToken);
    if (musixmatchUserToken === "fixture-initial") throw unauthorized();
    return { source: "musixmatch-richsync", lyrics: [{
      lineStartTime: 1000, lineEndTime: 9000,
      syllables: [{ text: "Renewed", startTime: 1000, endTime: 9000 }],
    }] };
  };
  const service = api.createLyricsService({
    getMusixmatchUserToken() { tokenEvents.push("issue"); return "fixture-initial"; },
    invalidateMusixmatchUserToken(token) { tokenEvents.push(["invalidate", token]); },
    refreshMusixmatchUserToken(token) { tokenEvents.push(["renew", token]); return "fixture-renewed"; },
  });
  const track = { trackId: "auth-fixture", title: "Fixture", artist: "Artist", durationMs: 10000,
    spotifyTrackId: "0000000000000000000001" };
  try {
    await service.fetchSyncedLyrics(track, { preferredSource: "lrc-red" });
    assert.deepEqual(tokenEvents, [], "a different provider cannot issue or renew Musixmatch credentials");
    const result = await service.fetchSyncedLyrics(track, { preferredSource: "musixmatch" });
    assert.match(result.source, /musixmatch-richsync/);
    assert.deepEqual(attempts, ["fixture-initial", "fixture-renewed"]);
    assert.deepEqual(tokenEvents, ["issue", ["invalidate", "fixture-initial"], ["renew", "fixture-initial"]]);
    await service.fetchSyncedLyrics(track, { preferredSource: "musixmatch" });
    assert.equal(attempts.length, 2, "specific-source cache avoids another request");
    assert.equal(tokenEvents.length, 3, "specific-source cache needs no token issuance");
  } finally {
    service.clearCache();
  }
});
