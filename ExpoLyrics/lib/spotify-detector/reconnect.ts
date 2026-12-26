/** Shared reconnect backoff and timeout policy for Spotify native HTTP sessions.
 * Keeps one jittered exponential retry path with no 0 ms tight loop and no
 * unjittered flat ceiling on slow or high-latency VPN links. */
export const VPN_TRANSPORT_DEADLINE_MS = 8_000;
export const VPN_ROUTE_DEADLINE_MS = 8_000;
export const VPN_SESSION_DEADLINE_MS = 25_000;

export const RECONNECT_BASE_MS = 1_000;
export const RECONNECT_CAP_MS = 30_000;
const RECONNECT_MIN_MS = 500;
const RECONNECT_JITTER_MIN = 0.75;
const RECONNECT_JITTER_SPAN = 0.5;
const RECONNECT_MAX_EXP_SHIFT = 5;
const TIMEOUT_MAX_EXP_SHIFT = 2;

function unitRandom(random: () => number): number {
  const value = random();
  if (!Number.isFinite(value)) return 0.5;
  return Math.max(0, Math.min(1, value));
}

export function reconnectBackoffMs(attempt: number, random: () => number): number {
  const index = Math.max(0, Math.floor(attempt));
  if (index === 0) return 0;
  const shift = Math.min(index - 1, RECONNECT_MAX_EXP_SHIFT);
  const exp = Math.min(RECONNECT_CAP_MS, RECONNECT_BASE_MS * 2 ** shift);
  const factor = RECONNECT_JITTER_MIN + unitRandom(random) * RECONNECT_JITTER_SPAN;
  return Math.max(RECONNECT_MIN_MS, Math.min(RECONNECT_CAP_MS, Math.round(exp * factor)));
}

export function reconnectTimeoutMs(baseMs: number, attempt: number): number {
  const shift = Math.min(Math.max(0, Math.floor(attempt)), TIMEOUT_MAX_EXP_SHIFT);
  return baseMs * 2 ** shift;
}
