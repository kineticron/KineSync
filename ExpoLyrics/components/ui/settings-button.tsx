import { BlurView } from 'expo-blur';
import type { ComponentProps } from 'react';
import { StyleSheet, type StyleProp, type ViewStyle } from 'react-native';
import { MotionPressable } from '@/components/ui/motion-pressable';

type Props = Omit<ComponentProps<typeof MotionPressable>, 'style' | 'children'> & {
  children: React.ReactNode;
  style?: StyleProp<ViewStyle>;
};

export function SettingsButton({ children, style, ...props }: Props) {
  return (
    <MotionPressable
      accessibilityRole="button"
      {...props}
      style={({ pressed, hovered }) => [
        settingsButtonStyles.button,
        style,
        (pressed || hovered || props.accessibilityState?.selected) && settingsButtonStyles.highlight,
      ]}
    >
      <BlurView pointerEvents="none" intensity={34} tint="light" style={StyleSheet.absoluteFill} />
      {children}
    </MotionPressable>
  );
}

export const settingsButtonStyles = StyleSheet.create({
  button: {
    minHeight: 48,
    borderRadius: 24,
    overflow: 'hidden',
    borderWidth: 1,
    borderColor: 'rgba(255,255,255,0.16)',
    backgroundColor: 'rgba(255,255,255,0.1)',
    paddingVertical: 12,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  highlight: {
    backgroundColor: 'rgba(255,255,255,0.18)',
    borderColor: 'rgba(255,255,255,0.28)',
  },
  text: {
    flex: 1,
    color: '#FFFFFF',
    fontSize: 14,
    fontWeight: '600',
  },
});
