import type { TextStyle } from 'react-native';

// UIKit uses the system typeface at each existing text style's weight.
export function useStaticFonts(): { lead: TextStyle; secondary: TextStyle } | undefined {
  return undefined;
}
