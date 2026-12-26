const { createHash, timingSafeEqual } = require('node:crypto');
const fs = require('node:fs');
const http = require('node:http');
const https = require('node:https');
const path = require('node:path');
const { createRequire } = require('node:module');

const requireBridge = createRequire(path.join(__dirname, '../DesktopBridge/package.json'));
const MAX_ASSET_BYTES = 7500;
const CONTRACT = 'kinesync-rust-lyrics-12-parameters';
const ASSET_PATH = /^\/revisions\/([a-f0-9]{64})$/;
const LOOPBACK = new Set(['127.0.0.1', '::1']);

function createAssets() {
  const revisions = new Map();
  let manifest;
  return {
    manifest: () => manifest,
    read(revision) {
      const asset = revisions.get(revision);
      return asset && Buffer.from(asset);
    },
    publish(bytes) {
      if (bytes.length < 2 || bytes.length > MAX_ASSET_BYTES) throw new Error('Invalid parameter asset length');
      const parameters = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!parameters || typeof parameters !== 'object' || Array.isArray(parameters)) {
        throw new Error('Parameters must be a JSON object');
      }
      const revision = createHash('sha256').update(bytes).digest('hex');
      if (manifest?.revision === revision) return undefined;
      revisions.delete(revision);
      revisions.set(revision, Buffer.from(bytes));
      if (revisions.size > 8) revisions.delete(revisions.keys().next().value);
      manifest = Object.freeze({ schema: 1, contract: CONTRACT, revision });
      return manifest;
    },
  };
}

function readParameters(filename) {
  const fd = fs.openSync(filename, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
  try {
    if (!fs.fstatSync(fd).isFile()) throw new Error('Parameters must be a regular file');
    const bytes = Buffer.alloc(MAX_ASSET_BYTES + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = fs.readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    return bytes.subarray(0, length);
  } finally {
    fs.closeSync(fd);
  }
}

function createAssetServer({ host = '127.0.0.1', tls, token, publicOrigin, assets }) {
  if (token && (!/^[!-~]{32,256}$/.test(token))) throw new Error('Expected a 32 to 256 character bearer token');
  if (!LOOPBACK.has(host) && (!tls || !token)) {
    throw new Error('A non-loopback bind requires TLS and a bearer token');
  }
  if (publicOrigin && (new URL(publicOrigin).origin !== publicOrigin || !publicOrigin.startsWith('https://'))) {
    throw new Error('Expected an HTTPS public origin');
  }
  if (publicOrigin && !token) throw new Error('A public origin requires a bearer token');
  const expected = token && Buffer.from(`Bearer ${token}`);
  function requestAllowed(request) {
    const { authorization, origin } = request.headers;
    if (expected) {
      const offered = Buffer.from(authorization ?? '');
      if (offered.length !== expected.length || !timingSafeEqual(offered, expected)) return false;
    }
    const authority = request.headers.host;
    if (!expected && !/^(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]{1,5})?$/.test(authority ?? '')) return false;
    const ownOrigin = publicOrigin ?? `${tls ? 'https' : 'http'}://${authority}`;
    return !origin || origin === ownOrigin;
  }
  function writeJson(response, body, revision) {
    response.writeHead(200, {
      'Content-Type': 'application/json',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': revision ? 'private, max-age=86400, immutable' : 'no-store',
      ...(revision ? { ETag: `"${revision}"` } : {}),
      'X-Content-Type-Options': 'nosniff',
    });
    response.end(body);
  }
  const handler = (request, response) => {
    if (!requestAllowed(request)) { response.writeHead(403).end(); return; }
    if (request.method !== 'GET') { response.writeHead(405).end(); return; }
    if (request.url === '/manifest' && assets.manifest()) {
      writeJson(response, JSON.stringify(assets.manifest()));
      return;
    }
    const match = ASSET_PATH.exec(request.url ?? '');
    const body = match && assets.read(match[1]);
    if (body) writeJson(response, body, match[1]);
    else response.writeHead(404).end();
  };
  const server = tls ? https.createServer(tls, handler) : http.createServer(handler);
  server.requestTimeout = 5000;
  const { WebSocketServer } = requireBridge('ws');
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 256, perMessageDeflate: false });
  server.on('upgrade', (request, socket, head) => {
    if (request.url !== '/watch' || !requestAllowed(request) || sockets.clients.size >= 8) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    sockets.handleUpgrade(request, socket, head, client => {
      client.on('error', () => client.terminate());
      client.on('message', () => client.close(1008, 'Read-only revision feed'));
      if (assets.manifest()) client.send(JSON.stringify(assets.manifest()));
    });
  });
  return {
    server,
    sockets,
    notify(manifest) {
      const data = JSON.stringify(manifest);
      for (const client of sockets.clients) {
        if (client.bufferedAmount > 4096) client.terminate();
        else if (client.readyState === client.OPEN) client.send(data);
      }
    },
  };
}

function main(env) {
  const host = env.RUST_LIVE_TUNING_HOST ?? '127.0.0.1';
  const port = Number(env.RUST_LIVE_TUNING_PORT ?? '8789');
  if (!Number.isInteger(port) || port < 1024 || port > 65535) throw new Error('Invalid asset server port');
  const token = env.RUST_LIVE_TUNING_TOKEN;
  const cert = env.RUST_LIVE_TUNING_CERT;
  const key = env.RUST_LIVE_TUNING_KEY;
  if (Boolean(cert) !== Boolean(key)) throw new Error('Provide both the TLS certificate and key');
  const tls = cert && { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };
  const filename = path.join(__dirname, 'rust-live-tuning/parameters.json');
  const assets = createAssets();
  const { server, notify } = createAssetServer({
    host, tls, token, publicOrigin: env.RUST_LIVE_TUNING_PUBLIC_ORIGIN, assets,
  });
  function reload() {
    try {
      const manifest = assets.publish(readParameters(filename));
      if (manifest) {
        notify(manifest);
        console.log(`Published Rust lyric tuning revision ${manifest.revision}`);
      }
    } catch (error) {
      console.error(`Rust lyric tuning asset rejected: ${error.message}`);
    }
  }
  let debounce;
  const watcher = fs.watch(path.dirname(filename), (_, name) => {
    if (name !== null && name !== path.basename(filename)) return;
    clearTimeout(debounce);
    debounce = setTimeout(reload, 100);
  });
  server.on('error', error => {
    watcher.close();
    clearTimeout(debounce);
    console.error(error.message);
    process.exitCode = 1;
  });
  reload();
  server.listen(port, host, () => console.log(`Rust lyric tuning listening on ${host} port ${port}`));
}

module.exports = { createAssets, createAssetServer };
if (require.main === module) main(process.env);
