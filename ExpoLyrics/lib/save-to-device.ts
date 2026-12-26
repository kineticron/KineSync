import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File } from 'expo-file-system';
import { Alert, Platform } from 'react-native';
import { shareAsync } from 'expo-sharing';

/**
 * Android keeps sharing (send to an app) and saving (a file in a folder) apart,
 * so exports there offer both. iOS's share sheet already has "Save to Files".
 */
export const CAN_SAVE_TO_DEVICE = Platform.OS === 'android';

const LAST_FOLDER_KEY = 'kinesync_last_save_folder_v1';

/**
 * Copy a file made in the app's cache into a folder the user picks; the picker
 * opens in the last folder used. A file of the same name there is replaced.
 * Returns the folder's name, or null when the user cancels.
 */
export async function saveFileToDevice(source: File, mimeType: string): Promise<string | null> {
  const lastFolder = await AsyncStorage.getItem(LAST_FOLDER_KEY).catch(() => null);
  let folder: Directory;
  try {
    folder = await Directory.pickDirectoryAsync(lastFolder ?? undefined);
  } catch {
    return null; // Cancelled.
  }
  await AsyncStorage.setItem(LAST_FOLDER_KEY, folder.uri).catch(() => {});
  const existing = folder.list().find((item) => item instanceof File && item.name.toLowerCase() === source.name.toLowerCase());
  const target = existing instanceof File ? existing : folder.createFile(source.name, mimeType);
  target.write(await source.bytes());
  return folder.name;
}

type Delivery = {
  /** Title of the Android choice. */
  title: string;
  /** Type shown to apps that receive the share. */
  shareMimeType: string;
  /** Type the saved file is created with. */
  saveMimeType: string;
  UTI?: string;
  dialogTitle?: string;
};

export async function shareFile(file: File, { shareMimeType, UTI, dialogTitle }: Delivery) {
  await shareAsync(file.uri, { mimeType: shareMimeType, UTI, dialogTitle });
}

/** Save with a confirmation, as the vault's bulk export does. */
export async function saveFile(file: File, { saveMimeType }: Delivery) {
  const folder = await saveFileToDevice(file, saveMimeType);
  if (folder) Alert.alert('Saved', `${file.name} is in ${folder}.`);
}

/** On Android, ask whether to save the file or share it; elsewhere, share it. */
export function saveOrShareFile(file: File, delivery: Delivery): Promise<void> {
  if (!CAN_SAVE_TO_DEVICE) return shareFile(file, delivery);
  return new Promise((resolve, reject) => {
    const settle = (work: () => Promise<void>) => () => { work().then(resolve, reject); };
    Alert.alert(delivery.title, file.name, [
      { text: 'Cancel', style: 'cancel', onPress: () => resolve() },
      { text: 'Share', onPress: settle(() => shareFile(file, delivery)) },
      { text: 'Save to files', onPress: settle(() => saveFile(file, delivery)) },
    ], { cancelable: true, onDismiss: () => resolve() });
  });
}
