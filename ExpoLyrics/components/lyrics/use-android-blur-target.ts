import { useMemo, useState, type ComponentRef } from 'react';
import { Platform, type View } from 'react-native';

// Expo compares previous and current blurTarget.current. A mutable ref makes
// both point at the latest node, so publish a new snapshot on each attachment.
export function useAndroidBlurTarget() {
  const [node, setNode] = useState<ComponentRef<typeof View> | null>(null);
  const supported = Platform.OS === 'android' && Number(Platform.Version) >= 31;
  const target = useMemo(() => supported && node ? { current: node } : undefined, [node, supported]);
  return { ref: supported ? setNode : undefined, target };
}
