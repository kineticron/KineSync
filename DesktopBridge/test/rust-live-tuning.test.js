const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const { createRequire } = require('node:module');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const test = require('node:test');
const { createAssets, createAssetServer } = require("../../scripts/rust-live-tuning-server.cjs");

const contract = 'kinesync-rust-lyrics-12-parameters';
const requireBridge = createRequire(path.join(__dirname, '../../DesktopBridge/package.json'));
const revision = body => createHash('sha256').update(body).digest('hex');
const manifest = id => JSON.stringify({ schema: 1, contract, revision: id });

test('parameter revisions are bounded, content-addressed and keep the last good publication', () => {
  const assets = createAssets();
  const source = Buffer.from('{"amll":{"text_scale":1.2}}');
  const original = source.toString();
  const first = assets.publish(source);
  assert.equal(first.revision, createHash('sha256').update(source).digest('hex'));
  assert.equal(assets.publish(source), undefined);
  source.fill(0);
  assets.read(first.revision).fill(0);
  assert.equal(assets.read(first.revision).toString(), original);
  for (const bad of ['{broken', '[]', 'null', ' '.repeat(7501)]) {
    assert.throws(() => assets.publish(Buffer.from(bad)));
    assert.equal(assets.manifest(), first);
  }
  const reset = assets.publish(Buffer.from('{}'));
  assert.notEqual(reset.revision, first.revision);
  assert.equal(assets.read(first.revision).toString(), original);
  assert.equal(assets.read(reset.revision).toString(), '{}');
  for (let index = 0; index < 8; index++) assets.publish(Buffer.from(JSON.stringify({ index })));
  assert.equal(assets.read(first.revision), undefined);
});

test('asset HTTP and websocket only serve the revision protocol to authorized clients', async t => {
  const assets = createAssets();
  const token = 'test-tuning-token-with-32-characters';
  const first = assets.publish(Buffer.from('{}'));
  assert.throws(() => createAssetServer({ host: '0.0.0.0', assets }), /requires TLS/);
  const { server, sockets, notify } = createAssetServer({ assets, token });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    for (const socket of sockets.clients) socket.terminate();
    sockets.close();
    await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const headers = { Authorization: `Bearer ${token}` };
  assert.equal((await fetch(origin + '/manifest')).status, 403);
  assert.equal((await fetch(origin + '/manifest', { headers: { ...headers, Origin: 'https://unrelated.invalid' } })).status, 403);
  assert.equal((await fetch(origin + '/revisions/%2e%2e%2fpackage.json', { headers })).status, 404);
  assert.equal((await fetch(origin + '/manifest', { headers, method: 'POST' })).status, 405);
  const current = await fetch(origin + '/manifest', { headers });
  assert.deepEqual(await current.json(), first);
  assert.equal(current.headers.get('access-control-allow-origin'), null);
  const asset = await fetch(origin + '/revisions/' + first.revision, { headers });
  assert.equal(asset.headers.get('etag'), `"${first.revision}"`);
  assert.equal(await asset.text(), '{}');

  const { WebSocket } = requireBridge('ws');
  const url = origin.replace('http:', 'ws:') + '/watch';
  const unauthorized = new WebSocket(url);
  assert.match((await once(unauthorized, 'error'))[0].message, /403/);
  const socket = new WebSocket(url, { headers });
  assert.equal((await once(socket, 'message'))[0].toString(), JSON.stringify(first));
  const latest = assets.publish(Buffer.from('{"effects":{"blur_strength":0.25}}'));
  const next = once(socket, 'message');
  notify(latest);
  assert.equal((await next)[0].toString(), JSON.stringify(latest));
  socket.close();
  await once(socket, 'close');
});

async function until(predicate) {
  for (let attempt = 0; attempt < 150 && !predicate(); attempt++) await delay(10);
  assert.ok(predicate(), 'Expected async tuning operation did not finish');
}

function assetResponse(id, body) {
  return new Response(body, { headers: { 'content-length': Buffer.byteLength(body), etag: `"${id}"` } });
}

test('client discards obsolete downloads, retries a waking native view and restores defaults explicitly', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts');
  const oldBody = '{"amll":{"text_scale":1.4}}';
  const tunedBody = '{"spicy":{"text_scale":1.2}}';
  const [old, tuned, reset, bad] = [oldBody, tunedBody, '{}', 'wrong body'].map(revision);
  const calls = [];
  const diagnostics = [];
  const connections = [];
  let finishOld;
  let oldSignal;
  const connection = connectRustLyricsDevTuning({
    endpoint: 'https://tuning.invalid/dev',
    token: 'test-token',
    openSocket(url, headers) {
      assert.equal(url, 'wss://tuning.invalid/dev/watch');
      assert.equal(headers.Authorization, 'Bearer test-token');
      const socket = { close() { this.closed = true; } };
      connections.push(socket);
      return socket;
    },
    fetchAsset(url, init) {
      const id = url.split('/').at(-1);
      if (id === old) {
        oldSignal = init.signal;
        return new Promise(resolve => { finishOld = resolve; });
      }
      if (id === bad) return Promise.resolve(assetResponse(id, '{}'));
      return Promise.resolve(assetResponse(id, id === reset ? '{}' : tunedBody));
    },
    async apply(sequence, message) {
      const envelope = JSON.parse(message);
      assert.equal(envelope.sequence, sequence);
      assert.equal(envelope.contract, contract);
      calls.push(envelope);
      return { sequence, status: calls.length === 1 ? 'retry' : 'applied' };
    },
    report(id, message) { diagnostics.push([id, message]); },
  });
  t.after(connection.stop);
  connection.setOwner({ session: 1, ready: true });
  const socket = connections[0];
  const send = (target, id) => target.onmessage({ data: manifest(id) });
  socket.onmessage({ data: '{"invalid":true}' });
  send(socket, old);
  send(socket, tuned);
  assert.ok(oldSignal.aborted);
  finishOld(assetResponse(old, oldBody));
  await until(() => calls.length === 2);
  assert.deepEqual(calls.map(call => call.revision), [tuned, tuned]);
  assert.equal(calls[0].sequence, calls[1].sequence);
  send(socket, bad);
  await until(() => diagnostics.length === 2);
  assert.equal(diagnostics[1][0], bad);
  socket.onclose();
  assert.equal(socket.closed, true);
  await until(() => connections.length === 2);
  send(connections[1], tuned);
  assert.equal(calls.length, 2, 'Reconnect retains last accepted tuning');
  send(connections[1], reset);
  await until(() => calls.length === 3);
  assert.deepEqual(calls[2].parameters, {});
  assert.ok(calls[2].sequence > calls[1].sequence);
  connection.stop();
  send(connections[1], tuned);
  assert.equal(calls.length, 3, 'Detached surfaces receive no further applies');
});

test('client serializes native applies even when a newer revision arrives during application', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts');
  let socket;
  let finish;
  const calls = [];
  const notices = [];
  const connection = connectRustLyricsDevTuning({
    endpoint: 'https://tuning.invalid',
    openSocket() { socket = { close() {} }; return socket; },
    fetchAsset(url) {
      const id = url.split('/').at(-1);
      const body = ['{"amll":{}}', '{"spicy":{}}', '{}'].find(value => revision(value) === id);
      return Promise.resolve(assetResponse(id, body));
    },
    apply(sequence, envelope) {
      calls.push(JSON.parse(envelope).revision);
      return new Promise(resolve => { finish = () => resolve({ sequence, status: 'applied' }); });
    },
    report(...notice) { notices.push(notice); },
  });
  t.after(connection.stop);
  connection.setOwner({ session: 1, ready: true });
  socket.onmessage({ data: manifest(revision('{"amll":{}}')) });
  await until(() => calls.length === 1);
  socket.onmessage({ data: manifest(revision('{"spicy":{}}')) });
  socket.onmessage({ data: manifest(revision('{}')) });
  assert.deepEqual(calls, [revision('{"amll":{}}')]);
  finish();
  await until(() => calls.length === 2);
  assert.deepEqual(calls, [revision('{"amll":{}}'), revision('{}')]);
  finish();
  assert.deepEqual(notices, []);
});

test('owner readiness replays the latest revision after a zero-size attach and an in-flight detach', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts');
  const a = '{"amll":{"text_scale":1.2}}';
  const b = '{"spicy":{"text_scale":1.3}}';
  let socket;
  let opens = 0;
  let retiredReceipt;
  const calls = [];
  const diagnostics = [];
  const connection = connectRustLyricsDevTuning({
    endpoint: 'https://tuning.invalid',
    openSocket() { opens++; socket = { close() {} }; return socket; },
    fetchAsset(url) {
      const id = url.split('/').at(-1);
      return Promise.resolve(assetResponse(id, id === revision(a) ? a : b));
    },
    apply(sequence, envelope, session) {
      const { revision: id } = JSON.parse(envelope);
      calls.push([session, id]);
      if (session === 2) {
        return new Promise(resolve => { retiredReceipt = () => resolve({ sequence, status: 'disposed' }); });
      }
      const status = session === 4 && id === revision(a) ? 'disposed' : 'applied';
      return Promise.resolve({ sequence, status });
    },
    report(...error) { diagnostics.push(error); },
  });
  t.after(connection.stop);
  connection.setOwner({ session: 1, ready: true });
  socket.onmessage({ data: manifest(revision(a)) });
  await until(() => calls.length === 1);
  connection.setOwner({ session: 2, ready: false });
  await delay(20);
  assert.deepEqual(calls, [[1, revision(a)]], 'An inactive or zero-size attachment is not ready');
  connection.setOwner({ session: 2, ready: true });
  await until(() => calls.length === 2);
  socket.onmessage({ data: manifest(revision(b)) });
  connection.setOwner({ session: 3, ready: false });
  retiredReceipt();
  connection.setOwner({ session: 2, ready: true });
  await delay(20);
  assert.equal(calls.length, 2, 'A late old-owner notification cannot enable the next owner');
  connection.setOwner({ session: 4, ready: false });
  connection.setOwner({ session: 4, ready: true });
  await until(() => calls.length === 3);
  assert.deepEqual(calls, [[1, revision(a)], [2, revision(a)], [4, revision(b)]]);
  // A disposed receipt can arrive before the detach notification. Reattach
  // still reuses the verified asset without a repeat manifest.
  socket.onmessage({ data: manifest(revision(a)) });
  await until(() => calls.length === 4);
  await delay(20);
  connection.setOwner({ session: 5, ready: true });
  await until(() => calls.length === 5);
  assert.deepEqual(calls.slice(3), [[4, revision(a)], [5, revision(a)]]);
  assert.equal(opens, 1, 'No reconnect or new manifest was needed on the new owner');
  assert.deepEqual(diagnostics, []);
});

test('tuning stays internal to the renderer with no app route, editor, settings action or public UI export', () => {
  const root = path.join(__dirname, '../../ExpoLyrics');
  const view = 'components/lyrics/rust/rust-lyrics-view.tsx';
  const client = 'lib/rust-lyrics-dev-tuning-client.ts';
  for (const base of ['app', 'components', 'lib']) {
    for (const entry of fs.readdirSync(path.join(root, base), { recursive: true })) {
      const file = path.posix.join(base, entry.split(path.sep).join('/'));
      if (!/\.[jt]sx?$/.test(file)) continue;
      const source = fs.readFileSync(path.join(root, file), 'utf8');
      if (file === view || file === client) {
        assert.doesNotMatch(source, /^export .*\b(?:Tuning(?:Screen|Panel|Editor)|useDevTuning)\b/m);
        assert.doesNotMatch(source, /(?:router\.|href=|Linking\.).*tuning/i);
      } else {
        assert.doesNotMatch(file, /tuning/i);
        assert.doesNotMatch(source, /devTuning|live[_-]tuning|lyrics[_-]tuning|tuning(?:Screen|Panel|Editor)|\/tuning\b/i, file);
      }
    }
  }
});

test('renderer hook is idle without configuration and fences transport by lifecycle in both builds', async () => {
  const { stripTypeScriptTypes } = require('node:module');
  const source = fs.readFileSync(path.join(__dirname, '../../ExpoLyrics/components/lyrics/rust/rust-lyrics-view.tsx'), 'utf8');
  const hook = source.slice(source.indexOf('function useDevTuning('), source.indexOf('\n}', source.indexOf('function useDevTuning(')) + 2);
  const code = stripTypeScriptTypes(hook).replace("import('@/lib/rust-lyrics-dev-tuning-client')", 'loadClient()');
  assert.match(source, /const devTuningSupported = Platform.OS === 'ios' && api\?\.devTuningAvailable\?\.\(\) === true/);
  for (const debug of [false, true]) for (const endpoint of [undefined, 'https://tuning.invalid']) {
    const events = [];
    const view = { applyDevTuning() {}, getDevTuningOwner: async () => ({ ready: true, session: 1 }) };
    const native = { current: view };
    let cleanup;
    const app = { currentState: 'active', addEventListener() {
      events.push('subscribe');
      return { remove() { events.push('remove'); } };
    } };
    const loadClient = async () => {
      events.push('load');
      return { connectRustLyricsDevTuning(options) {
        assert.equal(options.endpoint, endpoint);
        events.push('connect');
        return { setOwner() {}, stop() { events.push('stop'); } };
      } };
    };
    const useTuning = new Function('useState', 'useRef', 'useCallback', 'useEffect', 'AppState', 'process', '__DEV__', 'loadClient',
      code + '\nreturn useDevTuning;')(
      () => [view, () => {}], () => ({}), fn => fn, effect => { cleanup = effect(); },
      app, { env: { EXPO_PUBLIC_RUST_LIVE_TUNING_URL: endpoint } }, debug, loadClient);
    const binding = useTuning(native, true, true);
    await new Promise(resolve => setImmediate(resolve));
    cleanup?.();
    if (!endpoint) {
      assert.equal(binding.ref, native);
      assert.equal(binding.onOwnerChange, undefined);
      assert.deepEqual(events, []);
    } else {
      assert.equal(typeof binding.onOwnerChange, 'function');
      assert.deepEqual(events, ['subscribe', 'load', 'connect', 'remove', 'stop']);
    }
  }
});

test('same-epoch native ref remount uses the replacement readiness and fences retired callbacks', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts');
  const ts = createRequire(path.join(__dirname, '../../ExpoLyrics/package.json'))('typescript');
  const filename = path.join(__dirname, '../../ExpoLyrics/components/lyrics/rust/rust-lyrics-view.tsx');
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
  const hook = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'useDevTuning');
  assert.ok(hook);
  const { outputText } = ts.transpileModule(hook.getText(source), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 },
  });

  const slots = [];
  let cursor = 0;
  let effects = [];
  const sameDeps = (a, b) => a && a.length === b.length && b.every((dep, index) => Object.is(dep, a[index]));
  const hooks = {
    useRef(value) { return slots[cursor++] ??= { current: value }; },
    useState(value) {
      const slot = slots[cursor++] ??= { value };
      return [slot.value, next => { slot.value = next; }];
    },
    useCallback(callback, deps) {
      const index = cursor++;
      if (!sameDeps(slots[index]?.deps, deps)) slots[index] = { callback, deps };
      return slots[index].callback;
    },
    useEffect(run, deps) {
      const index = cursor++;
      const old = slots[index];
      if (!sameDeps(old?.deps, deps)) effects.push(() => {
        old?.cleanup?.();
        slots[index] = { deps, cleanup: run() };
      });
    },
  };
  const sockets = [];
  const bodies = ['{"amll":{}}', '{"spicy":{}}', '{}'];
  const fetches = [];
  const calls = [];
  const requireHookModule = id => {
    assert.equal(id, '@/lib/rust-lyrics-dev-tuning-client');
    return {
      connectRustLyricsDevTuning: options => connectRustLyricsDevTuning({
        ...options,
        openSocket() {
          const socket = { close() { this.closed = true; } };
          sockets.push(socket);
          return socket;
        },
        fetchAsset(url) {
          const id = url.split('/').at(-1);
          fetches.push(id);
          return Promise.resolve(assetResponse(id, bodies.find(body => revision(body) === id)));
        },
      }),
    };
  };
  const useDevTuning = new Function(...Object.keys(hooks), 'AppState', 'process', 'require', '__DEV__',
    outputText + '\nreturn useDevTuning;')(
    ...Object.values(hooks),
    { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    { env: { EXPO_PUBLIC_RUST_LIVE_TUNING_URL: 'https://tuning.invalid' } },
    requireHookModule,
    true,
  );
  const native = { current: null };
  const parentEpoch = 7;
  function render(active) {
    cursor = 0;
    effects = [];
    const binding = useDevTuning(native, active, true);
    effects.forEach(run => run());
    return { ...binding, epoch: parentEpoch };
  }
  t.after(() => slots.forEach(slot => slot.cleanup?.()));

  let oldRead;
  let holdOldRead = false;
  const old = {
    getDevTuningOwner() {
      if (holdOldRead) return new Promise(resolve => { oldRead = resolve; });
      return Promise.resolve({ session: 4, ready: true });
    },
    applyDevTuning(sequence, envelope, session) {
      calls.push(['old', session, JSON.parse(envelope).revision]);
      return Promise.resolve({ sequence, status: 'applied' });
    },
  };
  let replacementOwner = { session: 1, ready: true };
  const replacement = {
    getDevTuningOwner: () => Promise.resolve(replacementOwner),
    applyDevTuning(sequence, envelope, session) {
      calls.push(['replacement', session, JSON.parse(envelope).revision]);
      return Promise.resolve({ sequence, status: 'applied' });
    },
  };

  const initial = render(true);
  initial.ref(old);
  const attached = render(true);
  await until(() => sockets.length === 1);
  sockets[0].onmessage({ data: manifest(revision(bodies[0])) });
  await until(() => calls.length === 1);
  holdOldRead = true;
  attached.onOwnerChange({ nativeEvent: { session: 5, ready: false } });
  await until(() => !!oldRead);

  attached.ref(null);
  render(false);
  assert.equal(sockets[0].closed, true);
  const mounting = render(true);
  assert.equal(mounting.epoch, initial.epoch);
  mounting.ref(replacement);
  const remounted = render(true);
  await until(() => sockets.length === 2);
  oldRead({ session: 5, ready: false });
  attached.onOwnerChange({ nativeEvent: { session: 6, ready: false } });
  sockets[0].onmessage({ data: manifest(revision(bodies[0])) });
  sockets[1].onmessage({ data: manifest(revision(bodies[2])) });
  await until(() => calls.length === 2);

  assert.deepEqual(fetches, [revision(bodies[0]), revision(bodies[2])]);
  assert.deepEqual(calls, [['old', 4, revision(bodies[0])], ['replacement', 1, revision(bodies[2])]]);

  replacementOwner = { session: 2, ready: false };
  remounted.onOwnerChange();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length, 2);
  replacementOwner = { session: 3, ready: true };
  remounted.onOwnerChange();
  await until(() => calls.length === 3);
  assert.deepEqual(calls[2], ['replacement', 3, revision(bodies[2])]);
  assert.equal(sockets.length, 2, 'Same-view reattachment retains its socket');
  assert.equal(fetches.length, 2, 'Same-view reattachment retains the verified asset');
});

test('asset verification rejects dishonest ETags, oversized chunked UTF-8 and an oversized UTF-8 envelope', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts');
  const badHash = revision('advertised');
  const chunked = '{"text":"' + 'é'.repeat(4000) + '"}';
  // Exponents expand during serialization. Non-ASCII content takes the
  // envelope over the byte limit while it remains below the code-unit limit.
  const expanded = '{"text":"' + 'é'.repeat(250) + '","values":[' + '1e20,'.repeat(356) + '1e20]}';
  const expandedId = revision(expanded);
  const short = '{"amll":{}}';
  const shortId = revision(short);
  const chunkedBytes = new TextEncoder().encode(chunked);
  let canceled = false;
  let download;
  let socket;
  const notices = [];
  const applies = [];
  const connection = connectRustLyricsDevTuning({
    endpoint: 'https://tuning.invalid',
    openSocket() { socket = { close() {} }; return socket; },
    async fetchAsset(url, init) {
      assert.equal(init.redirect, 'error');
      assert.equal(init.credentials, 'omit');
      const id = url.split('/').at(-1);
      if (id === badHash) return assetResponse(id, '{}');
      if (id === expandedId) return assetResponse(id, expanded);
      if (id === shortId) {
        return new Response(short, { headers: { 'content-length': Buffer.byteLength(short) + 1, etag: '"' + id + '"' } });
      }
      download = init.signal;
      let read = 0;
      const stream = new ReadableStream({
        pull(controller) {
          controller.enqueue(read++ === 0 ? chunkedBytes.subarray(0, 7400) : chunkedBytes.subarray(7400));
        },
        cancel() { canceled = true; },
      });
      return new Response(stream, { headers: { etag: '"' + id + '"' } });
    },
    async apply(sequence, message) { applies.push(message); return { sequence, status: 'applied' }; },
    report(id, message) { notices.push([id, message]); },
  });
  t.after(connection.stop);
  connection.setOwner({ session: 1, ready: true });
  socket.onmessage({ data: manifest(badHash) });
  await until(() => notices.length === 1);
  assert.match(notices[0][1], /SHA-256/);
  assert.ok(chunked.length < 7500 && chunkedBytes.length > 7500);
  socket.onmessage({ data: manifest(revision(chunked)) });
  await until(() => notices.length === 2);
  assert.match(notices[1][1], /byte limit/);
  assert.ok(canceled && download.aborted);
  assert.ok(Buffer.byteLength(expanded) < 7500 && JSON.stringify(JSON.parse(expanded)).length < 8192);
  socket.onmessage({ data: manifest(expandedId) });
  await until(() => notices.length === 3);
  assert.equal(notices[2][1], 'Tuning envelope is too large');
  socket.onmessage({ data: manifest(shortId) });
  await until(() => notices.length === 4);
  assert.match(notices[3][1], /byte count does not match/);
  assert.deepEqual(applies, []);
});

test('independently recreated producers allocate above a surviving owner accepted sequence', async t => {
  const body = '{}';
  const id = revision(body);
  let acceptedSequence = 400;
  const seen = [];
  for (const epoch of ['before-refresh', 'after-refresh']) {
    const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts?' + epoch);
    let socket;
    const connection = connectRustLyricsDevTuning({
      endpoint: 'https://tuning.invalid',
      openSocket() { socket = { close() {} }; return socket; },
      fetchAsset: async () => assetResponse(id, body),
      async apply(sequence) {
        seen.push(sequence);
        const status = sequence > acceptedSequence ? 'applied' : 'stale';
        if (status === 'applied') acceptedSequence = sequence;
        return { sequence, status };
      },
      report() { assert.fail('Unexpected diagnostic'); },
    });
    t.after(connection.stop);
    connection.setOwner({ session: 1, ready: true, acceptedSequence });
    socket.onmessage({ data: manifest(id) });
    await until(() => seen.length === (epoch === 'before-refresh' ? 1 : 2));
    connection.stop();
  }
  assert.deepEqual(seen, [401, 402]);
});

test('exhausted same-owner transient retries stay bounded and recover on reconnect or readiness', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts');
  const body = '{}';
  const id = revision(body);
  const sockets = [];
  const calls = [];
  const notices = [];
  let ready = false;
  let fetches = 0;
  const connection = connectRustLyricsDevTuning({
    endpoint: 'https://tuning.invalid',
    openSocket() { const socket = { close() {} }; sockets.push(socket); return socket; },
    async fetchAsset() { fetches++; return assetResponse(id, body); },
    async apply(sequence) { calls.push(sequence); return { sequence, status: ready ? 'applied' : 'retry' }; },
    report(...notice) { notices.push(notice); },
  });
  t.after(connection.stop);
  connection.setOwner({ session: 7, ready: true });
  sockets[0].onmessage({ data: manifest(id) });
  await until(() => notices.length === 1);
  assert.equal(calls.length, 12);
  for (let i = 0; i < 3; i++) sockets[0].onmessage({ data: manifest(id) });
  await delay(150);
  assert.equal(calls.length, 12, 'No busy loop or same-socket manifest retry');
  sockets[0].onclose();
  await until(() => sockets.length === 2);
  sockets[1].onmessage({ data: manifest(id) });
  await until(() => notices.length === 2);
  assert.equal(calls.length, 24, 'Reconnect grants one bounded attempt window');
  ready = true;
  connection.setOwner({ session: 7, ready: false });
  connection.setOwner({ session: 7, ready: true });
  await until(() => calls.length === 25);
  await delay(150);
  assert.equal(calls.length, 25);
  assert.equal(fetches, 1, 'Recovery retains the verified asset');
});

test('owner sequence rejects unsafe values and never allocates beyond safe integers', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts?safe-sequence');
  let socket;
  const notices = [];
  const connection = connectRustLyricsDevTuning({
    endpoint: 'https://tuning.invalid',
    openSocket() { socket = { close() {} }; return socket; },
    fetchAsset: async () => assetResponse(revision('{}'), '{}'),
    async apply() { assert.fail('Unsafe sequence must not reach native'); },
    report(...notice) { notices.push(notice); },
  });
  t.after(connection.stop);
  for (const acceptedSequence of [-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => connection.setOwner({ session: 1, ready: true, acceptedSequence }), /Invalid native accepted/);
  }
  connection.setOwner({ session: 1, ready: true, acceptedSequence: Number.MAX_SAFE_INTEGER });
  socket.onmessage({ data: manifest(revision('{}')) });
  await until(() => notices.length === 1);
  assert.match(notices[0][1], /sequence exhausted/);
});

test('refreshed producer recovers a stale snapshot while stopped producer native work survives in flight', async t => {
  // Native queue and main-thread metadata are injected boundaries. Each import
  // creates an independent producer counter, as a module refresh would.
  for (const oldFloor of [400, 449]) {
    const oldBody = '{"amll":{"text_scale":1.1}}';
    const newBody = '{"amll":{"text_scale":1.3}}';
    const snapshot = { session: 9, ready: true, acceptedSequence: 400 };
    let floor = 400;
    let retained = { revision: revision('{}'), parameters: {} };
    let finishOld;
    let finishNew;
    const oldCalls = [];
    const newCalls = [];
    const diagnostics = [];
    const sockets = [];
    const create = async (epoch, old) => {
      const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts?overlap-' + oldFloor + '-' + epoch);
      return connectRustLyricsDevTuning({
        endpoint: 'https://tuning.invalid',
        openSocket() { const socket = { close() {} }; sockets.push(socket); return socket; },
        async fetchAsset(url) {
          const body = url.endsWith(revision(oldBody)) ? oldBody : newBody;
          return assetResponse(revision(body), body);
        },
        apply(sequence, envelope, session) {
          assert.equal(session, 9);
          const request = JSON.parse(envelope);
          (old ? oldCalls : newCalls).push(request);
          if (old) {
            floor = Math.max(floor, sequence);
            return new Promise(resolve => {
              finishOld = () => {
                retained = request;
                resolve({ sequence, status: 'applied', sequenceFloor: floor });
                finishNew?.();
              };
            });
          }
          if (sequence <= floor) return Promise.resolve({ sequence, status: 'stale', sequenceFloor: floor });
          floor = sequence;
          return new Promise(resolve => {
            finishNew = () => {
              retained = request;
              resolve({ sequence, status: 'applied', sequenceFloor: floor });
            };
          });
        },
        report(...notice) { diagnostics.push(notice); },
      });
    };
    const old = await create('old', true);
    t.after(old.stop);
    // For the second lane the metadata snapshot precedes the old request's
    // native arrival, so even a snapshot exposing pending work cannot help.
    const fresh = await create('fresh', false);
    t.after(fresh.stop);
    fresh.setOwner(snapshot);
    old.setOwner({ session: 9, ready: true, acceptedSequence: oldFloor });
    sockets[0].onmessage({ data: manifest(revision(oldBody)) });
    await until(() => oldCalls.length === 1);
    old.stop();
    sockets[1].onmessage({ data: manifest(revision(newBody)) });
    await until(() => newCalls.length >= 1);
    await delay(20);
    assert.equal(newCalls[0].sequence, 401, 'The metadata snapshot is deliberately stale');
    finishOld();
    await until(() => retained.revision === revision(newBody));
    assert.deepEqual(retained.parameters, JSON.parse(newBody));
    assert.deepEqual(newCalls.map(request => request.sequence), [401, oldFloor + 2]);
    assert.equal(oldCalls.length, 1);
    assert.deepEqual(diagnostics, []);
  }
});

test('stale receipt recovery reallocates only once per window and remains eligible after readiness', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts?bounded-stale');
  const calls = [];
  const notices = [];
  let socket;
  let ready = false;
  const id = revision('{}');
  const connection = connectRustLyricsDevTuning({
    endpoint: 'https://tuning.invalid',
    openSocket() { socket = { close() {} }; return socket; },
    fetchAsset: async () => assetResponse(id, '{}'),
    async apply(sequence, envelope) {
      assert.equal(JSON.parse(envelope).sequence, sequence);
      calls.push(sequence);
      return { sequence, status: ready ? 'applied' : 'stale', sequenceFloor: sequence + 10 };
    },
    report(...notice) { notices.push(notice); },
  });
  t.after(connection.stop);
  connection.setOwner({ session: 1, ready: true });
  socket.onmessage({ data: manifest(id) });
  await until(() => notices.length === 1);
  assert.deepEqual(calls, [1, 12]);
  assert.match(notices[0][1], /sequence changed again/);
  for (let i = 0; i < 5; i++) socket.onmessage({ data: manifest(id) });
  await delay(50);
  assert.equal(calls.length, 2, 'Exhausted stale recovery cannot busy-loop');
  ready = true;
  connection.setOwner({ session: 1, ready: false });
  connection.setOwner({ session: 1, ready: true, acceptedSequence: 22 });
  await until(() => calls.length === 3);
  assert.equal(calls[2], 23);
  await delay(20);
  assert.equal(calls.length, 3);
});

test('stale recovery rejects missing, regressive and unsafe receipt floors', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts?invalid-stale');
  const cases = [undefined, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, Number.MAX_SAFE_INTEGER];
  for (const sequenceFloor of cases) {
    let socket;
    let calls = 0;
    const notices = [];
    const connection = connectRustLyricsDevTuning({
      endpoint: 'https://tuning.invalid',
      openSocket() { socket = { close() {} }; return socket; },
      fetchAsset: async () => assetResponse(revision('{}'), '{}'),
      async apply(sequence) { calls++; return { sequence, status: 'stale', sequenceFloor }; },
      report(...notice) { notices.push(notice); },
    });
    t.after(connection.stop);
    connection.setOwner({ session: 1, ready: true });
    socket.onmessage({ data: manifest(revision('{}')) });
    await until(() => notices.length === 1);
    assert.match(notices[0][1], sequenceFloor === Number.MAX_SAFE_INTEGER ? /sequence exhausted/ : /Invalid native tuning sequence floor/);
    socket.onmessage({ data: manifest(revision('{}')) });
    await delay(10);
    assert.equal(calls, 1, 'Invalid floor must not reallocate or retry');
    connection.stop();
  }
});

test('late stale receipts cannot reallocate a superseded revision or retired session', async t => {
  const { connectRustLyricsDevTuning } = await import('../../ExpoLyrics/lib/rust-lyrics-dev-tuning-client.ts?stale-session-fences');
  for (const replaceOwner of [false, true]) {
    const a = '{"amll":{}}';
    const b = '{"spicy":{}}';
    let socket;
    let finish;
    const calls = [];
    const notices = [];
    const connection = connectRustLyricsDevTuning({
      endpoint: 'https://tuning.invalid',
      openSocket() { socket = { close() {} }; return socket; },
      async fetchAsset(url) { const body = url.endsWith(revision(a)) ? a : b; return assetResponse(revision(body), body); },
      apply(sequence, envelope, session) {
        calls.push({ sequence, revision: JSON.parse(envelope).revision, session });
        if (calls.length === 1) return new Promise(resolve => { finish = () => resolve({ sequence, status: 'stale', sequenceFloor: sequence + 100 }); });
        return Promise.resolve({ sequence, status: 'applied' });
      },
      report(...notice) { notices.push(notice); },
    });
    t.after(connection.stop);
    connection.setOwner({ session: 1, ready: true });
    socket.onmessage({ data: manifest(revision(a)) });
    await until(() => calls.length === 1);
    if (replaceOwner) connection.setOwner({ session: 2, ready: true, acceptedSequence: 500 });
    else socket.onmessage({ data: manifest(revision(b)) });
    finish();
    await until(() => calls.length === 2);
    await delay(20);
    assert.equal(calls.length, 2);
    assert.equal(calls[1].session, replaceOwner ? 2 : 1);
    assert.equal(calls[1].revision, revision(replaceOwner ? a : b));
    assert.deepEqual(notices, []);
    connection.stop();
  }
});
