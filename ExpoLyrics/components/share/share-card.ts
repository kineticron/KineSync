import { ImageFormat, Skia, TextAlign, type SkImage, type SkPicture, type SkTypefaceFontProvider } from '@shopify/react-native-skia';
import { sceneSize, stickerRect, type StickerPlacement } from '@/lib/share/sticker-placement';
import type { shareRows } from '@/lib/share/selection';

type CardOptions = {
  fonts: SkTypefaceFontProvider;
  rows: ReturnType<typeof shareRows>;
  translated: boolean;
  details: string;
  align: TextAlign;
  color: string;
  backing: string;
  size: number;
};

export function prepareCard({ fonts, rows, translated, details, align, color, backing, size }: CardOptions) {
  const width = 1080;
  const pad = 72;
  let y = pad;
  const blocks = [];
  function paragraph(text: string, fontSize: number, weight: number) {
    const builder = Skia.ParagraphBuilder.Make({
      textAlign: align,
      textStyle: { fontFamilies: ['KineSync Lyrics'], fontSize, fontStyle: { weight }, color: Skia.Color(color) },
    }, fonts);
    const block = builder.addText(text).build();
    block.layout(width - pad * 2);
    // JsiSkParagraphBuilder in @shopify/react-native-skia 2.14.0 has no dispose(); GC frees _builder.
    return block;
  }
  for (const row of rows) {
    const main = paragraph(row.text, size, 700);
    blocks.push({ block: main, y });
    y += main.getHeight();
    if (translated && row.translation) {
      const translation = paragraph(row.translation, size * 0.68, 400);
      blocks.push({ block: translation, y: y + 6 });
      y += translation.getHeight() + 6;
    }
    y += 26;
  }
  if (details) {
    const caption = paragraph(details, 36, 400);
    blocks.push({ block: caption, y: y + 24 });
    y += caption.getHeight() + 24;
  }
  const height = Math.ceil(y + pad - (details ? 0 : 26));
  if (height > 1920) return null;
  const recorder = Skia.PictureRecorder();
  const canvas = recorder.beginRecording(Skia.XYWHRect(0, 0, width, height));
  if (backing) {
    const fill = Skia.Paint();
    fill.setColor(Skia.Color(backing));
    canvas.drawRect(Skia.XYWHRect(0, 0, width, height), fill);
  }
  for (const { block, y: top } of blocks) block.paint(canvas, pad, top);
  return { width, height, picture: recorder.finishRecordingAsPicture() };
}

export function composePhoto(card: NonNullable<ReturnType<typeof prepareCard>>, photo: SkImage, placement: StickerPlacement) {
  const scene = sceneSize({ width: photo.width(), height: photo.height() }, { width: 1080, height: 1920 });
  const bounds = Skia.XYWHRect(0, 0, scene.width, scene.height);
  const recorder = Skia.PictureRecorder();
  const canvas = recorder.beginRecording(bounds);
  canvas.drawImageRect(photo, Skia.XYWHRect(0, 0, photo.width(), photo.height()), bounds, Skia.Paint());
  const rect = stickerRect(placement, scene, card);
  canvas.translate(rect.x, rect.y);
  canvas.scale(rect.width / card.width, rect.height / card.height);
  canvas.drawPicture(card.picture);
  return { ...scene, picture: recorder.finishRecordingAsPicture() };
}

export function encodePicture(frame: { width: number; height: number; picture: SkPicture }) {
  const surface = Skia.Surface.Make(frame.width, frame.height);
  if (!surface) throw new Error('Could not allocate a picture.');
  try {
    const canvas = surface.getCanvas();
    canvas.clear(Skia.Color('transparent'));
    canvas.drawPicture(frame.picture);
    surface.flush();
    const image = surface.makeImageSnapshot();
    try {
      return image.encodeToBytes(ImageFormat.PNG);
    } finally {
      image.dispose();
    }
  } finally {
    surface.dispose();
  }
}
