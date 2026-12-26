import { NativeModule, requireOptionalNativeModule } from 'expo';
import { PermissionsAndroid, Platform } from 'react-native';

declare class VideoEncoderModule extends NativeModule<{ onCancelRequested: () => void }> {
  start(path: string, width: number, height: number, fps: number, bitRate: number): void;
  addFrame(pixels: Uint8Array): void;
  finish(): string;
  cancel(): void;
  // Added with background videos: missing in older builds, so each is checked before use.
  startBackground?(title: string): void;
  updateBackground?(fraction: number): void;
  finishBackground?(title: string, message: string): void;
  nextStep?(): Promise<void>;
}

/** modules/kinesync-video-encoder: MediaCodec on Android, AVAssetWriter on iOS. */
const native = Platform.OS === 'android' || Platform.OS === 'ios' ? requireOptionalNativeModule<VideoEncoderModule>('KineSyncVideoEncoder') : null;
/** Byte order the encoder takes frames in (Skia reads either directly). */
export const videoFrameOrder = Platform.OS === 'ios' ? 'bgra' : 'rgba';

export const canMakeVideo = () => native != null;

export function startVideo(path: string, width: number, height: number, fps: number, bitRate: number) {
  if (!native) throw new Error('Video sharing is not available on this device yet.');
  native.start(path, width, height, fps, bitRate);
}
export const addVideoFrame = (pixels: Uint8Array) => native?.addFrame(pixels);
export const finishVideo = () => native?.finish() ?? '';
export const cancelVideo = () => native?.cancel();

/**
 * Keep KineSync going while a video is made in the background: on Android a
 * foreground service with a progress notification and Cancel, on iOS the
 * short extra time iOS allows. Builds without it simply stop in the background.
 */
export const canWorkInBackground = () => typeof native?.startBackground === 'function';
export function startBackgroundWork(title: string) {
  try { native?.startBackground?.(title); } catch { /* the video is still made while the app is open */ }
}
export const updateBackgroundWork = (fraction: number) => { try { native?.updateBackground?.(fraction); } catch { /* only the notification */ } };
/** `message` empty: cancelled or failed, so nothing is shown afterwards. */
export const finishBackgroundWork = (title = '', message = '') => { try { native?.finishBackground?.(title, message); } catch { /* only the notification */ } };
/** Cancel tapped in the notification (or iOS's extra time ran out). */
export function onBackgroundCancel(listener: () => void) {
  const subscription = native?.addListener?.('onCancelRequested', listener);
  return () => subscription?.remove();
}
/**
 * Step aside for the rest of the app. Timers stop while React Native is in the
 * background, so there a native call (which needs no timer) does it instead.
 */
export function nextStep(inBackground: boolean) {
  if (inBackground && native?.nextStep) return native.nextStep();
  return new Promise<void>((resolve) => setTimeout(resolve, 0));
}

let askedForNotifications = false;
/** Android 13 and later: ask once to show the progress notification. Never blocks the video. */
export async function allowProgressNotifications() {
  if (Platform.OS !== 'android' || Number(Platform.Version) < 33 || askedForNotifications || !canWorkInBackground()) return;
  askedForNotifications = true;
  const permission = PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS;
  try {
    if (!(await PermissionsAndroid.check(permission))) await PermissionsAndroid.request(permission);
  } catch { /* the pill in the app still shows the progress */ }
}
