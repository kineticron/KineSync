import AsyncStorage from '@react-native-async-storage/async-storage';

import { useEffect, useState } from 'react';
import { brightReveal, albumSwatch, coverPalette, type colorCoverage } from '@/lib/theme-colors';
import { rendererTheme, decodeStoredTheme, encodeTheme, defaultTheme, type Theme } from '@/lib/lyric-theme';

const key = 'kinesync_theme';
// Setup and the mounted player can both own an editor.
const subscribers = new Set<(next: Theme) => void>();

export function useLyricTheme(style: Theme['style']) {
  const [theme, setTheme] = useState(defaultTheme);

  useEffect(() => {
    let live = true;
    const receive = (next: Theme) => {
      live = false;
      setTheme(next);
    };
    subscribers.add(receive);
    AsyncStorage.getItem(key)
      .then((code) => {
        if (live && code) setTheme(decodeStoredTheme(code));
      })
      .catch(() => {});
    return () => {
      subscribers.delete(receive);
      live = false;
    };
  }, []);
  return {
    theme: { ...theme, style },
    async save(next: Theme) {
      await AsyncStorage.setItem(key, encodeTheme(next));
      subscribers.forEach(receive => receive(next));
    },
  };
}

type Sample = { uri: string; palette: ReturnType<typeof coverPalette>; background: number[] };
type Cover = { thumbnail: string | null; coverage: ReturnType<typeof colorCoverage>; background: number[] };
const palettes = new WeakMap<Cover, Promise<Sample['palette']>>();
function albumPalette(cover: Cover) {
  const { thumbnail, coverage } = cover;
  if (!thumbnail || !coverage) return null;
  const cached = palettes.get(cover);
  if (cached) return cached;
  const result = import('react-native-image-colors')
    .then(({ getColors }) => getColors(thumbnail, { fallback: '#FFFFFF', quality: 'highest' }))
    .then(colors => coverPalette(colors, coverage))
    .catch(() => {
      palettes.delete(cover);
      return null;
    });
  palettes.set(cover, result);
  return result;
}

export function useAlbumColors(theme: Theme, uri: string, preview = false) {
  const match = theme.highlight === 'album' || theme.accent === 'album';
  const sample = useAlbumSample(preview || match ? uri : '', match);
  return resolveAlbumColors(theme, sample);
}

export function useAlbumSample(source: string, match = true) {
  const [sample, setSample] = useState<Sample>();
  useEffect(() => {
    if (!source) return;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    async function load(attempt: number) {
      try {
        const { staticArtwork } = await import('./kawarp-artwork-loader');
        if (!live) return;
        const { sample } = await staticArtwork(source);
        if (!live) return;
        if (!sample) {
          if (attempt < 2) timer = setTimeout(() => load(attempt + 1), 500);
          return;
        }
        const palette = match ? await albumPalette(sample) : null;
        if (!live) return;
        if (match && sample.coverage && !palette && attempt < 2) {
          palettes.delete(sample);
          timer = setTimeout(() => load(attempt + 1), 500);
          return;
        }
        // A native picker that keeps failing still leaves the cover's own main hue.
        setSample({ uri: source, background: sample.background, palette: palette ?? coverPalette(null, sample.coverage) });
      } catch {
        if (live && attempt < 2) timer = setTimeout(() => load(attempt + 1), 500);
      }
    }
    void load(0);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [source, match]);
  return sample?.uri === source ? sample : undefined;
}

export function resolveAlbumColors(theme: Theme, current?: Sample) {
  function resolve(field: 'highlight' | 'accent') {
    if (theme[field] === 'native') return '#FFFFFF';
    if (theme[field] !== 'album') return theme[field];
    if (!current) return '#FFFFFF';
    return albumSwatch(
      current.palette,
      current.background,
      theme.dynamic,
      theme.overlay,
      field,
      theme.staticStyle,
      theme.staticDim,
      theme.tint === 'native' ? '#0A0B11' : theme.tint,
    );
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
