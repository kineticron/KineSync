'use strict';
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { createLoader } = require('./test-support/behavior/module.cjs');

let now = Date.now();
const clock = class extends Date { static now() { return now; } };
const flush = () => new Promise(resolve => setImmediate(resolve));
const calls = [];
const issued = [];
let denied = false;
const request = async (url, options) => {
  if (url.endsWith('/version')) return new Response('6.6.10');
  assert.equal(options.redirect, 'error');
  assert.equal(options.credentials, 'omit');
  const body = JSON.parse(options.body);
  const op = body.queries?.[0].operation || 'intake';
  calls.push(op);
  if (op === 'intake') {
    assert.equal(url, 'https://api.spicylyrics.org/bp/processors/intake');
    assert.deepEqual(body, { t: 'widget-fixture', s: 'session-fixture' });
    assert.equal(options.headers.Authorization, undefined);
    const v = 'fixture.' + Buffer.from(JSON.stringify({ exp: Math.floor(now / 1000) + 3600 })).toString('base64url') + '.' + issued.length;
    issued.push(v);
    return Response.json({ v });
  }
  assert.equal(url, 'https://api.spicylyrics.org/query');
  if (op === 'lyrics') {
    assert.ok(issued.length && options.headers['SL-ClientValidation'] === issued.at(-1));
    assert.equal(options.headers['SpicyLyrics-WebAuth'], 'Bearer fixture');
    const state = denied ? 0 : 1;
    denied = false;
    return Response.json({ queries: [{ operation: 'lyrics', operationId: '0',
      result: { httpStatus: 200, clientValidationState: state, data: { source: 'spl' } } }] });
  }
  assert.equal(options.headers.Authorization, 'fixture');
  assert.equal(body.queries[1].operation, 'pingConfig');
  if (op === 'refreshSession') assert.equal(body.queries[0].variables.tk, 'session-fixture');
  else assert.equal(op, 'createSession');
  return Response.json({ queries: [{ operationId: '0', result: { httpStatus: 200, data: { tk: 'session-fixture' } } }] });
};
const load = createLoader({ 'expo/fetch': { fetch: request } }, {
  Date: clock, AbortController, URL, URLSearchParams, Buffer, TextDecoder, setInterval, clearInterval, global: {},
  navigator: { product: 'ReactNative' }, fetch: request,
});
const { spicyCheck: check } = load('lib/spicy-client-check/index.ts').exports;
const { paneHtml, paneOrigin } = load('lib/spicy-client-check/pane.ts').exports;
const service = load('lib/mobile-lyrics-service.js').context;
const query = () => vm.runInContext(
  'fetchSpicyLyricsQuery([{operation:"lyrics"}], {"SpicyLyrics-WebAuth":"Bearer fixture"}, () => true)', service);

function frame(id) {
  const child = { postMessage(msg, target) {
    assert.equal(target, paneOrigin);
    assert.deepEqual(Array.from(msg.slice(0, 3)), [0x534c, 2, 1]);
  }};
  const iframe = { contentWindow: child };
  let receive;
  const host = vm.createContext({
    document: { createElement: () => iframe, body: { appendChild: el => el.onload() } },
    window: { addEventListener: (_, handler) => { receive = handler; },
      ReactNativeWebView: { postMessage: json => check.receive(id, ...JSON.parse(json)) } },
  });
  for (const [, script] of paneHtml.matchAll(/<script>([\s\S]*?)<\/script>/g)) vm.runInContext(script, host);
  return (op, origin = paneOrigin, source = child, run = 1) =>
    receive({ source, origin, data: [0x534c, op, run, 'widget-fixture'] });
}

(async () => {
  await assert.rejects(query(), /verification unavailable/);
  assert.equal(calls.length, 0);
  check.reset(() => true);
  const first = query(), second = query();
  await flush();
  assert.deepEqual(calls, ['createSession']);
  assert.equal(check.snapshot().visible, false);
  const send = frame(check.snapshot().id);
  send(3, paneOrigin + '.invalid');
  send(3, paneOrigin, {});
  send(3, paneOrigin, undefined, 0);
  assert.equal(check.snapshot().visible, false);
  send(5);
  assert.equal(check.snapshot().visible, true);
  send(6);
  assert.equal(check.snapshot().visible, false);
  send(3);
  await Promise.all([first, second]);
  assert.equal(check.snapshot(), null);
  await query();
  assert.deepEqual(calls, ['createSession', 'intake', 'lyrics', 'lyrics', 'lyrics']);
  denied = true;
  const retry = query();
  await flush();
  send(3);
  assert.ok(check.snapshot(), 'stale pane cannot complete the new run');
  frame(check.snapshot().id)(3);
  await retry;
  assert.deepEqual(calls.slice(-3), ['lyrics', 'intake', 'lyrics']);
  now += 3000_000;
  await query();
  await flush();
  assert.ok(calls.includes('refreshSession'));
  frame(check.snapshot().id)(3);
  await flush();
  now += 3601_000;
  const expired = query();
  await flush();
  assert.equal(calls.at(-1), 'createSession');
  check.skip();
  await assert.rejects(expired, /verification unavailable/);
  await assert.rejects(query(), /verification unavailable/);
  check.reset(() => true);
  const warm = query();
  await flush();
  frame(check.snapshot().id)(3);
  await warm;
  denied = true;
  const twice = query();
  await flush();
  denied = true;
  frame(check.snapshot().id)(3);
  await assert.rejects(twice, /verification denied/);
  const count = calls.length;
  await assert.rejects(query(), /verification unavailable/);
  assert.equal(calls.length, count);
  check.reset(() => true);
  const stopped = query();
  await flush();
  check.reset();
  await assert.rejects(stopped, /verification unavailable/);
  assert.equal(check.snapshot(), null);
  console.log('PASS Spicy client verification, injected network and browser boundaries');
})().catch(error => { console.error(error); process.exitCode = 1; });
