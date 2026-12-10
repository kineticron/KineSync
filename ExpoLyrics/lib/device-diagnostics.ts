const AUTH_PHASES = {
  'modal-open': 0, 'modal-shown': 0, 'modal-closed': 0, 'prepare-requested': 0, retry: 0,
  'prepare-entered': 0, 'marker-start': 0, 'marker-ok': 0, 'marker-failed': 0,
  'cleanup-start': 0, 'cleanup-ok': 0, 'cleanup-failed': 0, 'prepare-ok': 0,
  'prepare-failed': 0, 'attempt-retired': 0, 'webview-requested': 0, 'layout-positive': 0,
  'layout-zero': 0, 'layout-invalid': 0, 'load-start': 0, 'load-finished': 0,
  'load-error': 0, 'http-4xx': 0, 'http-5xx': 0, 'http-other': 0, 'process-exited': 0,
  'policy-main-allow': 0, 'policy-main-deny': 0, 'policy-other-allow': 0, 'policy-other-deny': 0,
  'policy-unknown-allow': 0, 'policy-unknown-deny': 0, 'cookie-check-matched': 0,
  'cookie-check-skipped': 0, 'cookie-start': 0, 'cookie-present': 0, 'cookie-empty': 0,
  'cookie-failed': 0, 'exchange-start': 0, 'bearer-present': 0, 'bearer-empty': 0,
  'verification-failed': 0, 'verification-superseded': 0, 'commit-start': 0,
  'commit-durable': 0, 'commit-declined': 0, 'commit-failed': 0,
} as const;

const PREVIEW_PHASES = {
  step: 1, foreground: 0, background: 0, active: 0, inactive: 0, 'style-amll': 0, 'style-spicy': 0,
  'demo-anchor': 0, 'preview-ended': 0, 'layout-positive': 0, 'layout-zero': 0, 'layout-invalid': 0,
  'fixture-lines': 1, 'static-sample': 0, 'packet-present': 3, 'packet-missing': 3, 'packet-failed': 3,
  'native-requested': 0, 'native-unavailable': 0, 'ref-present': 0, 'ref-absent': 0,
  'anchor-requested': 0, 'anchor-completed': 0, 'anchor-rejected': 0,
  waiting: 0, ready: 0, error: 0, presented: 0,
} as const;

export type AuthPhase = keyof typeof AUTH_PHASES;
export type PreviewPhase = keyof typeof PREVIEW_PHASES;
export type AuthObserver = (phase: AuthPhase) => void;
export type TraceScope<Phase extends string> = { record(phase: Phase, ...counts: number[]): void; fork(): TraceScope<Phase> };

const LANE_CAPACITY = 64;
const MAX_EXPORT_BYTES = 32 * 1024;
const MAX_COUNTER = 1_000_000;
const MAX_COUNT = 1_000;
const SHA = /^[0-9a-f]{40}$/;

type Entry = { seq: number; tick: number; scope: number; parent?: number; phase: string; counts: number[] };

function createLane<Phase extends string>(schema: Readonly<Record<Phase, number>>, next: () => { seq: number; tick: number }, nextScope: () => number) {
  const entries: Entry[] = [];
  let cursor = 0;
  let dropped = 0;
  let coalesced = 0;

  const begin = (parent?: number): TraceScope<Phase> => {
    const scope = nextScope();
    let previous: Entry | undefined;
    let navigationCount = 0;
    return { fork: () => begin(scope), record(phase, ...counts) {
      if (typeof phase !== 'string' || !Object.hasOwn(schema, phase) || counts.length !== schema[phase] ||
          !counts.every(value => Number.isInteger(value) && value >= 0 && value <= MAX_COUNT)) return;
      if (previous?.phase === phase && counts.every((value, index) => value === previous?.counts[index])) {
        coalesced = Math.min(coalesced + 1, MAX_COUNTER);
        return;
      }
      if (phase.startsWith('policy-') || phase.startsWith('load-') || phase.startsWith('http-')) {
        if (navigationCount === 24) {
          dropped = Math.min(dropped + 1, MAX_COUNTER);
          return;
        }
        navigationCount++;
      }
      const entry = { ...next(), scope, parent, phase, counts };
      previous = entry;
      if (entries.length === LANE_CAPACITY) dropped = Math.min(dropped + 1, MAX_COUNTER);
      entries[cursor] = entry;
      cursor = (cursor + 1) % LANE_CAPACITY;
    } };
  };

  return { begin, snapshot: () => ({
    dropped, coalesced,
    entries: entries.length < LANE_CAPACITY ? entries.slice() : [...entries.slice(cursor), ...entries.slice(0, cursor)],
  }) };
}

export function createDeviceDiagnostics(build: string, clock: () => number = () => performance.now()) {
  if (typeof build !== 'string' || build.length !== 40 || !SHA.test(build)) return undefined;
  const started = clock();
  let seq = 0;
  let scope = 0;
  const next = () => {
    const elapsed = Math.floor((clock() - started) / 10);
    return { seq: seq = Math.min(seq + 1, MAX_COUNTER), tick: Number.isFinite(elapsed) ? Math.max(0, Math.min(elapsed, 360_000)) : 0 };
  };
  const nextScope = () => scope = Math.min(scope + 1, MAX_COUNTER);
  const auth = createLane(AUTH_PHASES, next, nextScope);
  const preview = createLane(PREVIEW_PHASES, next, nextScope);
  return {
    beginAuth: () => auth.begin(),
    beginPreview: () => preview.begin(),
    snapshot() {
      const snapshot = JSON.stringify({ schema: 1, build, auth: auth.snapshot(), preview: preview.snapshot() });
      // All admitted keys and values are ASCII.
      if (snapshot.length > MAX_EXPORT_BYTES) throw new Error('Diagnostics export exceeds its size limit');
      return snapshot;
    },
  };
}

export const deviceDiagnostics = typeof process !== 'undefined' &&
  process.env.EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS === '1'
  ? createDeviceDiagnostics(process.env.EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA ?? '')
  : undefined;

export function layoutPhase(width: unknown, height: unknown) {
  if (typeof width !== 'number' || typeof height !== 'number' ||
      !Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0) return 'layout-invalid';
  return width > 0 && height > 0 ? 'layout-positive' : 'layout-zero';
}

type ExportBoundary = {
  available: () => Promise<boolean>;
  write: (snapshot: string) => void;
  share: () => Promise<void>;
  cleanup: () => void;
};
let exporting = false;

export async function exportDeviceDiagnostics(
  recorder: Pick<NonNullable<typeof deviceDiagnostics>, 'snapshot'>,
  boundary: ExportBoundary,
): Promise<'finished' | 'busy' | 'unavailable' | 'failed'> {
  if (exporting) return 'busy';
  exporting = true;
  let writeStarted = false;
  let result: 'finished' | 'unavailable' | 'failed' = 'failed';
  try {
    const snapshot = recorder.snapshot();
    if (await boundary.available()) {
      writeStarted = true;
      boundary.write(snapshot);
      await boundary.share();
      result = 'finished';
    } else {
      result = 'unavailable';
    }
  } catch {
    result = 'failed';
  } finally {
    try {
      if (writeStarted) boundary.cleanup();
    } catch {
      result = 'failed';
    } finally {
      exporting = false;
    }
  }
  return result;
}
