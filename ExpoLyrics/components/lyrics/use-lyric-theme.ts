import AsyncStorage from '@react-native-async-storage/async-storage';

import { useEffect, useState } from 'react';
import { brightReveal, readableSwatch, type coverPalette } from '@/lib/theme-colors';
import { rendererTheme, decodeTheme, encodeTheme, defaultTheme, type Theme } from '@/lib/lyric-theme';

const key = 'kinesync_theme';

export function useLyricTheme(style: Theme['style']) {
  const [theme, setTheme] = useState(defaultTheme);
  const [changed, setChanged] = useState(false);
  useEffect(() => {
    if (changed) return;
    let live = true;
    AsyncStorage.getItem(key)
      .then((code) => {
        if (live && code) setTheme(decodeTheme(code));
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [changed]);
  return {
    theme: { ...theme, style },
    async save(next: Theme) {
      await AsyncStorage.setItem(key, encodeTheme(next));
      setChanged(true);
      setTheme(next);
    },
  };
}

type Sample = { uri: string; palette: ReturnType<typeof coverPalette>; background: number[] };
export function useAlbumColors(theme: Theme, uri: string, preview = false) {
  const [sample, setSample] = useState<Sample>();
  const source = preview || theme.highlight === 'album' || theme.accent === 'album' ? uri : '';
  useEffect(() => {
    if (!source) return;
    let live = true;
    void import('./kawarp-artwork-loader')
      .then(({ staticArtwork }) => (live ? staticArtwork(source) : null))
      .then((result) => {
        if (live && result?.sample) setSample({ uri: source, ...result.sample });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [source]);
  const current = sample?.uri === source ? sample : undefined;
  function resolve(field: 'highlight' | 'accent') {
    if (theme[field] === 'native') return '#FFFFFF';
    if (theme[field] !== 'album') return theme[field];
    if (!current?.palette) return '#F8F7F2';
    return readableSwatch(current.palette[field], current.background, theme.dynamic, theme.overlay, field);
  }
  const highlight = brightReveal(resolve('highlight'));
  return {
    ...theme,
    renderer: rendererTheme(theme, highlight),
    tint: theme.tint === 'native' ? '#0A0B11' : theme.tint,
    coverBackground: current?.background,
    highlight,
    accent: resolve('accent'),
  };
}
