const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('bridgeStatus', {
  onStatus(callback) {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('bridge:status', listener);
    return () => ipcRenderer.off('bridge:status', listener);
  },
});

contextBridge.exposeInMainWorld('bridgeAPI', {
  getSettings() {
    return ipcRenderer.invoke('bridge:settings:get');
  },
  saveSettings(patch) {
    return ipcRenderer.invoke('bridge:settings:set', patch);
  },
  startNgrokRelay(options) {
    return ipcRenderer.invoke('ngrok:relay:start', options);
  },
  stopNgrokRelay() {
    return ipcRenderer.invoke('ngrok:relay:stop');
  },
  authenticateNgrok(token) {
    return ipcRenderer.invoke('ngrok:authenticate', token);
  },
  renderQrCode(text) {
    return ipcRenderer.invoke('bridge:qr:render', String(text || ''));
  },
});

contextBridge.exposeInMainWorld('bridgeSettings', {
  get() {
    return ipcRenderer.invoke('bridge:settings:get');
  },
  set(patch) {
    return ipcRenderer.invoke('bridge:settings:set', patch);
  },
});

contextBridge.exposeInMainWorld('spotifyAuth', {
  login() {
    return ipcRenderer.invoke('spotify:login');
  },
  logout() {
    return ipcRenderer.invoke('spotify:logout');
  },
  getStatus() {
    return ipcRenderer.invoke('spotify:status');
  },
  showDesktopApp() {
    return ipcRenderer.invoke('spotify:desktop:show');
  },
});

contextBridge.exposeInMainWorld('bridgeLyrics', {
  exportTtml() {
    return ipcRenderer.invoke('bridge:lyrics:export-ttml');
  },
  exportIdentity() {
    return ipcRenderer.invoke('bridge:lyrics:export-identity');
  },
  exportLrcRed(options = {}) {
    return ipcRenderer.invoke('bridge:lyrics:export-lrc-red', options);
  },
  cancelLrcRedExport(requestId) {
    return ipcRenderer.invoke('bridge:lyrics:export-lrc-red:cancel', { requestId });
  },
  saveToVault(options = {}) {
    return ipcRenderer.invoke('bridge:lyrics:vault:save', options);
  },
  importToVault(options = {}) {
    return ipcRenderer.invoke('bridge:lyrics:vault:import', options);
  },
  importTtmlToVault(options = {}) {
    return ipcRenderer.invoke('bridge:lyrics:vault:import', options);
  },
  listVaultEntries() {
    return ipcRenderer.invoke('bridge:lyrics:vault:list');
  },
  exportVaultEntry(vaultId, format = 'ttml') {
    return ipcRenderer.invoke('bridge:lyrics:vault:export', { vaultId, format });
  },
  openVaultFolder() {
    return ipcRenderer.invoke('bridge:lyrics:vault:open-folder');
  },
});

// Sync Studio (sync-studio.html): the song as the lyrics view gets it, its
// playback commands, and saving or exporting a sync.
contextBridge.exposeInMainWorld('bridgeSyncStudio', {
  open() {
    return ipcRenderer.invoke('sync-studio:open');
  },
  getCurrent() {
    return ipcRenderer.invoke('lyrics-view:current');
  },
  command(packet) {
    ipcRenderer.send('lyrics-view:command', packet);
  },
  onPlayback(callback) {
    const listener = (_event, packet) => callback(packet);
    ipcRenderer.on('lyrics-view:playback', listener);
    return () => ipcRenderer.off('lyrics-view:playback', listener);
  },
  onLyrics(callback) {
    const listener = (_event, packet) => callback(packet);
    ipcRenderer.on('lyrics-view:lyrics', listener);
    return () => ipcRenderer.off('lyrics-view:lyrics', listener);
  },
  saveToVault(track, lyrics) {
    return ipcRenderer.invoke('sync-studio:vault:save', { track, lyrics });
  },
  exportFile(options) {
    return ipcRenderer.invoke('sync-studio:export', options);
  },
  // "Ask Gemini": the request goes out from the main process, with the bridge's key.
  gemini(model, body) {
    return ipcRenderer.invoke('sync-studio:gemini', { model, body });
  },
});
