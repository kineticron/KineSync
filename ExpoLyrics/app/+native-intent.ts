import { incomingTtmlFilePayload } from '../lib/incoming-vault-share';

export function redirectSystemPath({ path }: { path: string; initial: boolean }) {
  try {
    if (incomingTtmlFilePayload(path)) return '/vault?incomingFile=' + encodeURIComponent(path);
    if (new URL(path).hostname === 'expo-sharing') return '/vault';
    return path;
  } catch {
    return path;
  }
}
