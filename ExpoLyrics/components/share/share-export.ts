import { AlphaType, ColorType, ImageFormat, Skia, type ImageInfo, type SkCanvas } from '@shopify/react-native-skia';
import { requireOptionalNativeModule } from 'expo';
import { Directory, File, Paths } from 'expo-file-system';
import { AppState, Platform } from 'react-native';
import { makeKawarpEffects, makeKawarpTexture } from '@/components/lyrics/kawarp-texture';
import type { ShareArt, ShareScene } from './share-scene';

const FPS = 30;
const BITRATE = 8_000_000;
type Encoder = {
  start(uri: string, size: number, fps: number, bitrate: number): Promise<void>;
  /** Copies the frame before it returns. */
  append(pixels: Uint8Array): void;
  ready(): Promise<void>;
  finish(): Promise<void>;
  cancel(): Promise<void>;
};

/** The cover and the same blurred texture the player makes its backgrounds from. */
export async function loadShareArt(uri: string): Promise<Omit<ShareArt, 'logo'>> {
  const effects = makeKawarpEffects();
  const warp = effects?.warp ?? null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  try {
    const data = uri.startsWith('data:') ? Skia.Data.fromBase64(uri.slice(uri.indexOf(',') + 1))
      : Skia.Data.fromBytes(new Uint8Array(await (await fetch(uri, { signal: controller.signal })).arrayBuffer()));
    // Android hands over the part it already has when a download is aborted.
    if (controller.signal.aborted) throw new Error('The cover took too long.');
    const cover = Skia.Image.MakeImageFromEncoded(data);
    return { cover, texture: cover && effects ? makeKawarpTexture(cover, effects) : null, warp };
  } catch {
    return { cover: null, texture: null, warp };
  } finally { clearTimeout(timer); }
}

function output(extension: string) {
  // The app someone shared to can still be reading a recent file.
  for (const old of new Directory(Paths.cache).list()) {
    if (Number(/^KineSync-(\d+)\.(png|mp4)$/.exec(old.name)?.[1]) < Date.now() - 3_600_000) old.delete();
  }
  return new File(Paths.cache, `KineSync-${Date.now()}.${extension}`);
}

export function exportPhoto(scene: ShareScene) {
  const surface = Skia.Surface.Make(scene.width, scene.height);
  if (!surface) throw new Error('There is not enough memory for this photo.');
  try {
    const canvas = surface.getCanvas();
    canvas.clear(Skia.Color('transparent'));
    scene.draw(canvas, 0);
    surface.flush();
    const image = surface.makeImageSnapshot();
    try {
      const file = output('png');
      file.writeSync(image.encodeToBytes(ImageFormat.PNG));
      return file;
    } finally { image.dispose(); }
  } finally { surface.dispose(); }
}

/** Draws every frame and encodes it without sound. Resolves to null when canceled. */
export async function exportVideo(scene: ShareScene, onProgress: (percent: number) => void, canceled: () => boolean) {
  const encoder = requireOptionalNativeModule<Encoder>('KineSyncVideoEncoder');
  if (!encoder) throw new Error('Update KineSync to share videos.');
  const size = scene.width;
  const surface = Skia.Surface.MakeOffscreen(size, size) ?? Skia.Surface.Make(size, size);
  if (!surface) throw new Error('There is not enough memory for this video.');
  // The fourth argument is a buffer to reuse. The published type leaves it out.
  const canvas = surface.getCanvas() as Omit<SkCanvas, 'readPixels'> & {
    readPixels(x: number, y: number, info: ImageInfo, into: Uint8Array): Uint8Array | null;
  };
  const info = { width: size, height: size, alphaType: AlphaType.Premul,
    colorType: Platform.OS === 'ios' ? ColorType.BGRA_8888 : ColorType.RGBA_8888 };
  const pixels = new Uint8Array(size * size * 4);
  const file = output('mp4');
  const frames = Math.ceil(scene.duration / 1000 * FPS);
  let finished = false;
  try {
    await encoder.start(file.uri, size, FPS, BITRATE);
    for (let frame = 0; frame < frames; frame++) {
      if (canceled()) return null;
      // Phones stop drawing and encoding for apps that are not on screen.
      if (AppState.currentState === 'background') throw new Error('Keep KineSync open until the video is ready.');
      scene.draw(canvas as SkCanvas, frame * 1000 / FPS);
      surface.flush();
      if (!canvas.readPixels(0, 0, info, pixels)) throw new Error('A video frame could not be drawn.');
      // One frame encodes while the next one is drawn.
      await encoder.ready();
      encoder.append(pixels);
      onProgress(Math.floor((frame + 1) / frames * 100));
    }
    await encoder.finish();
    finished = true;
    return file;
  } finally {
    surface.dispose();
    if (!finished) {
      await encoder.cancel().catch(() => {});
      if (file.exists) file.delete();
    }
  }
}
