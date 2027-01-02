import { ScannerSession } from "@/lib/scanner-session";
import { router } from "expo-router";
import Ionicons from "@react-native-vector-icons/ionicons";
import { BlurView } from "expo-blur";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Modal,
  Platform,
  StyleSheet,
  Switch,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { GestureHandlerRootView, ScrollView } from "react-native-gesture-handler";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { ComponentProps, ComponentRef, ReactNode, RefObject } from "react";
import { getLyricsTimingLabel } from "@/lib/lyrics-timing";
import type { PlaybackMode } from "@/lib/playback-source";
import type { LyricsSourcePreference } from "@/lib/lyrics-sync";
import { usePlaybackStore, type LyricsStyle } from "@/store/playback-store";
import type { BridgeTimingDiagnostics, ConnectionStatus, LyricLine } from "@/types/bridge";
import { CameraView, useCameraPermissions } from "expo-camera";
import { saveBridgeSettings } from "@/lib/bridge-settings";
import { bridgeClient } from "@/lib/bridge-client";
import { isValidBridgeKey, parseBridgeWebSocketUrl } from "@/lib/network";
import { MotionPressable as Pressable } from "@/components/ui/motion-pressable";
import Animated, {
  FadeInDown,
  ReduceMotion,
  useReducedMotion,
} from "react-native-reanimated";

const menuEntrance = FadeInDown.duration(240).reduceMotion(ReduceMotion.System);
const EMPTY_LYRICS: LyricLine[] = [];
const SWITCH_TRACK_COLOR = { false: "#47534F", true: "#8FF0C4" } as const;
const EMPTY_TIMING: BridgeTimingDiagnostics = {};

type IoniconName = ComponentProps<typeof Ionicons>["name"];

const MODAL_SUPPORTED_ORIENTATIONS = [
  "portrait",
  "portrait-upside-down",
  "landscape",
  "landscape-left",
  "landscape-right",
] as (
  | "portrait"
  | "portrait-upside-down"
  | "landscape"
  | "landscape-left"
  | "landscape-right"
)[];

type SettingsMenuProps = {
  open: boolean;
  landscapeAnchorWidth?: number;
  onClose: () => void;
  onScannerCoverageChange?: (covered: boolean) => void;
  onReconnectBridge: () => void;
  onRefetchLyrics: () => void;
  onRefetchLyricsFromSource: (source: LyricsSourcePreference) => void;
  onOpenBridgeSettings: () => void;
  editor?: React.ReactElement | null;
  blurTarget?: RefObject<ComponentRef<typeof View> | null>;
  onCustomize: () => void;
  onOpenButtonTutorial: () => void;
  lyricsStyle: LyricsStyle;
  onChangeLyricsStyle: (style: LyricsStyle) => void;
  connectionStatus: ConnectionStatus;
  playbackMode: PlaybackMode;
  errorMessage: string;
};

type SourceOption = {
  id: LyricsSourcePreference;
  label: string;
  icon: IoniconName;
};

const SOURCE_OPTIONS: SourceOption[] = [
  { id: "auto", label: "Auto", icon: "sparkles" },
  { id: "local-vault", label: "Local", icon: "archive" },
  { id: "lrc-red", label: "lrc.red", icon: "musical-notes" },
  { id: "kugou", label: "Kugou", icon: "mic" },
  { id: "netease", label: "Netease", icon: "cloud" },
  { id: "qq-direct", label: "QQ", icon: "musical-note" },
  { id: "musixmatch", label: "Musixmatch", icon: "key" },
  { id: "lrclib", label: "LrcLib", icon: "library" },
  { id: "spicy-lyrics", label: "Spicy", icon: "flame" },
];

type RendererOptionDef = {
  id: LyricsStyle;
  title: string;
  description: string;
  icon: IoniconName;
};

const RENDERER_OPTIONS: RendererOptionDef[] = [
  {
    id: "spicy",
    title: "Spicy Lyrics",
    description: "Full Spicy Lyrics Rendering Style",
    icon: "flame",
  },
  {
    id: "amll",
    title: "AMLL",
    description: "Apple-Music Style Lyrics (AMLL)",
    icon: "musical-note",
  },
];

function inferActiveSource(lyricsSource: string): LyricsSourcePreference {
  const source = String(lyricsSource || "").toLowerCase();
  if (source.includes("local-vault")) {
    return "local-vault";
  }
  if (source.includes("lrc-red")) return "lrc-red";
  if (source.includes("spicy")) {
    return "spicy-lyrics";
  }
  if (source.includes("musixmatch")) {
    return "musixmatch";
  }
  if (source.includes("kugou")) {
    return "kugou";
  }
  if (source.includes("netease")) {
    return "netease";
  }
  if (source.includes("lrclib")) {
    return "lrclib";
  }
  if (source.includes("qq")) {
    return "qq-direct";
  }
  return "auto";
}

function getConnectionDescriptor(
  playbackMode: PlaybackMode,
  status: ConnectionStatus,
  latencyMs: number,
) {
  if (playbackMode !== "desktop") {
    return { label: playbackMode === "mobile" ? "Spotify Mobile" : "Mobile-Only", color: "#8FF0C4" };
  }
  if (status === "connecting") {
    return { label: "Connecting", color: "#FFD287" };
  }
  if (status !== "connected") {
    return { label: "Offline", color: "#FF93A4" };
  }
  if (latencyMs > 210) {
    return { label: "Connected", color: "#FFD287" };
  }
  if (latencyMs > 120) {
    return { label: "Connected", color: "#FFFFFF" };
  }
  return { label: "Connected", color: "#8FF0C4" };
}

function MenuSection({
  title,
  children,
}: {
  title: string;
  children: ReactNode;
}) {
  return (
    <View style={styles.section}>
      <Text style={styles.sectionTitle}>{title}</Text>
      {children}
    </View>
  );
}

function MenuAction({
  icon,
  label,
  onPress,
  disabled = false,
  showChevron = false,
}: {
  icon: IoniconName;
  label: string;
  onPress: () => void;
  disabled?: boolean;
  showChevron?: boolean;
}) {
  return (
    <Pressable
      style={({ pressed }) => [
        styles.row,
        disabled && styles.rowDisabled,
        pressed && !disabled && styles.rowPressed,
      ]}
      onPress={onPress}
      disabled={disabled}
    >
      <View style={styles.rowIconWrap}>
        <Ionicons name={icon} size={17} color="rgba(248,248,254,0.88)" />
      </View>
      <Text style={styles.rowLabel}>{label}</Text>
      {showChevron && (
        <Ionicons
          name="chevron-forward"
          size={15}
          color="rgba(248,248,254,0.34)"
        />
      )}
    </Pressable>
  );
}

function SourceChip({
  icon,
  label,
  active,
  onPress,
  compact = false,
}: {
  icon: IoniconName;
  label: string;
  active: boolean;
  onPress: () => void;
  compact?: boolean;
}) {
  return (
    <Pressable
      style={({ pressed }) => [
        styles.sourceChip,
        compact && styles.sourceChipLandscape,
        active && styles.sourceChipActive,
        pressed && styles.sourceChipPressed,
      ]}
      onPress={onPress}
    >
      <Ionicons
        name={icon}
        size={15}
        color={active ? "#8FF0C4" : "rgba(248,248,254,0.72)"}
      />
      <Text
        style={[styles.sourceChipLabel, active && styles.sourceChipLabelActive]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

function RendererOption({
  icon,
  title,
  description,
  active,
  onPress,
}: {
  icon: IoniconName;
  title: string;
  description: string;
  active: boolean;
  onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="radio"
      accessibilityState={{ selected: active }}
      accessibilityLabel={`${title} lyrics renderer${active ? ", selected" : ""}`}
      style={({ pressed }) => [
        styles.rendererOption,
        active && styles.rendererOptionActive,
        pressed && !active && styles.rendererOptionPressed,
      ]}
      onPress={() => {
        if (!active) {
          onPress();
        }
      }}
    >
      <View
        style={[
          styles.rendererIconWrap,
          active && styles.rendererIconWrapActive,
        ]}
      >
        <Ionicons
          name={icon}
          size={17}
          color={active ? "#8FF0C4" : "rgba(248,248,254,0.72)"}
        />
      </View>
      <View style={styles.rendererTexts}>
        <Text
          style={[styles.rendererTitle, active && styles.rendererTitleActive]}
        >
          {title}
        </Text>
        <Text style={styles.rendererDescription}>{description}</Text>
      </View>
      <View
        style={[styles.rendererRadio, active && styles.rendererRadioActive]}
      >
        {active && <Ionicons name="checkmark" size={13} color="#06281A" />}
      </View>
    </Pressable>
  );
}

function ToggleRow({ icon, title, description, value, onChange }: {
  icon: IoniconName;
  title: string;
  description: string;
  value: boolean;
  onChange: (value: boolean) => void;
}) {
  return (
    <View style={[styles.row, styles.toggleRow]}>
      <View style={styles.rowIconWrap}>
        <Ionicons name={icon} size={17} color="rgba(248,248,254,0.88)" />
      </View>
      <View style={styles.rendererTexts}>
        <Text style={styles.rendererTitle}>{title}</Text>
        <Text style={styles.rendererDescription}>{description}</Text>
      </View>
      <Switch
        accessibilityLabel={`${title}: ${description[0].toLowerCase()}${description.slice(1)}`}
        value={value}
        onValueChange={onChange}
        trackColor={SWITCH_TRACK_COLOR}
        thumbColor="#FFFFFF"
      />
    </View>
  );
}

function BatterySaverToggle() {
  const batterySaver = usePlaybackStore((state) => state.batterySaver);
  const setBatterySaver = usePlaybackStore((state) => state.setBatterySaver);
  return <ToggleRow icon="battery-half-outline" title="Battery saver"
    description="Limit lyrics to 60 fps" value={batterySaver} onChange={setBatterySaver} />;
}

function HoldToShareToggle() {
  const holdToShare = usePlaybackStore((state) => state.holdToShare);
  const setHoldToShare = usePlaybackStore((state) => state.setHoldToShare);
  return <ToggleRow icon="share-outline" title="Hold to share"
    description="Hold a line for 2 seconds to share from it" value={holdToShare} onChange={setHoldToShare} />;
}

function StatusPanel({
  playbackMode,
  connectionStatus,
  latencyMs,
  timingLabel,
  sourceLabel,
  statusMessage,
  errorMessage,
  bridgePipelineMs,
  bridgeForwardBiasMs,
  bridgeNativeExtrapolation,
}: {
  playbackMode: PlaybackMode;
  connectionStatus: ConnectionStatus;
  latencyMs: number;
  timingLabel: string;
  sourceLabel: string;
  statusMessage: string;
  errorMessage: string;
  bridgePipelineMs: number;
  bridgeForwardBiasMs: number;
  bridgeNativeExtrapolation: boolean;
}) {
  const connection = getConnectionDescriptor(
    playbackMode,
    connectionStatus,
    latencyMs,
  );
  const ping = Math.max(0, Math.round(latencyMs));
  const mobileOnly = playbackMode !== "desktop";

  return (
    <View style={styles.statusPanel}>
      <View style={styles.statusTopRow}>
        <View style={styles.statusConnection}>
          <View
            style={[styles.statusDot, { backgroundColor: connection.color }]}
          />
          <Text style={styles.statusConnectionText}>{connection.label}</Text>
        </View>
        <View style={styles.statusPing}>
          <Ionicons
            name={mobileOnly ? "phone-portrait-outline" : "pulse"}
            size={12}
            color="rgba(248,248,254,0.48)"
          />
          <Text style={styles.statusPingText}>
            {playbackMode === "mobile" ? "Connect" : mobileOnly ? "On device" : `${ping} ms`}
          </Text>
        </View>
      </View>

      <View style={styles.statusMetaRow}>
        <Text style={styles.statusMetaText} numberOfLines={1}>
          {sourceLabel || "No source"}
        </Text>
        <Text style={styles.statusMetaDivider}>·</Text>
        <Text style={styles.statusMetaText}>{timingLabel}</Text>
      </View>

      {!mobileOnly && connectionStatus === "connected" && (
        <Text style={styles.statusBridgeTiming} numberOfLines={2}>
          Bridge pipeline {Math.max(0, bridgePipelineMs)} ms · forward bias{" "}
          {Math.max(0, bridgeForwardBiasMs)} ms · native extrap{" "}
          {bridgeNativeExtrapolation ? "yes" : "no"}
        </Text>
      )}

      {!!statusMessage && (
        <Text style={styles.statusMessage} numberOfLines={2}>
          {statusMessage}
        </Text>
      )}

      {!mobileOnly && !!errorMessage && (
        <Text style={styles.statusError} numberOfLines={2}>
          {errorMessage}
        </Text>
      )}
    </View>
  );
}

export const SettingsMenu = memo(function SettingsMenu({
  open,
  landscapeAnchorWidth,
  onClose,
  onScannerCoverageChange,
  onReconnectBridge,
  onRefetchLyrics,
  onRefetchLyricsFromSource,
  onOpenBridgeSettings,
  editor,
  blurTarget,
  onCustomize,
  onOpenButtonTutorial,
  lyricsStyle,
  onChangeLyricsStyle,
  connectionStatus,
  playbackMode,
  errorMessage,
}: SettingsMenuProps) {
  const missingMatch = usePlaybackStore(state => open && !!state.currentTrack && !!state.recordingMatch && !state.recordingMatch.spotifyTrackId);
  const lyrics = usePlaybackStore((state) => open ? state.lyrics : EMPTY_LYRICS);
  const lyricsSource = usePlaybackStore((state) => open ? state.lyricsSource : '');
  const lyricsStatusMessage = usePlaybackStore(
    (state) => open ? state.lyricsStatusMessage : '',
  );
  const lyricsTimingLabel = useMemo(
    () => getLyricsTimingLabel(lyrics, lyricsSource),
    [lyrics, lyricsSource],
  );
  const latencyMs = usePlaybackStore((state) => open ? Math.max(0, state.driftOffset) : 0);
  const bridgeTiming = usePlaybackStore((state) => open ? state.bridgeTiming : EMPTY_TIMING);
  const activeSource = useMemo(
    () => inferActiveSource(lyricsSource),
    [lyricsSource],
  );
  const [scannerPresentation, setScannerPresentation] = useState<{ id: number | null; visible: boolean }>({
    id: null, visible: false,
  });
  const [scanError, setScanError] = useState("");
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();

  const scannerSession = useMemo(() => new ScannerSession(), []);
  const scanHandled = useRef(true);
  const releaseScannerCoverage = useRef<(() => void) | null>(null);
  const handleScannerShow = useCallback(() => {
    if (!scannerPresentation.visible || !scannerSession.isCurrent(scannerPresentation.id) ||
        releaseScannerCoverage.current || !onScannerCoverageChange) return;
    releaseScannerCoverage.current = () => onScannerCoverageChange(false);
    onScannerCoverageChange(true);
  }, [onScannerCoverageChange, scannerPresentation, scannerSession]);
  const endScannerSession = useCallback(() => {
    scannerSession.close();
    const release = releaseScannerCoverage.current;
    releaseScannerCoverage.current = null;
    release?.();
  }, [scannerSession]);
  const closeScanner = useCallback(() => {
    endScannerSession();
    scanHandled.current = true;
    setScannerPresentation(current => current.visible ? { ...current, visible: false } : current);
    setScanError("");
  }, [endScannerSession]);
  const dismissScannerPresentation = useCallback(() => {
    if (scannerSession.isCurrent(scannerPresentation.id)) closeScanner();
  }, [closeScanner, scannerPresentation.id, scannerSession]);
  useEffect(() => endScannerSession, [endScannerSession]);
  useEffect(() => { if (open) closeScanner(); }, [open, closeScanner]);

  const handleBarcodeScanned = useCallback(({ data }: { data: string }) => {
    const run = scannerSession.current();
    if (!scannerSession.isCurrent(run) || scanHandled.current) return;
    try {
      const parsed = JSON.parse(data);
      const bridgeUrl = parseBridgeWebSocketUrl(parsed?.u);
      const bridgeKey = String(parsed?.k || "").trim();
      if (bridgeUrl && isValidBridgeKey(bridgeKey)) {
        scanHandled.current = true;
        scannerSession.cancel("failure");
        setScanError("");
        void saveBridgeSettings({
          serverUrl: bridgeUrl,
          handshakeKey: bridgeKey,
          playbackMode: "desktop",
        })
          .then((saved) => {
            if (!scannerSession.isCurrent(run)) return;
            usePlaybackStore.getState().setServerUrl(saved.serverUrl);
            usePlaybackStore.getState().setHandshakeKey(saved.handshakeKey);
            closeScanner();
            bridgeClient.reconnectNow();
          })
          .catch((error) => {
            if (!scannerSession.isCurrent(run)) return;
            scanHandled.current = false;
            setScanError(
              error instanceof Error
                ? error.message
                : "Could not save bridge settings.",
            );
          });
        return;
      }
    } catch {}
    scannerSession.schedule(run, "failure", () => setScanError("No valid KineSync QR code found"), 5000);
  }, [scannerSession, closeScanner]);

  const openScanner = async () => {
    const run = scannerSession.begin();
    scanHandled.current = false;
    setScanError("");
    const granted = cameraPermission?.granted === true || (await requestCameraPermission()).status === "granted";
    if (!scannerSession.isCurrent(run)) return;
    if (granted) {
      onClose();
      scannerSession.schedule(run, "open", () => setScannerPresentation({ id: run, visible: true }), 350);
    } else {
      setScanError("Camera permission required to scan QR codes");
      scannerSession.schedule(run, "error", () => setScanError(""), 3000);
    }
  };

  const { width, height } = useWindowDimensions();
  const reduceMotion = useReducedMotion();
  const insets = useSafeAreaInsets();
  const isLandscape = width > height;
  const landscapeOverlayStyle = isLandscape
    ? {
        paddingTop: Math.max(insets.top, 12),
        paddingBottom: Math.max(insets.bottom, 12),
        paddingLeft: landscapeAnchorWidth ?? Math.max(insets.left, 12),
        paddingRight: Math.max(insets.right, 12),
      }
    : null;

  const target = Platform.OS === "android" && Number(Platform.Version) >= 31 ? blurTarget : undefined;
  const useAndroidBlurFallback = Platform.OS === "android" && !target?.current;

  return (
    <>
      <Modal
        transparent
        animationType={reduceMotion ? "none" : "fade"}
        visible={open}
        onRequestClose={onClose}
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      >
        {editor ?? <GestureHandlerRootView
          style={[
            styles.overlay,
            !isLandscape && {
              paddingTop: insets.top + 68,
              paddingBottom: Math.max(insets.bottom, 16),
            },
            isLandscape && styles.overlayLandscape,
            landscapeOverlayStyle,
          ]}
        >
          <Pressable
            accessibilityLabel="Dismiss player menu"
            style={StyleSheet.absoluteFill}
            onPress={onClose}
          />
          <Animated.View
            entering={menuEntrance}
            style={[
              styles.card,
              useAndroidBlurFallback && styles.cardFallback,
              { width: Math.min(width - 28, 306) },
              isLandscape && styles.cardLandscape,
            ]}
          >
            <BlurView
              pointerEvents="none"
              intensity={34}
              tint="dark"
              blurTarget={target}
              blurMethod={target?.current ? "dimezisBlurViewSdk31Plus" : undefined}
              style={StyleSheet.absoluteFill}
            />
            <View style={styles.header}>
              <Text style={styles.headerTitle}>Settings</Text>
              <Pressable
                onPress={onClose}
                accessibilityLabel="Close player menu"
                hitSlop={10}
                style={({ pressed }) => [
                  styles.headerClose,
                  pressed && styles.headerClosePressed,
                ]}
              >
                <Ionicons
                  name="close"
                  size={18}
                  color="rgba(248,248,254,0.78)"
                />
              </Pressable>
            </View>

            <ScrollView
              contentContainerStyle={styles.scrollContent}
              showsVerticalScrollIndicator={false}
            >
<MenuSection title="Lyrics style">
                <MenuAction icon="color-palette-outline" label="Customize lyrics" onPress={onCustomize} showChevron />
                {RENDERER_OPTIONS.map((option) => (
                  <RendererOption
                    key={option.id}
                    icon={option.icon}
                    title={option.title}
                    description={option.description}
                    active={lyricsStyle === option.id}
                    onPress={() => onChangeLyricsStyle(option.id)}
                  />
                ))}
                <BatterySaverToggle />
              </MenuSection>

              <MenuSection title="Lyrics">
                <HoldToShareToggle />
                {missingMatch && <Text style={styles.statusMetaText}>No verified Spotify match</Text>}
                <MenuAction
                  icon="refresh"
                  label="Fetch new lyrics"
                  onPress={onRefetchLyrics}
                />
                <MenuAction icon="archive-outline" label="Local vault" onPress={() => { onClose(); router.push("/vault"); }} showChevron />
                <View
                  style={[
                    styles.sourceGrid,
                    isLandscape && styles.sourceGridLandscape,
                  ]}
                >
                  {SOURCE_OPTIONS.map((option) => (
                    <SourceChip
                      key={option.id}
                      icon={option.icon}
                      label={option.label}
                      active={activeSource === option.id}
                      onPress={() => onRefetchLyricsFromSource(option.id)}
                      compact={isLandscape}
                    />
                  ))}
                </View>
              </MenuSection>

              <MenuSection title="Connection">
                {playbackMode === "desktop" && <>
                  <MenuAction icon="sync" label="Reconnect" onPress={onReconnectBridge} />
                  <MenuAction icon="qr-code-outline" label="Scan QR code" onPress={openScanner} showChevron />
                </>}
                {playbackMode !== "desktop" && <MenuAction icon="desktop-outline" label="Switch to Desktop Bridge" onPress={() => { onClose(); router.push({ pathname: "/explore", params: { action: "desktop" } }); }} showChevron />}
                <MenuAction icon="settings-outline" label="Settings" onPress={onOpenBridgeSettings} showChevron />
              </MenuSection>


              <MenuSection title="Help">
                <MenuAction
                  icon="help-circle-outline"
                  label="Player tour"
                  onPress={onOpenButtonTutorial}
                  showChevron
                />
              </MenuSection>

              <MenuSection title="Status">
                <StatusPanel
                  playbackMode={playbackMode}
                  connectionStatus={connectionStatus}
                  latencyMs={latencyMs}
                  timingLabel={lyricsTimingLabel}
                  sourceLabel={lyricsSource}
                  statusMessage={lyricsStatusMessage}
                  errorMessage={errorMessage}
                  bridgePipelineMs={Number(
                    bridgeTiming.measuredPipelineMs || 0,
                  )}
                  bridgeForwardBiasMs={Number(
                    bridgeTiming.estimatedForwardBiasMs || 0,
                  )}
                  bridgeNativeExtrapolation={Boolean(
                    bridgeTiming.nativeExtrapolationEnabled,
                  )}
                />
              </MenuSection>
            </ScrollView>
          </Animated.View>
        </GestureHandlerRootView>}
      </Modal>

      {/* QR Code Scanner Modal */}
      <Modal
        key={scannerPresentation.id}
        animationType="slide"
        visible={scannerPresentation.visible}
        onShow={handleScannerShow}
        onRequestClose={dismissScannerPresentation}
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      >
        <GestureHandlerRootView style={styles.scannerModalRoot}>
          <Pressable
            style={StyleSheet.absoluteFill}
            onPress={dismissScannerPresentation}
          />
          <View style={styles.scannerModalContainer}>
            <CameraView
              style={styles.scannerCamera}
              onBarcodeScanned={handleBarcodeScanned}
            />
            <View style={styles.scannerOverlay}>
              <View style={styles.scannerFrame} />
              <Text style={styles.scannerInstruction}>
                Point camera at the QR code on your Desktop Bridge app
              </Text>
            </View>
            {scanError && (
              <View style={styles.scannerError}>
                <Text style={styles.scannerErrorText}>{scanError}</Text>
              </View>
            )}
            <Pressable
              onPress={dismissScannerPresentation}
              style={styles.scannerCloseButton}
            >
              <BlurView
                intensity={34}
                tint="dark"
                style={styles.scannerCloseBlur}
              >
                <Ionicons name="close" size={20} color="#F8F8FE" />
              </BlurView>
            </Pressable>
          </View>
        </GestureHandlerRootView>
      </Modal>
    </>
  );
});

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "flex-start",
    paddingTop: 86,
    paddingHorizontal: 14,
    backgroundColor: "rgba(3,4,10,0.34)",
  },
  overlayLandscape: {
    flexDirection: "row",
    justifyContent: "flex-start",
    alignItems: "stretch",
    gap: 12,
  },
  card: {
    marginLeft: "auto",
    width: 306,
    maxHeight: "78%",
    borderRadius: 18,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.16)",
    overflow: "hidden",
  },
  cardFallback: {
    backgroundColor: "rgba(14,17,26,0.88)",
  },
  cardLandscape: {
    marginLeft: 0,
    width: "46%",
    minWidth: 300,
    maxWidth: 440,
    maxHeight: "100%",
    flexShrink: 0,
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 6,
  },
  headerTitle: {
    color: "#F8F8FE",
    fontSize: 16,
    fontWeight: "700",
    letterSpacing: 0.2,
  },
  headerClose: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255,255,255,0.08)",
  },
  headerClosePressed: {
    backgroundColor: "rgba(255,255,255,0.14)",
  },
  scrollContent: {
    paddingBottom: 12,
  },
  section: {
    paddingHorizontal: 10,
    paddingBottom: 8,
  },
  sectionTitle: {
    color: "rgba(248,248,254,0.56)",
    fontSize: 11,
    fontWeight: "600",
    letterSpacing: 0.35,
    textTransform: "uppercase",
    marginBottom: 4,
    marginTop: 4,
    paddingHorizontal: 4,
  },
  row: {
    minHeight: 42,
    borderRadius: 10,
    paddingHorizontal: 8,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  toggleRow: {
    minHeight: 52,
    marginTop: 6,
  },
  rowPressed: {
    backgroundColor: "rgba(255,255,255,0.06)",
  },
  rowDisabled: {
    opacity: 0.48,
  },
  rowIconWrap: {
    width: 30,
    height: 30,
    borderRadius: 8,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255,255,255,0.06)",
    marginRight: 8,
  },
  rowLabel: {
    color: "#F8F8FE",
    fontSize: 14,
    fontWeight: "500",
    flex: 1,
    paddingRight: 8,
  },
  sourceGrid: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 8,
    paddingHorizontal: 4,
    paddingTop: 2,
    paddingBottom: 4,
  },
  sourceGridLandscape: {
    gap: 6,
  },
  sourceChipLandscape: {
    width: "23%",
    minWidth: 72,
  },
  sourceChip: {
    width: "31%",
    minWidth: 88,
    flexGrow: 1,
    minHeight: 54,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.1)",
    backgroundColor: "rgba(255,255,255,0.04)",
    alignItems: "center",
    justifyContent: "center",
    gap: 5,
    paddingHorizontal: 6,
    paddingVertical: 8,
  },
  sourceChipActive: {
    borderColor: "rgba(143,240,196,0.42)",
    backgroundColor: "rgba(143,240,196,0.08)",
  },
  sourceChipPressed: {
    opacity: 0.86,
  },
  sourceChipLabel: {
    color: "rgba(248,248,254,0.72)",
    fontSize: 11,
    fontWeight: "600",
  },
  sourceChipLabelActive: {
    color: "#D9FBEA",
  },
  rendererOption: {
    minHeight: 56,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.1)",
    backgroundColor: "rgba(255,255,255,0.04)",
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: 10,
    paddingVertical: 8,
    marginHorizontal: 4,
    marginTop: 6,
    gap: 10,
  },
  rendererOptionActive: {
    borderColor: "rgba(143,240,196,0.42)",
    backgroundColor: "rgba(143,240,196,0.08)",
  },
  rendererOptionPressed: {
    backgroundColor: "rgba(255,255,255,0.08)",
  },
  rendererIconWrap: {
    width: 34,
    height: 34,
    borderRadius: 10,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "rgba(255,255,255,0.06)",
  },
  rendererIconWrapActive: {
    backgroundColor: "rgba(143,240,196,0.14)",
  },
  rendererTexts: {
    flex: 1,
    gap: 2,
  },
  rendererTitle: {
    color: "rgba(248,248,254,0.82)",
    fontSize: 14,
    fontWeight: "600",
  },
  rendererTitleActive: {
    color: "#F8F8FE",
  },
  rendererDescription: {
    color: "rgba(248,248,254,0.52)",
    fontSize: 12,
    fontWeight: "500",
    lineHeight: 16,
  },
  rendererRadio: {
    width: 22,
    height: 22,
    borderRadius: 11,
    borderWidth: 1.5,
    borderColor: "rgba(248,248,254,0.3)",
    alignItems: "center",
    justifyContent: "center",
  },
  rendererRadioActive: {
    borderColor: "#8FF0C4",
    backgroundColor: "#8FF0C4",
  },
  statusPanel: {
    marginHorizontal: 4,
    borderRadius: 12,
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.1)",
    backgroundColor: "rgba(255,255,255,0.04)",
    paddingHorizontal: 10,
    paddingVertical: 10,
    gap: 6,
  },
  statusTopRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
  },
  statusConnection: {
    flexDirection: "row",
    alignItems: "center",
    gap: 7,
  },
  statusDot: {
    width: 7,
    height: 7,
    borderRadius: 999,
  },
  statusConnectionText: {
    color: "rgba(248,248,254,0.82)",
    fontSize: 13,
    fontWeight: "600",
  },
  statusPing: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  statusPingText: {
    color: "rgba(248,248,254,0.72)",
    fontSize: 12,
    fontWeight: "600",
  },
  statusMetaRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    flexWrap: "wrap",
  },
  statusMetaText: {
    color: "rgba(248,248,254,0.58)",
    fontSize: 12,
    fontWeight: "500",
    flexShrink: 1,
  },
  statusMetaDivider: {
    color: "rgba(248,248,254,0.28)",
    fontSize: 12,
    fontWeight: "500",
  },
  statusBridgeTiming: {
    color: "rgba(248,248,254,0.58)",
    fontSize: 11,
    lineHeight: 15,
    fontVariant: ["tabular-nums"],
  },
  statusMessage: {
    color: "rgba(248,248,254,0.52)",
    fontSize: 11,
    lineHeight: 15,
  },
  statusError: {
    color: "#FFD1D8",
    fontSize: 11,
    lineHeight: 15,
  },
  scannerModalRoot: {
    flex: 1,
    backgroundColor: "#000",
  },
  scannerModalContainer: {
    flex: 1,
  },
  scannerCamera: {
    flex: 1,
  },
  scannerOverlay: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: 40,
  },
  scannerFrame: {
    width: 240,
    height: 240,
    borderWidth: 2,
    borderColor: "#8FF0C4",
    borderRadius: 16,
    position: "relative",
  },
  scannerCorner: {
    position: "absolute",
    width: 24,
    height: 24,
    borderWidth: 3,
    borderColor: "#8FF0C4",
  },
  scannerInstruction: {
    marginTop: 24,
    color: "rgba(248,248,254,0.78)",
    fontSize: 15,
    fontWeight: "500",
    textAlign: "center",
  },
  scannerError: {
    position: "absolute",
    bottom: 100,
    left: 20,
    right: 20,
    backgroundColor: "rgba(255,147,164,0.9)",
    padding: 12,
    borderRadius: 12,
    alignItems: "center",
  },
  scannerErrorText: {
    color: "#FFFFFF",
    fontSize: 14,
    fontWeight: "600",
  },
  scannerCloseButton: {
    position: "absolute",
    top: 50,
    right: 24,
    zIndex: 10,
  },
  scannerCloseBlur: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: "center",
    justifyContent: "center",
    borderWidth: 1,
    borderColor: "rgba(255,255,255,0.14)",
    backgroundColor: "rgba(255,255,255,0.09)",
  },
});
