import {
  BlendMode, ClipOp, FilterMode, MipmapMode, Skia, TextAlign, TileMode,
  type SkCanvas, type SkImage, type SkParagraph, type SkRect, type SkRuntimeEffect, type SkTypefaceFontProvider,
} from '@shopify/react-native-skia';
import type { resolveAlbumColors } from '@/components/lyrics/use-lyric-theme';
import { makeKawarpFrame } from '@/components/lyrics/kawarp-texture';
import { amllWordFloatPosition } from '@/components/lyrics/native/amll-float-clock';
import { balanceAmllText } from '@/components/lyrics/native/amll-native-layout';
import { blurLayerBounds } from '@/components/lyrics/native/blur-layer-bounds';
import { amllRevealStart } from '@/components/lyrics/native/native-glyph-layout';
import { shapeGlyphWords } from '@/components/lyrics/native/native-glyph-picture';
import {
  advanceSpicyDot, amllInterludeSnapshot, initialDotSpringState, spicyDotExitEasing, spicyDotTiming,
} from '@/components/lyrics/native/native-interlude-motion';
import { buildNativeVoice, type NativeVoice } from '@/components/lyrics/native/native-lyrics-model';
import { amllEmphasis, amllFloat, clamp01, cubicBezier, spicyScrollEasing } from '@/components/lyrics/native/reference-motion';
import { advanceReferenceWordMotion, initialWordSpringState } from '@/components/lyrics/native/reference-word-motion';
import { wrapSpicyText } from '@/components/lyrics/native/spicy-native-layout';
import { spicyIsRtl } from '@/components/lyrics/native/spicy-text-policy';
import { coverOpacity } from '@/lib/theme-colors';
import { DOT_SPEED, videoTimeline, type VideoRow } from '@/lib/share/timeline';
import type { LyricLine } from '@/types/bridge';

/** Exported pixels. Everything below is laid out in points and scaled up to this width. */
export const SHARE_WIDTH = 1080;
const FONT = 'KineSync Lyrics';
const POINTS = 430;
/** A long photo zooms out instead of growing past a phone screen. */
const MAX_RATIO = 16 / 9;
const TOP_BAR = 84;
const LOGO_RATIO = 1215 / 280;
const BAR_LOGO = 102;
const EDGE = 34;
/** The moving background is a blur, so draw it small, 15 times a second, and stretch it. */
const WARP_SCALE = 0.3;
const WARP_STEP_MS = 1000 / 15;

export type ShareArt = {
  cover: SkImage | null;
  /** The blurred cover the player draws its backgrounds from, and the shader that moves it. */
  texture: SkImage | null;
  warp: SkRuntimeEffect | null;
  logo: SkImage | null;
};
export type ShareLook = {
  kind: 'photo' | 'video';
  transparent: boolean;
  details: boolean;
  /** 0 hides the watermark. */
  watermark: number;
};
export type ShareInput = {
  fonts: SkTypefaceFontProvider;
  theme: ReturnType<typeof resolveAlbumColors>;
  lines: LyricLine[];
  /** Whether lines were skipped right before this one. */
  skipped: boolean[];
  translated: boolean;
  title: string;
  artist: string;
  art: ShareArt;
  look: ShareLook;
};
export type ShareScene = {
  width: number;
  height: number;
  /** Zero for a photo. */
  duration: number;
  /** Draws in exported pixels. Draw a video in order. Going back in time starts its motion over. */
  draw(canvas: SkCanvas, time: number): void;
};

type Voice = {
  x: number; y: number; background: boolean; fontSize: number; start: number; end: number; height: number;
  paragraph: SkParagraph;
  words: ReturnType<typeof shapeGlyphWords>;
  springs: ReturnType<typeof initialWordSpringState>[];
  translation: { paragraph: SkParagraph; y: number } | null;
};
type Row = { y: number; height: number; voices: Voice[]; right: boolean; dotsY: number | null; video: VideoRow | null };

// Lyrics are painted as gray levels on black, then turned into tinted alpha in
// one pass. Letters that overlap keep the brighter level instead of adding up.
const gray = (level: number) => {
  const value = Math.round(clamp01(level) * 255);
  return Skia.Color(`rgb(${value},${value},${value})`);
};
const ease = (value: number) => cubicBezier(value, 0.25, 0.1, 0.25, 1);
const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;

/** The player's own brightness: stock renderer levels, or the theme's inactive line setting. */
function levels(theme: ShareInput['theme'], background: boolean) {
  const spicy = theme.style === 'spicy';
  if (theme.renderer.highlight) {
    const gain = background ? 0.7 : 1, quiet = theme.renderer.surrounding / 100 * gain;
    return { lit: gain, unlit: quiet, sung: quiet, unsung: quiet };
  }
  if (spicy) return background
    ? { lit: 0.6, unlit: 0.3, sung: 0.3, unsung: 0.153 }
    : { lit: 0.85, unlit: 0.5, sung: 0.422, unsung: 0.255 };
  const gain = background ? 0.4 : 1;
  return { lit: 0.85 * gain, unlit: 0.34 * gain, sung: 0.2 * gain, unsung: 0.2 * gain };
}

function paragraph(fonts: SkTypefaceFontProvider, text: string, size: number, leading: number, weight: number, right = false,
  extra: { maxLines?: number; color?: string } = {}) {
  return Skia.ParagraphBuilder.Make({
    textAlign: right ? TextAlign.Right : TextAlign.Left,
    ...(extra.maxLines ? { maxLines: extra.maxLines, ellipsis: '…' } : {}),
    strutStyle: { strutEnabled: true, forceStrutHeight: true, halfLeading: true, fontFamilies: [FONT], fontSize: size,
      fontStyle: { weight }, heightMultiplier: leading / size },
    textStyle: { fontFamilies: [FONT], fontSize: size, fontStyle: { weight }, heightMultiplier: leading / size,
      halfLeading: true, color: Skia.Color(extra.color ?? 'white') },
  }, fonts).addText(text).build();
}

/** Same type sizes, wrapping and word boxes as the lyrics view (native-skia-voice.tsx). */
function layoutVoice(input: ShareInput, voice: NativeVoice, width: number, fontSize: number, lineHeight: number,
  right: boolean, background: boolean): Omit<Voice, 'x' | 'y'> {
  const { fonts, theme } = input;
  const spicy = theme.style === 'spicy';
  const weight = spicy ? background ? 500 : 700 : 800;
  const make = (text: string) => paragraph(fonts, text, fontSize, lineHeight, weight, right);
  const loose = make(voice.paintText);
  loose.layout(100000);
  const measure = (start: number, end: number) => loose.getRectsForRange(start, end).reduce((sum, rect) => sum + rect.width, 0);
  const wrapped = (spicy ? wrapSpicyText : balanceAmllText)(voice.paintText, voice.paintWords, width, measure);
  const text = make(wrapped.text);
  text.layout(width);
  let before = 0;
  const words = input.look.kind === 'photo' ? [] : shapeGlyphWords(text, wrapped.words.map(word => {
    const rects = text.getRectsForRange(word.offset, word.offset + (spicy ? word.text.length : word.text.trimEnd().length));
    let offset = word.offset;
    const letters = word.emphasized ? word.letters.map(letter => {
      const start = offset;
      offset += letter.length;
      return text.getRectsForRange(start, offset);
    }) : [];
    const shaped = { word, rects, letters, width: rects.reduce((sum, rect) => sum + rect.width, 0), before };
    before += shaped.width;
    return shaped;
  }), spicy);
  let height = text.getHeight();
  let translation: Voice['translation'] = null;
  if (input.translated && voice.translation?.trim()) {
    const scale = theme.renderer.translationSize / 100;
    const size = (spicy ? fontSize * (background ? 0.476 : 0.417) : Math.max(10, fontSize * 0.5)) * scale;
    const small = paragraph(fonts, voice.translation.trim(), size, size * (spicy ? 1.3 : 1.5), spicy ? 500 : 700, right);
    small.layout(width);
    translation = { paragraph: small, y: height + (spicy ? 4 : 0) };
    height = translation.y + small.getHeight();
  }
  return { paragraph: text, words, springs: words.map(({ word }) => initialWordSpringState(word)), translation, height,
    background, fontSize, start: voice.start, end: voice.end };
}

function layoutRows(input: ShareInput, width: number, video: VideoRow[] | null) {
  const { style, size } = input.theme;
  const spicy = style === 'spicy', scale = size / 100;
  const fontSize = (spicy ? 33.6 : 36) * scale, lineHeight = (spicy ? 44.1 : 43.2) * scale;
  const inset = spicy ? 28 : 34, rowPadding = spicy ? 12 : fontSize * 0.4;
  const lane = (width - inset * 2) * (spicy ? 0.92 : 1);
  const duet = input.lines.some(line => line.oppositeAligned);
  const textWidth = spicy ? lane : duet ? lane * 0.85 : lane;
  const dotsHeight = spicy ? fontSize * 0.85 : fontSize * 0.9;
  let y = 0;
  const rows = input.lines.map((line, index): Row => {
    const right = !!line.oppositeAligned;
    const x = right ? width - inset - textWidth : inset;
    const top = y;
    const timing = video?.[index] ?? null;
    const dots = timing ? timing.gap > 0 : index > 0 && input.skipped[index];
    y += rowPadding;
    const dotsY = dots ? y : null;
    if (dots) y += dotsHeight + rowPadding * 2;
    const voices: Voice[] = [];
    const add = (voice: NativeVoice, background: boolean) => {
      if (!voice.paintText.trim()) return;
      const factor = background ? spicy ? 0.75 : 0.7 : 1;
      if (voices.length) y += spicy ? 3 : fontSize * 0.5;
      const laid = layoutVoice(input, voice, textWidth, fontSize * factor,
        lineHeight * (background ? spicy ? 0.62 : 0.7 : 1), right, background);
      voices.push({ ...laid, x, y });
      y += laid.height;
    };
    add(buildNativeVoice(line.syllables, line.lineStartTime, line.lineEndTime, style, line.translatedText), false);
    const blocks = spicy && line.spicyBackgrounds?.length ? line.spicyBackgrounds
      : line.backgroundSyllables?.length ? [{ syllables: line.backgroundSyllables,
        lineStartTime: Math.min(...line.backgroundSyllables.map(part => part.startTime)),
        lineEndTime: Math.max(...line.backgroundSyllables.map(part => part.endTime)) }] : [];
    blocks.forEach((block, i) => add(buildNativeVoice(block.syllables, block.lineStartTime, block.lineEndTime, style,
      i ? undefined : line.backgroundTranslatedText), true));
    y += rowPadding;
    // Scrolling centers the words, so the break above them stays outside the row.
    const start = dots ? dotsY! + dotsHeight + rowPadding : top;
    return { y: start, height: y - start, voices, right, dotsY, video: timing };
  });
  return { rows, height: y, inset, fontSize, dotsHeight };
}

/** Where the list rests at each moment, as [time, offset] steps that ease into each other. */
function scrollSteps(rows: Row[], viewport: number, content: number, dotsHeight: number): [number, number][] {
  const center = (y: number, height: number) =>
    content <= viewport ? (content - viewport) / 2 : Math.max(0, Math.min(content - viewport, y + height / 2 - viewport / 2));
  return rows.flatMap((row, index) => {
    const { start, dotsAt } = row.video!;
    const steps: [number, number][] = row.dotsY === null ? [] : [[dotsAt, center(row.dotsY, dotsHeight)]];
    steps.push([index ? start - (row.dotsY === null ? 220 : 120) : -1, center(row.y, row.height)]);
    return steps;
  });
}
const SCROLL_MS = 520;
function scrollAt(steps: [number, number][], time: number) {
  let offset = steps[0][1];
  for (let i = 1; i < steps.length && time > steps[i][0]; i++) {
    const until = Math.min(time, steps[i + 1]?.[0] ?? Infinity);
    offset = mix(offset, steps[i][1], spicyScrollEasing(clamp01((until - steps[i][0]) / SCROLL_MS)));
  }
  return offset;
}

export function buildShareScene(input: ShareInput): ShareScene {
  const { theme, art, look, fonts } = input;
  const spicy = theme.style === 'spicy', photo = look.kind === 'photo';
  const timeline = photo ? null : videoTimeline(input.lines);
  const logoInBar = look.details && look.watermark > 0;
  const logoBelow = !look.details && look.watermark > 0;
  const top = look.details ? TOP_BAR : 14;
  const bottom = logoBelow ? 54 : 14;

  let width = POINTS;
  let layout = layoutRows(input, width, timeline?.rows ?? null);
  while (photo && layout.height + top + bottom > width * MAX_RATIO && width < POINTS * 2.4) {
    width *= 1.12;
    layout = layoutRows(input, width, null);
  }
  const natural = layout.height + top + bottom;
  // A cut-out keeps only the space its words need. Anything with a background is at least square.
  const height = photo ? look.transparent ? natural : Math.max(width, natural) : width;
  const scale = SHARE_WIDTH / width;
  const viewport = height - top - bottom;
  const { rows, inset, fontSize, dotsHeight } = layout;
  const steps = timeline ? scrollSteps(rows, viewport, layout.height, dotsHeight) : null;
  const full = Skia.XYWHRect(0, 0, width, height);

  const hex = theme.renderer.highlight || '#FFFFFF';
  const [r, g, b] = [1, 3, 5].map(at => parseInt(hex.slice(at, at + 2), 16) / 255);
  const tint = Skia.Paint();
  tint.setColorFilter(Skia.ColorFilter.MakeMatrix([0, 0, 0, 0, r, 0, 0, 0, 0, g, 0, 0, 0, 0, b, 1, 0, 0, 0, 0]));
  const ink = Skia.Paint();
  ink.setAntiAlias(true);
  const over = Skia.Paint();
  const accent = theme.accent && input.theme.accent !== '#FFFFFF' ? input.theme.accent : null;
  const titleWidth = width - 24 - 56 - 16 - 18 - (logoInBar ? BAR_LOGO + 16 : 0);
  const title = look.details ? paragraph(fonts, input.title, 19, 24, 700, false, { maxLines: 1, color: accent ?? '#FFFFFF' }) : null;
  const artist = look.details ? paragraph(fonts, input.artist, 15, 20, 500, false,
    { maxLines: 1, color: accent ?? 'rgba(255,255,255,0.72)' }) : null;
  title?.layout(titleWidth);
  artist?.layout(titleWidth);
  let dotSprings = rows.map(() => [0, 1, 2].map(initialDotSpringState));
  let previousTime = -1;
  let warped: { step: number; image: SkImage } | null = null;

  function drawBackground(canvas: SkCanvas, time: number) {
    const paint = Skia.Paint();
    const fill = (color: string, alpha = 1) => {
      paint.setColor(Skia.Color(color));
      paint.setAlphaf(alpha);
      canvas.drawRect(full, paint);
    };
    // Fill the frame with the middle of the cover, like a full screen background.
    const coverFit = (image: SkImage) => {
      const fit = Math.max(width / image.width(), height / image.height());
      const w = image.width() * fit, h = image.height() * fit;
      canvas.drawImageRectOptions(image, Skia.XYWHRect(0, 0, image.width(), image.height()),
        Skia.XYWHRect((width - w) / 2, (height - h) / 2, w, h), FilterMode.Linear, MipmapMode.None, paint);
    };
    if (!theme.dynamic && theme.staticStyle === 'solid') return fill(theme.tint);
    if (theme.dynamic) {
      fill('#0A0B11');
      if (art.texture && art.warp) {
        const step = Math.floor(time / WARP_STEP_MS);
        if (warped?.step !== step) {
          warped?.image.dispose();
          warped = { step, image: makeKawarpFrame(art.texture, art.warp, 4 + step * WARP_STEP_MS / 1000, width, height, WARP_SCALE) };
        }
        coverFit(warped.image);
      }
      if (theme.overlay !== 'native') fill(theme.overlay, 0.6);
      return;
    }
    const blur = theme.staticBlur ?? 60, dim = theme.staticDim ?? 50;
    const shade = coverOpacity(theme.coverBackground, dim);
    fill(art.cover ? '#000000' : theme.tint);
    if (!art.cover) return;
    paint.setAlphaf(shade);
    if (blur === 60 && dim === 50 && art.texture) return coverFit(art.texture);
    const sigma = Math.round(blur * 0.45) / 2;
    if (sigma > 0) paint.setImageFilter(Skia.ImageFilter.MakeBlur(sigma, sigma, TileMode.Clamp));
    coverFit(art.cover);
  }

  function drawLogo(canvas: SkCanvas, x: number, y: number, w: number) {
    if (!art.logo) return;
    over.setAlphaf(look.watermark);
    canvas.drawImageRectOptions(art.logo, Skia.XYWHRect(0, 0, art.logo.width(), art.logo.height()),
      Skia.XYWHRect(x, y, w, w / LOGO_RATIO), FilterMode.Linear, MipmapMode.Linear, over);
  }

  function drawTopBar(canvas: SkCanvas) {
    const cover = Skia.RRectXY(Skia.XYWHRect(24, 18, 56, 56), 11, 11);
    canvas.save();
    canvas.clipRRect(cover, ClipOp.Intersect, true);
    over.setColor(Skia.Color('rgba(255,255,255,0.12)'));
    canvas.drawRect(cover.rect, over);
    if (art.cover) {
      over.setAlphaf(1);
      const side = Math.min(art.cover.width(), art.cover.height());
      canvas.drawImageRectOptions(art.cover,
        Skia.XYWHRect((art.cover.width() - side) / 2, (art.cover.height() - side) / 2, side, side),
        cover.rect, FilterMode.Linear, MipmapMode.Linear, over);
    }
    canvas.restore();
    title!.paint(canvas, 96, 22);
    artist!.paint(canvas, 96, 49);
    if (logoInBar) drawLogo(canvas, width - 20 - BAR_LOGO, 46 - BAR_LOGO / LOGO_RATIO / 2, BAR_LOGO);
  }

  function drawDots(canvas: SkCanvas, row: Row, index: number, time: number, dt: number) {
    const size = spicy ? fontSize * 0.427 : fontSize * 0.5;
    const step = spicy ? fontSize * 0.557 + 2.88 : fontSize * 0.75 + 4;
    const span = step * 2 + size, lit = levels(theme, false).lit;
    const left = row.right ? width - inset - span : inset;
    const middle = row.dotsY! + dotsHeight / 2;
    const dot = (i: number, level: number, zoom = 1, lift = 0) => {
      ink.setColor(gray(level));
      canvas.drawCircle(left + size / 2 + step * i, middle + lift, size / 2 * zoom, ink);
    };
    if (!row.video) { for (let i = 0; i < 3; i++) dot(i, lit); return; }
    const { dotsAt, gap } = row.video;
    const clock = (time - dotsAt) * DOT_SPEED;
    if (clock < 0 || clock > gap + 400) return;
    const grow = (amount: number, origin: number) => {
      canvas.translate(origin, middle);
      canvas.scale(amount, amount);
      canvas.translate(-origin, -middle);
    };
    canvas.save();
    if (!spicy) {
      const shot = amllInterludeSnapshot(clock, 0, gap - 250);
      grow(shot.scale, row.right ? left + span : left);
      shot.dots.forEach((opacity, i) => dot(i, opacity * lit));
    } else {
      const leaving = clock - (gap - 500);
      grow(Math.max(0, leaving > 0 ? 1 - spicyDotExitEasing(leaving / 400) : ease(clock / 300)), left + span / 2);
      const shown = leaving > 0 ? 1 - clamp01((leaving - 260) / 140) : clamp01(clock / 140);
      spicyDotTiming(0, gap).forEach(([start, end], i) => {
        const spring = dotSprings[index][i] = advanceSpicyDot(dotSprings[index][i], clock, start, end, dt * DOT_SPEED);
        const level = spring.opacity.p * shown;
        const glow = Skia.Paint();
        glow.setBlendMode(BlendMode.Screen);
        glow.setColor(gray(clamp01(spring.glow.p * 0.9) * level));
        glow.setImageFilter(Skia.ImageFilter.MakeBlur(2 + 3 * spring.glow.p, 2 + 3 * spring.glow.p, TileMode.Decal));
        canvas.drawCircle(left + size / 2 + step * i, middle + spring.y.p * fontSize, size / 2 * spring.scale.p, glow);
        dot(i, level * lit, spring.scale.p, spring.y.p * fontSize);
      });
    }
    canvas.restore();
  }

  function zoom(canvas: SkCanvas, rect: SkRect, amount: number, x: number, y: number, origin = 0.5) {
    const ox = rect.x + rect.width * origin, oy = rect.y + rect.height / 2;
    canvas.translate(x + ox, y + oy);
    canvas.scale(amount, amount);
    canvas.translate(-ox, -oy);
  }

  /** Word and letter motion from native-glyph-picture.tsx, painted as gray levels. */
  function drawWords(canvas: SkCanvas, voice: Voice, time: number, dt: number, bright: number, dark: number, active: boolean) {
    const { words, background } = voice;
    const unit = spicy && background ? voice.fontSize / 0.75 : voice.fontSize;
    const fade = (words[0]?.rects[0]?.height ?? voice.fontSize) * 0.56;
    const floats = { active: time <= voice.end, releasePosition: voice.end, elapsed: Math.max(0, time - voice.end) };
    const advanced = spicy ? 0 : words.reduce((sum, { word, width: w }, i) => sum +
      clamp01((time - word.start) / Math.max(1, word.end - word.start)) *
      (w + (i === 0 ? fade * 1.5 : 0) + (i === words.length - 1 ? fade * 0.5 : 0)), 0);
    words.forEach((shaped, index) => {
      const { word } = shaped, box = shaped.rects[0];
      const moved = spicy ? advanceReferenceWordMotion(word, voice.springs[index], time, dt) : null;
      if (moved) voice.springs[index] = moved.state;
      if (!box) return;
      canvas.save();
      zoom(canvas, box, moved?.motion.scale ?? 1, 0, moved ? moved.motion.y * unit :
        amllFloat(amllWordFloatPosition(floats, time, word.start, word.end), word.start, word.end, background) * voice.fontSize,
      word.origin ?? 0.5);
      const rtl = spicyIsRtl(word.text);
      shaped.runs.forEach((runs, letter) => {
        const rect = (word.emphasized ? shaped.letters[letter] : shaped.rects)[0];
        if (!rect) return;
        let fill = moved?.motion.gradient ?? 0, glow = 0, sigma = 0;
        canvas.save();
        if (moved) {
          const part = word.emphasized ? moved.motion.letters[letter] ?? moved.motion : moved.motion;
          if (word.emphasized) {
            zoom(canvas, rect, part.scale, 0, part.y * unit);
            fill = part.gradient;
          }
          glow = clamp01(part.glow * (word.emphasized ? 1.85 : 0.35)) * 0.5;
          sigma = (4 + (word.emphasized ? 12 : 2) * part.glow) / 2;
        } else if (word.emphasized) {
          const pulse = amllEmphasis(time, word.emphasis?.start ?? word.start, word.emphasis?.end ?? word.end,
            (word.emphasis?.index ?? 0) + letter, word.emphasis?.count ?? word.letters.length,
            word.emphasis?.last ?? index === words.length - 1, background);
          zoom(canvas, rect, pulse.scale, pulse.x * voice.fontSize, pulse.y * voice.fontSize);
          glow = pulse.glow;
          sigma = pulse.radius * voice.fontSize / 2;
        }
        const extent = spicy ? shaped.revealRects[letter] : rect;
        const length = spicy ? extent.width * 0.2 * (rtl ? -1 : 1) : fade;
        const x = spicy ? rtl ? extent.x + extent.width * (1 - fill) : extent.x + extent.width * fill
          : amllRevealStart(rect, shaped.rects, advanced, shaped.before, fade);
        ink.setColor(gray(1));
        ink.setShader(bright === dark ? Skia.Shader.MakeColor(gray(dark)) : Skia.Shader.MakeLinearGradient(
          { x, y: rect.y }, { x: x + (length || 0.01), y: rect.y }, [gray(bright), gray(dark)], null, TileMode.Clamp));
        const paintGlyphs = () => {
          canvas.clipPath(shaped.clips[letter], ClipOp.Intersect, true);
          if (!shaped.emojiMask[letter]) {
            for (const run of runs) canvas.drawGlyphs(run.glyphs, run.positions, 0, 0, run.font, ink);
            return;
          }
          // Color glyphs ignore the shader. Light their shape instead, as the lyrics view does.
          canvas.saveLayer();
          canvas.drawPicture(shaped.pictures[letter]);
          ink.setBlendMode(BlendMode.SrcIn);
          canvas.drawPaint(ink);
          canvas.restore();
        };
        if (active && glow > 0.001) {
          const halo = Skia.Paint();
          halo.setBlendMode(BlendMode.Screen);
          halo.setAlphaf(glow);
          halo.setImageFilter(Skia.ImageFilter.MakeBlur(Math.max(0.01, sigma), Math.max(0.01, sigma), TileMode.Decal));
          const area = blurLayerBounds(shaped.clips[letter].getBounds(), sigma);
          canvas.saveLayer(halo, Skia.XYWHRect(area.x, area.y, area.width, area.height));
          ink.setBlendMode(BlendMode.SrcOver);
          paintGlyphs();
          canvas.restore();
        }
        ink.setBlendMode(BlendMode.Lighten);
        paintGlyphs();
        canvas.restore();
      });
      canvas.restore();
    });
    ink.setShader(null);
    ink.setBlendMode(BlendMode.SrcOver);
  }

  function drawFlat(canvas: SkCanvas, text: SkParagraph, x: number, y: number, level: number) {
    const paint = Skia.Paint();
    paint.setAlphaf(level);
    canvas.saveLayer(paint);
    text.paint(canvas, x, y);
    canvas.restore();
  }

  function drawRow(canvas: SkCanvas, row: Row, index: number, time: number, dt: number, focus: number) {
    const { video } = row;
    // How far this line is lit: fades in as it starts and out once its last voice ends.
    const since = video ? time - video.start : 0, after = video ? time - video.end : 0;
    const heat = !video ? 1 : ease((since + 80) / (spicy ? 200 : 400)) * (1 - ease(after / (spicy ? 200 : 400)));
    const songTime = video ? time - video.shift : 0;
    const distance = Math.abs(index - focus);
    const sigma = video ? (spicy ? Math.min(6.83, distance * 1.25) / 2 : Math.min(5, distance * 0.8 + 0.8)) * (1 - heat) : 0;
    if (sigma > 0.05) {
      const blur = Skia.Paint();
      blur.setBlendMode(BlendMode.Screen);
      blur.setImageFilter(Skia.ImageFilter.MakeBlur(sigma, sigma, TileMode.Decal));
      canvas.saveLayer(blur, Skia.XYWHRect(0, row.y - 24, width, row.height + 48));
    }
    for (const voice of row.voices) {
      const level = levels(theme, voice.background);
      const bright = mix(level.sung, level.lit, heat), dark = mix(level.unsung, level.unlit, heat);
      canvas.save();
      canvas.translate(voice.x, voice.y);
      if (video && !spicy && !voice.background) {
        const size = mix(0.97, 1, heat), edge = row.right ? width - inset - voice.x : 0;
        canvas.translate(edge, voice.height / 2);
        canvas.scale(size, size);
        canvas.translate(-edge, -voice.height / 2);
      }
      if (!video) drawFlat(canvas, voice.paragraph, 0, 0, look.transparent && !voice.background ? 1 : bright);
      else drawWords(canvas, voice, songTime, dt, bright, dark, heat > 0);
      if (voice.translation) drawFlat(canvas, voice.translation.paragraph, 0, voice.translation.y, mix(level.unsung, level.lit * 0.72, heat));
      canvas.restore();
    }
    if (sigma > 0.05) canvas.restore();
  }

  function drawLyrics(canvas: SkCanvas, time: number) {
    if (time < previousTime) {
      for (const row of rows) for (const voice of row.voices) voice.springs = voice.words.map(({ word }) => initialWordSpringState(word));
      dotSprings = rows.map(() => [0, 1, 2].map(initialDotSpringState));
      previousTime = -1;
    }
    const dt = previousTime < 0 ? 0 : (time - previousTime) / 1000;
    previousTime = time;
    const area = Skia.XYWHRect(0, top, width, viewport);
    const offset = steps ? scrollAt(steps, time) : (layout.height - viewport) / 2;
    let focus = 0;
    for (let i = 1; steps && i < rows.length; i++) focus += spicyScrollEasing(clamp01((time - rows[i].video!.start + 220) / SCROLL_MS));
    canvas.save();
    canvas.clipRect(area, ClipOp.Intersect, false);
    canvas.saveLayer(tint, area);
    canvas.clear(Skia.Color('black'));
    canvas.save();
    canvas.translate(0, top - offset);
    rows.forEach((row, index) => {
      const from = (row.dotsY ?? row.y) - offset, to = row.y + row.height - offset;
      if (row.dotsY !== null && from < viewport && to > 0) drawDots(canvas, row, index, time, dt);
      if (row.y - offset < viewport + 40 && to > -40) drawRow(canvas, row, index, time, dt, focus);
    });
    canvas.restore();
    // Lines that scroll past an edge fade out, unless everything already fits.
    if (steps && layout.height > viewport) {
      const soft = Skia.Paint();
      soft.setBlendMode(BlendMode.Multiply);
      const above = clamp01(offset / EDGE), below = clamp01((layout.height - viewport - offset) / EDGE);
      soft.setShader(Skia.Shader.MakeLinearGradient({ x: 0, y: top }, { x: 0, y: top + viewport },
        [gray(1 - above), gray(1), gray(1), gray(1 - below)], [0, EDGE / viewport, 1 - EDGE / viewport, 1], TileMode.Clamp));
      canvas.drawPaint(soft);
    }
    canvas.restore();
    canvas.restore();
  }

  return {
    width: SHARE_WIDTH,
    height: Math.round(height * scale),
    duration: timeline?.duration ?? 0,
    draw(canvas, time) {
      canvas.save();
      canvas.scale(scale, scale);
      if (!look.transparent || !photo) drawBackground(canvas, time);
      drawLyrics(canvas, time);
      if (look.details) drawTopBar(canvas);
      if (logoBelow) drawLogo(canvas, inset, height - 20 - 96 / LOGO_RATIO, 96);
      canvas.restore();
    },
  };
}
