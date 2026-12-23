import CryptoJS from 'crypto-js';

const CONTRACT = 'kinesync-rust-lyrics-12-parameters';
const MAX_ASSET_BYTES = 7500;
const MAX_MESSAGE_BYTES = 8192;
const HASH = /^[a-f0-9]{64}$/;
const RECONNECT_MAX_MS = 8000;
let applySequence = 0;

type Status = 'applied' | 'stale' | 'retry' | 'unavailable' | 'superseded' | 'disposed' | 'rejected';
export type TuningReceipt = { sequence: number; status: Status; message?: string; sequenceFloor?: number };
export type TuningOwner = { session: number; ready: boolean; acceptedSequence?: number };
export type TuningConnection = { setOwner: (owner: TuningOwner) => void; stop: () => void };
type FetchAsset = (url: string, init: Pick<RequestInit, 'headers' | 'signal' | 'redirect' | 'credentials'>) => Promise<Response>;
type Asset = { revision: string; parameters?: object };
type ApplyJob = { asset: Asset; session: number; controller: AbortController };
type Socket = Pick<WebSocket, 'onmessage' | 'onclose' | 'onerror' | 'close'>;
type Options = {
  endpoint: string;
  token?: string;
  apply: (sequence: number, envelope: string, session: number) => Promise<TuningReceipt>;
  report: (revision: string, message: string) => void;
  openSocket?: (url: string, headers: Record<string, string>) => Socket;
  fetchAsset?: FetchAsset;
};

function openNativeSocket(url: string, headers: Record<string, string>): Socket {
  // React Native supplies the headers overload absent from the DOM declaration.
  const NativeSocket = WebSocket as unknown as new (
    uri: string, protocols: undefined, options: { headers: Record<string, string> },
  ) => Socket;
  return new NativeSocket(url, undefined, { headers });
}

function revisionFromMessage(message: unknown): string {
  if (typeof message !== 'string' || message.length > 512) throw new Error('Invalid manifest size');
  const value = JSON.parse(message);
  if (value?.schema !== 1 || value.contract !== CONTRACT ||
    typeof value.revision !== 'string' || !HASH.test(value.revision)) {
    throw new Error('Invalid tuning manifest');
  }
  return value.revision;
}

function waitToRetry(signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const timer = setTimeout(finish, 100);
    function finish() {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    }
    if (signal.aborted) finish();
    else signal.addEventListener('abort', finish, { once: true });
  });
}

const fetchExpoAsset: FetchAsset = async (url, init) => {
  const { fetch: expoFetch } = await import('expo/fetch');
  return expoFetch(url, init);
};

async function verifiedParameters(response: Response, revision: string, url: string, signal: AbortSignal): Promise<object> {
  const declared = response.headers.get('content-length');
  const length = declared === null ? undefined : Number(declared);
  const body = response.body;
  if (!response.ok || response.redirected || (response.url !== '' && response.url !== url) ||
    (length !== undefined && (!/^[0-9]+$/.test(declared ?? '') || length < 2 || length > MAX_ASSET_BYTES)) ||
    response.headers.get('etag') !== `"${revision}"` || !body) {
    void body?.cancel().catch(() => {});
    throw new Error('Invalid tuning revision response or asset size');
  }
  const reader = body.getReader();
  const buffer = new Uint8Array(MAX_ASSET_BYTES);
  let used = 0;
  let complete = false;
  try {
    while (true) {
      if (signal.aborted) throw signal.reason;
      const result = await reader.read();
      if (result.done) {
        complete = true;
        break;
      }
      const bytes = result.value;
      if (bytes.byteLength > (length ?? MAX_ASSET_BYTES) - used) {
        throw new Error('Parameter asset exceeds its byte limit');
      }
      buffer.set(bytes, used);
      used += bytes.byteLength;
    }
  } finally {
    if (!complete) void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  if (signal.aborted) throw signal.reason;
  if (used < 2 || (length !== undefined && used !== length)) {
    throw new Error('Parameter asset byte count does not match');
  }
  const bytes = buffer.subarray(0, used);
  // The installed package loads its typed-array adapter. The app's existing
  // declaration only describes the string and word-array uses elsewhere.
  type WordArray = ReturnType<typeof CryptoJS.lib.WordArray.create>;
  const binary = CryptoJS as typeof CryptoJS & {
    SHA256(value: WordArray): WordArray;
    lib: { WordArray: { create(value: Uint8Array): WordArray } };
  };
  const digest = binary.SHA256(binary.lib.WordArray.create(bytes)).toString(CryptoJS.enc.Hex);
  if (digest !== revision) throw new Error('Parameter asset SHA-256 does not match the announced revision');
  const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Parameters must be a JSON object');
  }
  return value;
}

export function connectRustLyricsDevTuning({
  endpoint, token, apply, report,
  openSocket = openNativeSocket,
  fetchAsset = fetchExpoAsset,
}: Options): TuningConnection {
  const base = new URL(endpoint);
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
    throw new Error('Rust tuning needs an explicit HTTPS endpoint without credentials or query parameters');
  }
  // Preserve an optional reverse-proxy path prefix.
  const assetsRoot = `${base.href.replace(/\/+$/, '')}/`;
  const watch = assetsRoot.replace(/^https:/, 'wss:') + 'watch';
  const headers: Record<string, string> = token ? { Authorization: `Bearer ${token}` } : {};
  let socket: Socket | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 250;
  let closed = false;
  let latest: Asset | undefined;
  let owner: TuningOwner | undefined;
  let settled: { asset: Asset; session: number; retryable: boolean } | undefined;
  let pending: ApplyJob | undefined;

  function setOwner(next: TuningOwner) {
    if (closed || (owner && next.session < owner.session)) return;
    if (next.acceptedSequence !== undefined &&
        (!Number.isSafeInteger(next.acceptedSequence) || next.acceptedSequence < 0)) {
      throw new Error('Invalid native accepted tuning sequence');
    }
    const unchanged = owner?.session === next.session && owner.ready === next.ready;
    owner = next;
    if (unchanged) return;
    settled = undefined;
    pending?.controller.abort();
    drain();
  }

  async function load({ asset, session, controller: { signal } }: ApplyJob) {
    if (!asset.parameters) {
      const url = assetsRoot + 'revisions/' + asset.revision;
      // Stop the native request as well as the stream reader on a bad response.
      const download = new AbortController();
      const abort = () => download.abort();
      signal.addEventListener('abort', abort, { once: true });
      if (signal.aborted) abort();
      try {
        const response = await fetchAsset(url, { headers, signal: download.signal, redirect: 'error', credentials: 'omit' });
        asset.parameters = await verifiedParameters(response, asset.revision, url, download.signal);
      } finally {
        signal.removeEventListener('abort', abort);
        abort();
      }
    }
    if (signal.aborted) return;
    const floor = Math.max(applySequence, owner?.acceptedSequence ?? 0);
    if (floor >= Number.MAX_SAFE_INTEGER) throw new Error('Tuning sequence exhausted');
    let sequence = applySequence = floor + 1;
    const encode = () => {
      const value = JSON.stringify({ schema: 1, contract: CONTRACT, sequence, revision: asset.revision, parameters: asset.parameters });
      if (new TextEncoder().encode(value).byteLength > MAX_MESSAGE_BYTES) {
        throw new Error('Tuning envelope is too large');
      }
      return value;
    };
    let envelope = encode();
    let reallocated = false;
    for (let attempt = 0; attempt < 12 && !signal.aborted; attempt++) {
      const result = await apply(sequence, envelope, session);
      if (signal.aborted) return;
      if (result?.sequence !== sequence) throw new Error('Mismatched tuning receipt');
      if (result.status === 'disposed') {
        // The current native session retired before the receipt reached JS.
        // Keep the verified asset eligible for the next ready owner event.
        setOwner({ session, ready: false });
        return;
      }
      if (result.status === 'applied' || result.status === 'superseded') return;
      if (result.status === 'stale') {
        // A retired JS producer can still have native work in flight after our
        // owner snapshot. Stale does not acknowledge this revision's contents.
        const nativeFloor = result.sequenceFloor;
        if (nativeFloor === undefined || !Number.isSafeInteger(nativeFloor) || nativeFloor < sequence) {
          throw new Error('Invalid native tuning sequence floor');
        }
        if (reallocated) {
          report(asset.revision, 'Native tuning sequence changed again during recovery');
          return 'retry-exhausted';
        }
        const nextFloor = Math.max(applySequence, owner?.acceptedSequence ?? 0, nativeFloor);
        if (nextFloor >= Number.MAX_SAFE_INTEGER) throw new Error('Tuning sequence exhausted');
        sequence = applySequence = nextFloor + 1;
        envelope = encode();
        reallocated = true;
        continue;
      }
      if (result.status !== 'retry') throw new Error(result.message ?? `Native tuning ${result.status}`);
      await waitToRetry(signal);
    }
    if (!signal.aborted) {
      report(asset.revision, 'Native surface did not become ready for tuning');
      return 'retry-exhausted';
    }
  }

  function drain() {
    if (closed || !latest || !owner?.ready || pending || (!socket && !latest.parameters) ||
        (settled?.asset === latest && settled.session === owner.session)) return;
    const job = { asset: latest, session: owner.session, controller: new AbortController() };
    pending = job;
    let retryable = false;
    void load(job).then(outcome => {
      retryable = outcome === 'retry-exhausted';
    }).catch(error => {
      if (!job.controller.signal.aborted) report(job.asset.revision, error instanceof Error ? error.message : 'Tuning request failed');
    }).finally(() => {
      if (!job.controller.signal.aborted) settled = { ...job, retryable };
      pending = undefined;
      drain();
    });
  }

  function reconnect() {
    if (closed || timer !== undefined) return;
    timer = setTimeout(() => { timer = undefined; connect(); }, backoff);
    backoff = Math.min(backoff * 2, RECONNECT_MAX_MS);
  }

  function connect() {
    try {
      const connection = openSocket(watch, headers);
      socket = connection;
      let receivedManifest = false;
      const disconnect = () => {
        if (socket !== connection) return;
        socket = undefined;
        // An already verified snapshot can still be replayed while offline.
        if (!latest?.parameters) pending?.controller.abort();
        connection.close();
        reconnect();
      };
      connection.onclose = disconnect;
      connection.onerror = disconnect;
      connection.onmessage = event => {
        if (closed || socket !== connection) return;
        try {
          const revision = revisionFromMessage(event.data);
          backoff = 250;
          // Only transient exhaustion gets another bounded window on reconnect.
          // Repeated notices on this socket must not create a busy loop.
          if (!receivedManifest && (!latest?.parameters || settled?.retryable)) settled = undefined;
          receivedManifest = true;
          if (latest?.revision !== revision) {
            latest = { revision };
            pending?.controller.abort();
          }
          drain();
        } catch {
          report('manifest', 'Invalid tuning revision notice');
        }
      };
    } catch {
      reconnect();
    }
  }

  connect();
  return {
    setOwner,
    stop() {
      closed = true;
      clearTimeout(timer);
      const connection = socket;
      socket = undefined;
      pending?.controller.abort();
      connection?.close();
    },
  };
}
