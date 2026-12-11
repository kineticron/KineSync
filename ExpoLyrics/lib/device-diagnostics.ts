import { diagnosticBuild, getDiagnosticRuntime, registeredDiagnosticRuntime, type DiagnosticRuntime } from './device-diagnostics-bootstrap';
export { diagnosticBuild, diagnosticWitness } from './device-diagnostics-bootstrap';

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
  'guard-non-native': 3, 'guard-completed': 3, 'guard-verifying': 3, 'guard-non-exact': 3, 'guard-matched': 3,
  'web-document': 5, 'web-document-requested': 1, 'commit-durable': 0, 'commit-declined': 0, 'commit-failed': 0,
} as const;

const PREVIEW_PHASES = {
  'pager-layout': 3, 'pager-content': 3, 'pager-scroll': 3, 'pager-target': 3,
  step: 1, 'root-committed': 0, 'root-unmounted': 0, 'provider-committed': 0, 'provider-unmounted': 0,
  'setup-start': 0, 'setup-failed': 0, 'setup-show': 0, 'setup-skip': 0, 'setup-pending': 0,
  'onboarding-committed': 0, 'onboarding-unmounted': 0, 'preview-branch': 0, 'preview-committed': 0,
  'preview-initialized': 0, 'rust-selected': 0, foreground: 0, background: 0, active: 0, inactive: 0, 'style-amll': 0, 'style-spicy': 0,
  'demo-anchor': 0, 'preview-ended': 0, 'layout-positive': 0, 'layout-zero': 0, 'layout-invalid': 0,
  'fixture-lines': 1, 'static-sample': 0, 'packet-present': 3, 'packet-missing': 3, 'packet-failed': 3,
  'native-requested': 0, 'native-unavailable': 0, 'ref-present': 0, 'ref-absent': 0,
  'anchor-requested': 0, 'anchor-completed': 0, 'anchor-rejected': 0,
  waiting: 0, ready: 0, error: 0, presented: 0,
} as const;

// Main player has its own ring even while it renders tour demo content.
const PLAYER_PHASES = {
  ...PREVIEW_PHASES, branch: 7, gates: 8, layout: 2, 'native-layout': 2,
  portrait: 0, landscape: 0, committed: 0, unmounted: 0,
} as const;
export type PlayerPhase = keyof typeof PLAYER_PHASES;
export function diagnosticDimension(value: number): number {
  return Number.isFinite(value) && value > 0 ? Math.ceil(Math.min(value, 2048) / 16) : 0;
}

export type AuthPhase = keyof typeof AUTH_PHASES;
export type PreviewPhase = keyof typeof PREVIEW_PHASES;
export type AuthObserver = (phase: AuthPhase) => void;
export type TraceScope<Phase extends string> = { token: string; record(phase: Phase, ...counts: number[]): void; fork(): TraceScope<Phase> };

const MAX_EXPORT_BYTES = 96 * 1024;
const MAX_COUNTER = 1_000_000;
const MAX_COUNT = 1_000;
const SHA = /^[0-9a-f]{40}$/;

type Entry = { owner: string; seq: number; tick: number; scope: number; parent?: number; phase: string; counts: number[] };

function createLane<Phase extends string>(
  schema: Readonly<Record<Phase, number>>, capacity: number, id: string,
  next: () => { seq: number; tick: number }, nextScope: () => number,
) {
  const entries: Entry[] = [];
  let cursor = 0;
  let dropped = 0;
  let rejected = 0;
  let starts = 0;

  const begin = (parent?: number): TraceScope<Phase> => {
    const scope = nextScope();
    starts = Math.min(starts + 1, MAX_COUNTER);
    return { token: `${id}-${scope}`, fork: () => begin(scope), record(phase, ...counts) {
      if (!scope || typeof phase !== 'string' || !Object.hasOwn(schema, phase) || counts.length !== schema[phase] ||
          !counts.every(value => Number.isInteger(value) && value >= 0 && value <= MAX_COUNT)) {
        rejected = Math.min(rejected + 1, MAX_COUNTER);
        return;
      }
      const entry = { ...next(), owner: id, scope, parent, phase, counts };
      if (entries.length === capacity) dropped = Math.min(dropped + 1, MAX_COUNTER);
      entries[cursor] = entry;
      cursor = (cursor + 1) % capacity;
    } };
  };

  return { begin, snapshot: () => ({
    starts, dropped, rejected,
    entries: entries.length < capacity ? entries.slice() : [...entries.slice(cursor), ...entries.slice(0, cursor)],
  }) };
}

const ORIGINS = ['root', 'onboarding-footer', 'scanner', 'settings', 'spotify-modal'] as const;
export type ExportOrigin = typeof ORIGINS[number];

export function createDeviceDiagnostics(
  build: string, runtime?: DiagnosticRuntime, clock: () => number = () => performance.now(), conflict = false,
) {
  if (typeof build !== 'string' || build.length !== 40 || !SHA.test(build)) return undefined;
  const started = clock();
  const id = runtime?.id ?? '0000000000000000';
  let seq = 0;
  let scope = 0;
  let currentStep: { scope: string; value: number } | undefined;
  const next = () => {
    const elapsed = Math.floor((clock() - started) / 10);
    return { seq: seq = Math.min(seq + 1, MAX_COUNTER), tick: Number.isFinite(elapsed) ? Math.max(0, Math.min(elapsed, 360_000)) : 0 };
  };
  const nextScope = () => scope < MAX_COUNTER ? ++scope : 0;
  const auth = createLane(AUTH_PHASES, 128, id, next, nextScope);
  const preview = createLane(PREVIEW_PHASES, 64, id, next, nextScope);
  const player = createLane(PLAYER_PHASES, 64, id, next, nextScope);
  const owner = { exporting: false, nativePending: false, captures: 0 };
  return {
    owner: runtime ?? owner,
    freezeBuild: build,
    beginAuth: () => auth.begin(),
    beginPreview: () => preview.begin(),
    beginPlayer: () => player.begin(),
    setStep(scope: TraceScope<PreviewPhase>, value: number | null) {
      if (value === null) {
        if (currentStep?.scope === scope.token) currentStep = undefined;
      } else if (Number.isInteger(value) && value >= 0 && value <= 16) {
        currentStep = { scope: scope.token, value };
      }
    },
    freeze(origin: ExportOrigin, originStep?: number) {
      const state = runtime ?? owner;
      const capture = state.captures = Math.min(state.captures + 1, MAX_COUNTER);
      return {
        schema: 2, build, session: runtime?.id ?? null, capture, owner: runtime?.id ?? null,
        ownership: conflict || runtime?.conflict ? 'conflict' : runtime?.owner ? 'root' : 'unclaimed',
        claims: !conflict ? runtime?.claims ?? 0 : 0, boot: !conflict && runtime ? JSON.parse(JSON.stringify(runtime.witnesses)) as DiagnosticRuntime['witnesses'] : null,
        origin: ORIGINS.includes(origin) ? origin : 'unknown',
        step: originStep === undefined ? (origin === 'root' ? currentStep?.value ?? null : null) :
          (Number.isInteger(originStep) && originStep >= 0 && originStep <= 16 ? originStep : null),
        codes: {
          guardBits: ['native', 'completed', 'verification', 'exactEndpoint', 'endpointObserved'],
          host: HOSTS, association: WEB_ASSOCIATIONS,
          document: ['unavailable', 'loading', 'interactive', 'complete', 'other', 'deadline', 'busy', 'unassociated'],
          dimensionPointsPerUnit: 16,
          pagerLayout: ['root', 'pager', 'page0', 'page1', 'page2', 'body0', 'body1', 'body2'],
          pagerContent: ['pager', 'page0', 'page1', 'page2'],
          pagerScroll: ['drag-begin', 'drag-end', 'momentum-end', 'page0-drag-begin', 'page1-drag-begin', 'page2-drag-begin',
            'page0-drag-end', 'page1-drag-end', 'page2-drag-end', 'page0-momentum-end', 'page1-momentum-end', 'page2-momentum-end'],
          pagerTarget: ['resize', 'next'],
          pagerTargetFlags: ['animated', 'ref-present'], // Third count is flags, not a dimension.
          playerBranch: ['fallback', 'static', 'timed', 'nativeAvailable', 'failed', 'active', 'demo'],
          playerGates: ['mounted', 'empty', 'onboarding', 'showRenderer', 'visible', 'occluded', 'fullscreen', 'parked'],
          rustAssociation: ['unavailable', 'preview', 'main-portrait', 'main-landscape', 'ambiguous'],
          alpha: ['zero', 'partial', 'opaque'],
        },
        auth: auth.snapshot(), preview: preview.snapshot(), player: player.snapshot(),
      };
    },
    snapshot() { return JSON.stringify(this.freeze('root')); },
  };
}

type Recorder = NonNullable<ReturnType<typeof createDeviceDiagnostics>>;

export function initializeDeviceDiagnostics(): void {
  const runtime = getDiagnosticRuntime();
  if (!runtime) return;
  runtime.claims = Math.min(runtime.claims + 1, MAX_COUNTER);
  if (runtime.owner || runtime.conflict) return;
  runtime.owner = createDeviceDiagnostics(runtime.build, runtime);
  try { void diagnosticNative()?.diagnosticActivateRuntime?.(runtime.id).catch(() => {}); } catch { /* optional probe */ }
}

export function getDeviceDiagnostics(): Recorder | undefined {
  const runtime = getDiagnosticRuntime();
  return runtime?.conflict ? undefined : runtime?.owner as Recorder | undefined;
}

// An incompatible owner must still permit a small, isolated conflict export.
let conflictRecorder: Recorder | undefined;
function getExportRecorder() {
  const recorder = getDeviceDiagnostics();
  if (recorder || !diagnosticBuild) return recorder;
  const registered = registeredDiagnosticRuntime();
  if (registered) {
    if (!registered.conflict) return;
    const existing = registered.conflictOwner as Recorder | undefined;
    if (existing && existing.freezeBuild === diagnosticBuild) return existing;
    // Mixed builds share the export guard, never each other's history.
    const conflict = createDeviceDiagnostics(diagnosticBuild, registered, undefined, true);
    registered.conflictOwner ??= conflict;
    return conflict;
  }
  return conflictRecorder ??= createDeviceDiagnostics(diagnosticBuild, undefined, undefined, true);
}

const GUARDS = ['guard-non-native', 'guard-completed', 'guard-verifying', 'guard-non-exact', 'guard-matched'] as const;
const HOSTS = ['missing', 'malformed', 'login', 'player', 'challenge', 'unrecognized', 'unobserved'] as const;
const WEB_ASSOCIATIONS = ['inactive', 'marker', 'unique-foreground-fallback', 'unassociated',
  'ambiguous', 'budget-exceeded', 'detached', 'marker-search-incomplete'] as const;

// Observe only own data properties when an earlier guard skipped the actual URL comparison.
function ownValue(object: unknown, key: string): { value: unknown } | undefined {
  if (!object || typeof object !== 'object') return;
  const descriptor = Object.getOwnPropertyDescriptor(object, key);
  if (descriptor && Object.hasOwn(descriptor, 'value')) return { value: descriptor.value };
}

function classifyHost(value: unknown): typeof HOSTS[number] {
  if (value == null || value === '') return 'missing';
  if (typeof value !== 'string' || value.length > 8192) return 'malformed';
  try {
    switch (new URL(value).hostname) {
      case 'accounts.spotify.com': return 'login';
      case 'open.spotify.com': return 'player';
      case 'challenge.spotify.com': return 'challenge';
      default: return 'unrecognized';
    }
  } catch { return 'malformed'; }
}

const EVALUATED_GUARDS = [1, 3, 7, 15, 15] as const;
export type GuardDecision = 0 | 1 | 2 | 3 | 4;

export function recordCookieGuard(
  scope: TraceScope<AuthPhase>, event: unknown, endpoint: string, reason: GuardDecision,
  native: boolean, completed: boolean, verifying: boolean, comparedUrl: unknown,
) {
  try {
    const evaluated = EVALUATED_GUARDS[reason];
    const observed = reason >= 3 ? { value: comparedUrl } : ownValue(ownValue(event, 'nativeEvent')?.value, 'url');
    const flags = (native ? 1 : 0) | (completed ? 2 : 0) | (verifying ? 4 : 0) |
      (observed?.value === endpoint ? 8 : 0) | (observed ? 16 : 0);
    scope.record(GUARDS[reason], evaluated, flags, HOSTS.indexOf(observed ? classifyHost(observed.value) : 'unobserved'));
  } catch {
    // A hostile descriptor trap must not alter the auth result or erase attribution.
    scope.record(GUARDS[reason], EVALUATED_GUARDS[reason],
      (native ? 1 : 0) | (completed ? 2 : 0) | (verifying ? 4 : 0), HOSTS.indexOf('unobserved'));
  }
}

type NativeApi = {
  diagnosticActivateRuntime(id: string): Promise<void>;
  diagnosticActivateLogin(token: string, active: boolean): Promise<void>;
  diagnosticWebViewDocument(): Promise<unknown>;
  diagnosticViewSnapshot(): Promise<unknown>;
};

function diagnosticNative() {
  if (!getDeviceDiagnostics()) return;
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { requireOptionalNativeModule } = require('expo-modules-core') as typeof import('expo-modules-core');
    return requireOptionalNativeModule<NativeApi>('KineSyncRustLyrics');
  } catch { return; }
}

export function activateLoginDiagnostics(scope: TraceScope<AuthPhase> | undefined, active: boolean) {
  if (!scope) return;
  try { void diagnosticNative()?.diagnosticActivateLogin?.(scope.token, active).catch(() => {}); } catch { /* optional probe */ }
}

function boundedTuple(value: unknown, limits: readonly number[]) {
  if (!Array.isArray(value) || value.length !== limits.length) return;
  const tuple: number[] = [];
  for (const [index, max] of limits.entries()) {
    const item: unknown = value[index];
    if (typeof item !== 'number' || !Number.isInteger(item) || item < 0 || item > max) return;
    tuple.push(item);
  }
  return tuple;
}

export function readLoginDocument(scope: TraceScope<AuthPhase>, ordinal: number, current: () => boolean) {
  if (ordinal > 4) return;
  try {
    const pending = diagnosticNative()?.diagnosticWebViewDocument?.();
    if (!pending) return;
    scope.record('web-document-requested', ordinal);
    void pending.then(value => {
      if (!current()) return;
      const result = boundedTuple(value, [7, 7, 1, 1]);
      scope.record('web-document', ordinal, ...(result ?? [0, 0, 0, 0]));
    }).catch(() => { if (current()) scope.record('web-document', ordinal, 0, 0, 0, 0); });
  } catch { /* optional probe */ }
}

// Fixed positional native schema. Swift sends only codes and bucketed dimensions.
const NATIVE_FIELDS = {
  webAssociation: 7, webHost: 3, hostWidth: 128, hostHeight: 128, webWidth: 128, webHeight: 128,
  webAttached: 1, webHidden: 1, webAlpha: 2, webClipped: 2, webLoading: 1, webProgress: 2,
  webContentSized: 1, documentPending: 1, webFrameWidth: 128, webFrameHeight: 128, webOwnHidden: 1, webOwnAlpha: 2,
  rustScope: MAX_COUNTER, rustAttached: 1, rustWidth: 128, rustHeight: 128, metalWidth: 128, metalHeight: 128,
  rustOwner: 1, rustPacket: 2, rustAnchor: 1, rustWaiting: 1, rustFailed: 1, rustReady: 1, rustSubmission: 1,
  rustSurfaceVisible: 1, rustMetalHidden: 1,
  rustAssociationCode: 4, rustActive: 1, rustOwnHidden: 1, rustOwnAlpha: 2,
  rustAncestorHidden: 1, rustAncestorAlpha: 2, rustPresentationAlpha: 2,
  rustAncestorDepth: 32, rustAncestorTruncated: 1,
};
const NATIVE_NAMES = Object.keys(NATIVE_FIELDS);
const NATIVE_LIMITS = Object.values(NATIVE_FIELDS);

// Versioned optional numeric extension. Never copy native objects, strings or extra keys.
// Event and hierarchy columns are documented in the vendored RCTLoomMountTrace source.
function decodeMountTrace(input: unknown[]) {
  if (!input.length) return undefined;
  if (input.length < 6 || !input.every(n => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= MAX_COUNTER)) return null;
  const data = input as number[];
  const [version, overwritten, truncated, eventCount, hierarchyCount, rootCount] = data;
  if (version !== 1 || truncated > 1 || eventCount > 96 || hierarchyCount > 128 || rootCount > 4 ||
      data.length !== 6 + rootCount * 2 + eventCount * 20 + hierarchyCount * 10) return null;
  const roots = Array.from({ length: rootCount }, (_, i) => data.slice(6 + i * 2, 8 + i * 2));
  if (roots.some(([, association]) => association > 3)) return null;
  const offset = 6 + rootCount * 2;
  for (let i = 0; i < eventCount; i++) {
    const row = data.slice(offset + i * 20, offset + (i + 1) * 20);
    if (row[2] < 1 || row[2] > 21 || row[5] > 6 || row[9] > 1 || row[12] > 15) return null;
    // Coordinator probe exports only an allowlisted manager code and a presence bit.
    if (row[2] === 21 && (row[8] > 1 || row[12] > 1)) return null;
  }
  for (let i = 0; i < hierarchyCount; i++) {
    const row = data.slice(offset + eventCount * 20 + i * 10, offset + eventCount * 20 + (i + 1) * 10);
    if (row[2] > 6 || row[7] > 3 || row[9] > 15) return null;
  }
  return {
    version, overwritten, truncated, roots,
    events: Array.from({ length: eventCount }, (_, i) => data.slice(offset + i * 20, offset + (i + 1) * 20)),
    hierarchy: Array.from({ length: hierarchyCount }, (_, i) => data.slice(offset + eventCount * 20 + i * 10, offset + eventCount * 20 + (i + 1) * 10)),
  };
}

export function layoutPhase(width: unknown, height: unknown) {
  if (typeof width !== 'number' || typeof height !== 'number' ||
      !Number.isFinite(width) || !Number.isFinite(height) || width < 0 || height < 0) return 'layout-invalid';
  return width > 0 && height > 0 ? 'layout-positive' : 'layout-zero';
}

type ExportBoundary = {
  available: () => Promise<boolean>;
  write: (snapshot: string, name: string) => void;
  share: () => Promise<void>;
  cleanup: () => void;
  probe?: () => Promise<unknown> | undefined;
};

async function nativeSnapshot(owner: Recorder['owner'], probe: NonNullable<ExportBoundary['probe']>, deadline: number, ownerId: string | null) {
  owner.nativePending = true;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = Promise.resolve().then(probe).then(value => {
    if (value === undefined) return { state: 'unavailable' };
    if (!Array.isArray(value) || value.length > 3256) return { state: 'invalid' };
    const tuple = boundedTuple(value.slice(0, NATIVE_NAMES.length), NATIVE_LIMITS);
    const mountTrace = decodeMountTrace(value.slice(NATIVE_NAMES.length));
    if (mountTrace === null) return { state: 'invalid' };
    if (!tuple) return { state: 'invalid' };
    const fields = Object.fromEntries(NATIVE_NAMES.map((name, index) => [name, tuple[index]]));
    return {
      state: 'observed', owner: ownerId, ...(mountTrace ? { mountTrace } : {}),
      values: {
        ...fields,
        webAssociation: WEB_ASSOCIATIONS[fields.webAssociation],
        webHost: ['unrecognized', 'login', 'player', 'challenge'][fields.webHost],
        rustAssociation: ['unavailable', 'preview', 'main-portrait', 'main-landscape', 'ambiguous'][fields.rustAssociationCode],
        rustPacket: ['not-observed', 'accepted', 'rejected'][fields.rustPacket],
        rustReady: fields.rustReady ? 'observed' : 'not-observed',
        rustSubmission: fields.rustSubmission ? 'observed' : 'not-observed',
      },
    };
  }).catch(() => ({ state: 'unavailable' })).finally(() => { owner.nativePending = false; });
  try {
    return await Promise.race([pending, new Promise<{ state: string }>(resolve => {
      timer = setTimeout(() => resolve({ state: 'deadline' }), deadline);
    })]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export async function exportDeviceDiagnostics(
  recorder: Recorder, origin: ExportOrigin, step: number | undefined, boundary: ExportBoundary,
  deadline = 750,
): Promise<'finished' | 'busy' | 'unavailable' | 'failed'> {
  const owner = recorder.owner;
  if (owner.exporting || owner.nativePending) return 'busy';
  owner.exporting = true;
  let writeStarted = false;
  let result: 'finished' | 'unavailable' | 'failed' = 'failed';
  try {
    const frozen = recorder.freeze(origin, step);
    const snapshot = { ...frozen, native: boundary.probe && frozen.ownership === 'root'
      ? await nativeSnapshot(owner, boundary.probe, deadline, frozen.owner) : { state: 'unavailable' } };
    const bytes = JSON.stringify(snapshot);
    if (bytes.length > MAX_EXPORT_BYTES) return 'failed';
    if (await boundary.available()) {
      writeStarted = true;
      boundary.write(bytes, `kinesync-diagnostics-${frozen.session ?? 'conflict'}-${frozen.capture}.json`);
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
      owner.exporting = false;
    }
  }
  return result;
}

export function diagnosticsForExport() {
  return getExportRecorder();
}

export function probeDiagnosticViews() {
  return diagnosticNative()?.diagnosticViewSnapshot?.();
}
