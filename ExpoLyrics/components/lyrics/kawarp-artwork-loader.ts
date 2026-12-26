import { colorCoverage, staticShade } from '../../lib/theme-colors';
import { AlphaType, ColorType, FilterMode, MipmapMode, Skia, type SkData, type SkImage } from '@shopify/react-native-skia';
import { createWorkletRuntime, runOnRuntimeAsync, type WorkletRuntime } from 'react-native-worklets';
import { blendKawarpTextures, makeKawarpEffects, makeKawarpFrame, makeKawarpTexture } from './kawarp-texture';

export type PreparedArtwork = {
  texture: SkImage; frame: SkImage; previousFrame: SkImage | null;
  effects: NonNullable<ReturnType<typeof makeKawarpEffects>>;
};
let runtime: WorkletRuntime | undefined;

function prepare(data: SkData, old: PreparedArtwork | null, progress: number, time: number,
  width: number, height: number, density: number): PreparedArtwork {
  'worklet';
  const effects = old?.effects ?? makeKawarpEffects();
  if (!effects) throw new Error('Cannot compile artwork background');
  const image = Skia.Image.MakeImageFromEncoded(data);
  if (!image) throw new Error('Cannot decode artwork background');
  let texture: SkImage;
  try { texture = makeKawarpTexture(image, effects); }
  finally { image.dispose(); }
  let frame: SkImage | null = null;
  try {
    frame = makeKawarpFrame(texture, effects.warp, time, width, height, density);
    const previousFrame = old ? progress < 1
      ? blendKawarpTextures(old.previousFrame, old.frame, progress)
      : makeKawarpFrame(old.texture, effects.warp, time, width, height, density) : null;
    return { texture, frame, previousFrame, effects };
  } catch (error) { frame?.dispose(); texture.dispose(); throw error; }
}

/** Decode, blur and rasterize on a worker; neither the RN nor UI runtime draws these surfaces. */
export function prepareKawarpArtwork(data: SkData, old: PreparedArtwork | null, progress: number,
  time: number, width: number, height: number, density: number) {
  runtime ??= createWorkletRuntime({ name: 'Artwork preparation', enableEventLoop: false });
  return runOnRuntimeAsync(runtime, prepare, data, old, progress, time, width, height, density);
}

// Static mode stops after the eight blur passes. Bake the shade into the small
// raster so a rotation only changes the native image's crop.
function sampleCover(image: SkImage) {
  'worklet';
  const size = 40;
  const surface = Skia.Surface.Make(size, size);
  if (!surface) return null;
  try {
    const canvas = surface.getCanvas();
    canvas.clear(Skia.Color('black'));
    canvas.drawImageRectOptions(image, Skia.XYWHRect(0,0,image.width(),image.height()),
      Skia.XYWHRect(0,0,size,size), FilterMode.Linear, MipmapMode.None);
    const pixels = canvas.readPixels(0, 0, {width:size, height:size, colorType:ColorType.RGBA_8888, alphaType:AlphaType.Unpremul});
    if (!pixels) return null;
    let r=0, g=0, b=0;
    for (let i=0; i<pixels.length; i+=4) {
      r+=pixels[i]; g+=pixels[i+1]; b+=pixels[i+2];
    }
    const coverage = colorCoverage(pixels);
    const thumbnail = coverage ? surface.makeImageSnapshot() : null;
    try {
      return {
        coverage,
        thumbnail: thumbnail ? 'data:image/png;base64,' + thumbnail.encodeToBase64() : null,
        background: [r,g,b].map(c => c/(size*size)),
      };
    } finally { thumbnail?.dispose(); }
  } finally { surface.dispose(); }
}

function staticFrame(data: SkData) {
  'worklet';
  const effects = makeKawarpEffects();
  if (!effects) throw new Error('Cannot prepare static background');
  const image = Skia.Image.MakeImageFromEncoded(data);
  if (!image) throw new Error('Cannot decode album cover');
  let blurred: SkImage;
  let sample: ReturnType<typeof sampleCover>;
  try {
    sample = sampleCover(image);
    blurred = makeKawarpTexture(image, effects);
  }
  finally { image.dispose(); }
  const surface = Skia.Surface.Make(blurred.width(), blurred.height());
  const paint = Skia.Paint();
  try {
    if (!surface) throw new Error('Cannot allocate static background');
    const canvas = surface.getCanvas();
    canvas.clear(Skia.Color('black'));
    paint.setAlphaf(sample ? staticShade(sample.background) : 0.72);
    canvas.drawImage(blurred, 0, 0, paint);
    const result = surface.makeImageSnapshot();
    try { return { sample, uri: 'data:image/png;base64,' + result.encodeToBase64() }; }
    finally { result.dispose(); }
  } finally {
    blurred.dispose();
    paint.dispose();
    surface?.dispose();
  }
}

// Retain the current album and the editor sample, including in-flight work.
const staticFrames = new Map<string, { frame: Promise<ReturnType<typeof staticFrame>>; controller: AbortController }>();

export function staticArtwork(uri: string) {
  const hit = staticFrames.get(uri);
  if (hit) {
    staticFrames.delete(uri);
    staticFrames.set(uri, hit);
    return hit.frame;
  }
  if (staticFrames.size >= 2) {
    const oldest = staticFrames.keys().next().value!;
    staticFrames.get(oldest)?.controller.abort();
    staticFrames.delete(oldest);
  }
  const controller = new AbortController();
  const frame = loadStaticArtwork(uri, controller).catch(error => {
    if (staticFrames.get(uri)?.controller === controller) staticFrames.delete(uri);
    throw error;
  });
  staticFrames.set(uri, { frame, controller });
  return frame;
}

async function loadStaticArtwork(uri: string, controller: AbortController) {
  const timer = setTimeout(() => controller.abort(), 15000);
  try {
    const response = uri.startsWith('data:') ? null : await fetch(uri, { signal: controller.signal });
    if (response && !response.ok) throw new Error('Cannot fetch album cover');
    const data = response
      ? Skia.Data.fromBytes(new Uint8Array(await response.arrayBuffer()))
      : Skia.Data.fromBase64(uri.slice(uri.indexOf(',') + 1));
    try {
      if (controller.signal.aborted) throw new Error('Artwork request expired');
      runtime ??= createWorkletRuntime({ name: 'Artwork preparation', enableEventLoop: false });
      return await runOnRuntimeAsync(runtime, staticFrame, data);
    } finally { data.dispose(); }
  } finally { clearTimeout(timer); }
}
