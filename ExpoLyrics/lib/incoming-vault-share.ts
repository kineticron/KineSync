import type { ResolvedSharePayload, SharePayload } from 'expo-sharing';

// File-open intents bypass the share extension. Keep the original URI intact for
// File.text(), especially percent-encoded filenames and provider content URIs.
export function incomingTtmlFilePayload(value: unknown): ResolvedSharePayload | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    if (url.protocol !== 'file:' && url.protocol !== 'content:') return null;
    if (url.protocol === 'file:' && url.hostname && url.hostname !== 'localhost') return null;
    const name = decodeURIComponent(url.pathname.split('/').pop() || '');
    if (!/\.ttml$/i.test(name) || /[\/\\\0]/.test(name)) return null;
    return {
      shareType: 'file', value, contentUri: value, originalName: name,
      contentType: 'file', contentMimeType: 'application/ttml+xml', contentSize: null,
    };
  } catch {
    return null;
  }
}

export type IncomingVaultShareApi = {
  getSharedPayloads?: () => SharePayload[];
  getResolvedSharedPayloadsAsync?: () => Promise<ResolvedSharePayload[]>;
};

export const SHARE_BUILD_MESSAGE = 'Receiving files from other apps needs a new KineSync development build with the share extension enabled. You can still manage your vault and import files here.';

// Older development binaries may have outbound sharing but no incoming API or
// iOS App Group. Never invoke those native methods while rendering the page.
export async function readIncomingVaultShare(api: IncomingVaultShareApi, onInbox?: (payloads: SharePayload[]) => void) {
  try {
    if (!api.getSharedPayloads || !api.getResolvedSharedPayloadsAsync) {
      return { payloads: [] as ResolvedSharePayload[], error: new Error(SHARE_BUILD_MESSAGE) };
    }
    const raw = api.getSharedPayloads();
    onInbox?.(raw);
    return {
      payloads: raw.length ? await api.getResolvedSharedPayloadsAsync() : [],
      error: null,
    };
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause);
    const unavailable = /app.?group|getSharedPayloads|not.*function|not.*supported|not.*available/i.test(message);
    return {
      payloads: [] as ResolvedSharePayload[],
      error: new Error(unavailable ? SHARE_BUILD_MESSAGE : `Could not read the shared file: ${message}`),
    };
  }
}
