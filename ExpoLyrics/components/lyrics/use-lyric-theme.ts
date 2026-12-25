import AsyncStorage from '@react-native-async-storage/async-storage';

import { useEffect, useState } from 'react';
import { contrast, decodeTheme, encodeTheme, defaultTheme, type Theme } from '@/lib/lyric-theme';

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

// The DC coefficient of a 1x1 BlurHash is the album's linear-light average.
const alphabet = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz#$%*+,-.:;=?@[]^_{|}~';
export function useAlbumColors(theme: Theme, uri: string) {
  const [sample, setSample] = useState<{ uri: string; rgb: number }>();
  const source = theme.highlight === 'album' || theme.accent === 'album' ? uri : '';
  useEffect(() => {
    if (!source) return;
    let live = true;
    import('expo-image')
      .then(({ Image }) => Image.generateBlurhashAsync(source, [1, 1]))
      .then((hash) => {
        if (!live || !hash) return;
        const rgb = [...hash.slice(2, 6)].reduce((value, c) => value * 83 + alphabet.indexOf(c), 0);
        setSample({ uri: source, rgb });
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [source]);
  function resolve(field: 'highlight' | 'accent', minimum: number) {
    if (theme[field] === 'native') return '#FFFFFF';
    if (theme[field] !== 'album') return theme[field];
    if (!sample || sample.uri !== source) return '#FFFFFF';
    const channels = [16, 8, 0].map((shift) => (sample!.rgb >> shift) & 255);
    for (let i = 0; i <= 20; i++) {
      const hex =
        '#' +
        channels
          .map((c) =>
            Math.round(c + ((255 - c) * i) / 20)
              .toString(16)
              .padStart(2, '0'),
          )
          .join('');
      if (contrast(hex, theme.tint === 'native' ? '#0A0B11' : theme.tint) >= minimum) return hex;
    }
    return '#ffffff';
  }
  return {
    ...theme,
    tint: theme.tint === 'native' ? '#0A0B11' : theme.tint,
    highlight: resolve('highlight', 10),
    accent: resolve('accent', 6),
  };
}
