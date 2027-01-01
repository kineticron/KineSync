import MaskedView from '@react-native-masked-view/masked-view';
import { requireNativeViewManager } from 'expo-modules-core';
import type { ReactElement, ReactNode } from 'react';
import { Platform, StyleSheet, View, type ViewProps } from 'react-native';

// MaskedView paints its mask into a full size bitmap on Android, again for every frame the
// controls move. The native view reads the mask's two parts and fades only the soft one.
// It finds its children by position, so the lyrics stay one view.
const EdgeFadeView = Platform.OS === 'android'
  ? requireNativeViewManager<ViewProps>('KineSyncRustLyrics', 'EdgeFadeView') : null;

/** `mask` holds an opaque part followed by a soft part that ends the lyrics. */
export function LyricsEdgeFade({ mask, children }: { mask: ReactElement; children: ReactNode }) {
  return EdgeFadeView
    ? <EdgeFadeView pointerEvents="box-none" style={StyleSheet.absoluteFill}>
        {mask}
        <View pointerEvents="box-none" collapsable={false} style={StyleSheet.absoluteFill}>{children}</View>
      </EdgeFadeView>
    : <MaskedView pointerEvents="box-none" style={StyleSheet.absoluteFill} maskElement={mask}>{children}</MaskedView>;
}
