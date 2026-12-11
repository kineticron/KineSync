import * as Sharing from 'expo-sharing';
import { router, useLocalSearchParams } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { AppState, Platform } from 'react-native';
import { incomingTtmlFilePayload, readIncomingVaultShare } from '@/lib/incoming-vault-share';

export function useVaultIncomingShare() {
  const { incomingFile } = useLocalSearchParams<{ incomingFile?: string }>();
  const [resolvedSharedPayloads, setPayloads] = useState<Sharing.ResolvedSharePayload[]>([]);
  const [error, setError] = useState<Error | null>(null);
  const generation = useRef(0);
  const currentPayload = useRef<Sharing.ResolvedSharePayload | null>(null);
  const currentRoute = useRef(incomingFile);
  const completedDirect = useRef(false);
  const nativeInbox = useRef('');
  if (currentRoute.current !== incomingFile) {
    currentRoute.current = incomingFile;
    currentPayload.current = null;
    ++generation.current;
  }

  const refreshSharePayloads = useCallback(async () => {
    if (Platform.OS === 'web') return;
    const directFile = incomingTtmlFilePayload(incomingFile);
    if (directFile && currentPayload.current?.contentUri === directFile.contentUri) return;
    const request = ++generation.current;
    const result = directFile
      ? { payloads: [directFile], error: null }
      : await readIncomingVaultShare(Sharing, raw => {
          const identity = JSON.stringify(raw);
          if (identity !== nativeInbox.current) {
            nativeInbox.current = identity;
            currentPayload.current = null;
            setPayloads([]);
          }
        });
    if (request !== generation.current) return;
    if (currentPayload.current && result.payloads[0]?.contentUri === currentPayload.current.contentUri) return;
    currentPayload.current = result.payloads[0] || null;
    setPayloads(result.payloads);
    setError(result.error);
  }, [incomingFile]);

  const isCurrentShare = useCallback((payload: Sharing.ResolvedSharePayload) =>
    currentPayload.current === payload, []);

  const clearSharedPayloads = useCallback(() => {
    // A completion from an earlier route must not clear a newer file or inbox.
    if (currentRoute.current !== incomingFile || currentPayload.current !== resolvedSharedPayloads[0]) return;
    ++generation.current;
    currentPayload.current = null;
    setPayloads([]);
    setError(null);
    if (incomingFile) {
      completedDirect.current = true;
      router.setParams({ incomingFile: undefined });
      return;
    }
    try {
      if (Platform.OS !== 'web') Sharing.clearSharedPayloads();
    } catch {
      // An older native binary must not prevent closing the import editor.
    }
  }, [incomingFile, resolvedSharedPayloads]);

  const cancelPendingRead = useCallback(() => {
    currentPayload.current = null;
    ++generation.current;
  }, []);

  useEffect(() => {
    // Clearing a file-open event is completion, not a new share-extension event.
    if (completedDirect.current && !incomingFile) completedDirect.current = false;
    else void refreshSharePayloads();
    const subscription = AppState.addEventListener('change', state => {
      if (state === 'active') void refreshSharePayloads();
    });
    return () => {
      cancelPendingRead();
      subscription.remove();
    };
  }, [incomingFile, refreshSharePayloads, cancelPendingRead]);

  return { resolvedSharedPayloads, error, clearSharedPayloads, refreshSharePayloads, isCurrentShare };
}
