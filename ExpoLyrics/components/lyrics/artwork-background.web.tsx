import { Image, StyleSheet, View } from 'react-native';

export function StaticArtworkBackground({ uri, fallback }: { uri: string; active: boolean; fallback: string }) {
  return <View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: fallback, overflow: 'hidden' }]}>
    {uri ? <Image source={{ uri }} blurRadius={48} resizeMode="cover" style={StyleSheet.absoluteFill} /> : null}
    {uri ? <View style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.28)' }]} /> : null}
  </View>;
}

// The web player keeps its static fallback without loading native Skia or CanvasKit.
export { ArtworkBackgroundFallback as ArtworkBackground } from './artwork-background-fallback';
