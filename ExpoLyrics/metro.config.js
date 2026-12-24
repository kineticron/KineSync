const path = require('node:path');
const { getDefaultConfig } = require('expo/metro-config');

const config = getDefaultConfig(__dirname);

// Both apps ship the same public Spicy Lyrics key from this shared config.
const sharedConfigDirectory = path.resolve(__dirname, '../DesktopBridge/src');
config.watchFolders = [...new Set([...config.watchFolders, sharedConfigDirectory])];

// Keep this wrapper explicit so react-native-loom's prebuild plugin leaves this file alone.
if ((process.env.KINESYNC_RENDERER ?? 'loom') === 'loom') {
  const { withLoom } = require('react-native-loom/integration/metro');
  module.exports = withLoom(config, __dirname);
} else {
  module.exports = config;
}
