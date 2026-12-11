import Ionicons from "@react-native-vector-icons/ionicons";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  AppState,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { RustLyricsView } from "@/components/lyrics/rust/rust-lyrics-view";
import { MotionPressable } from "@/components/ui/motion-pressable";
import { BlurView } from 'expo-blur';
import { Design } from "@/constants/design";
import { usePlaybackStore } from "@/store/playback-store";

import type { PreviewPhase, TraceScope } from "@/lib/device-diagnostics";
import type { PreviewPlaybackAnchor } from "@/components/lyrics/use-playback-timeline-clock";
import { DEMO_LYRICS } from "@/lib/onboarding-demo-lyrics";

const diagnosticsEnabled = typeof process !== 'undefined' && process.env.EXPO_PUBLIC_KINESYNC_DEVICE_DIAGNOSTICS === '1';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const diagnostics = diagnosticsEnabled ? (require('@/lib/device-diagnostics') as typeof import('@/lib/device-diagnostics')) : undefined;

const witness = diagnostics?.diagnosticWitness('preview');
const PREVIEW_DURATION_MS = 25000;
type Panel = "spicy" | "amll";
type PanelGeometry = { top: number; height: number } | null;

// A positive intersection of a card with the clipped page viewport, in scroll-content coordinates.
export function previewPanelVisible(offset: number, viewportHeight: number, top: number, height: number) {
  return viewportHeight > 0 && height > 0 && top < offset + viewportHeight && top + height > offset;
}

// Shared by StepPage (writes scroll offset and viewport height) and RendererPreview (reads them).
// It holds plain values and never causes React renders itself.
export type PreviewViewport = {
  setOffset(offset: number): void;
  setHeight(height: number): void;
  invalidate(): void;
  setContent(getter: () => unknown): void;
  getContent(): unknown;
  read(): { offset: number; height: number };
  subscribe(listener: (kind: "scroll" | "layout") => void): () => void;
};

export function createPreviewViewport(): PreviewViewport {
  let offset = 0;
  let height = 0;
  let content: () => unknown = () => null;
  const listeners = new Set<(kind: "scroll" | "layout") => void>();
  const emit = (kind: "scroll" | "layout") => listeners.forEach((listener) => listener(kind));
  return {
    setOffset(next) { if (next !== offset) { offset = next; emit("scroll"); } },
    setHeight(next) { if (next !== height) { height = next; emit("layout"); } },
    invalidate() { emit("layout"); },
    setContent(getter) { content = getter; },
    getContent: () => content(),
    read: () => ({ offset, height }),
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
  };
}

export function RendererPreview({ active, sideBySide = false, viewport }: { active: boolean; sideBySide?: boolean; viewport?: PreviewViewport }) {
  if (witness && !witness.entered) witness.entered = true;
  const selected = usePlaybackStore((s) => s.lyricsStyle);
  const select = usePlaybackStore((s) => s.setLyricsStyle);
  const traceRef = useRef<TraceScope<PreviewPhase> | undefined>(undefined);
  const [playback, setPlayback] = useState<PreviewPlaybackAnchor | null>(null);
  const [foreground, setForeground] = useState(
    AppState.currentState === "active",
  );
  const { width, height } = useWindowDimensions();
  const landscape = width > height;
  const insets = useSafeAreaInsets();
  const running = active && foreground;
  // Without a viewport source every card counts as visible. With one, visibility starts unknown (closed).
  const [visible, setVisible] = useState<Record<Panel, boolean>>({ spicy: !viewport, amll: !viewport });
  // A card keeps its renderer instance once it has been visible. Scrolling away only pauses it
  // (native active=false); leaving the step or backgrounding (running=false) unmounts it.
  const [engaged, setEngaged] = useState<Record<Panel, boolean>>({ spicy: false, amll: false });
  const panelRefs = useRef<Record<Panel, View | null>>({ spicy: null, amll: null });
  const geometry = useRef<Record<Panel, PanelGeometry>>({ spicy: null, amll: null });
  const mounted = useRef(true);
  const recompute = useCallback(() => {
    if (!viewport) return;
    const { offset, height: viewportHeight } = viewport.read();
    const next = {
      spicy: !!geometry.current.spicy && previewPanelVisible(offset, viewportHeight, geometry.current.spicy.top, geometry.current.spicy.height),
      amll: !!geometry.current.amll && previewPanelVisible(offset, viewportHeight, geometry.current.amll.top, geometry.current.amll.height),
    };
    setVisible((previous) => (previous.spicy === next.spicy && previous.amll === next.amll ? previous : next));
  }, [viewport]);
  useEffect(() => {
    setEngaged((previous) => {
      const next = running ? { spicy: previous.spicy || visible.spicy, amll: previous.amll || visible.amll } : { spicy: false, amll: false };
      return previous.spicy === next.spicy && previous.amll === next.amll ? previous : next;
    });
  }, [running, visible]);
  // Layout epoch and per-card request ids reject out-of-order or obsolete measureLayout callbacks.
  const epoch = useRef(0);
  const requestIds = useRef<Record<Panel, number>>({ spicy: 0, amll: 0 });
  const measure = useCallback((style: Panel) => {
    const node = panelRefs.current[style];
    const content = viewport?.getContent();
    const request = ++requestIds.current[style];
    const generation = epoch.current;
    // Drop this card's stale geometry and publish paused before the fresh measurement; the other card is untouched.
    geometry.current[style] = null;
    recompute();
    if (!viewport || !node || !content) return;
    const current = () => mounted.current && generation === epoch.current && request === requestIds.current[style] && panelRefs.current[style] === node;
    node.measureLayout(
      content as never,
      (_x, y, _width, height) => {
        if (!current()) return;
        geometry.current[style] = Number.isFinite(y) && Number.isFinite(height) ? { top: y, height } : null;
        recompute();
      },
      () => {
        if (!current()) return;
        geometry.current[style] = null;
        recompute();
      },
    );
  }, [viewport, recompute]);
  // Any layout change fails closed (pauses, never unmounts) until fresh geometry arrives.
  const relayout = useCallback(() => {
    epoch.current += 1;
    geometry.current = { spicy: null, amll: null };
    recompute();
    measure("spicy");
    measure("amll");
  }, [measure, recompute]);
  useEffect(() => {
    mounted.current = true;
    if (!viewport) return () => { mounted.current = false; };
    const unsubscribe = viewport.subscribe((kind) => {
      if (kind === "scroll") recompute();
      else relayout();
    });
    relayout();
    return () => {
      mounted.current = false;
      epoch.current += 1;
      unsubscribe();
    };
  }, [viewport, relayout, recompute]);
  useEffect(() => {
    if (viewport) relayout();
  }, [width, height, sideBySide, viewport, relayout]);
  useEffect(() => {
    const trace = diagnostics?.getDeviceDiagnostics()?.beginPreview();
    traceRef.current = trace;
    trace?.record('preview-committed');
    trace?.record('fixture-lines', DEMO_LYRICS.length);
    return () => {
      trace?.record('preview-ended');
      traceRef.current = undefined;
    };
  }, []);
  useEffect(() => { traceRef.current?.record(foreground ? 'foreground' : 'background'); }, [foreground]);
  useEffect(() => { traceRef.current?.record(active ? 'active' : 'inactive'); }, [active]);
  useEffect(() => {
    traceRef.current?.record(selected === 'amll' ? 'style-amll' : 'style-spicy');
    traceRef.current?.record(!running || !playback ? 'static-sample' : 'rust-selected');
  }, [selected, running, playback]);
  useEffect(() => {
    const subscription = AppState.addEventListener("change", (state) =>
      setForeground(state === "active"),
    );
    setForeground(AppState.currentState === "active");
    return () => subscription.remove();
  }, []);
  useEffect(() => {
    if (!running) {
      setPlayback(null);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const restart = () => {
      traceRef.current?.record('preview-initialized');
      traceRef.current?.record('demo-anchor');
      setPlayback({ anchorPositionMs: 0, anchorMonotonicMs: performance.now(), isPlaying: true });
      timer = setTimeout(restart, PREVIEW_DURATION_MS);
    };
    restart();
    return () => clearTimeout(timer);
  }, [running]);
  const previewProps = playback && {
    demoLyrics: DEMO_LYRICS,
    demoPlayback: playback,
    demoDurationMs: PREVIEW_DURATION_MS,
    active: true,
    tapToSeekEnabled: false,
    showTranslatedText: true,
    fontScale: 0.82,
  };
  return (
    <View style={styles.comparison}>
      <View style={[styles.panels, sideBySide && styles.panelsSideBySide]}>
      {(["spicy", "amll"] as const).map((style) => {
        return (
          <View
            key={style}
            ref={(node) => { panelRefs.current[style] = node; }}
            collapsable={false}
            onLayout={viewport ? () => measure(style) : undefined}
            style={[
              styles.panel,
              sideBySide && styles.panelSideBySide,
              {
                height: sideBySide
                  ? Math.max(240, height - insets.top - insets.bottom - 150)
                  : Math.max(landscape ? 110 : 150, (height - insets.top - insets.bottom - (landscape ? 170 : 350)) / 2),
              },
              selected === style && styles.selected,
            ]}
          >
            <BlurView pointerEvents="none" intensity={24} tint="dark" style={StyleSheet.absoluteFill} />
            <MotionPressable
              accessibilityRole="radio"
              accessibilityState={{ checked: selected === style }}
              accessibilityLabel={`Choose ${style === "spicy" ? "Spicy Lyrics" : "AMLL"}`}
              onPress={() => select(style)}
              style={styles.label}
            >
              <View style={styles.labelCopy}>
                <Text style={styles.title}>
                  {style === "spicy" ? "Spicy Lyrics" : "AMLL"}
                </Text>
                <Text style={styles.hint}>
                  {style === "spicy"
                    ? "Match the Spicy Lyrics Spicetify Extension"
                    : "Match Apple Music Lyrics"}
                </Text>
              </View>
              <Ionicons
                name={
                  selected === style ? "checkmark-circle" : "ellipse-outline"
                }
                size={25}
                color={selected === style ? Design.accent : Design.muted}
              />
            </MotionPressable>
            <View collapsable={false} style={styles.lyrics} onLayout={diagnostics && selected === style
              ? event => {
                const layout = event?.nativeEvent?.layout;
                traceRef.current?.record(diagnostics.layoutPhase(layout?.width, layout?.height));
              }
              : undefined}>
              {running && previewProps && (engaged[style] || visible[style]) ? (
                <RustLyricsView {...previewProps} active={visible[style]} demoStyle={style} diagnosticPreview={selected === style ? traceRef.current : undefined} />
              ) : (
                <View style={styles.sample}>
                  {DEMO_LYRICS.slice(0, 2).map((line) => (
                    <Text key={line.lineStartTime} style={styles.sampleLine} numberOfLines={1}>
                      {line.syllables.map((syllable) => syllable.text).join("")}
                    </Text>
                  ))}
                </View>
              )}
            </View>
          </View>
        );
      })}
      </View>
      <Text style={styles.hint}>
        Both styles are based on open source projects.
      </Text>
    </View>
  );
}
const styles = StyleSheet.create({
  comparison: { width: "100%", gap: 10 },
  panels: { gap: 10 },
  panelsSideBySide: { flexDirection: 'row' },
  panelSideBySide: { flex: 1, minWidth: 0 },
  panel: {
    borderRadius: 18,
    borderWidth: 1,
    borderColor: Design.border,
    backgroundColor: "rgba(20,26,36,0.28)",
    overflow: "hidden",
  },
  selected: { borderColor: Design.accent },
  label: {
    padding: 12,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  title: { color: Design.text, fontSize: 17, fontWeight: "700" },
  labelCopy: { flex: 1, minWidth: 0, paddingRight: 8 },
  hint: { color: Design.muted, fontSize: 11, marginTop: 3 },
  lyrics: { flex: 1, minHeight: 0, overflow: "hidden" },
  sample: { flex: 1, justifyContent: "center", paddingHorizontal: 16, gap: 4 },
  sampleLine: { color: Design.muted, fontSize: 17, fontWeight: "700" },
});

