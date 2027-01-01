import { useCallback, useLayoutEffect, useRef } from "react";
import { AppState } from "react-native";
import { useFocusEffect } from "expo-router";
import { cancelAnimation, Easing, useSharedValue, withTiming } from "react-native-reanimated";
import { usePlaybackStore } from "@/store/playback-store";

/** One UI-thread clock per anchor, instead of restarting a tween every store tick. */
export type PreviewPlaybackAnchor = { playbackRate?: number; anchorPositionMs: number; anchorMonotonicMs: number; isPlaying: boolean };
export type PreviewPlaybackSource = {
  getSnapshot: () => PreviewPlaybackAnchor | undefined;
  subscribe: (listener: () => void) => () => void;
};
function sameAnchor(a: PreviewPlaybackAnchor | undefined, b: PreviewPlaybackAnchor | undefined) {
  return a === b || (!!a && !!b && a.anchorPositionMs === b.anchorPositionMs &&
    a.anchorMonotonicMs === b.anchorMonotonicMs && a.isPlaying === b.isPlaying && a.playbackRate === b.playbackRate);
}

export function usePlaybackTimelineClock(durationMs: number, preview?: PreviewPlaybackSource, enabled = true) {
  const position = useSharedValue(usePlaybackStore.getState().playbackPosition);
  const clockEnabled = useRef(enabled);
  const focused = useRef(false);
  const readAnchor = useCallback(() => preview?.getSnapshot() ?? usePlaybackStore.getState(), [preview]);
  const sync = useCallback(() => {
    if (!clockEnabled.current || !focused.current) return;
    cancelAnimation(position);
    if (AppState.currentState !== "active") return;
    const state = readAnchor();
    const elapsed = state.isPlaying ? Math.max(0, performance.now() - state.anchorMonotonicMs) : 0;
    const current = Math.max(0, Math.min(durationMs, state.anchorPositionMs + elapsed * (state.playbackRate ?? 1)));
    position.value = current;
    if (state.isPlaying && current < durationMs) {
      position.value = withTiming(durationMs, {
        duration: (durationMs - current) / (state.playbackRate ?? 1),
        easing: Easing.linear,
      });
    }
    return state;
  }, [durationMs, position, readAnchor]);
  const wakeAnchor = useRef<PreviewPlaybackAnchor | undefined>(undefined);
  useLayoutEffect(() => {
    const wasEnabled = clockEnabled.current;
    clockEnabled.current = enabled;
    if (!enabled) {
      wakeAnchor.current = undefined;
      cancelAnimation(position);
    }
    else if (!wasEnabled && focused.current) {
      wakeAnchor.current = sync();
    }
  }, [enabled, position, sync]);
  useFocusEffect(useCallback(() => {
    focused.current = true;
    if (!enabled) return () => { focused.current = false; };
    let lastPreview = preview?.getSnapshot();
    const unsubscribePreview = preview?.subscribe(() => {
      const next = preview?.getSnapshot();
      if (sameAnchor(next, lastPreview)) return;
      lastPreview = next;
      sync();
    });
    const unsubscribe = usePlaybackStore.subscribe((state, previous) => {
      if (preview?.getSnapshot()) return;
      if (state.anchorPositionMs !== previous.anchorPositionMs ||
          state.anchorMonotonicMs !== previous.anchorMonotonicMs ||
          state.playbackRate !== previous.playbackRate || state.isPlaying !== previous.isPlaying) sync();
    });
    const subscription = AppState.addEventListener("change", sync);
    if (!sameAnchor(wakeAnchor.current, readAnchor())) sync();
    wakeAnchor.current = undefined;
    return () => {
      focused.current = false;
      unsubscribePreview?.();
      unsubscribe();
      subscription.remove();
      cancelAnimation(position);
    };
  }, [enabled, position, preview, readAnchor, sync]));
  return { position, sync };
}
