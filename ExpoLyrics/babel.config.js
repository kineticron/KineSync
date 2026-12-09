module.exports = api => {
  const useLoom = api.cache.using(() => process.env.KINESYNC_RENDERER === 'loom');

  return {
    presets: ['babel-preset-expo'],
    plugins: useLoom ? ['react-native-loom/babel'] : [],
  };
};
