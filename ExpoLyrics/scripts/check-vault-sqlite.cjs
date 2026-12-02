const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { loadMobileVault } = require('./helpers/mobile-vault-harness.cjs');

const lyrics = [{ lineStartTime: 0, lineEndTime: 5000, translatedText: 'Translation',
  backgroundTranslatedText: 'Background', syllables: [{ text: 'Song', startTime: 0, endTime: 5000 }] }];
const track = { id: 'sample', title: 'Sample', artist: 'Artist', durationMs: 190000 };
const original = '<tt custom="keep"><!-- Preserve --><body><p begin="0" end="5">Song</p></body></tt>';
const legacy = JSON.stringify([{ vaultId: 'legacy-id', savedAt: 1,
  track: { ...track, durationMs: 5000, artworkUrl: 'data:image/png;base64,AAAA' },
  lyrics, metadata: { ttml: { content: original } }, originalSource: 'ttml-import' }]);

const drain = () => new Promise(resolve => setImmediate(resolve));

function maintenanceHarness(beforeQuery) {
  let timer;
  let now = Date.now();
  const harness = loadMobileVault({ beforeQuery, now: () => now, timers: {
    setTimeout(callback, delay) { timer = { callback, deadline: now + delay }; return timer; },
    clearTimeout(handle) { if (timer === handle) timer = undefined; },
  } });
  return {
    ...harness,
    get database() { return harness.database; },
    get deadline() { return timer?.deadline; },
    get now() { return now; },
    async advanceTo(time) {
      assert.ok(time >= now);
      now = time;
      if (timer && timer.deadline <= now) {
        const { callback } = timer;
        timer = undefined;
        callback();
        await drain();
      }
    },
    async saveExpiring(spotifyTrackId, expiresAt) {
      return harness.vault.saveMobileVaultLyrics({
        track: { ...track, title: spotifyTrackId, spotifyTrackId }, lyrics, originalSource: 'spicy-lyrics-line',
        metadata: { attribution: { source: 'spicy_lyrics', community: true },
          spicyApi: { fetchedAt: now, expiresAt } },
      });
    },
  };
}

async function checkMaintenanceRecovery() {
  let fail;
  const harness = maintenanceHarness(sql => {
    if (fail?.test(sql)) { fail = undefined; throw new Error('Transient SQLite error'); }
  });
  let attempts = 0;
  const stop = harness.vault.startMobileVaultRefresh(async () => { attempts++; return null; });
  try {
    await drain();
    assert.equal(harness.deadline, undefined);
    const expiry = harness.now + 120_000;
    await harness.saveExpiring('expiring', expiry);
    assert.equal(harness.deadline, expiry);
    fail = /^SELECT min/;
    await harness.vault.readVaultCatalog();
    assert.equal(harness.deadline, expiry, 'A failed deadline read preserves the old wake');
    await harness.advanceTo(expiry - 1);
    assert.equal(attempts, 0);
    fail = /^SELECT vault_id, track FROM vault_entries/;
    await harness.advanceTo(expiry);
    assert.equal(harness.deadline, expiry + 60_000, 'A failed wake gets one bounded retry');
    assert.equal(attempts, 0);
    await harness.advanceTo(expiry + 60_000);
    assert.equal(attempts, 1);
    assert.equal(harness.deadline, undefined, 'A successful retry returns the queue to idle');
  } finally { stop(); harness.close(); }

  let startupFailures = 2;
  const startup = maintenanceHarness(sql => {
    if (/^SELECT vault_id, track FROM vault_entries/.test(sql) && startupFailures-- > 0) {
      throw new Error('Transient SQLite startup error');
    }
  });
  const stopStartup = startup.vault.startMobileVaultRefresh(async () => null);
  try {
    await drain();
    assert.equal(startup.deadline, startup.now + 60_000, 'Final scheduling failure has a retry even with no prior timer');
    await startup.advanceTo(startup.deadline);
    assert.equal(startup.deadline, undefined);
    const farExpiry = startup.now + 29 * 86_400_000;
    await startup.saveExpiring('far-expiry', farExpiry);
    assert.equal(startup.deadline, startup.now + 2_147_483_647, 'Long timers are capped');
  } finally { stopStartup(); startup.close(); }
}

async function checkRetryDeadline() {
  const harness = maintenanceHarness();
  const refreshed = [];
  const fetch = async track => {
    refreshed.push(track.spotifyTrackId);
    if (refreshed.length === 1) throw new Error('Offline');
    return null;
  };
  const expiry = harness.now + 10;
  await harness.saveExpiring('retry', expiry);
  const stop = harness.vault.startMobileVaultRefresh(fetch);
  try {
    await drain();
    await harness.advanceTo(expiry);
    const retryAt = expiry + 60_000;
    assert.equal(harness.deadline, retryAt);
    await harness.advanceTo(expiry + 5000);
    await harness.vault.readVaultCatalog();
    assert.equal(harness.deadline, retryAt, 'Reads must not postpone a pending retry');
    const nextExpiry = expiry + 10_000;
    await harness.saveExpiring('nearer-expiry', nextExpiry);
    assert.equal(harness.deadline, nextExpiry, 'Earlier expiry takes precedence over pending retry');
    await harness.advanceTo(nextExpiry);
    assert.deepEqual(refreshed, ['retry', 'retry', 'nearer-expiry'],
      'An earlier expiry may retry queued jobs as part of the same wake');
    assert.equal(harness.deadline, undefined);
  } finally { stop(); harness.close(); }
}

async function checkRefreshOwnership() {
  const harness = maintenanceHarness();
  const calls = [];
  let stop;
  try {
    const firstExpiry = harness.now + 10;
    const secondExpiry = harness.now + 20;
    await harness.saveExpiring('first', firstExpiry);
    await harness.saveExpiring('second', secondExpiry);
    await harness.advanceTo(firstExpiry);
    const fetch = track => new Promise(resolve => calls.push({ id: track.spotifyTrackId, resolve }));
    const staleStop = harness.vault.startMobileVaultRefresh(fetch);
    await drain();
    assert.deepEqual(calls.map(call => call.id), ['first']);
    staleStop();
    stop = harness.vault.startMobileVaultRefresh(fetch);
    await drain();
    assert.deepEqual(calls.map(call => call.id), ['first', 'first']);
    staleStop();
    calls[0].resolve({ lyrics, source: 'lrc-red-karaoke' });
    await drain();
    assert.equal((await harness.vault.readVaultCatalog()).length, 1, 'Stopped generation cannot restore its old result');
    await harness.advanceTo(secondExpiry);
    await harness.vault.refreshMobileVault();
    calls[1].resolve(null);
    await drain();
    assert.deepEqual(calls.map(call => call.id), ['first', 'first', 'second'],
      'A foreground request during a refresh replays against the new expiry');
    calls[2].resolve(null);
    await drain();
    assert.equal(harness.deadline, undefined);
    assert.equal((await harness.vault.readVaultCatalog()).length, 0);
  } finally {
    stop?.();
    calls.forEach(call => call.resolve(null));
    await drain();
    harness.close();
  }
}

async function main() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kinesync-mobile-sqlite-'));
  const filename = path.join(root, 'vault.sqlite');
  let harness = loadMobileVault({ legacy, filename });
  try {
    let { vault } = harness;
    let saved = await vault.getMobileVaultEntry('legacy-id');
    assert.equal(saved.metadata.ttml.content, original);
    assert.equal(saved.track.artworkUrl, undefined);
    assert.equal(harness.backup, legacy, 'Migration must preserve the recovery value');
    assert.ok(await vault.lookupMobileVaultLyrics(track), 'TTML imports match despite an instrumental outro');
    assert.equal(await vault.lookupMobileVaultLyrics({ ...track, artist: 'Unrelated' }), null);
    harness.queries.length = 0;
    const catalog = await vault.readVaultCatalog();
    assert.equal(catalog[0].lineCount, 1);
    assert.equal(catalog[0].hasTranslations, true);
    assert.equal(catalog[0].lyrics, undefined);
    assert.ok(harness.queries.every(sql => !/SELECT \*/.test(sql)), 'Catalog must not load lyric payloads');
    await vault.renameMobileVaultEntry('legacy-id', 'Renamed', 'New artist');
    saved = await vault.getMobileVaultEntry('legacy-id');
    assert.equal(saved.metadata.ttml.content, original);
    harness.close();
    harness = loadMobileVault({ legacy, filename });
    vault = harness.vault;
    assert.equal((await vault.getMobileVaultEntry('legacy-id')).track.title, 'Renamed', 'Restart must not reimport stale backups');

    // A failure after deleting the previous song must roll back the entire save.
    await vault.saveMobileVaultLyrics({ track, lyrics });
    harness.database.exec("CREATE TRIGGER reject_song BEFORE INSERT ON vault_entries BEGIN SELECT RAISE(ABORT, 'injected failure'); END;");
    await assert.rejects(vault.saveMobileVaultLyrics({ track, lyrics: [{ ...lyrics[0], translatedText: 'Lost update' }] }), /injected failure/);
    assert.equal((await vault.lookupMobileVaultLyrics(track)).lyrics[0].translatedText, 'Translation');
    harness.database.exec('DROP TRIGGER reject_song');
    await Promise.all(Array.from({ length: 105 }, (_, i) => vault.saveMobileVaultLyrics({ track: { ...track, title: `Song ${i}` }, lyrics })));
    assert.equal((await vault.readVaultCatalog()).length, 107, 'Native SQLite vault has no 100-song cap');
    const found = await vault.lookupMobileVaultLyrics(track);
    await vault.deleteMobileVaultEntry(found.metadata.vault.vaultId);
    assert.equal(await vault.lookupMobileVaultLyrics(track), null);
    await vault.saveMobileVaultLyrics({ track: { ...track, title: 'Expired' }, lyrics, metadata: { spicyApi: { expiresAt: 1 } } });
    assert.equal(await vault.lookupMobileVaultLyrics({ ...track, title: 'Expired' }), null);
    assert.ok((await vault.readVaultCatalog()).every(entry => entry.track.title !== 'Expired'));
  } finally {
    harness.close();
    assert.equal(path.dirname(root), os.tmpdir());
    assert.ok(path.basename(root).startsWith('kinesync-mobile-sqlite-'));
    fs.rmSync(root, { recursive: true, force: true });
  }

  let timer;
  let attempts = 0;
  const maintenance = loadMobileVault({ timers: {
    setTimeout(callback, delay) { timer = { callback, delay }; return timer; },
    clearTimeout(handle) { if (timer === handle) timer = undefined; },
  } });
  const stop = maintenance.vault.startMobileVaultRefresh(async () => {
    if (++attempts === 1) throw new Error('Offline');
    return null;
  });
  const drain = () => new Promise(resolve => setImmediate(resolve));
  try {
    await drain();
    assert.equal(timer, undefined, 'Empty vault must stay asleep');
    await maintenance.vault.saveMobileVaultLyrics({ track, lyrics });
    assert.equal(timer, undefined, 'Unrestricted entry needs no maintenance timer');
    const expiry = Date.now() + 120_000;
    await maintenance.vault.saveMobileVaultLyrics({
      track: { ...track, spotifyTrackId: 'refresh-id' }, lyrics,
      originalSource: "spicy-lyrics-line",
      metadata: { attribution: { source: "spicy_lyrics", community: true },
        spicyApi: { fetchedAt: Date.now(), expiresAt: expiry } },
    });
    assert.ok(timer.delay > 60_000 && timer.delay <= 120_000, 'Wake directly at expiry');
    maintenance.database.exec("UPDATE vault_entries SET expires_at = 1 WHERE spotify_id = 'refresh-id'");
    await maintenance.vault.refreshMobileVault();
    assert.equal(await maintenance.vault.lookupMobileVaultLyrics(track), null, 'Expired lyrics cannot be used');
    assert.equal(attempts, 1);
    assert.ok(timer.delay > 0 && timer.delay <= 60_000, 'Failed job gets a retry deadline');
    const { callback } = timer;
    timer = undefined;
    callback();
    await drain();
    assert.equal(attempts, 2);
    assert.equal(timer, undefined, 'Completed queue returns to idle');
  } finally {
    stop();
    maintenance.close();
  }

  await checkMaintenanceRecovery();
  await checkRetryDeadline();
  await checkRefreshOwnership();

  const broken = loadMobileVault({ legacy: '{broken' });
  await assert.rejects(broken.vault.readVaultEntries(), /JSON/);
  assert.equal(broken.backup, '{broken');
  broken.backup = legacy;
  assert.equal((await broken.vault.readVaultEntries()).length, 1, 'Failed initialization can retry');
  broken.close();

  let searches = 0;
  const imports = loadMobileVault({ resolveImportedTrack: async input => { searches++; return { ...input, spotifyTrackId: 'resolved-id' }; } });
  await imports.vault.saveMobileVaultLyrics({ track, lyrics, originalSource: 'ttml-import' });
  assert.equal((await imports.vault.readVaultEntries())[0].track.spotifyTrackId, 'resolved-id');
  assert.equal(searches, 1);
  imports.close();

  // Exercise the actual native import hook, including its lazy client boundary.
  let clientSearches = 0;
  let searchFails = false;
  const context = { exports: {}, require(name) {
    assert.equal(name, '@/lib/mobile-lyrics-client');
    return { resolveSpotifyImportMatch: async input => {
      clientSearches++;
      assert.equal(input.title, track.title);
      if (searchFails) throw new Error('Expired session');
      return { id: 'partner-id' };
    } };
  } };
  vm.runInNewContext(ts.transpileModule(fs.readFileSync(path.resolve(__dirname, '../lib/vault-spotify-match.ts'), 'utf8'),
    { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText, context);
  const { resolveImportedVaultTrack } = context.exports;
  assert.equal((await resolveImportedVaultTrack(track)).spotifyTrackId, 'partner-id');
  assert.equal((await resolveImportedVaultTrack({ ...track, spotifyTrackId: 'embedded-id' })).spotifyTrackId, 'embedded-id');
  assert.equal(clientSearches, 1, 'Embedded IDs must bypass partner search');
  searchFails = true;
  assert.equal(await resolveImportedVaultTrack(track), track, 'Provider failures must preserve imports');
  console.log('SQLite mobile vault passed: migration/restart, rollback/retry, catalog, expiry, matching, concurrent saves and >100 songs.');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
