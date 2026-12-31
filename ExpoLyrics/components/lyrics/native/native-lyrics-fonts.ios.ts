import { createContext } from 'react';
import { Skia, type SkTypefaceFontProvider } from '@shopify/react-native-skia';

export const NativeLyricsFontContext = createContext<SkTypefaceFontProvider | null>(null);

let provider: SkTypefaceFontProvider | null = null;

// Skia resolves System through the platform font manager. Retain the same
// provider across concurrent packet layers, just as on Android.
export function useNativeLyricsFonts() {
  if (!provider) {
    const system = Skia.FontMgr.System();
    const fonts = Skia.TypefaceFontProvider.Make();
    for (const weight of [400, 700]) {
      const face = system.matchFamilyStyle('System', { weight, width: 5, slant: 0 });
      fonts.registerFont(face, 'KineSync Lyrics');
    }
    provider = fonts;
  }
  return provider;
}
