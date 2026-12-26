/**
 * The share card, drawn with Skia's imperative API so the same code paints the
 * on-screen preview, the PNG and every video frame. Layout and the static
 * parts (blurred artwork, header, footer) are made once in `prepareCard`;
 * `drawCard` only paints the lyrics for a given song time.
 *
 * The card is as tall as its content (header, lyrics, footer), up to 9:16.
 * Animated videos draw each word with the player's Spicy motion (lift, scale,
 * glow, letter waves on held words), stepped frame by frame.
 *
 * Options, each independent of the share screen's controls: a clear
 * background (just the lyrics, to lay over a photo or save as a transparent
 * PNG), the cover-and-title header on or off, and in videos lines that stay
 * or that scroll away once sung.
 */
import {
  BlendMode, ClipOp, Skia, TextAlign, TileMode,
  type SkCanvas, type SkImage, type SkParagraph, type SkTypefaceFontProvider,
} from '@shopify/react-native-skia';
import { createGlyphPaints, drawVoice, shapeGlyphWords, type PictureWord, type ShapedGlyphWord } from '@/components/lyrics/native/native-glyph-picture';
import { buildNativeVoice, type NativePaintWord, type NativeVoice } from '@/components/lyrics/native/native-lyrics-model';
import { clamp01 } from '@/components/lyrics/native/reference-motion';
import { advanceReferenceWordMotion, initialWordSpringState, type WordSpringState } from '@/components/lyrics/native/reference-word-motion';
import { wrapSpicyText } from '@/components/lyrics/native/spicy-native-layout';
import { lineGlow, lineRelease, wordProgress, type ShareLine } from '@/lib/share/share-timeline';
import type { LyricSyllable } from '@/types/bridge';

export type ShareCardInput = {
  width: number;
  /** The tallest the card may be (9:16); it is only as tall as its content. */
  maxHeight: number;
  art: SkImage | null;
  logo: SkImage | null;
  title: string;
  artist: string;
  lines: ShareLine[];
  fonts: SkTypefaceFontProvider;
  /** 'picture': every line lit. 'video': the lines stay put and light up word by word, top to bottom. */
  mode: 'picture' | 'video';
  /** Video only: words move like the player's Spicy lyrics instead of a plain highlight. */
  animated?: boolean;
  /** No blurred-artwork background: the lyrics alone, with a soft shadow to stay readable on any picture. */
  clear?: boolean;
  /** The header with the cover art, title and artist. Default on. */
  details?: boolean;
  /**
   * Video only: 'stay' keeps every line on the card; 'scroll' moves each sung
   * line up and away, as the player does, showing the current line and the
   * whole lines after it that fit in four rows.
   */
  flow?: ShareFlow;
  /**
   * Video only: show just the current line and the next one or two (as many
   * as fit in about three rows). Lines move up as they are sung and the next
   * fade in, so the lyrics take little room, on a photo especially.
   */
  nextOnly?: boolean;
  /** Where the lyrics, the header and the logo sit across the card. Default left. */
  align?: ShareAlign;
  /**
   * With a clear background: the colour of the lyrics, title, artist and app
   * name (a CSS colour, white by default). Covers and the logo keep their own
   * colours. Dark colours get a light glow instead of a dark shadow.
   */
  textColor?: string;
  /**
   * The lyrics' size as a share of the usual (1). Bigger lyrics wrap sooner
   * and make the card taller; the card still shrinks them to fit if needed.
   */
  textScale?: number;
};
export type ShareFlow = 'stay' | 'scroll';
export type ShareAlign = 'left' | 'center' | 'right';

/** A voice (main line or ad-lib) shaped like the player's Spicy renderer, with its word springs. */
type AnimatedVoice = {
  words: ShapedGlyphWord[];
  states: WordSpringState[];
  lastTime: number;
  /** drawVoice's reusable paints, one set per voice like each picture in the player. */
  paints: ReturnType<typeof createGlyphPaints>;
  start: number;
  end: number;
  fontSize: number;
  background: boolean;
  height: number;
};
type PreparedLine = {
  line: ShareLine;
  main: SkParagraph;
  voice?: AnimatedVoice;
  adLibVoice?: { voice: AnimatedVoice; y: number };
  extras: { paragraph: SkParagraph; y: number }[];
  top: number;
  height: number;
};
export type PreparedCard = {
  width: number;
  height: number;
  mode: 'picture' | 'video';
  background: SkImage;
  /** The lyrics area: where lines are painted, and where scrolled lines are cut off. */
  area: { top: number; left: number; height: number };
  items: PreparedLine[];
  clear: boolean;
  textColor: string;
  flow: ShareFlow;
  nextOnly: boolean;
  /** Next lines only, and scrolling lines: only a few lines show at a time. */
  windowed: boolean;
  /** When windowed: for each line, the last line shown with it. */
  windowEnds: number[];
};

const FAMILY = ['SF Pro Display'];
const DIM = 0.3;
const CLEAR_DIM = 0.5;
/** A line already sung stays half lit, so the highlight reads as moving down the card. */
const SUNG = 0.6;
/** drawVoice's AMLL-only inputs; the Spicy path does not read them. */
const LINE_MOTION = { scale: 1, velocity: 0, bright: 1, dark: 0.4 };
const FLOAT_CLOCK = { active: false, releasePosition: -1, elapsed: 0 };

function paragraph(fonts: SkTypefaceFontProvider, text: string, width: number, size: number, weight: number,
  color = 'white', { maxLines, align = TextAlign.Left }: { maxLines?: number; align?: TextAlign } = {}) {
  const built = Skia.ParagraphBuilder.Make({
    textAlign: align, ...(maxLines ? { maxLines, ellipsis: '…' } : {}),
    textStyle: { fontFamilies: FAMILY, fontSize: size, fontStyle: { weight }, color: Skia.Color(color), heightMultiplier: 1.16, halfLeading: true },
  }, fonts).addText(text).build();
  built.layout(width);
  return built;
}

/**
 * Shape a voice the way the player's Spicy renderer does (native-skia-voice):
 * Spicy word gaps, Spicy wrapping, then per-word and per-letter glyph slices.
 */
function shapeVoice(fonts: SkTypefaceFontProvider, voice: NativeVoice, width: number, fontSize: number, background: boolean,
  align = TextAlign.Left): AnimatedVoice {
  const weight = background ? 500 : 700;
  const lineHeight = fontSize * 1.2;
  const style = {
    textAlign: align,
    strutStyle: { strutEnabled: true, forceStrutHeight: true, halfLeading: true, fontFamilies: FAMILY, fontSize,
      fontStyle: { weight }, heightMultiplier: lineHeight / fontSize },
    textStyle: { fontFamilies: FAMILY, fontSize, fontStyle: { weight }, color: Skia.Color('white'),
      heightMultiplier: lineHeight / fontSize, halfLeading: true },
  };
  const make = (text: string, words: NativePaintWord[]) => {
    const builder = Skia.ParagraphBuilder.Make(style, fonts);
    if (words.some((word) => word.gapAfter)) {
      const probe = Skia.ParagraphBuilder.Make(style, fonts).addText('0 ').build();
      probe.layout(1000);
      const ch = probe.getRectsForRange(0, 1).reduce((sum, rect) => sum + rect.width, 0);
      const space = probe.getRectsForRange(1, 2).reduce((sum, rect) => sum + rect.width, 0);
      let cursor = 0;
      for (const word of words) if (word.gapAfter) {
        const gap = word.offset + word.text.length;
        builder.addText(text.slice(cursor, gap));
        builder.pushStyle({ ...style.textStyle, letterSpacing: ch * 0.32 - space }).addText(' ').pop();
        cursor = gap + 1;
      }
      builder.addText(text.slice(cursor));
    } else builder.addText(text);
    return builder.build();
  };
  const unwrapped = make(voice.paintText, voice.paintWords);
  unwrapped.layout(100000);
  const wrapped = wrapSpicyText(voice.paintText, voice.paintWords, width, (start, end) =>
    unwrapped.getRectsForRange(start, end).reduce((sum, rect) => sum + rect.width, 0));
  const built = make(wrapped.text, wrapped.words);
  built.layout(width);
  let before = 0;
  const words: PictureWord[] = wrapped.words.map((word) => {
    const rects = built.getRectsForRange(word.offset, word.offset + word.text.length + Number(!!word.gapAfter));
    let offset = word.offset;
    const letters = word.letters.map((letter) => { const start = offset; offset += letter.length; return built.getRectsForRange(start, offset); });
    const wordWidth = rects.reduce((sum, rect) => sum + rect.width, 0);
    const shaped = { word, rects, letters, width: wordWidth, before };
    before += wordWidth;
    return shaped;
  });
  const glyphWords = shapeGlyphWords(built, words, true);
  return { words: glyphWords, states: glyphWords.map((word) => initialWordSpringState(word.word)), lastTime: -1, paints: createGlyphPaints(),
    start: voice.start, end: voice.end, fontSize, background, height: built.getHeight() };
}

const voiceFrom = (syllables: LyricSyllable[]) => {
  const timed = syllables.filter((syllable) => String(syllable.text || '').trim());
  if (timed.length < 2) return null;
  const start = Math.min(...timed.map((syllable) => syllable.startTime));
  const end = Math.max(...timed.map((syllable) => syllable.endTime));
  return buildNativeVoice(syllables, start, end, 'spicy');
};

/** Artwork scaled to cover the box, centered. */
function coverRect(image: SkImage, x: number, y: number, w: number, h: number) {
  const scale = Math.max(w / image.width(), h / image.height());
  const sw = w / scale;
  const sh = h / scale;
  return { src: Skia.XYWHRect((image.width() - sw) / 2, (image.height() - sh) / 2, sw, sh), dst: Skia.XYWHRect(x, y, w, h) };
}

/** Header and footer geometry, in card pixels. */
function frame(width: number, details = true, clear = false) {
  const s = width / 1080;
  // Without a card the margins are only room for the text's shadow, so the
  // lyrics can sit close to the edge of a photo.
  const pad = (clear ? 24 : 72) * s;
  const cover = 150 * s;
  const headerTop = (clear ? 32 : 96) * s;
  const logo = 60 * s;
  const footerBottom = (clear ? 24 : 64) * s;
  return { s, pad, cover, headerTop, logo, footerBottom,
    lyricsTop: details ? headerTop + cover + 64 * s : headerTop,
    /** From the last lyric line to the card's bottom edge. */
    footerSpace: (clear ? 48 : 72) * s + logo + footerBottom };
}

/** The left edge of a block `blockWidth` wide, aligned across the card. */
function alignedLeft(align: ShareAlign | undefined, blockWidth: number, width: number, pad: number) {
  if (align === 'center') return (width - blockWidth) / 2;
  if (align === 'right') return width - pad - blockWidth;
  return pad;
}

const textAlignOf = (align: ShareAlign | undefined) => align === 'center' ? TextAlign.Center : align === 'right' ? TextAlign.Right : TextAlign.Left;

/** Blurred artwork (or a dark gradient), the header and the footer: everything that never moves. */
function drawBackdrop(canvas: SkCanvas, input: ShareCardInput, height: number) {
  const { width, art, logo, fonts } = input;
  const details = input.details !== false;
  const { s, pad, logo: logoSize, footerBottom } = frame(width, details, input.clear);
  canvas.clear(Skia.Color('transparent'));
  if (input.clear) {
    // Nothing behind the text; one soft shadow under everything keeps it readable.
    canvas.saveLayer(shadowPaint(s, input.textColor));
  } else {
    if (art) {
      const blurred = Skia.Paint();
      blurred.setImageFilter(Skia.ImageFilter.MakeBlur(70 * s, 70 * s, TileMode.Clamp, null));
      const side = Math.max(width, height) * 1.3;
      const { src, dst } = coverRect(art, (width - side) / 2, (height - side) / 2, side, side);
      canvas.drawImageRect(art, src, dst, blurred);
      const dim = Skia.Paint();
      dim.setColor(Skia.Color('rgba(0,0,0,0.42)'));
      canvas.drawRect(Skia.XYWHRect(0, 0, width, height), dim);
    }
    const shade = Skia.Paint();
    shade.setShader(Skia.Shader.MakeLinearGradient({ x: 0, y: 0 }, { x: 0, y: height },
      art ? [Skia.Color('rgba(0,0,0,0.25)'), Skia.Color('rgba(0,0,0,0.05)'), Skia.Color('rgba(0,0,0,0.6)')]
        : [Skia.Color('#1F2A36'), Skia.Color('#121820'), Skia.Color('#07090C')], [0, 0.4, 1], TileMode.Clamp));
    canvas.drawRect(Skia.XYWHRect(0, 0, width, height), shade);
  }

  // Header: cover, title and artist.
  if (details) drawHeader(canvas, input);

  // Footer: the app icon and its name, aligned with the lyrics.
  const logoTop = height - footerBottom - logoSize;
  const name = paragraph(fonts, 'KineSync', width - pad * 2, 32 * s, 700, textTone(input, 0.8));
  const logoWidth = logo ? logoSize + 18 * s : 0;
  const footerLeft = alignedLeft(input.align, logoWidth + name.getLongestLine(), width, pad);
  if (logo) {
    canvas.save();
    canvas.clipRRect(Skia.RRectXY(Skia.XYWHRect(footerLeft, logoTop, logoSize, logoSize), 14 * s, 14 * s), ClipOp.Intersect, true);
    canvas.drawImageRect(logo, Skia.XYWHRect(0, 0, logo.width(), logo.height()), Skia.XYWHRect(footerLeft, logoTop, logoSize, logoSize), Skia.Paint());
    canvas.restore();
  }
  name.paint(canvas, footerLeft + logoWidth, logoTop + (logoSize - name.getHeight()) / 2);
  if (input.clear) canvas.restore();
}

const WHITE = '#FFFFFF';

/** Text colour for a clear background (white on the card), at `alpha`. */
function textTone(input: Pick<ShareCardInput, 'clear' | 'textColor'>, alpha: number) {
  const color = Skia.Color(input.clear && input.textColor ? input.textColor : WHITE);
  return `rgba(${Math.round(color[0] * 255)},${Math.round(color[1] * 255)},${Math.round(color[2] * 255)},${alpha * color[3]})`;
}

/** How light a colour is (0 to 1), as the eye sees it. */
function lightness(color: string | undefined) {
  const [r, g, b] = Skia.Color(color ?? WHITE);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/**
 * The soft shadow under clear-background text: a dark shadow under light text,
 * a light glow under dark text, and a lighter, tighter shadow under colours in
 * between, which a heavy one would make look blurred.
 */
function shadowPaint(s: number, textColor?: string) {
  const light = lightness(textColor);
  const [shade, blur] = light < 0.3 ? ['rgba(255,255,255,0.6)', 10] : light > 0.62 ? ['rgba(0,0,0,0.55)', 10] : ['rgba(0,0,0,0.3)', 5];
  const paint = Skia.Paint();
  paint.setImageFilter(Skia.ImageFilter.MakeDropShadow(0, 2 * s, blur * s, blur * s, Skia.Color(shade), null));
  return paint;
}

function drawHeader(canvas: SkCanvas, input: ShareCardInput) {
  const { width, art, fonts } = input;
  const { s, pad, cover, headerTop } = frame(width, true, input.clear);
  const artWidth = art ? cover + 34 * s : 0;
  const textWidth = width - pad * 2 - artWidth;
  const title = paragraph(fonts, input.title || 'Unknown song', textWidth, 46 * s, 700, textTone(input, 1), { maxLines: 2 });
  const artist = paragraph(fonts, input.artist || '', textWidth, 36 * s, 400, textTone(input, 0.72), { maxLines: 1 });
  // The cover and the text move together, aligned with the lyrics.
  const left = alignedLeft(input.align, artWidth + Math.max(title.getLongestLine(), artist.getLongestLine()), width, pad);
  if (art) {
    canvas.save();
    canvas.clipRRect(Skia.RRectXY(Skia.XYWHRect(left, headerTop, cover, cover), 18 * s, 18 * s), ClipOp.Intersect, true);
    const { src, dst } = coverRect(art, left, headerTop, cover, cover);
    canvas.drawImageRect(art, src, dst, Skia.Paint());
    canvas.restore();
  }
  const block = title.getHeight() + 6 * s + artist.getHeight();
  const blockTop = headerTop + Math.max(0, (cover - block) / 2);
  title.paint(canvas, left + artWidth, blockTop);
  artist.paint(canvas, left + artWidth, blockTop + title.getHeight() + 6 * s);
}

function layoutLines(input: ShareCardInput, size: number, width: number, s: number) {
  const animate = input.mode === 'video' && input.animated;
  let y = 0;
  return input.lines.map((line) => {
    const align = textAlignOf(input.align);
    const main = paragraph(input.fonts, line.text, width, size, 800, 'white', { align });
    const extras: PreparedLine['extras'] = [];
    const leadVoice = animate && line.wordSynced ? voiceFrom(line.syllables) : null;
    const voice = leadVoice ? shapeVoice(input.fonts, leadVoice, width, size, false, align) : undefined;
    let height = voice ? voice.height : main.getHeight();
    let adLibVoice: PreparedLine['adLibVoice'];
    const adLibSource = voice && line.adLibSyllables ? voiceFrom(line.adLibSyllables) : null;
    if (adLibSource) {
      adLibVoice = { voice: shapeVoice(input.fonts, adLibSource, width, size * 0.62, true, align), y: height + 6 * s };
      height += 6 * s + adLibVoice.voice.height;
    }
    for (const [text, scale, weight] of [[adLibVoice ? undefined : line.adLib, 0.62, 600], [line.translation, 0.56, 500]] as const) {
      if (!text) continue;
      const extra = paragraph(input.fonts, text, width, size * scale, weight, 'white', { align });
      extras.push({ paragraph: extra, y: height + 6 * s });
      height += 6 * s + extra.getHeight();
    }
    const item: PreparedLine = { line, main, voice, adLibVoice, extras, top: y, height };
    y += height + size * 0.5;
    return item;
  });
}

const roundUp16 = (value: number) => Math.ceil(value / 16) * 16;

export function prepareCard(input: ShareCardInput): PreparedCard | null {
  const { width, maxHeight } = input;
  const { s, pad, lyricsTop, footerSpace } = frame(width, input.details !== false, input.clear);
  const textWidth = width - pad * 2;
  const room = maxHeight - lyricsTop - footerSpace;
  const flow = input.mode === 'video' ? input.flow ?? 'stay' : 'stay';
  const nextOnly = input.mode === 'video' && Boolean(input.nextOnly);
  // Scrolling lines and next lines only: a few whole lines at a time, at full size.
  const windowed = nextOnly || flow === 'scroll';
  const scale = Math.max(0.3, Math.min(3, input.textScale ?? 1));
  const full = 72 * s * scale;
  let items = layoutLines(input, full, textWidth, s);
  // Every picked line stays on the card: shrink until they fit, right under the header.
  // Windowed: a few lines at a time, so the full size always fits.
  if (!windowed) {
    for (let size = full - 4 * s; size >= Math.min(36 * s, full * 0.5); size -= 4 * s) {
      const last = items.at(-1);
      if (!last || last.top + last.height <= room) break;
      items = layoutLines(input, size, textWidth, s);
    }
  }
  const windowEnds = windowed ? lineWindows(items, nextOnly ? NEXT_ROWS : SCROLL_ROWS, full) : [];
  const last = items.at(-1);
  const content = windowed
    ? Math.max(0, ...windowEnds.map((end, start) => items[end].top + items[end].height - items[start].top))
    : last ? last.top + last.height : 0;
  // As tall as the content; a multiple of 16 so every video encoder takes it.
  const height = Math.min(maxHeight, roundUp16(lyricsTop + content + footerSpace));
  const surface = Skia.Surface.Make(width, height);
  if (!surface) return null;
  drawBackdrop(surface.getCanvas(), input, height);
  surface.flush();
  const background = surface.makeImageSnapshot();
  return { width, height, mode: input.mode, background, area: { top: lyricsTop, left: pad, height: height - lyricsTop - footerSpace }, items,
    clear: Boolean(input.clear), textColor: input.clear && input.textColor ? input.textColor : WHITE, flow, nextOnly, windowed, windowEnds };
}

/** Next lines only: at most this many rows of lyrics on screen at once. */
const NEXT_ROWS = 3;
/** Scrolling lines: at most this many rows, so the next line almost always shows below the current one. */
const SCROLL_ROWS = 4;

/**
 * For each line, the last of the lines after it that fit with it in `rows`
 * rows of text (at least the line itself). Only whole lines count: a line
 * that would not fit entirely waits for the next window.
 */
function lineWindows(items: Pick<PreparedLine, 'main' | 'top' | 'height'>[], rows: number, size: number) {
  const first = items[0]?.main;
  const count = first?.getLineMetrics().length || 1;
  // One row as laid out (taller than the font size), and the gap between lines.
  const row = first ? first.getHeight() / count : size * 1.2;
  const budget = rows * row + (rows - 1) * size * 0.5 + 1;
  return items.map((item, start) => {
    let end = start;
    while (end + 1 < items.length && items[end + 1].top + items[end + 1].height - item.top <= budget) end++;
    return end;
  });
}

/** The line being sung (or last sung) at `time`, -1 before the first. */
function currentLine(card: Pick<PreparedCard, 'items'>, time: number) {
  let index = -1;
  for (let i = 0; i < card.items.length; i++) if (time >= card.items[i].line.start) index = i;
  return index;
}

const SCROLL_MS = 450;
const easeOut = (t: number) => 1 - (1 - t) ** 3;

/**
 * Scroll mode: how far the lines have moved up at `time`. When a line starts,
 * the list glides so that line sits at the top of the lyrics area.
 */
export function scrollOffset(card: Pick<PreparedCard, 'items'>, time: number) {
  const index = currentLine(card, time);
  if (index <= 0) return 0;
  const from = card.items[index - 1].top;
  const to = card.items[index].top;
  return from + (to - from) * easeOut(clamp01((time - card.items[index].line.start) / SCROLL_MS));
}

/** The sung part of a line as clip rectangles: whole words, and the sung share of the word in progress. */
function sungPath(item: PreparedLine, time: number, x: number, y: number) {
  const path = Skia.PathBuilder.Make();
  for (const word of item.line.words) {
    const progress = wordProgress(word, time);
    if (progress <= 0) continue;
    const rects = item.main.getRectsForRange(word.from, word.to);
    const total = rects.reduce((sum, rect) => sum + rect.width, 0);
    let left = total * progress;
    for (const rect of rects) {
      if (left <= 0) break;
      const w = Math.min(rect.width, left);
      path.addRect(Skia.XYWHRect(x + rect.x - 2, y + rect.y - 4, w + 4, rect.height + 8));
      left -= w;
    }
  }
  return path.detach();
}

function withAlpha(canvas: SkCanvas, alpha: number, draw: () => void) {
  if (alpha <= 0.001) return;
  const paint = Skia.Paint();
  paint.setAlphaf(Math.min(1, alpha));
  canvas.saveLayer(paint);
  draw();
  canvas.restore();
}

/**
 * One voice with the player's Spicy word motion. The springs step by the time
 * since the last frame (exactly 1/30 s in an exported video); jumping back,
 * as the looping preview does, snaps them like a seek in the player.
 */
function drawAnimatedVoice(canvas: SkCanvas, voice: AnimatedVoice, time: number, x: number, y: number) {
  const dt = voice.lastTime < 0 ? 0 : Math.min(0.064, Math.max(0, (time - voice.lastTime) / 1000));
  const next = voice.words.map((word, index) => advanceReferenceWordMotion(word.word, voice.states[index], time, dt));
  voice.states = next.map((step) => step.state);
  voice.lastTime = time;
  const active = time >= voice.start && time <= voice.end;
  // The player fades a voice in over 200 ms. On the card a sung line stays in
  // view, so it lets go of its brightness gently instead (lineRelease).
  const opacity = active ? 0.51 + 0.49 * clamp01((time - voice.start) / 200)
    : time > voice.end ? 1 - 0.503 * lineRelease(voice.end, time) : 0.51;
  withAlpha(canvas, opacity, () => {
    canvas.save();
    canvas.translate(x, y);
    drawVoice(canvas, voice.words, next.map((step) => step.motion), time, active, true, voice.background,
      voice.fontSize, voice.end, LINE_MOTION, FLOAT_CLOCK, voice.paints);
    canvas.restore();
  });
}

/**
 * Paint the card at song time `time` (video), or with every line lit
 * (`time` null, the picture).
 */
export function drawCard(canvas: SkCanvas, card: PreparedCard, time: number | null) {
  canvas.drawImage(card.background, 0, 0);
  if (!card.clear) {
    drawLyrics(canvas, card, time);
    return;
  }
  canvas.saveLayer(shadowPaint(card.width / 1080, card.textColor));
  // The lyrics are drawn white (as in the player); one layer recolours them,
  // keeping each line's own brightness as transparency.
  const tint = Skia.Paint();
  if (card.textColor !== WHITE) tint.setColorFilter(Skia.ColorFilter.MakeBlend(Skia.Color(card.textColor), BlendMode.SrcIn));
  canvas.saveLayer(tint);
  drawLyrics(canvas, card, time);
  canvas.restore();
  canvas.restore();
}

function drawLyrics(canvas: SkCanvas, card: PreparedCard, time: number | null) {
  const { top, left } = card.area;
  if (time == null || card.mode === 'picture') {
    for (const item of card.items) {
      item.main.paint(canvas, left, top + item.top);
      for (const extra of item.extras) withAlpha(canvas, 0.7, () => extra.paragraph.paint(canvas, left, top + item.top + extra.y));
    }
    return;
  }
  // Video. 'stay': the lines stay where they are; each lights up word by word
  // as it is sung, then stays half lit, so the highlight moves down the card.
  // 'scroll': the current line glides to the top and sung lines leave the
  // area, as in the player.
  // Next lines only: the lines move like 'scroll'. Both show only the current window.
  const moving = card.flow === 'scroll' || card.nextOnly;
  const scroll = moving ? scrollOffset(card, time) : 0;
  const current = currentLine(card, time);
  const shown = (index: number, at: number) => index >= Math.max(0, at) && index <= card.windowEnds[Math.max(0, at)];
  const glide = current > 0 ? easeOut(clamp01((time - card.items[current].line.start) / SCROLL_MS)) : 1;
  // Without the card behind them, unsung lines need more light to read on a bright photo.
  const dim = card.clear ? CLEAR_DIM : DIM;
  if (moving) {
    canvas.save();
    // Room around the lyrics (the gaps above and below them) for lines to fade in and out while they move.
    const margin = card.width * 0.055;
    canvas.clipRect(Skia.XYWHRect(0, top - margin, card.width, card.area.height + margin * 2), ClipOp.Intersect, true);
  }
  card.items.forEach((item, index) => {
    const y = top + item.top - scroll;
    // A scrolled-away line fades as it leaves.
    const leaving = scroll ? clamp01((scroll - item.top) / Math.max(1, item.height)) : 0;
    // A line joining the window fades in as the lines move up.
    const entering = !card.windowed || index < current ? 1 : !shown(index, current) ? 0
      : current > 0 && !shown(index, current - 1) ? glide : 1;
    const fade = (1 - leaving) * entering;
    if (fade <= 0 || y > top + card.area.height) return;
    if (fade < 1) {
      const paint = Skia.Paint();
      paint.setAlphaf(fade);
      canvas.saveLayer(paint);
    }
    const started = time >= item.line.start;
    const lit = started ? lineGlow(item.line, time) + (1 - lineGlow(item.line, time)) * SUNG : 0;
    if (item.voice) {
      drawAnimatedVoice(canvas, item.voice, time, left, y);
      if (item.adLibVoice) drawAnimatedVoice(canvas, item.adLibVoice.voice, time, left, y + item.adLibVoice.y);
    } else {
      withAlpha(canvas, dim, () => item.main.paint(canvas, left, y));
      if (lit > 0) {
        canvas.save();
        if (item.line.wordSynced) canvas.clipPath(sungPath(item, time, left, y), ClipOp.Intersect, true);
        withAlpha(canvas, lit, () => item.main.paint(canvas, left, y));
        canvas.restore();
      }
    }
    for (const extra of item.extras) {
      withAlpha(canvas, dim + (0.7 - dim) * (started ? lit : 0), () => extra.paragraph.paint(canvas, left, y + extra.y));
    }
    if (fade < 1) canvas.restore();
  });
  if (moving) canvas.restore();
}

/** A finished frame as an image (PNG export, transparent where nothing is drawn). */
export function renderFrameImage(frame: ShareFrame, time: number | null) {
  const surface = Skia.Surface.Make(frame.width, frame.height);
  if (!surface) return null;
  const canvas = surface.getCanvas();
  canvas.clear(Skia.Color('transparent'));
  frame.draw(canvas, time);
  surface.flush();
  return surface.makeImageSnapshot();
}

/**
 * Anything the share exports can render: the card itself, or the card laid
 * over a photo (share-scene.ts). Exports and previews only call `draw`.
 */
export type ShareFrame = { width: number; height: number; draw: (canvas: SkCanvas, time: number | null) => void };

export const cardFrame = (card: PreparedCard): ShareFrame => ({ width: card.width, height: card.height, draw: (canvas, time) => drawCard(canvas, card, time) });
