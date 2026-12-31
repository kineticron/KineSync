"use strict";

// Runs the real Kugou and QQ adapters, desktop and mobile, against encoded
// provider payloads. Only the network boundary (fetch) is replaced.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");
const { createRequire } = require("node:module");
const test = require("node:test");

const src = path.resolve(__dirname, "../src");
const mobilePath = path.resolve(src, "../../ExpoLyrics/lib/mobile-lyrics-service.js");

function load(fetchImpl, mobile) {
  const context = vm.createContext({
    AbortController, Buffer, TextDecoder, URL, URLSearchParams,
    setTimeout, clearTimeout, setInterval, clearInterval,
    console: { ...console, debug() {}, warn() {} },
    fetch: fetchImpl, global: {}, module: { exports: {} }, process: { env: {} },
    require: createRequire(mobile ? mobilePath : path.join(src, "lyricsService.js")),
  });
  if (mobile) {
    context.pako = context.require("pako");
    context.CryptoJS = context.require("crypto-js");
    const source = fs.readFileSync(mobilePath, "utf8").replace(/^import .*;\r?\n/gm, "");
    vm.runInContext(source.slice(0, source.indexOf("export {")), context);
  } else {
    const index = fs.readFileSync(path.join(src, "lyrics/index.js"), "utf8");
    for (const [, part] of index.match(/const partFiles = \[([\s\S]*?)\];/)[1].matchAll(/"([^"]+)"/g)) {
      vm.runInContext(fs.readFileSync(path.join(src, "lyrics/parts", part), "utf8"), context);
    }
  }
  return context;
}

const track = { title: "Tum Hi Ho", artist: "Mithoon, Arijit Singh", durationMs: 200_000 };
const ORIGINAL = [
  "Hum tere bin ab", "Tere bina kya wajood", "Tujhse juda agar", "Toh khud se hi",
  "Kyunki tum hi ho", "Ab tum hi ho", "Zindagi ab tum", "Chain bhi mera dard",
  "Meri aashiqui ab", "Tera mera rishta", "Ek pal door gawara", "Tere liye har roz",
];
const CHINESE = [
  "没有你我无法生存", "没有你我算什么", "如果与你分离", "我也会失去自己",
  "因为只有你", "如今只有你", "你就是我的生命", "我的安宁我的痛",
  "如今你是我的爱", "你我之间的情缘", "片刻分离都难忍", "每天都为你而活",
];
const pairs = CHINESE.flatMap((line, index) => [ORIGINAL[index], line]);
// Spread lines to 95 percent of the track. Two word segments per line.
const timed = (texts, { from = 10_000, to = 190_000 } = {}) => {
  const step = Math.floor((to - from) / texts.length);
  return texts.map((text, index) => ({ text, start: from + index * step, duration: step - 100 }));
};
const segments = ({ text, duration }) => {
  const cut = Math.max(1, text.lastIndexOf(" ") + 1 || Math.floor(text.length / 2));
  const half = Math.floor(duration / 2);
  return [[text.slice(0, cut), 0, half], [text.slice(cut), half, duration - half]];
};
const KRC_KEY = [64, 71, 97, 119, 94, 50, 116, 71, 81, 54, 49, 45, 206, 210, 110, 105];
function encodeKrc(lines) {
  const body = lines.map(line => `[${line.start},${line.duration}]` +
    segments(line).map(([text, start, length]) => `<${start},${length},0>${text}`).join("")).join("\n");
  const bytes = zlib.deflateSync(Buffer.from(body)).map((byte, index) => byte ^ KRC_KEY[index % 16]);
  return Buffer.concat([Buffer.from("krc1"), bytes]).toString("base64");
}
const encodeQrc = lines => lines.map(line => `[${line.start},${line.duration}]` +
  segments(line).map(([text, start, length]) => `${text}(${line.start + start},${length})`).join("")).join("\n");

const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const json = value => new Response(JSON.stringify(value));
/** songs: { artist, entries: [lines] } for Kugou, { singers, lines } for QQ. delay holds back lyrics. */
function network({ kugou = [], qq = [] }) {
  return async (input, init) => {
    const url = new URL(input);
    if (url.hostname === "mobileservice.kugou.com") {
      return json({ data: { info: kugou.map((song, index) => ({
        songname: song.title || track.title, singername: song.artist, hash: `h${index}`,
        duration: song.duration || 200,
      })) } });
    }
    if (/^(lyrics|krcs)\.kugou\.com$/.test(url.hostname) && url.pathname === "/search") {
      const index = Number(url.searchParams.get("hash").slice(1));
      return json({ candidates: kugou[index].entries.map((_, entry) => ({
        id: `${index}-${entry}`, accesskey: "k", krctype: 1, duration: 200_000, score: 60 - entry,
      })) });
    }
    if (url.hostname === "lyrics.kugou.com" && url.pathname === "/download") {
      const [index, entry] = url.searchParams.get("id").split("-");
      await wait(kugou[index].delay || 0);
      return json({ content: encodeKrc(kugou[index].entries[entry]) });
    }
    if (url.pathname === "/cgi-bin/musicu.fcg") {
      const body = JSON.parse(init.body);
      if (body.req_1) {
        const song = qq[Number(body.req_1.param.songMID.slice(1))];
        await wait(song.delay || 0);
        return json({ req_1: { data: { lyric: Buffer.from(encodeQrc(song.lines)).toString("base64") } } });
      }
      return json({ "music.search.SearchCgiService": { data: { body: { song: { list: qq.map((song, index) => ({
        mid: `m${index}`, id: index + 1, name: song.title || track.title,
        singer: song.singers.map(name => ({ name })), interval: song.interval || 200,
      })) } } } } });
    }
    return new Response("Not Found", { status: 404 });
  };
}
const texts = result => result.lyrics.map(line => line.syllables.map(part => part.text).join(""));
const starts = result => Array.from(result.lyrics, line => line.lineStartTime);

for (const mobile of [false, true]) {
  const label = mobile ? "mobile" : "desktop";
  const kugou = (songs, input = track) => load(network({ kugou: songs }), mobile).fetchFromKugou(input);
  const qq = (songs, input = track) => load(network({ qq: songs }), mobile).fetchFromQQ(input);
  const clean = timed(ORIGINAL);
  // The bad candidate also carries wrong timing, as reported for Tum Hi Ho.
  const bad = timed(pairs, { from: 2_000, to: 198_000 });

  test(`${label}: Kugou skips an interleaved lyric entry for a clean one on the same song`, async () => {
    const result = await kugou([{ artist: "Mithoon、Arijit Singh", entries: [bad, clean] }]);
    assert.equal(result.source, "kugou-krc");
    assert.deepEqual([...texts(result)], ORIGINAL);
    assert.deepEqual(starts(result), clean.map(line => line.start));
  });

  for (const artist of ["Mithoon、Arijit Singh", "Arijit Singh、Mithoon", "Arijit Singh，Mithoon", "Arijit Singh, Mithoon"]) {
    test(`${label}: Kugou picks the clean song listed as ${artist}`, async () => {
      const result = await kugou([
        { artist: "Mithoon", entries: [bad] },
        { artist, entries: [clean] },
      ]);
      assert.equal(result.source, "kugou-krc");
      assert.deepEqual(starts(result), clean.map(line => line.start));
    });

    test(`${label}: a listing as ${artist} ranks with the plain credit`, async () => {
      const songs = [{ artist: "Mithoon", entries: [] }, { artist, entries: [] }];
      const ranked = await load(network({ kugou: songs }), mobile).collectRankedKugouSearchCandidates(track);
      assert.equal(ranked.length, 2);
      assert.equal(ranked[0].score, ranked[1].score);
    });
  }

  test(`${label}: a track credited with 、 still matches a reversed listing`, async () => {
    const result = await kugou([{ artist: "Mithoon & Arijit Singh", entries: [clean] }],
      { ...track, artist: "Arijit Singh、Mithoon" });
    assert.deepEqual([...texts(result)], ORIGINAL);
  });

  test(`${label}: Kugou salvages paired translations only when every candidate has them`, async () => {
    const result = await kugou([
      { artist: "Mithoon、Arijit Singh", entries: [bad, bad] },
      { artist: "Arijit Singh、Mithoon", entries: [bad] },
    ]);
    assert.equal(result.source, "kugou-krc-salvaged");
    assert.deepEqual([...texts(result)], ORIGINAL);
    assert.deepEqual(starts(result), bad.filter((_, index) => index % 2 === 0).map(line => line.start));
    assert.ok(result.lyrics.every(line => line.syllables.length === 2));
  });

  test(`${label}: a clean fragment does not replace a complete salvageable candidate`, async () => {
    const fragment = timed(ORIGINAL.slice(0, 3), { from: 10_000, to: 40_000 });
    for (const songs of [
      [{ artist: "Mithoon", entries: [bad, fragment] }],
      [{ artist: "Mithoon", entries: [bad] }, { artist: "Mithoon", entries: [fragment] }],
    ]) assert.equal((await kugou(songs)).source, "kugou-krc-salvaged");
    assert.equal((await qq([
      { singers: ["Mithoon"], lines: bad }, { singers: ["Mithoon"], lines: fragment },
    ])).source, "qq-musicu-qrc-salvaged");
  });

  const japanese = ORIGINAL.flatMap((_, index) => ["きみのこえがきこえる", CHINESE[index]]);
  for (const [name, lines, input = track] of [
    ["consecutive Chinese lines", [...pairs.slice(0, 12), "我爱你", "永远爱你", ...pairs.slice(12)]],
    ["one untranslated line", [...pairs.slice(0, 12), "Oh my love", ...pairs.slice(12)]],
    ["a mixed-script line", [...pairs.slice(0, 12), "我说 baby", ...pairs.slice(12)]],
    ["Chinese lines first", ORIGINAL.flatMap((line, index) => [CHINESE[index], line])],
    ["a few alternating lines", pairs.slice(0, 10)],
    ["a Chinese verse and an English chorus", [...CHINESE, ...ORIGINAL]],
    ["Japanese with kanji-only lines", japanese],
    ["only Chinese lines", CHINESE],
    ["a track with a Chinese title", pairs, { ...track, title: "只有你", artist: "Mithoon" }],
  ]) {
    test(`${label}: ambiguous lyrics are kept whole with ${name}`, async () => {
      const body = timed(lines);
      const viaKugou = await kugou([{ title: input.title, artist: "Mithoon", entries: [body] }], input);
      assert.equal(viaKugou.source, "kugou-krc");
      assert.deepEqual([...texts(viaKugou)], lines);
      const viaQq = await qq([{ title: input.title, singers: ["Mithoon"], lines: body }], input);
      assert.equal(viaQq.source, "qq-musicu-qrc");
      assert.deepEqual([...texts(viaQq)], lines);
    });
  }

  test(`${label}: Korean originals with Chinese translations are salvaged`, async () => {
    const lines = timed(CHINESE.flatMap(line => ["너의 목소리가 들려", line]));
    const result = await kugou([{ artist: "Mithoon", entries: [lines] }]);
    assert.equal(result.source, "kugou-krc-salvaged");
    assert.equal(result.lyrics.length, 12);
  });

  test(`${label}: QQ prefers a clean lower-ranked candidate with reversed singers`, async () => {
    const result = await qq([
      { singers: ["Mithoon", "Arijit Singh"], lines: bad },
      { singers: ["Arijit Singh", "Mithoon"], lines: clean, interval: 203 },
    ]);
    assert.equal(result.source, "qq-musicu-qrc");
    assert.deepEqual([...texts(result)], ORIGINAL);
    assert.deepEqual(starts(result), clean.map(line => line.start));
  });

  test(`${label}: QQ salvages only when every candidate is interleaved`, async () => {
    const result = await qq([
      { singers: ["Mithoon", "Arijit Singh"], lines: bad },
      { singers: ["Arijit Singh", "Mithoon"], lines: bad },
    ]);
    assert.equal(result.source, "qq-musicu-qrc-salvaged");
    assert.deepEqual([...texts(result)], ORIGINAL);
    assert.deepEqual(starts(result), bad.filter((_, index) => index % 2 === 0).map(line => line.start));
  });

  test(`${label}: QQ checks a verified title alias before settling for a salvage`, async () => {
    const mayday = { ...track, title: "Mayday", artist: "Crush" };
    const songs = {
      kugou: [{ title: "자나깨나 (Mayday)", artist: "Crush", entries: [] }],
      qq: [
        { title: "Mayday", singers: ["Crush"], lines: bad },
        { title: "자나깨나", singers: ["Crush"], lines: clean },
      ],
    };
    const result = await load(network(songs), mobile).fetchFromQQ(mayday);
    assert.equal(result.source, "qq-musicu-qrc");
    assert.deepEqual(starts(result), clean.map(line => line.start));
    songs.qq[1].lines = bad;
    const salvaged = await load(network(songs), mobile).fetchFromQQ(mayday);
    assert.equal(salvaged.source, "qq-musicu-qrc-salvaged");
  });

  test(`${label}: leading credits do not hide the alternating pattern`, async () => {
    const lines = timed(["Tum Hi Ho - Mithoon", "词：Mithoon", "曲：Mithoon", ...pairs]);
    const result = await kugou([{ artist: "Mithoon", entries: [lines] }]);
    assert.deepEqual([...texts(result)], ORIGINAL);
  });

  test(`${label}: QQ singer order does not change the match score`, async () => {
    const ranked = await load(network({ qq: [
      { singers: ["Mithoon"], lines: clean },
      { singers: ["Mithoon", "Arijit Singh"], lines: clean },
      { singers: ["Arijit Singh", "Mithoon"], lines: clean },
    ] }), mobile).previewQQDirectSearchCandidates(track);
    assert.equal(ranked.length, 3);
    assert.equal(new Set(ranked.map(candidate => candidate.score)).size, 1);
  });

  test(`${label}: Auto takes clean QQ lyrics over salvaged Kugou lyrics`, async () => {
    const run = songs => load(network(songs), mobile).fetchBestSyncedLyrics(track, { waitForAutoCompletion: true });
    const kugouOnlyBad = [{ artist: "Mithoon", entries: [bad] }];
    const mixed = await run({ kugou: kugouOnlyBad, qq: [{ singers: ["Mithoon"], lines: clean }] });
    assert.equal(mixed.source, "qq-musicu-qrc");
    assert.deepEqual(starts(mixed), clean.map(line => line.start));
    // Better On Mute shape: both providers embed translations.
    const both = await run({ kugou: kugouOnlyBad, qq: [{ singers: ["Mithoon"], lines: bad }] });
    assert.match(both.source, /-salvaged$/);
    assert.deepEqual([...texts(both)], ORIGINAL);
  });

  const early = timed(ORIGINAL.slice(0, 3), { from: 10_000, to: 40_000 });
  const late = timed(ORIGINAL.slice(0, 3), { from: 160_000, to: 190_000 });
  // Enough lines to pass a line count check, but squeezed into the ending.
  const dense = timed(ORIGINAL.slice(0, 8), { from: 160_000, to: 190_000 });
  const verse = timed(pairs.slice(0, 12), { from: 10_000, to: 40_000 });
  const asKugou = bodies => bodies.map(lines => ({ artist: "Mithoon", entries: [lines] }));
  const asQq = (bodies, delays = []) => bodies.map((lines, index) => ({ singers: ["Mithoon"], lines, delay: delays[index] }));
  const isClean = (result, source) => {
    assert.equal(result.source, source);
    assert.deepEqual(starts(result), clean.map(line => line.start));
  };
  const isFullSalvage = (result, source) => {
    assert.equal(result.source, source);
    assert.deepEqual([...texts(result)], ORIGINAL);
    assert.deepEqual(starts(result), bad.filter((_, index) => index % 2 === 0).map(line => line.start));
  };

  for (const [name, fragment] of [["early", early], ["late", late], ["dense late", dense]]) {
    for (const [order, bodies] of [
      ["salvage, fragment, full", [bad, fragment, clean]],
      ["fragment, salvage, full", [fragment, bad, clean]],
      ["fragment, full, salvage", [fragment, clean, bad]],
    ]) {
      test(`${label}: a ${name} fragment does not end the search in order ${order}`, async () => {
        isClean(await kugou(asKugou(bodies)), "kugou-krc");
        isClean(await kugou([{ artist: "Mithoon", entries: bodies }]), "kugou-krc");
        isClean(await qq(asQq(bodies)), "qq-musicu-qrc");
        isClean(await qq(asQq(bodies, [40, 20, 0])), "qq-musicu-qrc");
        isClean(await qq(asQq(bodies, [0, 20, 40])), "qq-musicu-qrc");
      });
    }

    test(`${label}: a ${name} fragment does not beat a salvage in either order`, async () => {
      for (const bodies of [[bad, fragment], [fragment, bad]]) {
        isFullSalvage(await kugou(asKugou(bodies)), "kugou-krc-salvaged");
        isFullSalvage(await kugou([{ artist: "Mithoon", entries: bodies }]), "kugou-krc-salvaged");
        isFullSalvage(await qq(asQq(bodies)), "qq-musicu-qrc-salvaged");
        isFullSalvage(await qq(asQq(bodies, [40, 0])), "qq-musicu-qrc-salvaged");
      }
    });
  }

  // Dense enough to end a search at once, unlike the 12-line song above.
  const fullLength = timed([...ORIGINAL, ...ORIGINAL], { from: 5_000, to: 195_000 });
  test(`${label}: a full song after a fragment still waits for a later salvage`, async () => {
    const isFull = result => assert.deepEqual(starts(result), fullLength.map(line => line.start));
    for (const fragment of [early, late, dense]) {
      for (const bodies of [[fragment, fullLength, bad], [fragment, bad, fullLength], [bad, fragment, fullLength]]) {
        isFull(await kugou(asKugou(bodies)));
        isFull(await kugou([{ artist: "Mithoon", entries: bodies }]));
        isFull(await qq(asQq(bodies, [0, 15, 30])));
        isFull(await qq(asQq(bodies, [30, 15, 0])));
      }
    }
  });

  // Dense and long enough on its own, but under half of the 36 salvaged lines.
  const half = timed([...ORIGINAL, ...ORIGINAL.slice(0, 4)], { from: 60_000, to: 190_000 });
  const longSalvage = timed([...pairs, ...pairs, ...pairs], { from: 2_000, to: 198_000 });
  test(`${label}: half a song does not end the search when a salvage is far longer`, async () => {
    const isFull = result => assert.deepEqual(starts(result), fullLength.map(line => line.start));
    // The 12-line salvage is short enough for the partial body to remain eligible.
    for (const salvage of [longSalvage, bad]) {
      for (const bodies of [
        [salvage, half, fullLength], [half, salvage, fullLength], [half, fullLength, salvage],
        [salvage, fullLength, half], [fullLength, half, salvage], [fullLength, salvage, half],
      ]) {
        isFull(await kugou(asKugou(bodies)));
        isFull(await kugou([{ artist: "Mithoon", entries: bodies }]));
        isFull(await qq(asQq(bodies, [0, 15, 30])));
        isFull(await qq(asQq(bodies, [40, 25, 10])));
      }
    }
  });

  const longestSalvage = timed([...pairs, ...pairs, ...pairs, ...pairs], { from: 2_000, to: 198_000 });
  const lines22 = [...ORIGINAL, ...ORIGINAL.slice(0, 10)];
  for (const [name, body, salvage] of [
    ["dense after a long gap", timed(lines22, { from: 60_000, to: 190_000 }), longestSalvage],
    ["thin from start to end", timed(ORIGINAL.concat(ORIGINAL.slice(0, 4)), { from: 5_000, to: 190_000 }), longSalvage],
  ]) {
    test(`${label}: lyrics ${name} do not end the search`, async () => {
      const isFull = result => assert.deepEqual(starts(result), fullLength.map(line => line.start));
      const bodies = [body, salvage, fullLength];
      isFull(await kugou(asKugou(bodies)));
      isFull(await kugou([{ artist: "Mithoon", entries: bodies }]));
      isFull(await qq(asQq(bodies, [0, 15, 30])));
    });
  }

  test(`${label}: the fuller of two substantial salvages is kept`, async () => {
    const most = timed(pairs.slice(0, 16), { from: 2_000, to: 140_000 });
    for (const bodies of [[most, bad], [bad, most]]) {
      isFullSalvage(await kugou(asKugou(bodies)), "kugou-krc-salvaged");
      isFullSalvage(await kugou([{ artist: "Mithoon", entries: bodies }]), "kugou-krc-salvaged");
      isFullSalvage(await qq(asQq(bodies, [0, 15])), "qq-musicu-qrc-salvaged");
      isFullSalvage(await qq(asQq(bodies, [15, 0])), "qq-musicu-qrc-salvaged");
    }
  });

  test(`${label}: a full first candidate still ends the search`, async () => {
    let downloads = 0;
    const respond = network({ kugou: Array(8).fill({ artist: "Mithoon", entries: [fullLength] }) });
    const context = load(async (input, init) => {
      if (String(input).includes("/download")) downloads++;
      return respond(input, init);
    }, mobile);
    await context.fetchFromKugou(track);
    assert.ok(downloads < 8, `${downloads} downloads`);
  });

  test(`${label}: a song's fuller entry survives when the salvage is another song`, async () => {
    isClean(await kugou([
      { artist: "Mithoon", entries: [early, clean] }, { artist: "Mithoon", entries: [bad] },
    ]), "kugou-krc");
  });

  test(`${label}: without interleaving the first confident candidate is still used`, async () => {
    // A long instrumental intro is not a reason to change recordings.
    for (const result of [await kugou(asKugou([late, fullLength])), await qq(asQq([late, fullLength], [0, 20]))]) {
      assert.deepEqual(starts(result), late.map(line => line.start));
    }
  });

  test(`${label}: the fullest of equally credible salvages is kept in any order`, async () => {
    for (const bodies of [[verse, bad], [bad, verse]]) {
      isFullSalvage(await kugou(asKugou(bodies)), "kugou-krc-salvaged");
      isFullSalvage(await kugou([{ artist: "Mithoon", entries: bodies }]), "kugou-krc-salvaged");
      isFullSalvage(await qq(asQq(bodies, [0, 30])), "qq-musicu-qrc-salvaged");
      isFullSalvage(await qq(asQq(bodies, [30, 0])), "qq-musicu-qrc-salvaged");
    }
  });

  test(`${label}: equal salvages resolve to the first ranked one whatever finishes first`, async () => {
    const shifted = bad.map(line => ({ ...line, start: line.start + 500 }));
    for (const delays of [[0, 30], [30, 0]]) {
      isFullSalvage(await qq(asQq([bad, shifted], delays)), "qq-musicu-qrc-salvaged");
    }
  });

  const packet = (source, lines) => ({ source, lyrics: lines.map(line => ({
    lineStartTime: line.start, lineEndTime: line.start + line.duration,
    syllables: [{ text: line.text, startTime: line.start, endTime: line.start + line.duration }],
  })) });
  // Other providers report no match, so only these two decide the cache.
  const onlyKugouAndQq = context => {
    const fetchers = vm.runInContext("SOURCE_FETCHERS", context);
    for (const name of Object.keys(fetchers)) {
      if (name !== "kugou" && name !== "qq-direct") fetchers[name] = async () => null;
    }
  };
  const auto = async (songs, options = {}) => {
    const cache = new Map(), progress = [], events = [];
    const context = load(network(songs), mobile);
    onlyKugouAndQq(context);
    const result = await context.fetchBestSyncedLyrics(track, {
      waitForAutoCompletion: true, sourceCache: cache, ...options,
      onProgress: packet => { progress.push(packet.source); events.push(`show ${packet.lyrics.length}`); },
      onAutoSettled: () => events.push(`settled ${cache.get("auto")?.lyrics.length}`),
    });
    const atCompletion = cache.get("auto");
    // Later raw providers may still publish after completion.
    await wait(120);
    return { result, progress, events, atCompletion, cached: cache.get("auto") };
  };
  for (const [name, fragment] of [["early", early], ["late", late], ["dense late", dense]]) {
    for (const [first, kugouDelay, qqDelay] of [["Kugou", 0, 60], ["QQ", 60, 0]]) {
      test(`${label}: Auto keeps a full salvage over a ${name} fragment with ${first} first`, async () => {
        for (const [songs, source] of [
          [{ kugou: asKugou([bad]), qq: asQq([fragment]) }, "kugou-krc-salvaged"],
          [{ kugou: asKugou([fragment]), qq: asQq([bad]) }, "qq-musicu-qrc-salvaged"],
        ]) {
          songs.kugou[0].delay = kugouDelay;
          songs.qq[0].delay = qqDelay;
          const { result, progress, cached } = await auto(songs);
          isFullSalvage(result, source);
          assert.equal(progress.at(-1), source, "the last published lyrics match the result");
          assert.equal(cached.source, source, "the final cache holds the same choice");
        }
      });
    }
  }

  for (const [first, kugouDelay, qqDelay] of [["Kugou", 0, 60], ["QQ", 60, 0]]) {
    test(`${label}: Auto keeps the fullest salvage across providers with ${first} first`, async () => {
      const songs = { kugou: asKugou([verse]), qq: asQq([bad]) };
      songs.kugou[0].delay = kugouDelay;
      songs.qq[0].delay = qqDelay;
      const { result, cached } = await auto(songs);
      isFullSalvage(result, "qq-musicu-qrc-salvaged");
      assert.equal(cached.source, "qq-musicu-qrc-salvaged");
    });
  }

  for (const [provider, songs] of [
    ["Kugou", { kugou: asKugou([half]), qq: asQq([longSalvage]) }],
    ["QQ", { kugou: asKugou([longSalvage]), qq: asQq([half]) }],
  ]) {
    for (const [first, kugouDelay, qqDelay] of [["Kugou", 0, 65], ["QQ", 65, 0]]) {
      test(`${label}: Auto settles once on the salvage over half a song from ${provider} with ${first} first`, async () => {
        songs.kugou[0].delay = kugouDelay;
        songs.qq[0].delay = qqDelay;
        const { result, events, atCompletion, cached } = await auto(songs);
        assert.equal(result.lyrics.length, 36);
        assert.equal(atCompletion.lyrics.length, 36);
        assert.equal(cached.lyrics.length, 36);
        const halfFirst = provider === first;
        assert.deepEqual(events, [...(halfFirst ? ["show 16"] : []), "show 36", "settled 36"]);
      });
    }

    test(`${label}: a second caller also receives the correction after half a song from ${provider}`, async () => {
      songs.kugou[0].delay = provider === "Kugou" ? 0 : 140;
      songs.qq[0].delay = provider === "QQ" ? 0 : 140;
      const context = load(network(songs), mobile);
      onlyKugouAndQq(context);
      const service = vm.runInContext("createLyricsService({})", context);
      const input = { ...track, trackId: "shared" };
      const first = [], second = [];
      const show = list => item => list.push(item.lyrics.length);
      assert.equal((await service.fetchSyncedLyrics(input, { onSyncedLyrics: show(first) })).lyrics.length, 16);
      await wait(15);
      assert.equal(service.getCachedSourceLyricsPacket("shared", "auto"), null, "nothing final is cached yet");
      await service.fetchSyncedLyrics(input, { onSyncedLyrics: show(second) });
      await wait(260);
      assert.equal(first[0], 16, "the first usable lyrics appear at once");
      assert.equal(second.at(-1), 36);
      assert.equal(service.getCachedSourceLyricsPacket("shared", "auto").lyrics.length, 36);
      service.clearCache();
    });
  }

  test(`${label}: a higher source completes at once but is cached only after Kugou and QQ answer`, async () => {
    const context = load(network({}), mobile);
    const fetchers = vm.runInContext("SOURCE_FETCHERS", context);
    for (const name of Object.keys(fetchers)) fetchers[name] = async () => null;
    let answer;
    const events = [], cache = new Map();
    fetchers["lrc-red"] = async () => packet("lrc-red-karaoke", fullLength);
    fetchers.kugou = () => new Promise(resolve => { answer = resolve; });
    const request = context.fetchBestSyncedLyrics(track, {
      waitForAutoCompletion: true, sourceCache: cache, onAutoSettled: () => events.push("settled"),
    });
    // Well under the 15 second provider timeout.
    const result = await Promise.race([request, wait(1_000)]);
    if (!result) answer(null);
    assert.equal(result?.source, "lrc-red-karaoke");
    assert.equal(cache.has("auto"), false);
    assert.deepEqual(events, []);
    answer(null);
    await wait(5);
    assert.equal(cache.get("auto").source, "lrc-red-karaoke");
    assert.deepEqual(events, ["settled"]);
  });

  test(`${label}: Auto completion waits for QQ even when Kugou looks complete`, async () => {
    const songs = { kugou: asKugou([timed(lines22, { from: 5_000, to: 190_000 })]), qq: asQq([longestSalvage], [65]) };
    const { result, atCompletion, events } = await auto(songs);
    assert.equal(result.lyrics.length, 48);
    assert.equal(atCompletion.lyrics.length, 48);
    assert.deepEqual(events, ["show 22", "show 48", "settled 48"]);
  });

  // Three providers: a fragment with the best priority, a salvage, and a full clean result.
  const three = {
    kugou: packet("kugou-krc", early),
    "qq-direct": packet("qq-musicu-qrc-salvaged", clean),
    netease: packet("netease-yrc", clean),
  };
  const names = Object.keys(three);
  for (const order of names.flatMap(a => names.flatMap(b => names.filter(c => new Set([a, b, c]).size === 3).map(c => [a, b, c])))) {
    test(`${label}: the service shows the full clean lyrics for arrivals ${order.join(", ")}`, async () => {
      const context = load(network({}), mobile);
      const fetchers = vm.runInContext("SOURCE_FETCHERS", context);
      for (const name of Object.keys(fetchers)) {
        fetchers[name] = async () => {
          if (!three[name]) return null;
          await wait(order.indexOf(name) * 25);
          return structuredClone(three[name]);
        };
      }
      const service = vm.runInContext("createLyricsService({})", context);
      const shown = [];
      const input = { ...track, trackId: "three" };
      await service.fetchSyncedLyrics(input, { onSyncedLyrics: item => shown.push(item) });
      await wait(150);
      const suffix = mobile ? "mobile" : "desktop";
      assert.equal(shown.at(-1).source, `netease-yrc|${suffix}`);
      assert.equal(service.getCachedSourceLyricsPacket("three", "auto").source, `netease-yrc|${suffix}`);
      service.clearCache();
    });
  }

  test(`${label}: vault and community lyrics keep their precedence over a salvage`, () => {
    const picker = require("../src/lyricsAutoPicker");
    const salvage = packet("kugou-krc-salvaged", clean);
    const community = { ...packet("spicy-lyrics-syllable", early), metadata: { attribution: { community: true } } };
    for (const winner of [community, packet("local-vault-karaoke", early)]) {
      assert.equal(picker.shouldPreferAutoCandidate(track, salvage, winner), true);
      assert.equal(picker.shouldPreferAutoCandidate(track, winner, salvage), false);
    }
  });

}
