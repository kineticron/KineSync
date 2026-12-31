import { useFonts } from 'expo-font';

const faces = {
  'KineSync-Inter-Regular': require('../../../assets/fonts/InterDisplay-Regular.otf'),
  'KineSync-Inter-Bold': require('../../../assets/fonts/InterDisplay-Bold.otf'),
};

export function useStaticFonts() {
  const [loaded] = useFonts(faces);
  return loaded ? {
    lead: { fontFamily: 'KineSync-Inter-Bold', fontWeight: 'normal' as const },
    secondary: { fontFamily: 'KineSync-Inter-Regular', fontWeight: 'normal' as const },
  } : undefined;
}
