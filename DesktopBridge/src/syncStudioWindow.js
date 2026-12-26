"use strict";

const fs = require("node:fs");
const path = require("node:path");

const STUDIO_MIN_WIDTH = 760;
const STUDIO_MIN_HEIGHT = 560;
const STUDIO_DEFAULT = { width: 1100, height: 780 };
const STATE_FILE = "sync-studio-window.json";
/** The most a Sync Studio file may be (a TTML or LRC of a whole song is far smaller). */
const MAX_EXPORT_BYTES = 4 * 1024 * 1024;
const EXPORT_FORMATS = {
  ttml: { title: "Export as TTML", filters: [{ name: "TTML lyrics", extensions: ["ttml"] }] },
  lrc: { title: "Export as LRC", filters: [{ name: "LRC lyrics", extensions: ["lrc"] }] },
};

/** Saved bounds are used only while they still show on a screen. */
function studioBounds(bounds, displays) {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return null;
  const onScreen = displays.some(({ workArea: area }) =>
    bounds.x < area.x + area.width - 80 && bounds.x + bounds.width > area.x + 80 &&
    bounds.y < area.y + area.height - 40 && bounds.y + bounds.height > area.y);
  return onScreen ? {
    x: Math.round(bounds.x), y: Math.round(bounds.y),
    width: Math.max(STUDIO_MIN_WIDTH, Math.round(bounds.width)), height: Math.max(STUDIO_MIN_HEIGHT, Math.round(bounds.height)),
  } : null;
}

/** A file name from the song: "Artist - Title.ext", without characters Windows refuses. */
function studioFileName({ title = "", artist = "" } = {}, extension) {
  const clean = (value) => String(value || "").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  const name = [clean(artist), clean(title)].filter(Boolean).join(" - ") || "Sync Studio";
  return `${name.slice(0, 120)}.${extension}`;
}

/** A Sync Studio track, made safe for the vault: strings and a duration only. */
function studioTrack(track = {}) {
  const text = (value, max = 500) => String(value ?? "").trim().slice(0, max);
  const title = text(track.title) || "Untitled";
  return {
    id: text(track.id) || `sync-studio:${title}:${text(track.artist)}`.toLowerCase(),
    title, artist: text(track.artist), album: text(track.album),
    durationMs: Math.max(0, Number(track.durationMs) || 0),
    spotifyTrackId: /^[A-Za-z0-9]{22}$/.test(text(track.spotifyTrackId)) ? text(track.spotifyTrackId) : "",
  };
}

/**
 * Sync Studio in its own window (sync-studio.html). The page runs the app's
 * own Sync Studio logic (sync-studio/sync-studio-shared.js, built from the
 * phone app) and gets the same playback packets as the lyrics view. The window
 * remembers where it was. Saving goes to the desktop vault (and from there to
 * the phone by vault sync); exporting writes a TTML or LRC file the user picks.
 */
function createSyncStudioWindow({ BrowserWindow, screen, dialog, userDataPath, preloadPath, htmlPath, iconPath }) {
  const stateFile = path.join(userDataPath, STATE_FILE);
  let window = null;
  const readState = () => {
    try { return JSON.parse(fs.readFileSync(stateFile, "utf8")) || {}; } catch { return {}; }
  };
  const writeState = (change) => {
    try { fs.writeFileSync(stateFile, JSON.stringify({ ...readState(), ...change })); } catch { /* only a convenience */ }
  };

  const open = () => {
    if (window && !window.isDestroyed()) {
      if (window.isMinimized()) window.restore();
      window.show();
      window.focus();
      return window;
    }
    const saved = studioBounds(readState().bounds, screen ? screen.getAllDisplays() : []);
    window = new BrowserWindow({
      ...(saved || STUDIO_DEFAULT),
      minWidth: STUDIO_MIN_WIDTH,
      minHeight: STUDIO_MIN_HEIGHT,
      backgroundColor: "#0A0B11",
      title: "Sync Studio",
      icon: iconPath,
      autoHideMenuBar: true,
      webPreferences: {
        preload: preloadPath,
        backgroundThrottling: false,
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: true,
        webSecurity: true,
      },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    window.webContents.on("will-navigate", (event, url) => {
      if (!String(url || "").startsWith("file://")) event.preventDefault();
    });
    const remember = () => {
      if (window && !window.isDestroyed() && !window.isMinimized() && !window.isFullScreen?.()) writeState({ bounds: window.getBounds() });
    };
    window.on("resized", remember);
    window.on("moved", remember);
    window.on("close", remember);
    window.on("closed", () => { window = null; });
    window.loadFile(htmlPath);
    return window;
  };

  const isStudio = (sender) => Boolean(window && !window.isDestroyed() && sender === window.webContents);

  /** Ask where to save, then write the file. */
  const exportFile = async ({ format, body, track } = {}) => {
    const kind = EXPORT_FORMATS[format];
    if (!kind) return { ok: false, error: "Unknown export format." };
    const text = String(body ?? "");
    if (!text.trim()) return { ok: false, error: "Nothing to export yet: sync at least one line first." };
    if (Buffer.byteLength(text, "utf8") > MAX_EXPORT_BYTES) return { ok: false, error: "The file is too large to export." };
    const result = await dialog.showSaveDialog(window, {
      title: kind.title,
      defaultPath: studioFileName(track, format),
      filters: [...kind.filters, { name: "All files", extensions: ["*"] }],
    });
    if (result.canceled || !result.filePath) return { ok: false, canceled: true };
    await fs.promises.writeFile(result.filePath, text, "utf8");
    return { ok: true, filePath: result.filePath };
  };

  return {
    open,
    close() { if (window && !window.isDestroyed()) window.close(); },
    isOpen: () => Boolean(window && !window.isDestroyed()),
    /** The window's page, if open (to send it playback). */
    webContents: () => (window && !window.isDestroyed() ? window.webContents : null),
    isStudio,
    exportFile,
  };
}

module.exports = { createSyncStudioWindow, studioBounds, studioFileName, studioTrack, STUDIO_MIN_WIDTH, STUDIO_MIN_HEIGHT, MAX_EXPORT_BYTES };
