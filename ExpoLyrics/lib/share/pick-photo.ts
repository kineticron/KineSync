import { launchImageLibraryAsync } from 'expo-image-picker';

/**
 * Let the user choose a photo for the lyrics to sit on. Android's photo picker
 * and iOS's need no photo-library permission. Returns the photo's URI, or
 * null when the user backs out.
 */
export async function pickSharePhoto(): Promise<string | null> {
  const result = await launchImageLibraryAsync({ mediaTypes: 'images', quality: 1 });
  return result.canceled ? null : result.assets[0]?.uri ?? null;
}
