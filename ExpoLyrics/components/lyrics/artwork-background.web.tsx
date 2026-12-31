import { coverOpacity } from '@/lib/theme-colors';
import { Image, StyleSheet, View } from 'react-native';

export function StaticArtworkBackground({
  uri,
  fallback,
  staticStyle = 'cover',
  staticBlur = 60,
  staticDim = 50,
}: {
  uri: string;
  active: boolean;
  fallback: string;
  staticStyle?: 'cover' | 'solid';
  staticBlur?: number;
  staticDim?: number;
}) {
  const blurRadius = staticBlur === 60 && staticDim === 50 ? 48 : Math.round(staticBlur * 0.45);
  const dimAlpha = 1 - coverOpacity(undefined, staticDim);
  return (
    <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: fallback, overflow: 'hidden' }]}>
      {staticStyle !== 'solid' && uri ? (
        <Image source={{ uri }} blurRadius={blurRadius} resizeMode="cover" style={StyleSheet.absoluteFill} />
      ) : null}
      {staticStyle !== 'solid' && uri && dimAlpha > 0 ? (
        <View style={[StyleSheet.absoluteFill, { backgroundColor: `rgba(0,0,0,${dimAlpha.toFixed(3)})` }]} />
      ) : null}
    </View>
  );
}

// The web player keeps its static fallback without loading native Skia or CanvasKit.
export { ArtworkBackgroundFallback as ArtworkBackground } from './artwork-background-fallback';
