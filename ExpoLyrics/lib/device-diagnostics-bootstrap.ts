const key = Symbol.for('kinesync.device-diagnostics');
const sha = /^[0-9a-f]{40}$/;
export const BOOT_COMPONENTS = ['root', 'provider', 'onboarding', 'preview'] as const;
export type BootComponent = typeof BOOT_COMPONENTS[number];

type Witness = { evaluated: boolean; entered: boolean };
export type DiagnosticRuntime = {
  schema: 2;
  build: string;
  id: string;
  witnesses: Record<BootComponent, Witness>;
  claims: number;
  conflict: boolean;
  owner?: unknown;
  conflictOwner?: unknown;
  exporting: boolean;
  nativePending: boolean;
  captures: number;
};

const world = globalThis as typeof globalThis & { [key]?: DiagnosticRuntime };
export const diagnosticBuild = typeof process !== 'undefined' &&
  process.env.EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS === '1' &&
  sha.test(process.env.EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA ?? '')
  ? process.env.EXPO_PUBLIC_KINESYNC_DIAGNOSTICS_SHA : undefined;

function nonce() {
  return [Math.random(), Math.random()]
    .map(value => Math.floor(value * 0x100000000).toString(16).padStart(8, '0')).join('');
}

export function getDiagnosticRuntime(): DiagnosticRuntime | undefined {
  if (!diagnosticBuild) return;
  const existing = world[key];
  if (existing) {
    if (existing.schema === 2 && existing.build === diagnosticBuild) return existing;
    if (existing.schema === 2) existing.conflict = true;
    return;
  }
  const runtime: DiagnosticRuntime = {
    schema: 2, build: diagnosticBuild, id: nonce(), claims: 0, conflict: false,
    witnesses: {
      root: { evaluated: false, entered: false }, provider: { evaluated: false, entered: false },
      onboarding: { evaluated: false, entered: false }, preview: { evaluated: false, entered: false },
    },
    exporting: false, nativePending: false, captures: 0,
  };
  Object.defineProperty(world, key, { value: runtime });
  return runtime;
}

// Call at module evaluation. The returned slot is preallocated before render.
export function diagnosticWitness(component: BootComponent) {
  const witness = getDiagnosticRuntime()?.witnesses[component];
  if (witness) witness.evaluated = true;
  return witness;
}

export function registeredDiagnosticRuntime() {
  const runtime = world[key];
  return runtime?.schema === 2 ? runtime : undefined;
}
