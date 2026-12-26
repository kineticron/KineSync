const { app, BrowserWindow, dialog, ipcMain, screen, shell } = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { spawn, execSync } = require("node:child_process");
const { createBridgeSettingsStore } = require("./bridgeSettingsStore");
/** The models Sync Studio's "Ask Gemini" may ask (ExpoLyrics/lib/sync-studio/ask-gemini.ts ASK_MODELS). */
const SYNC_STUDIO_GEMINI_MODELS = new Set(["gemini-3.5-flash", "gemini-3.1-flash-lite"]);
const spicyLyricsConfig = require("./spicyLyricsConfig.json");
const {
  createMusixmatchTokenManager,
} = require("./musixmatchTokenManager");
const { createBridgeServer } = require("./bridgeServer");
const { createBridgeRelayClient } = require("./bridgeRelayClient");
const { createHostedRelayServer } = require("./relayServer");
const { createNgrokRelayManager } = require("./ngrokRelayManager");
const { createLyricsService } = require("./lyrics");
const { createExportRequestRegistry } = require("./exportRequestRegistry");
const { createPlaybackController } = require("./playbackController");
const { createSpotifyDetector } = require("./spotifyDetector");
const { createSpotifyAuth } = require("./spotifyAuth");
const {
  createContainerSpotifyTokenWatcher,
} = require("./containerSpotifyTokenWatcher");
const {
  buildDefaultTtmlFilename,
  lyricsToTtml,
} = require("./lyricsTtmlExport");
const { initLyricsVaultStore, getLyricsVaultStore, defaultExportPath } = require("./lyricsVault");
const { attachBridgeVault } = require("./bridgeVault");
const { createLyricsViewTransport } = require("./lyricsViewTransport");
const { createSyncStudioWindow, studioTrack } = require("./syncStudioWindow");



// Handle creating/removing shortcuts on Windows when installing/uninstalling.
if (require("electron-squirrel-startup")) {
  app.quit();
}

const MAX_FRAME_RATE = 240;
const APP_ICON_PATH = path.join(__dirname, "assets", "R.png");

// Load Widevine CDM from the user's Chrome installation so BrowserWindows
// can handle DRM-protected content (required by the Spotify web player).
(function loadWidevine() {
  const searchDirs = [
    process.env.PROGRAMFILES,
    process.env["PROGRAMFILES(X86)"],
    process.env.LOCALAPPDATA,
  ]
    .filter(Boolean)
    .map((d) => path.join(d, "Google", "Chrome", "Application"));

  for (const chromeApp of searchDirs) {
    if (!fs.existsSync(chromeApp)) continue;
    let versions;
    try {
      versions = fs
        .readdirSync(chromeApp)
        .filter((d) => /^\d+\./.test(d))
        .sort()
        .reverse();
    } catch {
      continue;
    }
    for (const ver of versions) {
      const wvRoot = path.join(chromeApp, ver, "WidevineCdm");
      const manifestPath = path.join(wvRoot, "manifest.json");
      const cdmDir = path.join(wvRoot, "_platform_specific", "win_x64");
      if (!fs.existsSync(manifestPath) || !fs.existsSync(cdmDir)) continue;
      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
        app.commandLine.appendSwitch("widevine-cdm-path", cdmDir);
        app.commandLine.appendSwitch(
          "widevine-cdm-version",
          manifest.version || ver,
        );
        return;
      } catch {
        continue;
      }
    }
  }
})();

const createWindow = () => {
  const mainWindow = new BrowserWindow({
    width: 980,
    height: 900,
    minWidth: 820,
    minHeight: 640,
    backgroundColor: "#0A0B11",
    icon: APP_ICON_PATH,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      backgroundThrottling: false,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
    },
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    try {
      const target = new URL(url);
      if (target.protocol === "https:" && target.hostname === "developers.spicylyrics.org") {
        void shell.openExternal(target.href);
      }
    } catch { /* Invalid external URLs stay blocked. */ }
    return { action: "deny" };
  });
  mainWindow.webContents.on("will-navigate", (event, url) => {
    if (!String(url || "").startsWith("file://")) event.preventDefault();
  });

  mainWindow.loadFile(path.join(__dirname, "index.html"));
  return mainWindow;
};

const applyMaxFpsRendering = (window) => {
  if (!window || window.isDestroyed()) {
    return false;
  }

  const { webContents } = window;
  let changed = false;
  if (typeof webContents.setBackgroundThrottling === "function") {
    webContents.setBackgroundThrottling(false);
    changed = true;
  }
  if (typeof webContents.setFrameRate === "function") {
    webContents.setFrameRate(MAX_FRAME_RATE);
    changed = true;
  }
  return changed;
};

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(() => {
  app.configureHostResolver({
    enableBuiltInResolver: true,
    secureDnsMode: "automatic",
    secureDnsServers: ["https://dns.google/dns-query"],
  });

  const mainWindow = createWindow();
  applyMaxFpsRendering(mainWindow);
  const bridgeSettingsStore = createBridgeSettingsStore({ app });
  ipcMain.handle("bridge:qr:render", async (_event, text) => {
    const value = String(text || "");
    if (!value || value.length > 2048) throw new Error("QR payload is invalid.");
    // qrcode is bundled with the desktop bridge; no remote renderer is loaded.
    const QRCode = require("qrcode");
    return QRCode.toDataURL(value, {
      type: "image/png",
      errorCorrectionLevel: "M",
      margin: 2,
      width: 320,
    });
  });
  const musixmatchTokenManager = createMusixmatchTokenManager({
    settingsStore: bridgeSettingsStore,
  });
  initLyricsVaultStore({ userDataPath: app.getPath("userData") });
  const bridge = createBridgeServer({
    port: 3001,
    getHandshakeKey: () => bridgeSettingsStore.getBridgeKey(),
  });
  const relayBridge = createBridgeRelayClient({
      getRelayUrl: () => bridgeSettingsStore.getRelayUrl(),
      getBridgeId: () => bridgeSettingsStore.getRelayBridgeId(),
      getBridgeKey: () => bridgeSettingsStore.getBridgeKey(),
    });
  // Sync Studio in its own window (Sync Studio in the sidebar, see syncStudioWindow.js).
  const syncStudio = createSyncStudioWindow({
    BrowserWindow,
    screen,
    dialog,
    userDataPath: app.getPath("userData"),
    preloadPath: path.join(__dirname, "preload.js"),
    htmlPath: path.join(__dirname, "sync-studio.html"),
    iconPath: APP_ICON_PATH,
  });
  // Sync Studio closes with the main window (its drafts are saved after every change).
  mainWindow.on("close", () => syncStudio.close());
  // Sync Studio gets the playback and lyrics packets the phone gets (see lyricsViewTransport.js).
  const lyricsViewTransport = createLyricsViewTransport({
    send: (channel, packet) => {
      syncStudio.webContents()?.send(channel, packet);
    },
  });
    const bridgeTransports = [bridge, relayBridge, lyricsViewTransport];

    // ponytail: auto-start removed from main process — the renderer
    // calls bridgeAPI.startNgrokRelay() from saved settings on load,
    // avoiding duplicate relay servers and port conflicts.
  const detector = createSpotifyDetector();
  const spotifyAuth = createSpotifyAuth({
    getSpDcCookie: () => bridgeSettingsStore.getSpotifySpDcCookie(),
    setSpDcCookie: (value) => bridgeSettingsStore.setSpotifySpDcCookie(value),
  });
  const spotifyAccessTokenGetter = (options = {}) =>
    spotifyAuth.getAccessToken(options);
  detector.setSpotifyAccessTokenGetter(spotifyAccessTokenGetter);
  const lyricsService = createLyricsService({
    getMusixmatchUserToken: () => musixmatchTokenManager.getToken(),
    refreshMusixmatchUserToken: (rejectedToken) => musixmatchTokenManager.refreshToken(rejectedToken),
    invalidateMusixmatchUserToken: (rejectedToken) => musixmatchTokenManager.invalidateToken(rejectedToken),
    getSpotifyWebToken: () => bridgeSettingsStore.getSpotifyWebToken(),
    getGeminiApiKey: () => bridgeSettingsStore.getGeminiApiKey(),
    getSpotifyAccessToken: spotifyAccessTokenGetter,
    getSpicyLyricsPublishableKey: () => bridgeSettingsStore.getSpicyLyricsPublishableKey() || process.env.SPICY_LYRICS_PUBLISHABLE_KEY || spicyLyricsConfig.publishableKey || "",
  });
  const stopVaultRefresh = getLyricsVaultStore().startRefresh(async (track) => {
    try {
      return await require("./lyrics").fetchFromSpicyLyrics(track, {
        spicyLyricsPublishableKey: bridgeSettingsStore.getSpicyLyricsPublishableKey() || process.env.SPICY_LYRICS_PUBLISHABLE_KEY || spicyLyricsConfig.publishableKey || "",
      });
    } catch (error) {
      if (error.sourceFailureReason?.endsWith("-no-match")) return null;
      throw error;
    }
  });
  const playbackController = createPlaybackController({ executeWindowsPlayback: detector.executeWindowsPlayback });
  playbackController.setSpotifyAccessTokenGetter(spotifyAccessTokenGetter);
  const STATUS_PUSH_INTERVAL_MS = 250;
  let latestPlaybackStatus = {};
  let lastDetectorStatusPushAt = 0;
  let latestLyricsStatus = {
    lyricsStatus: "Waiting for track...",
    lyricsLines: 0,
  };
  let latestCommandStatus = "No playback commands yet.";
  let ngrokRelayManager = null;
  let activeTrackId = "";
  let latestSnapshot = null;
  let lyricsRequestVersion = 0;
  let activeLyricsRequest = null;
  let latestLyricsPacket = null;
  const containerSpotifyTrackMarker =
    process.env.KINESYNC_CONTAINER === "true"
      ? path.join(
          process.env.HOME || "/config",
          ".kinesync-spotify-track-active",
        )
      : "";
  let containerSpotifyTrackActive = null;

  const setContainerSpotifyTrackActive = (active) => {
    if (!containerSpotifyTrackMarker || containerSpotifyTrackActive === active) {
      return;
    }
    try {
      if (active) {
        fs.writeFileSync(containerSpotifyTrackMarker, "active\n", {
          encoding: "utf8",
          mode: 0o600,
        });
      } else {
        fs.rmSync(containerSpotifyTrackMarker, { force: true });
      }
      containerSpotifyTrackActive = active;
    } catch (error) {
      console.warn(
        `[docker] unable to update Spotify track marker: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
  };

  const getMusixmatchTokenStatus = () => {
    const status = musixmatchTokenManager.getStatus();
    return {
      musixmatchTokenConfigured:
        status.manualOverrideConfigured || status.automaticConfigured,
      musixmatchTokenMode: status.mode,
      musixmatchManualOverrideConfigured: status.manualOverrideConfigured,
      musixmatchAutomaticTokenConfigured: status.automaticConfigured,
      musixmatchAutomaticTokenAppId: status.automaticAppId,
    };
  };

  const getSpotifyWebTokenStatus = () => {
    const token = bridgeSettingsStore.getSpotifyWebToken();
    const configured = Boolean(token);
    const trimmed = String(token || "").trim();
    const isCookieLike =
      trimmed.startsWith("sp_dc=") ||
      trimmed.includes("sp_dc=") ||
      (!/^bearer\s+/i.test(trimmed) &&
        !/^BQ/i.test(trimmed) &&
        !trimmed.includes(".") &&
        trimmed.length > 32);
    const mode = configured
      ? isCookieLike
        ? "sp_dc"
        : "access-token"
      : "none";
    const preview = configured
      ? trimmed.length <= 8
        ? `${trimmed.slice(0, 1)}***${trimmed.slice(-1)}`
        : `${trimmed.slice(0, 4)}...${trimmed.slice(-4)}`
      : "";
    return {
      spotifyWebTokenConfigured: configured,
      spotifyWebTokenPreview: preview,
      spotifyWebTokenMode: mode,
      spotifyWebTokenRecommendedMode: "access-token",
    };
  };

  const getGeminiApiKeyStatus = () => {
    const token = bridgeSettingsStore.getGeminiApiKey();
    const configured = Boolean(token);
    const preview = configured
      ? token.length <= 8
        ? `${token.slice(0, 1)}***${token.slice(-1)}`
        : `${token.slice(0, 4)}...${token.slice(-4)}`
      : "";
    return {
      geminiApiKeyConfigured: configured,
      geminiApiKeyPreview: preview,
      translationProvider:
        "google/gemini-3.1-flash-lite -> google/gemini-3.5-flash -> google/gemma-4-31b-it (usage-limit fallback)",
    };
  };

  const getLyricsServiceStatus = () => {
    if (typeof lyricsService.getMusixmatchRuntimeStatus !== "function") {
      return {};
    }
    return lyricsService.getMusixmatchRuntimeStatus();
  };

  const getSpotifyAuthStatus = () => {
    return {
      ...spotifyAuth.getStatus(),
      spotifyContainerAuthEnabled: process.env.KINESYNC_CONTAINER === "true",
    };
  };

  const getNgrokStatus = () =>
    ngrokRelayManager?.getStatus() || {
      ngrokConnected: false,
      ngrokPublicUrl: "",
      ngrokError: "",
      ngrokState: "stopped",
    };

  let lastUiArtworkUrl = null;
  const pushStatus = (extra = {}) => {
    const detectorStatus = detector.getStatus();
    const nextArtworkUrl = String(detectorStatus.artworkUrl || "");
    const artworkPatch = {};
    if (nextArtworkUrl !== lastUiArtworkUrl) {
      lastUiArtworkUrl = nextArtworkUrl;
      artworkPatch.artworkUrl = nextArtworkUrl;
    }
    const { artworkUrl: _detectorArtworkUrl, ...detectorStatusWithoutArtwork } =
      detectorStatus;
    const payload = {
      ...bridge.getStatus(),
      ...relayBridge.getStatus(),
      ...detectorStatusWithoutArtwork,
      ...getMusixmatchTokenStatus(),
      ...getSpotifyWebTokenStatus(),
      ...getGeminiApiKeyStatus(),
      ...getLyricsServiceStatus(),
      ...getSpotifyAuthStatus(),
      ...getNgrokStatus(),
      ...latestPlaybackStatus,
      ...latestLyricsStatus,
      commandStatus: latestCommandStatus,
      ...artworkPatch,
      ...extra,
    };
    if (!mainWindow.isDestroyed()) {
      mainWindow.webContents.send("bridge:status", payload);
    }
  };

  let containerSpotifyTokenSeen = false;
  const containerSpotifyTokenWatcher =
    process.env.KINESYNC_CONTAINER === "true"
      ? createContainerSpotifyTokenWatcher({
          onToken: (token, expiresAt) => {
            if (spotifyAuth.adoptAccessToken(token, expiresAt)) {
              if (!containerSpotifyTokenSeen) {
                containerSpotifyTokenSeen = true;
                console.log(
                  "[spotify-auth] using the signed-in container Spotify session",
                );
              }
              pushStatus();
            }
          },
        })
      : null;
  containerSpotifyTokenWatcher?.start();

  const broadcastPlayback = (packet, options = {}) => {
    for (const transport of bridgeTransports) {
      transport.broadcastPlayback(packet, options);
    }
  };

  const broadcastLyrics = (packet) => {
    for (const transport of bridgeTransports) {
      transport.broadcastLyrics(packet);
    }
  };

  const publishLyricsPacket = (lyricsPacket) => {
    if (!lyricsPacket) {
      return;
    }
    latestLyricsPacket = lyricsPacket;
    if (
      lyricsPacket.trackId &&
      Array.isArray(lyricsPacket.lyrics) &&
      lyricsPacket.lyrics.length > 0 &&
      typeof lyricsService.rememberPublishedLyrics === "function"
    ) {
      lyricsService.rememberPublishedLyrics(
        lyricsPacket.trackId,
        lyricsPacket,
      );
    }
    broadcastLyrics(lyricsPacket);
    latestLyricsStatus = {
      lyricsStatus: lyricsPacket.statusMessage || "Synced lyrics loaded.",
      lyricsExportRestricted: require("./lyricsPolicy").isSpicyCommunityLyrics(lyricsPacket),
      lyricsLines: Array.isArray(lyricsPacket.lyrics)
        ? lyricsPacket.lyrics.length
        : 0,
    };
    pushStatus({
      ...latestPlaybackStatus,
      ...latestLyricsStatus,
      commandStatus: latestCommandStatus,
    });
  };

  ipcMain.handle("bridge:settings:get", () => {
      return {
        bridgeKey: bridgeSettingsStore.getBridgeKey(),
        relayUrl: bridgeSettingsStore.getRelayUrl(),
        relayBridgeId: bridgeSettingsStore.getRelayBridgeId(),
        ngrokDomain: bridgeSettingsStore.getNgrokDomain(),
        spicyLyricsUseCorsProxy: bridgeSettingsStore.getSpicyLyricsUseCorsProxy(),
        spicyLyricsKeyConfigured: Boolean(bridgeSettingsStore.getSpicyLyricsPublishableKey() || process.env.SPICY_LYRICS_PUBLISHABLE_KEY || spicyLyricsConfig.publishableKey),
        ...getMusixmatchTokenStatus(),
        ...getSpotifyWebTokenStatus(),
        ...getGeminiApiKeyStatus(),
      ...getSpotifyAuthStatus(),
      ngrokConfigured: Boolean(
        bridgeSettingsStore.getNgrokDomain() &&
          bridgeSettingsStore.getNgrokAuthToken(),
      ),
      ...getNgrokStatus(),
      ngrokMobileUrl:
        getNgrokStatus().ngrokPublicUrl && bridgeSettingsStore.getRelayBridgeId()
          ? `${getNgrokStatus().ngrokPublicUrl.replace(/\/+$/, "")}/bridge/${encodeURIComponent(bridgeSettingsStore.getRelayBridgeId())}`
          : "",
      ...relayBridge.getStatus(),
      };
    });

  ipcMain.handle("bridge:settings:set", (_event, patch = {}) => {
    if (
      typeof patch !== "object" ||
      patch === null ||
      (!Object.prototype.hasOwnProperty.call(patch, "spicyLyricsPublishableKey") &&
        !Object.prototype.hasOwnProperty.call(patch, "musixmatchUserToken") &&
        !Object.prototype.hasOwnProperty.call(patch, "spotifyWebToken") &&
        !Object.prototype.hasOwnProperty.call(patch, "geminiApiKey") &&
        !Object.prototype.hasOwnProperty.call(patch, "openRouterApiKey") &&
        !Object.prototype.hasOwnProperty.call(patch, "bridgeKey") &&
        !Object.prototype.hasOwnProperty.call(patch, "relayUrl") &&
        !Object.prototype.hasOwnProperty.call(patch, "relayBridgeId") &&
        !Object.prototype.hasOwnProperty.call(patch, "ngrokDomain") &&
        !Object.prototype.hasOwnProperty.call(patch, "ngrokAuthToken") &&
        !Object.prototype.hasOwnProperty.call(patch, "spicyLyricsUseCorsProxy"))
    ) {
      return {
        ok: false,
        error: "No settings were provided.",
        ...getMusixmatchTokenStatus(),
        ...getSpotifyWebTokenStatus(),
        ...getGeminiApiKeyStatus(),
      };
    }
    if (Object.prototype.hasOwnProperty.call(patch, "spicyLyricsPublishableKey")) {
      try {
        bridgeSettingsStore.setSpicyLyricsPublishableKey(patch.spicyLyricsPublishableKey);
      } catch (error) {
        return { ok: false, error: error.message };
      }
    }
    const relayClientSettingsChanged = [
      "bridgeKey",
      "relayUrl",
      "relayBridgeId",
    ].some((key) => Object.prototype.hasOwnProperty.call(patch, key));
    if (Object.prototype.hasOwnProperty.call(patch, "musixmatchUserToken")) {
      bridgeSettingsStore.setMusixmatchUserToken(patch.musixmatchUserToken);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "spotifyWebToken")) {
      bridgeSettingsStore.setSpotifyWebToken(patch.spotifyWebToken);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "geminiApiKey")) {
      bridgeSettingsStore.setGeminiApiKey(patch.geminiApiKey);
    } else if (
      Object.prototype.hasOwnProperty.call(patch, "openRouterApiKey")
    ) {
      bridgeSettingsStore.setGeminiApiKey(patch.openRouterApiKey);
    }
    if (
      Object.prototype.hasOwnProperty.call(patch, "spicyLyricsUseCorsProxy")
    ) {
      bridgeSettingsStore.setSpicyLyricsUseCorsProxy(
        patch.spicyLyricsUseCorsProxy,
      );
    }
    if (Object.prototype.hasOwnProperty.call(patch, "bridgeKey")) {
      bridgeSettingsStore.setBridgeKey(patch.bridgeKey);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "relayUrl")) {
      bridgeSettingsStore.setRelayUrl(patch.relayUrl);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "relayBridgeId")) {
      bridgeSettingsStore.setRelayBridgeId(patch.relayBridgeId);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "ngrokDomain")) {
      bridgeSettingsStore.setNgrokDomain(patch.ngrokDomain);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "ngrokAuthToken")) {
      bridgeSettingsStore.setNgrokAuthToken(patch.ngrokAuthToken);
    }
    if (relayClientSettingsChanged) {
      relayBridge.restart();
    }
    lyricsService.clearCache();
    pushStatus({
      ...latestPlaybackStatus,
      ...latestLyricsStatus,
      commandStatus: latestCommandStatus,
    });
    return {
      ok: true,
      bridgeKey: bridgeSettingsStore.getBridgeKey(),
      relayUrl: bridgeSettingsStore.getRelayUrl(),
      relayBridgeId: bridgeSettingsStore.getRelayBridgeId(),
      ngrokDomain: bridgeSettingsStore.getNgrokDomain(),
      ngrokConfigured: Boolean(
        bridgeSettingsStore.getNgrokDomain() &&
          bridgeSettingsStore.getNgrokAuthToken(),
      ),
      spicyLyricsUseCorsProxy: bridgeSettingsStore.getSpicyLyricsUseCorsProxy(),
        spicyLyricsKeyConfigured: Boolean(bridgeSettingsStore.getSpicyLyricsPublishableKey() || process.env.SPICY_LYRICS_PUBLISHABLE_KEY || spicyLyricsConfig.publishableKey),
      ...getMusixmatchTokenStatus(),
      ...getSpotifyWebTokenStatus(),
      ...getGeminiApiKeyStatus(),
      ...relayBridge.getStatus(),
    };
  });

  ipcMain.handle("spotify:login", async () => {
    try {
      // Use the same recovery path used by automatic HTTP/token failures.
      await spotifyAuth.getAccessToken({
        forceRefresh: true,
        interactiveOnFailure: true,
      });
      lyricsService.clearCache();
      pushStatus({
        ...latestPlaybackStatus,
        ...latestLyricsStatus,
        commandStatus: latestCommandStatus,
      });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  ipcMain.handle("spotify:logout", () => {
    spotifyAuth.logout();
    lyricsService.clearCache();
    pushStatus({
      ...latestPlaybackStatus,
      ...latestLyricsStatus,
      commandStatus: latestCommandStatus,
    });
    return { ok: true };
  });

  ipcMain.handle("spotify:status", () => {
      return getSpotifyAuthStatus();
    });

  ipcMain.handle("spotify:desktop:show", () => {
    if (process.env.KINESYNC_CONTAINER !== "true") {
      return {
        ok: false,
        error: "The container Spotify window is only available in Docker mode.",
      };
    }
    try {
      fs.writeFileSync(path.join(process.env.HOME || "/config", ".kinesync-show-spotify"), "show\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      return { ok: true };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

    // Ngrok Relay Control
    // eslint-disable-next-line global-require
    const ngrok = require("@ngrok/ngrok");
    ngrokRelayManager = createNgrokRelayManager({
      ngrok,
      createRelayServer: createHostedRelayServer,
      onBeforeStop: () => relayBridge.stop(),
      onStarted: ({ relayWsUrl, bridgeId, bridgeKey }) => {
        bridgeSettingsStore.setRelayUrl(relayWsUrl);
        bridgeSettingsStore.setRelayBridgeId(bridgeId);
        bridgeSettingsStore.setBridgeKey(bridgeKey);
        // stop() disables the client, so a successful tunnel must use start().
        relayBridge.start();
      },
      onStatusChanged: (status) => pushStatus(status),
    });

    ipcMain.handle("ngrok:authenticate", async (_event, token) => {
      if (!token || !token.trim()) return { ok: false, error: "Empty auth token" };
      return { ok: true };
    });

    ipcMain.handle("ngrok:relay:start", async (_event, options = {}) => {
      return ngrokRelayManager.start({
        domain: options.domain || bridgeSettingsStore.getNgrokDomain(),
        authToken:
          options.authToken || bridgeSettingsStore.getNgrokAuthToken(),
        bridgeKey: options.bridgeKey || bridgeSettingsStore.getBridgeKey(),
        bridgeId:
          options.bridgeId || bridgeSettingsStore.getRelayBridgeId(),
      });
    });

    ipcMain.handle("ngrok:relay:stop", async () => {
      return ngrokRelayManager.stop();
    });

  ipcMain.handle("bridge:lyrics:export-identity", async () => {
    if (!latestSnapshot?.trackId) return { ok: false, error: "No current track is available." };
    return { ok: true, trackId: latestSnapshot.trackId, spotifyTrackId: latestSnapshot.spotifyTrackId || "",
      title: latestSnapshot.title || "", artist: latestSnapshot.artist || "",
      durationMs: Number(latestSnapshot.durationMs || 0),
      isrc: String(latestLyricsPacket?.metadata?.fetchOrigin?.isrc || "").trim() };
  });

  const exportRequests = createExportRequestRegistry();
  ipcMain.handle("bridge:lyrics:export-lrc-red:cancel", async (_event, { requestId } = {}) => {
    exportRequests.cancel(requestId);
    return { ok: true };
  });

  ipcMain.handle("bridge:lyrics:export-lrc-red", async (_event, { vaultId = "", requestId = 0, expected = {} } = {}) => {
    if (Number(requestId)) exportRequests.activate(requestId);
    let track;
    let metadata = {};
    if (vaultId) {
      const store = getLyricsVaultStore();
      const entry = store?.getEntry?.(vaultId);
      if (!entry?.manifest) return { ok: false, error: "Vault entry not found." };
      track = { ...entry.manifest, savedAt: Number(entry.manifest.savedAt || entry.savedAt || 0) };
      metadata = entry.metadata || {};
    } else {
      if (!latestSnapshot?.trackId) return { ok: false, error: "No current track is available." };
      track = latestSnapshot;
      metadata = latestLyricsPacket?.metadata || {};
    }
    const trackId = String(track.trackId || track.spotifyTrackId || "").trim();
    const expectedTrackId = String(expected.trackId || expected.spotifyTrackId || "").trim();
    if (expectedTrackId && expectedTrackId !== trackId) {
      return { ok: false, error: "The selected track changed before export. Try again." };
    }
    for (const key of ["title", "artist"]) {
      if (expected[key] != null && String(expected[key]) !== String(track[key] || "")) {
        return { ok: false, error: "The selected track changed before export. Try again." };
      }
    }
    if (expected.durationMs != null && Number(expected.durationMs) !== Number(track.durationMs || 0)) {
      return { ok: false, error: "The selected track changed before export. Try again." };
    }
    const confirmed = { trackId, title: String(track.title || ""), artist: String(track.artist || ""), durationMs: Number(track.durationMs || 0), isrc: String(expected.isrc || metadata?.fetchOrigin?.isrc || "").trim(), savedAt: Number(track.savedAt || 0) };
    const readBound = () => {
      if (vaultId) {
        const entry = getLyricsVaultStore()?.getEntry?.(vaultId);
        return entry?.manifest ? { track: entry.manifest, metadata: entry.metadata || {}, savedAt: Number(entry.manifest.savedAt || entry.savedAt || 0) } : null;
      }
      return latestSnapshot?.trackId ? { track: latestSnapshot, metadata: latestLyricsPacket?.metadata || {}, savedAt: 0 } : null;
    };
    const boundUnchanged = () => {
      const current = readBound();
      if (!current) return false;
      const currentTrackId = String(current.track.trackId || current.track.spotifyTrackId || "").trim();
      return currentTrackId === confirmed.trackId &&
        String(current.track.title || "") === confirmed.title &&
        String(current.track.artist || "") === confirmed.artist &&
        Number(current.track.durationMs || 0) === confirmed.durationMs &&
        String(current.metadata?.fetchOrigin?.isrc || "") === confirmed.isrc &&
        (!vaultId || Number(current.savedAt || 0) === confirmed.savedAt);
    };
    const isrc = confirmed.isrc;
    let independent;
    try {
      independent = await require("./lyrics").fetchLrcRedExportLyrics({
        title: track.title, artist: track.artist, album: track.album,
        durationMs: Number(track.durationMs || 0), spotifyTrackId: track.spotifyTrackId, isrc,
      });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    if (!exportRequests.isCurrent(requestId)) return { ok: false, canceled: true };
    if (!boundUnchanged()) return { ok: false, error: "The selected track changed before export. Try again." };
    if (!independent?.lyrics?.length) {
      return { ok: false, noMatch: true, error: "lrc.red doesn't have this song" };
    }
    // Protected fallback exports independent TTML only, never JSON.
    const exportFormat = "ttml";
    let body;
    try {
      body = exportFormat === "json"
        ? JSON.stringify({ title: track.title || "", artist: track.artist || "", album: track.album || "",
          durationMs: Number(track.durationMs || 0), spotifyTrackId: track.spotifyTrackId || "",
          sourceLabel: independent.source || "lrc-red", lyrics: independent.lyrics }, null, 2)
        : lyricsToTtml({ lyrics: independent.lyrics, title: track.title || "", artist: track.artist || "",
          album: track.album || "", source: independent.source || "lrc-red", metadata: independent.metadata,
          durationMs: Number(track.durationMs || 0) });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
    const baseFilename = buildDefaultTtmlFilename({ title: track.title || "", artist: track.artist || "" });
    const defaultPath = exportFormat === "json" ? baseFilename.replace(/\.ttml$/i, ".json") : baseFilename;
    const saveResult = mainWindow.isDestroyed()
      ? { canceled: true }
      : await dialog.showSaveDialog(mainWindow, {
          title: exportFormat === "json" ? "Export lrc.red lyrics as JSON" : "Export lrc.red lyrics as TTML",
          defaultPath,
          filters: exportFormat === "json"
            ? [{ name: "JSON lyrics", extensions: ["json"] }, { name: "All files", extensions: ["*"] }]
            : [{ name: "TTML lyrics", extensions: ["ttml", "xml"] }, { name: "All files", extensions: ["*"] }],
        });
    if (saveResult.canceled || !saveResult.filePath) return { ok: false, canceled: true };
    if (!boundUnchanged()) return { ok: false, error: "The selected track changed before export. Try again." };
    if (!exportRequests.isCurrent(requestId)) return { ok: false, canceled: true };
    try {
      await fs.promises.writeFile(saveResult.filePath, body, "utf8");
      return { ok: true, filePath: saveResult.filePath, format: exportFormat, lineCount: independent.lyrics.length, source: independent.source };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  ipcMain.handle("bridge:lyrics:export-ttml", async () => {
    try {
      require("./lyricsPolicy").assertLyricsExportAllowed(latestLyricsPacket || {});
    } catch (error) { return { ok: false, exportRestricted: true, error: error.message }; }
    const lyrics = Array.isArray(latestLyricsPacket?.lyrics)
      ? latestLyricsPacket.lyrics
      : [];
    if (!lyrics.length) {
      return {
        ok: false,
        error: "No synced lyrics are loaded for the current track.",
      };
    }

    let ttmlBody = "";
    try {
      ttmlBody = lyricsToTtml({
        lyrics,
        title: latestSnapshot?.title || "",
        artist: latestSnapshot?.artist || "",
        album: latestSnapshot?.album || "",
        source: latestLyricsPacket?.source || "",
        metadata: latestLyricsPacket?.metadata,
        durationMs: latestSnapshot?.durationMs || 0,
      });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }

    const defaultPath = buildDefaultTtmlFilename({
      title: latestSnapshot?.title || "",
      artist: latestSnapshot?.artist || "",
    });
    const saveResult = mainWindow.isDestroyed()
      ? { canceled: true }
      : await dialog.showSaveDialog(mainWindow, {
          title: "Export lyrics as TTML",
          defaultPath,
          filters: [
            { name: "TTML lyrics", extensions: ["ttml", "xml"] },
            { name: "All files", extensions: ["*"] },
          ],
        });
    if (saveResult.canceled || !saveResult.filePath) {
      return { ok: false, canceled: true };
    }

    try {
      await fs.promises.writeFile(saveResult.filePath, ttmlBody, "utf8");
      return {
        ok: true,
        filePath: saveResult.filePath,
        lineCount: lyrics.length,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  });

  const saveCurrentTrackToVault = async ({
    includeTranslations = false,
    refreshAfterSave = true,
  } = {}) => {
    const lyrics = Array.isArray(latestLyricsPacket?.lyrics)
      ? latestLyricsPacket.lyrics
      : [];
    if (!lyrics.length) {
      return {
        ok: false,
        error: "No synced lyrics are loaded for the current track.",
      };
    }
    if (!latestSnapshot?.trackId) {
      return {
        ok: false,
        error: "No active Spotify track to associate with the vault entry.",
      };
    }
    if (
      typeof lyricsService.saveCurrentLyricsToVault !== "function"
    ) {
      return { ok: false, error: "Vault save is unavailable." };
    }

    try {
      const saved = await lyricsService.saveCurrentLyricsToVault(
        latestSnapshot,
        lyrics,
        {
          includeTranslations: Boolean(includeTranslations),
          source: latestLyricsPacket?.source || "",
          metadata: latestLyricsPacket?.metadata || null,
        },
      );
      if (refreshAfterSave) {
        runLyricsSync(latestSnapshot, {
          force: true,
          preferredSource: "local-vault",
        });
      }
      return {
        ok: true,
        vaultId: saved.vaultId,
        sourceLabel: saved.sourceLabel,
        lineCount: saved.lineCount,
        translatedLineCount: saved.translatedLineCount,
        vaultEntryCount: getLyricsVaultStore()?.listEntryCount?.() || 0,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  };

  ipcMain.handle("bridge:lyrics:vault:save", async (_event, options = {}) => {
    return saveCurrentTrackToVault(options);
  });

  ipcMain.handle("bridge:lyrics:vault:import-ttml", async (_event, options = {}) => {
    return importLyricsFileToVaultDialog(options);
  });

  ipcMain.handle("bridge:lyrics:vault:import", async (_event, options = {}) => {
    return importLyricsFileToVaultDialog(options);
  });

  async function importLyricsFileToVaultDialog(options = {}) {
    const includeTranslations = Boolean(options?.includeTranslations);
    const openResult = mainWindow.isDestroyed()
      ? { canceled: true }
      : await dialog.showOpenDialog(mainWindow, {
          title: "Import lyrics into vault",
          properties: ["openFile"],
          filters: [
            {
              name: "Lyrics files",
              extensions: ["json", "ttml", "xml"],
            },
            { name: "JSON lyrics", extensions: ["json"] },
            { name: "TTML lyrics", extensions: ["ttml", "xml"] },
            { name: "All files", extensions: ["*"] },
          ],
        });
    if (openResult.canceled || !openResult.filePaths?.length) {
      return { ok: false, canceled: true };
    }

    const filePath = openResult.filePaths[0];
    try {
      const stat = await fs.promises.stat(filePath);
      if (!stat.isFile() || stat.size > 8 * 1024 * 1024) {
        return { ok: false, error: "Import file is too large (8 MiB maximum)." };
      }
      const fileContent = await fs.promises.readFile(filePath, "utf8");
      if (typeof lyricsService.importLyricsFileToVault !== "function") {
        return { ok: false, error: "Vault import is unavailable." };
      }
      const saved = await lyricsService.importLyricsFileToVault(
        fileContent,
        filePath,
        latestSnapshot || {},
        { includeTranslations },
      );
      if (latestSnapshot?.trackId) {
        runLyricsSync(latestSnapshot, {
          force: true,
          preferredSource: "local-vault",
        });
      }
      return {
        ok: true,
        vaultId: saved.vaultId,
        sourceLabel: saved.sourceLabel,
        lineCount: saved.lineCount,
        translatedLineCount: saved.translatedLineCount,
        filePath,
        vaultEntryCount: getLyricsVaultStore()?.listEntryCount?.() || 0,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  ipcMain.handle("bridge:lyrics:vault:list", async () => {
    const store = getLyricsVaultStore();
    if (!store) {
      return { ok: false, error: "Lyrics vault is not initialized.", entries: [] };
    }
    return {
      ok: true,
      folderPath: store.getVaultRoot(),
      entries: store.listEntries(),
      entryCount: store.listEntryCount(),
    };
  });

  ipcMain.handle(
    "bridge:lyrics:vault:export",
    async (_event, { vaultId, format = "ttml" } = {}) => {
      const store = getLyricsVaultStore();
      if (!store) {
        return { ok: false, error: "Lyrics vault is not initialized." };
      }
      const entry = store.getEntry(vaultId);
      if (!entry?.lyrics?.length) {
        return { ok: false, error: "Vault entry not found or has no lyrics." };
      }

      try {
        require("./lyricsPolicy").assertLyricsExportAllowed({ ...entry.manifest, metadata: entry.metadata });
      } catch (error) { return { ok: false, exportRestricted: true, error: error.message }; }

      const exportFormat = String(format || "ttml").toLowerCase() === "json"
        ? "json"
        : "ttml";
      const manifest = entry.manifest || {};
      let body = "";
      let defaultPath = defaultExportPath(entry, exportFormat);

      if (exportFormat === "json") {
        body = JSON.stringify(
          {
            title: manifest.title || "",
            artist: manifest.artist || "",
            album: manifest.album || "",
            durationMs: Number(manifest.durationMs || 0),
            spotifyTrackId: manifest.spotifyTrackId || "",
            sourceLabel: entry.sourceLabel || "",
            lyrics: entry.lyrics,
          },
          null,
          2,
        );
      } else {
        try {
          body = lyricsToTtml({
            lyrics: entry.lyrics,
            title: manifest.title || "",
            artist: manifest.artist || "",
            album: manifest.album || "",
            source: entry.sourceLabel || "",
            metadata: entry.metadata,
            durationMs: Number(manifest.durationMs || 0),
          });
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          };
        }
        defaultPath =
          buildDefaultTtmlFilename({
            title: manifest.title || "",
            artist: manifest.artist || "",
          }) || defaultPath;
      }

      const saveResult = mainWindow.isDestroyed()
        ? { canceled: true }
        : await dialog.showSaveDialog(mainWindow, {
            title:
              exportFormat === "json"
                ? "Download vault lyrics as JSON"
                : "Download vault lyrics as TTML",
            defaultPath,
            filters:
              exportFormat === "json"
                ? [
                    { name: "JSON lyrics", extensions: ["json"] },
                    { name: "All files", extensions: ["*"] },
                  ]
                : [
                    { name: "TTML lyrics", extensions: ["ttml", "xml"] },
                    { name: "All files", extensions: ["*"] },
                  ],
          });
      if (saveResult.canceled || !saveResult.filePath) {
        return { ok: false, canceled: true };
      }

      try {
        await fs.promises.writeFile(saveResult.filePath, body, "utf8");
        return {
          ok: true,
          filePath: saveResult.filePath,
          format: exportFormat,
          lineCount: entry.lyrics.length,
        };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        };
      }
    },
  );

  ipcMain.handle("bridge:lyrics:vault:open-folder", async () => {
    const store = getLyricsVaultStore();
    if (!store || typeof store.getVaultRoot !== "function") {
      return { ok: false, error: "Lyrics vault is not initialized." };
    }
    const vaultRoot = store.getVaultRoot();
    try {
      fs.mkdirSync(vaultRoot, { recursive: true });
      const openError = await shell.openPath(vaultRoot);
      if (openError) {
        return { ok: false, error: openError, folderPath: vaultRoot };
      }
      return {
        ok: true,
        folderPath: vaultRoot,
        vaultEntryCount: store.listEntryCount?.() || 0,
      };
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        folderPath: vaultRoot,
      };
    }
  });


  const statusTimer = setInterval(() => {
    const expiresAt = require("./lyricsPolicy").spicyLyricsExpiresAt(latestLyricsPacket || {});
    if (latestLyricsPacket?.lyrics?.length && expiresAt !== null && expiresAt <= Date.now()) {
      lyricsService.clearCache();
      lyricsRequestVersion += 1;
      activeLyricsRequest = null;
      publishLyricsPacket({ trackId: latestSnapshot?.trackId || "", lyrics: [], source: "spicy-lyrics:expired", metadata: {}, statusMessage: "Refreshing expired lyrics..." });
      if (latestSnapshot) void runLyricsSync(latestSnapshot, { force: true });
    }
    pushStatus({
      ...latestPlaybackStatus,
      ...latestLyricsStatus,
      commandStatus: latestCommandStatus,
    });
  }, STATUS_PUSH_INTERVAL_MS);

  const runLyricsSync = (
    snapshot,
    {
      force = false,
      preferredSource = "auto",
      immediateTranslation = false,
      translationLanguage = "English",
    } = {},
  ) => {
    if (!snapshot?.trackId) {
      return;
    }
    const normalizedPreferredSource =
      typeof preferredSource === "string" ? preferredSource : "auto";
    console.log(
      `[bridge-lyrics] runLyricsSync start track=${String(snapshot.trackId || "")} title=${String(snapshot.title || "")} source=${normalizedPreferredSource} force=${Boolean(force)} immediateTranslation=${Boolean(immediateTranslation)}`,
    );
    if (
      !force &&
      !immediateTranslation &&
      normalizedPreferredSource !== "auto" &&
      typeof lyricsService.getCachedSourceLyricsPacket === "function"
    ) {
      const cachedSourcePacket = lyricsService.getCachedSourceLyricsPacket(
        snapshot.trackId,
        normalizedPreferredSource,
      );
      if (cachedSourcePacket?.lyrics?.length) {
        console.log(
          `[bridge-lyrics] instant source switch track=${String(snapshot.trackId || "")} source=${normalizedPreferredSource}`,
        );
        publishLyricsPacket(cachedSourcePacket);
        return Promise.resolve(cachedSourcePacket);
      }
    }
    if (
      activeLyricsRequest?.inFlight &&
      activeLyricsRequest.trackId === snapshot.trackId &&
      activeLyricsRequest.preferredSource === normalizedPreferredSource &&
      (!immediateTranslation || (activeLyricsRequest.immediateTranslation && activeLyricsRequest.translationLanguage === translationLanguage))
    ) {
      console.log(
        `[bridge-lyrics] reusing in-flight request track=${String(snapshot.trackId || "")} source=${normalizedPreferredSource}`,
      );
      if (activeLyricsRequest.latestPacket) {
        publishLyricsPacket(activeLyricsRequest.latestPacket);
      } else {
        latestLyricsStatus = {
          ...latestLyricsStatus,
          lyricsStatus: "Fetching synced lyrics...",
        };
        pushStatus({
          ...latestPlaybackStatus,
          ...latestLyricsStatus,
          commandStatus: latestCommandStatus,
        });
      }
      return activeLyricsRequest.promise;
    }

    const requestVersion = ++lyricsRequestVersion;
    const requestState = {
      requestVersion,
      trackId: snapshot.trackId,
      preferredSource: normalizedPreferredSource,
      immediateTranslation: Boolean(immediateTranslation),
      translationLanguage,
      inFlight: true,
      latestPacket: null,
      promise: Promise.resolve(null),
    };
    activeLyricsRequest = requestState;
    latestLyricsStatus = {
      ...latestLyricsStatus,
      lyricsStatus: "Fetching synced lyrics...",
    };
    pushStatus({
      ...latestPlaybackStatus,
      ...latestLyricsStatus,
      commandStatus: latestCommandStatus,
    });

    requestState.promise = lyricsService
      .fetchSyncedLyrics(snapshot, {
        force,
        preferredSource: normalizedPreferredSource,
        immediateTranslation: Boolean(immediateTranslation),
        translationLanguage,
        onSyncedLyrics: (lyricsPacket) => {
          if (
            requestVersion !== lyricsRequestVersion ||
            lyricsPacket.trackId !== activeTrackId
          ) {
            return;
          }
          requestState.latestPacket = lyricsPacket;
          const translatedCount = Array.isArray(lyricsPacket?.lyrics)
            ? lyricsPacket.lyrics.reduce(
                (count, line) =>
                  count +
                  (String(line?.translatedText || "").trim() ||
                  String(line?.backgroundTranslatedText || "").trim()
                    ? 1
                    : 0),
                0,
              )
            : 0;
          console.log(
            `[bridge-lyrics] onSyncedLyrics track=${String(lyricsPacket?.trackId || "")} source=${String(lyricsPacket?.source || "")} lines=${Number(lyricsPacket?.lyrics?.length || 0)} translated=${translatedCount}`,
          );
          publishLyricsPacket(lyricsPacket);
        },
      })
      .then((result) => {
        requestState.inFlight = false;
        const translatedCount = Array.isArray(result?.lyrics)
          ? result.lyrics.reduce(
              (count, line) =>
                count +
                (String(line?.translatedText || "").trim() ||
                String(line?.backgroundTranslatedText || "").trim()
                  ? 1
                  : 0),
              0,
            )
          : 0;
        console.log(
          `[bridge-lyrics] runLyricsSync result track=${String(result?.trackId || snapshot.trackId || "")} source=${String(result?.source || "unknown")} lines=${Number(result?.lyrics?.length || 0)} translated=${translatedCount}`,
        );
        return result;
      })
      .catch((error) => {
        requestState.inFlight = false;
        if (requestVersion !== lyricsRequestVersion) {
          return;
        }
        const message = `Lyrics sync failed on desktop: ${
          error instanceof Error ? error.message : String(error)
        }`;
        publishLyricsPacket({
          trackId: snapshot.trackId,
          lyrics: [],
          source: "desktop-bridge",
          statusMessage: message,
        });
      });
    return requestState.promise;
  };

  const runLyricsTranslateOnly = (snapshot, translationLanguage = "English") => {
    if (!snapshot?.trackId) {
      return Promise.resolve(null);
    }
    console.log(
      `[bridge-lyrics] translate-only start track=${String(snapshot.trackId || "")} title=${String(snapshot.title || "")}`,
    );
    if (
      activeLyricsRequest?.inFlight &&
      activeLyricsRequest.translateOnly &&
      activeLyricsRequest.translationLanguage === translationLanguage &&
      activeLyricsRequest.trackId === snapshot.trackId
    ) {
      console.log(
        `[bridge-lyrics] reusing in-flight translate-only track=${String(snapshot.trackId || "")}`,
      );
      if (activeLyricsRequest.latestPacket) {
        publishLyricsPacket(activeLyricsRequest.latestPacket);
      } else {
        latestLyricsStatus = {
          ...latestLyricsStatus,
          lyricsStatus: "Translating on-screen lyrics...",
        };
        pushStatus({
          ...latestPlaybackStatus,
          ...latestLyricsStatus,
          commandStatus: latestCommandStatus,
        });
      }
      return activeLyricsRequest.promise;
    }

    const requestVersion = ++lyricsRequestVersion;
    const requestState = {
      requestVersion,
      trackId: snapshot.trackId,
      translateOnly: true,
      translationLanguage,
      inFlight: true,
      latestPacket: null,
      promise: Promise.resolve(null),
    };
    activeLyricsRequest = requestState;
    latestLyricsStatus = {
      ...latestLyricsStatus,
      lyricsStatus: "Translating on-screen lyrics...",
      lyricsLines: Array.isArray(latestLyricsPacket?.lyrics)
        ? latestLyricsPacket.lyrics.length
        : 0,
    };
    pushStatus({
      ...latestPlaybackStatus,
      ...latestLyricsStatus,
      commandStatus: latestCommandStatus,
    });

    requestState.promise = lyricsService
      .translatePublishedLyrics(snapshot, {
        translationLanguage,
        onSyncedLyrics: (lyricsPacket) => {
          if (
            requestVersion !== lyricsRequestVersion ||
            lyricsPacket.trackId !== activeTrackId
          ) {
            return;
          }
          requestState.latestPacket = lyricsPacket;
          const translatedCount = Array.isArray(lyricsPacket?.lyrics)
            ? lyricsPacket.lyrics.reduce(
                (count, line) =>
                  count +
                  (String(line?.translatedText || "").trim() ||
                  String(line?.backgroundTranslatedText || "").trim()
                    ? 1
                    : 0),
                0,
              )
            : 0;
          console.log(
            `[bridge-lyrics] translate-only progress track=${String(lyricsPacket?.trackId || "")} source=${String(lyricsPacket?.source || "")} lines=${Number(lyricsPacket?.lyrics?.length || 0)} translated=${translatedCount}`,
          );
          publishLyricsPacket(lyricsPacket);
        },
      })
      .then((result) => {
        requestState.inFlight = false;
        const translatedCount = Array.isArray(result?.lyrics)
          ? result.lyrics.reduce(
              (count, line) =>
                count +
                (String(line?.translatedText || "").trim() ||
                String(line?.backgroundTranslatedText || "").trim()
                  ? 1
                  : 0),
              0,
            )
          : 0;
        console.log(
          `[bridge-lyrics] translate-only result track=${String(result?.trackId || snapshot.trackId || "")} source=${String(result?.source || "unknown")} lines=${Number(result?.lyrics?.length || 0)} translated=${translatedCount}`,
        );
        return result;
      })
      .catch((error) => {
        requestState.inFlight = false;
        if (requestVersion !== lyricsRequestVersion) {
          return;
        }
        const message = `Translation failed on desktop: ${
          error instanceof Error ? error.message : String(error)
        }`;
        publishLyricsPacket({
          trackId: snapshot.trackId,
          lyrics: Array.isArray(latestLyricsPacket?.lyrics)
            ? latestLyricsPacket.lyrics
            : [],
          source: latestLyricsPacket?.source || "desktop-bridge",
          metadata: latestLyricsPacket?.metadata,
          statusMessage: message,
        });
      });
    return requestState.promise;
  };

  detector.on("snapshot", (packet) => {
    const previousSnapshot = latestSnapshot;
    latestSnapshot = packet;
    // Keep this aligned with the status text below: when the bridge says
    // "No track", Docker must leave Spotify available for sign-in/recovery.
    setContainerSpotifyTrackActive(Boolean(packet?.title));
    broadcastPlayback(packet);
    const timing =
      packet.timing && typeof packet.timing === "object"
        ? packet.timing
        : typeof detector.getTimingDiagnostics === "function"
          ? detector.getTimingDiagnostics()
          : {};
    latestPlaybackStatus = {
      lastPacketAt: packet.timestamp,
      durationMs: packet.durationMs,
      currentTrack: packet.title
        ? `${packet.title} - ${packet.artist}`
        : "No track",
      positionMs: packet.positionMs,
      isPlaying: packet.isPlaying,
      ...timing,
    };

    const now = Date.now();
    if (now - lastDetectorStatusPushAt >= 250) {
      lastDetectorStatusPushAt = now;
      pushStatus();
    }

    const trackChanged = packet.trackId !== activeTrackId;
    if (!trackChanged) {
      const spotifyIdBecameAvailable =
        Boolean(packet.spotifyTrackId) &&
        !previousSnapshot?.spotifyTrackId &&
        packet.trackId === activeTrackId;
      if (spotifyIdBecameAvailable) {
        console.log(
          `[bridge-lyrics] exact Spotify track id became available for current track; refetching lyrics track=${String(packet.trackId || "")} spotifyTrackId=${String(packet.spotifyTrackId || "")}`,
        );
        activeLyricsRequest = null;
        runLyricsSync(packet, {
          force: true,
          preferredSource: "auto",
        });
      }
      return;
    }

    activeTrackId = packet.trackId;
    if (typeof lyricsService.setActiveTrack === "function") {
      lyricsService.setActiveTrack(activeTrackId);
    }
    if (!activeTrackId) {
      activeLyricsRequest = null;
      publishLyricsPacket({
        trackId: "",
        lyrics: [],
        source: "desktop-bridge",
        statusMessage: "Waiting for Spotify track...",
      });
      return;
    }
    activeLyricsRequest = null;
    runLyricsSync(packet);
  });

  ipcMain.handle("lyrics-view:current", () => ({
    // Snapshots carry artwork only when it changes: add the detector's current one.
    playback: latestSnapshot
      ? { ...latestSnapshot, artworkUrl: latestSnapshot.artworkUrl || detector.getStatus().artworkUrl || undefined }
      : null,
    lyrics: latestLyricsPacket,
  }));
  ipcMain.on("lyrics-view:command", (event, packet) => {
    if (!syncStudio.isStudio(event.sender)) return;
    lyricsViewTransport.receive(packet);
  });
  // ---- Sync Studio ----
  ipcMain.handle("sync-studio:open", () => {
    syncStudio.open();
    return true;
  });
  // Save a sync to the desktop vault; the lyrics switch to it when Spotify is playing that very song.
  ipcMain.handle("sync-studio:vault:save", async (event, { track, lyrics } = {}) => {
    if (!syncStudio.isStudio(event.sender)) return { ok: false, error: "Not allowed." };
    if (!Array.isArray(lyrics) || !lyrics.length) return { ok: false, error: "Nothing to save yet: sync at least one line first." };
    if (lyrics.length > 5000) return { ok: false, error: "Too many lines to save." };
    const store = getLyricsVaultStore();
    if (!store) return { ok: false, error: "Lyrics vault is not initialized." };
    try {
      const safeTrack = studioTrack(track);
      const saved = store.save({ track: safeTrack, lyrics, originalSource: "sync-studio" });
      const playing = latestSnapshot || {};
      const same = playing.spotifyTrackId && safeTrack.spotifyTrackId
        ? playing.spotifyTrackId === safeTrack.spotifyTrackId
        : String(playing.title || "").trim().toLowerCase() === safeTrack.title.toLowerCase();
      const switched = Boolean(playing.trackId && same);
      if (switched) runLyricsSync(latestSnapshot, { force: true, preferredSource: "local-vault" });
      return { ok: true, vaultId: saved.vaultId, lineCount: saved.lineCount, switched };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });
  // Export a sync: TTML is written here (the vault's own TTML), LRC comes from the page (the app's LRC export).
  // "Ask Gemini" in Sync Studio's command box: the window builds the request
  // (ExpoLyrics/lib/sync-studio/ask-gemini.ts) and the call goes out from here,
  // with the bridge's Gemini key, which never reaches the window.
  ipcMain.handle("sync-studio:gemini", async (event, { model, body } = {}) => {
    if (!syncStudio.isStudio(event.sender)) return { ok: false, error: "Not allowed." };
    if (!SYNC_STUDIO_GEMINI_MODELS.has(String(model))) return { ok: false, error: "Unknown model." };
    const payload = JSON.stringify(body ?? null);
    if (!body || typeof body !== "object" || payload.length > 400000) return { ok: false, error: "Request too large." };
    const key = bridgeSettingsStore.getGeminiApiKey();
    if (!key) return { ok: false, error: "Needs a Gemini API key: add it in the bridge's Settings (the one used for translations)." };
    try {
      const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(key)}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: payload, signal: AbortSignal.timeout(30000),
      });
      if (!response.ok) return { ok: false, error: `Gemini answered ${response.status}.` };
      const json = await response.json();
      return { ok: true, text: json?.candidates?.[0]?.content?.parts?.map((part) => part?.text ?? "").join("") ?? "" };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  });

  ipcMain.handle("sync-studio:export", async (event, { format, lyrics, track, body } = {}) => {
    if (!syncStudio.isStudio(event.sender)) return { ok: false, error: "Not allowed." };
    try {
      const safeTrack = studioTrack(track);
      let text = body;
      if (format === "ttml") {
        if (!Array.isArray(lyrics) || !lyrics.length) return { ok: false, error: "Nothing to export yet: sync at least one line first." };
        // As the phone exports a sync: a new document, with the Spotify ID that Spicy Lyrics and AMLL match uploads by.
        text = lyricsToTtml({ lyrics, title: safeTrack.title, artist: safeTrack.artist, album: safeTrack.album,
          durationMs: safeTrack.durationMs, spotifyTrackId: safeTrack.spotifyTrackId, preserveOriginal: false });
      }
      return await syncStudio.exportFile({ format, body: text, track: safeTrack });
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  });

  const wireBridgeTransport = (transport) => {
    transport.on("clientCountChanged", () => pushStatus());
    transport.on("lyricsRefreshRequested", (request = {}) => {
      if (!latestSnapshot?.trackId) {
        return;
      }
      const immediateTranslation = Boolean(request.immediateTranslation);
      console.log(
        `[bridge-lyrics] lyricsRefreshRequested source=${String(request?.preferredSource || "auto")} immediateTranslation=${immediateTranslation} track=${String(latestSnapshot.trackId || "")}`,
      );
      if (immediateTranslation) {
        let published = lyricsService.getPublishedLyrics(latestSnapshot.trackId);
        const onScreenPacket =
          latestLyricsPacket?.trackId === latestSnapshot.trackId
            ? latestLyricsPacket
            : null;
        if (
          !published?.lyrics?.length &&
          Array.isArray(onScreenPacket?.lyrics) &&
          onScreenPacket.lyrics.length > 0
        ) {
          lyricsService.rememberPublishedLyrics(
            latestSnapshot.trackId,
            onScreenPacket,
          );
          published = lyricsService.getPublishedLyrics(latestSnapshot.trackId);
        }
        if (published?.lyrics?.length) {
          runLyricsTranslateOnly(latestSnapshot, request.translationLanguage);
          return;
        }
        console.log(
          `[bridge-lyrics] translate-only unavailable for track=${String(latestSnapshot.trackId || "")}, falling back to full lyrics sync`,
        );
      }
      runLyricsSync(latestSnapshot, {
        force: false,
        preferredSource:
          typeof request.preferredSource === "string"
            ? request.preferredSource
            : "auto",
        immediateTranslation,
        translationLanguage: request.translationLanguage,
      });
    });
    attachBridgeVault(transport, getLyricsVaultStore);
    transport.on("vaultSaveRequested", ({ includeTranslations, reply } = {}) => {
      void saveCurrentTrackToVault({
        includeTranslations,
        refreshAfterSave: false,
      })
        .then((result) => {
          if (typeof reply === "function") {
            reply({
              type: "vault:save:result",
              ...result,
            });
          }
          if (result?.ok && latestSnapshot?.trackId) {
            runLyricsSync(latestSnapshot, {
              force: true,
              preferredSource: "local-vault",
            });
          }
        })
        .catch((error) => {
          if (typeof reply === "function") {
            reply({
              type: "vault:save:result",
              ok: false,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        });
    });
    transport.on("lyricsRefetchRequested", () => {
      if (!activeTrackId) {
        return;
      }
      if (activeLyricsRequest?.trackId === activeTrackId) {
        if (activeLyricsRequest.latestPacket) {
          publishLyricsPacket(activeLyricsRequest.latestPacket);
          return;
        }
        if (activeLyricsRequest.inFlight) {
          latestLyricsStatus = {
            ...latestLyricsStatus,
            lyricsStatus: "Still fetching synced lyrics on desktop...",
          };
          pushStatus({
            ...latestPlaybackStatus,
            ...latestLyricsStatus,
            commandStatus: latestCommandStatus,
          });
          return;
        }
      }
      const cachedLyrics = lyricsService.getCachedLyrics(activeTrackId);
      if (cachedLyrics) {
        publishLyricsPacket(cachedLyrics);
        return;
      }
      if (latestSnapshot?.trackId === activeTrackId) {
        runLyricsSync(latestSnapshot, {
          force: false,
          preferredSource: "auto",
        });
      } else {
        const message = "No cached lyrics available. Try fetching new lyrics.";
        publishLyricsPacket({
          trackId: activeTrackId,
          lyrics: [],
          source: "desktop-bridge",
          statusMessage: message,
        });
      }
    });
    transport.on("artworkRefetchRequested", () => {
      if (typeof detector.refetchArtwork === "function") {
        detector.refetchArtwork();
      }
    });
    transport.on("playbackCommand", (packet) => {
      if (!packet || typeof packet.type !== "string") {
        return;
      }
      if (packet.type === "playback:playPause") {
        latestCommandStatus = "Sending play/pause...";
        void playbackController
          .executeCommand(packet, () => latestSnapshot)
          .then(() => {
            latestCommandStatus = "Play/pause command sent.";
          })
          .catch((error) => {
            latestCommandStatus = `Play/pause failed: ${error.message}`;
          });
        return;
      }
      if (packet.type === "playback:resync") {
        latestCommandStatus = "Resyncing playback timer...";
        void playbackController
          .executeCommand(packet, () => latestSnapshot)
          .then(() => {
            latestCommandStatus = "Playback timer resync sent.";
          })
          .catch((error) => {
            latestCommandStatus = `Playback resync failed: ${error.message}`;
          });
        return;
      }
      if (packet.type === "playback:next") {
        latestCommandStatus = "Sending next track...";
        void playbackController
          .executeCommand(packet, () => latestSnapshot)
          .then(() => {
            latestCommandStatus = "Next track command sent.";
          })
          .catch((error) => {
            latestCommandStatus = `Next failed: ${error.message}`;
          });
        return;
      }
      if (packet.type === "playback:previous") {
        latestCommandStatus = "Sending previous track...";
        void playbackController
          .executeCommand(packet, () => latestSnapshot)
          .then(() => {
            latestCommandStatus = "Previous track command sent.";
          })
          .catch((error) => {
            latestCommandStatus = `Previous failed: ${error.message}`;
          });
        return;
      }
      if (packet.type === "playback:seek" || packet.type === "playback:seek:guarded") {
        const seekPositionMs = Math.max(
          0,
          Math.floor(Number(packet.positionMs || 0)),
        );
        const seekSnapshot = latestSnapshot;
        latestCommandStatus = `Seeking to ${seekPositionMs}ms...`;
        console.log(`[playback] seek requested -> ${seekPositionMs}ms`);
        void playbackController
          .executeCommand(packet, () => latestSnapshot)
          .then(() => {
            latestCommandStatus = `Seek command sent (${seekPositionMs}ms).`;
            console.log(`[playback] seek ok -> ${seekPositionMs}ms`);
            if (!latestSnapshot?.trackId || latestSnapshot.trackId !== seekSnapshot?.trackId ||
                latestSnapshot.activeDeviceId !== seekSnapshot.activeDeviceId ||
                latestSnapshot.playbackSessionId !== seekSnapshot.playbackSessionId) {
              return;
            }
            const forcedPacket = {
              ...latestSnapshot,
              positionMs: seekPositionMs,
              timestamp: Date.now(),
              capturedAtMs: Date.now(),
              controlSnapshot: false,
            };
            latestSnapshot = forcedPacket;
            latestPlaybackStatus = {
              ...latestPlaybackStatus,
              positionMs: seekPositionMs,
              lastPacketAt: forcedPacket.timestamp,
            };
            broadcastPlayback(forcedPacket, { force: true });
          })
          .catch((error) => {
            latestCommandStatus = `Seek failed: ${error.message}`;
            console.error(`[playback] seek failed -> ${error.message}`);
          });
      }
    });
  };
  for (const transport of bridgeTransports) {
    wireBridgeTransport(transport);
  }
  detector.on("error", (error) => pushStatus({ detectorError: error.message }));

  bridge.once("listening", () => {
    detector.start();
    pushStatus({ startedAt: Date.now() });
    console.log("[bridge-startup] Bridge ready");
  });
  bridge.start();
  relayBridge.start();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });

  let quitCleanupStarted = false;
  app.on("before-quit", (event) => {
    stopVaultRefresh();
      if (!quitCleanupStarted && ngrokRelayManager) {
        event.preventDefault();
        quitCleanupStarted = true;
        void ngrokRelayManager
          .stop()
          .catch((error) => {
            console.warn(`[ngrok] shutdown warning: ${error.message || error}`);
          })
          .finally(() => app.quit());
        return;
      }
      ipcMain.removeHandler("bridge:settings:get");
      ipcMain.removeHandler("bridge:settings:set");
      ipcMain.removeHandler("spotify:login");
      ipcMain.removeHandler("spotify:logout");
      ipcMain.removeHandler("spotify:status");
      ipcMain.removeHandler("spotify:desktop:show");
      ipcMain.removeHandler("bridge:lyrics:export-ttml");
      ipcMain.removeHandler("bridge:lyrics:vault:save");
      ipcMain.removeHandler("bridge:lyrics:vault:import-ttml");
      ipcMain.removeHandler("bridge:lyrics:vault:import");
      ipcMain.removeHandler("bridge:lyrics:vault:list");
      ipcMain.removeHandler("bridge:lyrics:vault:export");
      ipcMain.removeHandler("bridge:lyrics:export-lrc-red");
      ipcMain.removeHandler("bridge:lyrics:export-lrc-red:cancel");
      ipcMain.removeHandler("bridge:lyrics:export-identity");
      ipcMain.removeHandler("bridge:lyrics:vault:open-folder");
      ipcMain.removeHandler("ngrok:authenticate");
      ipcMain.removeHandler("ngrok:relay:start");
      ipcMain.removeHandler("ngrok:relay:stop");
      ipcMain.removeHandler("lyrics-view:current");
      ipcMain.removeAllListeners("lyrics-view:command");
      ipcMain.removeHandler("sync-studio:open");
      ipcMain.removeHandler("sync-studio:vault:save");
      ipcMain.removeHandler("sync-studio:export");
      ipcMain.removeHandler("sync-studio:gemini");
      clearInterval(statusTimer);
      detector.stop();
      containerSpotifyTokenWatcher?.stop();
      relayBridge.stop();
      bridge.stop();
      getLyricsVaultStore()?.close();
    });

  process.once("SIGINT", () => app.quit());
  process.once("SIGTERM", () => app.quit());
}).catch((error) => {
  console.error("[bridge-startup] Fatal startup error", error);
  app.quit();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
