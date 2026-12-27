import { Buffer } from 'buffer';

const api = 'https://api.spicylyrics.org';
type Request = typeof fetch;
type Pass = { value: string; expires: number; refresh: number };
type Session = { tk: string; refresh: number; expires: number };
type Pane = { id: number; visible: boolean };
type Run = { pane: Pane; finish: (token: string) => void; timer: ReturnType<typeof setTimeout> };

// Session, challenge and pass live only in this process. No credentials enter the pane.
export function createClientCheck() {
  const listeners = new Set<() => void>();
  let authorized: (() => boolean) | undefined;
  let generation = 0;
  let sequence = 0;
  let active: Run | undefined;
  let pending: Promise<string> | undefined;
  let session: Session | undefined;
  let pass: Pass | undefined;
  let blockedUntil = 0;
  let failures = 0;
  let controller: AbortController | undefined;
  const notify = () => listeners.forEach(listener => listener());

  function reset(consent?: () => boolean) {
    generation++;
    authorized = consent;
    controller?.abort();
    active?.finish('');
    pending = session = pass = undefined;
    blockedUntil = failures = 0;
  }

  function challenge(): Promise<string> {
    return new Promise(resolve => {
      const id = ++sequence;
      const finish = (token: string) => {
        if (active?.pane.id !== id) return;
        clearTimeout(active.timer);
        active = undefined;
        notify();
        resolve(token);
      };
      active = { pane: { id, visible: false }, finish, timer: setTimeout(() => finish(''), 15_000) };
      notify();
    });
  }

  function receive(id: number, op: number, data?: string) {
    if (!active || active.pane.id !== id) return;
    if (!authorized?.()) return reset();
    if (op === 3) active.finish(typeof data === 'string' && data.length <= 8192 ? data : '');
    else if (op === 5 && !active.pane.visible) {
      clearTimeout(active.timer);
      active.timer = setTimeout(() => active?.pane.id === id && active.finish(''), 60_000);
      active.pane = { id, visible: true };
      notify();
    } else if (op === 6 && active.pane.visible) {
      active.pane = { id, visible: false };
      notify();
    } else if ([4, 7, 8].includes(op)) active.finish('');
  }

  async function acquire(request: Request, version: string, bearer: string, owner: number): Promise<string> {
    const current = () => generation === owner && authorized?.();
    async function post(path: string, body: unknown, extra: Record<string, string> = {}) {
      if (!current()) throw new Error('Consent changed');
      const abort = new AbortController();
      controller = abort;
      const timer = setTimeout(() => abort.abort(), 10_000);
      try {
        const response = await request(api + path, {
          method: 'POST', body: JSON.stringify(body), credentials: 'omit', redirect: 'error',
          cache: 'no-store', signal: abort.signal,
          headers: { 'SpicyLyrics-Version': version, 'Content-Type': 'application/json', ...extra },
        });
        if (!response.ok) throw new Error('Verification unavailable');
        const result = await response.json();
        if (!current()) throw new Error('Consent changed');
        return result;
      } finally {
        clearTimeout(timer);
        if (controller === abort) controller = undefined;
      }
    }

    if (!session || session.refresh <= Date.now()) {
      const tk = session && session.expires > Date.now() ? session.tk : '';
      const operation = tk ? 'refreshSession' : 'createSession';
      const reply = await post('/query', {
        queries: [{ operation, variables: tk ? { tk } : {} }, { operation: 'pingConfig', variables: {} }],
        client: { version },
      }, { Authorization: bearer, 'X-Mode': '2' });
      const result = (id: string) => reply?.queries?.find((q: { operationId: string }) => String(q?.operationId) === id)?.result;
      const created = result('0');
      if (created?.httpStatus === 403 && tk) {
        session = undefined;
        return acquire(request, version, bearer, owner);
      }
      if (created?.httpStatus !== 200 || typeof created.data?.tk !== 'string' || !created.data.tk) return '';
      const config = result('1')?.data;
      const ttl = Math.min(3600, Math.max(1, Number(config?.sessionTtlSeconds) || 3600)) * 1000;
      const fraction = Math.min(0.95, Math.max(0.1, Number(config?.refreshAtTtlFraction) || 0.8));
      session = { tk: created.data.tk, expires: Date.now() + ttl, refresh: Date.now() + ttl * fraction };
    }
    const token = await challenge();
    if (!token || !current() || !session) return '';
    const intake = await post('/bp/processors/intake', { t: token, s: session.tk });
    const value = intake?.v;
    if (typeof value !== 'string' || value.length > 16384) return '';
    const claims = JSON.parse(Buffer.from(value.split('.')[1], 'base64').toString('utf8'));
    const expires = Number(claims.exp) * 1000;
    const now = Date.now();
    if (!Number.isFinite(expires) || expires <= now || !current()) return '';
    pass = { value, expires, refresh: expires - Math.min(1_800_000, (expires - now) / 5) };
    return value;
  }

  async function validation(request: Request, version: string, bearer: string): Promise<string> {
    if (!authorized?.()) {
      reset();
      return '';
    }
    const now = Date.now();
    const valid = pass && pass.expires > now ? pass.value : '';
    if (blockedUntil > now || (pass && pass.refresh > now)) return valid;
    if (!pending) {
      const owner = generation;
      pending = acquire(request, version, bearer, owner).catch(() => '').then(value => {
        if (owner !== generation) return '';
        pending = undefined;
        if (value) failures = 0;
        else blockedUntil = Math.max(blockedUntil, Date.now() + Math.min(60_000 * 2 ** failures++, 1_800_000));
        return value;
      });
    }
    return valid || pending;
  }

  return {
    reset, validation, receive,
    snapshot: () => active?.pane ?? null,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    skip() {
      blockedUntil = Date.now() + 1_800_000;
      active?.finish('');
    },
    denied(sent: string, repeated = false) {
      if (pass?.value !== sent) return;
      pass = undefined;
      if (repeated) blockedUntil = Date.now() + 60_000;
    },
  };
}

export const spicyCheck = createClientCheck();
