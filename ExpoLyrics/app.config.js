// The isolated renderer lab omits playback/network providers, making matched
// renderer measurements possible even while unrelated native modules are under development.
module.exports = ({ config }) => {
  const renderer = process.env.KINESYNC_RENDERER ?? 'loom';
  if (renderer !== 'fabric' && renderer !== 'loom') {
    throw new Error('KINESYNC_RENDERER must be fabric or loom');
  }

  if (process.env.KINESYNC_ISOLATED_LYRICS_LAB === '1') {
    config = {
      ...config,
      experiments: { ...config.experiments, typedRoutes: false },
      plugins: config.plugins.map(plugin => plugin === 'expo-router'
        ? ['expo-router', { root: './scripts/native-lyrics-lab-app' }]
        : plugin),
    };
  }

  if (renderer === 'fabric') return config;

  return {
    ...config,
    plugins: [
      ...config.plugins,
      ['react-native-loom', { compileFromSource: true }],
      './plugins/with-android-loom-button-events',
    ],
  };
};
