"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");
const test = require("node:test");

function load(mobile = false) {
  const src = path.resolve(__dirname, "../src");
  const context = vm.createContext({
    AbortController, Buffer, TextDecoder, URL, URLSearchParams,
    setTimeout, clearTimeout, setInterval, clearInterval,
    process: { env: {} }, global: {}, module: { exports: {} },
    console, require: createRequire(path.join(src, "lyricsService.js")),
    fetch() { throw new Error("Unexpected network"); },
  });
  if (mobile) {
    const bundle = path.resolve(src, "../../ExpoLyrics/lib/mobile-lyrics-service.js");
    context.require = createRequire(bundle);
    context.CryptoJS = context.require("crypto-js");
    const source = fs.readFileSync(bundle, "utf8").replace(/^import .*;\r?\n/gm, "");
    vm.runInContext(source.slice(0, source.indexOf("export {")), context);
    return context;
  }
  const index = fs.readFileSync(path.join(src, "lyrics/index.js"), "utf8");
  for (const match of index.match(/const partFiles = \[([\s\S]*?)\];/)[1].matchAll(/"([^"]+)"/g)) {
    vm.runInContext(fs.readFileSync(path.join(src, "lyrics/parts", match[1]), "utf8"), context);
  }
  return context;
}
const track = { title: "SHIPSEKKI", artist: "Araheun, MPT", durationMs: 186000 };
const song = {
  id: 3392504046, name: "\uC2ED\uC0C8\uB07C", transNames: ["SHIPSEKKI"],
  artists: [{ name: "\uC544\uB77C\uD754" }, { name: "MPT" }], duration: 186000,
};
function catalog(context, songs) {
  const probes = [];
  context.fetchNeteaseSearchJson = async () => ({ result: { songs } });
  context.fetchNeteaseLyricsJson = async id => {
    probes.push(id);
    return { lrc: { lyric: "[00:10.00]Fixture line\n[02:50.00]Last fixture line" } };
  };
  return probes;
}
for (const mobile of [false, true]) {
test((mobile ? "mobile " : "desktop ") + "NetEase SHIPSEKKI translated title reaches synced LRC and preview uses the same match", async () => {
  const context = load(mobile);
  const probes = catalog(context, [song]);
  const result = await context.fetchFromNetease(track);
  assert.equal(result?.source, "netease-lrc");
  assert.equal(result.lyrics[0].syllables.map(s => s.text).join(""), "Fixture line");
  assert.deepEqual(probes, [3392504046]);
  const preview = await context.previewNeteaseSearchCandidates(track);
  assert.equal(preview[0].title, "SHIPSEKKI");
  assert.ok(context.matchNeteaseSong(track, song).likely);
});
test((mobile ? "mobile " : "desktop ") + "NetEase title and artist aliases are considered, not just canonical or first translations", async () => {
  const context = load(mobile);
  const aliasSong = { ...song, transNames: ["Unrelated"], alias: ["SHIPSEKKI"],
    artists: [{ name: "\uC544\uB77C\uD754", transNames: ["Unrelated"], alias: ["Araheun"] }],
  };
  const input = { ...track, artist: "Araheun" };
  const probes = catalog(context, [aliasSong]);
  assert.equal((await context.fetchFromNetease(input))?.source, "netease-lrc");
  assert.deepEqual(probes, [song.id]);
});
test((mobile ? "mobile " : "desktop ") + "NetEase translation variants do not admit wrong title or duration candidates", async () => {
  const context = load(mobile);
  const probes = catalog(context, [
    { ...song, id: 1, transNames: ["Different Track"] },
    { ...song, id: 2, duration: 260000 },
  ]);
  assert.equal(await context.fetchFromNetease(track), null);
  assert.deepEqual(probes, []);
});
test((mobile ? "mobile " : "desktop ") + "NetEase malformed aliases are ignored and ordinary names still work", async () => {
  const context = load(mobile);
  catalog(context, [{ id: 7, name: track.title, artists: [{ name: track.artist }],
    transNames: [null, {}, 9], alias: {}, duration: track.durationMs }]);
  assert.equal((await context.fetchFromNetease(track))?.source, "netease-lrc");
});

test((mobile ? "mobile " : "desktop ") + "NetEase cross-script fallback requires exact alias, tight duration and different scripts", async () => {
  const context = load(mobile);
  const probes = catalog(context, [
    { ...song, id: 10, duration: 189000 },
    { ...song, id: 11, duration: 0 },
    { ...song, id: 12, artists: [{ name: "Someone Else" }] },
    { ...song, id: 13, transNames: ["SHIPSEKKI Remix"] },
  ]);
  assert.equal(await context.fetchFromNetease(track), null);
  assert.deepEqual(probes, []);
});
}
