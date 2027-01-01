import type { ImageColorsResult } from 'react-native-image-colors';
import { contrast } from './lyric-theme';
export type HSV = { h: number; s: number; v: number };

function rgbToHsv(r: number, g: number, b: number): HSV {
  'worklet';
  const max = Math.max(r, g, b),
    span = max - Math.min(r, g, b);
  const sector = !span ? 0 : max === r ? (g - b) / span : max === g ? 2 + (b - r) / span : 4 + (r - g) / span;
  return { h: ((sector + 6) % 6) / 6, s: max ? span / max : 0, v: max / 255 };
}

export function fromHex(hex: string) {
  const rgb = parseInt(hex.slice(1), 16);
  return rgbToHsv(rgb >> 16, (rgb >> 8) & 255, rgb & 255);
}

export function toHex({ h, s, v }: HSV) {
  return (
    '#' +
    [5, 3, 1]
      .map((n) => {
        const k = (n + h * 6) % 6;
        const channel = v * (1 - s * Math.max(0, Math.min(k, 4 - k, 1)));
        return Math.round(channel * 255)
          .toString(16)
          .padStart(2, '0');
      })
      .join('')
      .toUpperCase()
  );
}

// Only validate coverage here. The platform palette supplies the swatches
// and ranks them. Ignore compression noise in dark and neutral areas.
export function colorCoverage(pixels: Uint8Array | Float32Array) {
  'worklet';
  const hues = new Array<number>(36).fill(0);
  let visible = 0, colorful = 0;
  for (let i = 0; i < pixels.length; i += 4) {
    const r=pixels[i], g=pixels[i+1], b=pixels[i+2];
    const max=Math.max(r,g,b);
    if (max < 36) continue;
    visible++;
    if (max-Math.min(r,g,b) < Math.max(22, max*0.22)) continue;
    colorful++;
    hues[Math.round(rgbToHsv(r,g,b).h*36)%36]++;
  }
  // Dark pixels cannot nominate a hue, but still count as cover area. 12% sits
  // between a neutral cover with warm noise (8 to 10%) and a pink one (15%).
  const area = pixels.length / 4;
  if (!area || colorful < area * 0.12) return null;
  return { hues, minimumSupport: Math.max(visible * 0.06, area * 0.01) };
}

export function coverPalette(colors: ImageColorsResult | null, coverage: ReturnType<typeof colorCoverage>) {
  if (!coverage) return null;
  const candidates = !colors ? [] : colors.platform === 'ios'
    ? [colors.primary, colors.secondary, colors.detail, colors.background]
    : [colors.vibrant, colors.lightVibrant, colors.darkVibrant, colors.dominant, colors.muted, colors.lightMuted, colors.darkMuted];
  // Count nearby hues within 20 degrees to tolerate palette quantization.
  const support = (bin: number) => [-2,-1,0,1,2].reduce((sum,d)=>sum+coverage.hues[(bin+d+36)%36], 0);
  const supported = candidates.filter(c=>/^#[0-9a-f]{6}$/i.test(c)).map(fromHex).filter(({h,s,v})=>
    s >= 0.2 && v >= 0.14 && support(Math.round(h*36)) >= coverage.minimumSupport);
  if (!supported.length) {
    // iOS ranks exact repeated colors, so a small flat black area can beat a whole
    // blue cover and leave no usable swatch. Use the cover's own main hue then.
    const main = coverage.hues.reduce((best,count,bin,all)=>{
      const gain = support(bin)-support(best);
      return gain > 0 || (!gain && count > all[best]) ? bin : best;
    }, 0);
    if (support(main) < coverage.minimumSupport) return null;
    supported.push({h:main/36, s:0.55, v:1});
  }
  const highlight = supported[0];
  const accent = supported.find(c=>{
    const delta=Math.abs(c.h-highlight.h);
    return Math.min(delta,1-delta)>0.1;
  }) ?? highlight;
  return {highlight,accent};
}

// Keep the selected hue and a lightness floor of about 72% at full value.
// Preserve intentional near-whites, including the warm Pure preset.
export function brightReveal(hex: string) {
  const { h, s, v } = fromHex(hex);
  if (v >= 0.94 && v * (1 - s / 2) >= 0.71) return hex;
  if (s < 0.03) return '#FFF5DD';
  return toHex({ h, s: Math.min(0.56, Math.max(0.24, s)), v: 1 });
}

// Limit glare on bright covers without dimming already dark artwork further.
export function staticShade(background: number[]) {
  'worklet';
  const [r, g, b] = background;
  return Math.min(0.72, 72 / Math.max(1, 0.213 * r + 0.715 * g + 0.072 * b));
}

// Dim 50 preserves the legacy adaptive shade. Dim 0 shows the source.
export function coverOpacity(background: number[] | undefined, dim = 50) {
  const baseline = background ? staticShade(background) : 0.72;
  return dim <= 50 ? 1 - (1 - baseline) * dim / 50 : baseline * (100 - dim) / 50;
}

export function backdrop(
  background: number[],
  dynamic: boolean,
  overlay: string,
  staticStyle?: 'cover' | 'solid',
  staticDim?: number,
  solidTint = '#0A0B11',
) {
  if (!dynamic && staticStyle === 'solid') {
    return solidTint;
  }
  const opacity = coverOpacity(background, staticDim);
  const bg =
    '#' +
    background
      .map((c, i) => {
        const shaded = dynamic
          ? c * 0.42 + [5, 5, 8][i]
          : c * opacity;
        const channel =
          dynamic && overlay !== 'native'
            ? shaded * 0.4 + parseInt(overlay.slice(1 + i * 2, 3 + i * 2), 16) * 0.6
            : shaded;
        return Math.round(Math.max(0, Math.min(255, channel))).toString(16).padStart(2, '0');
      })
      .join('');
  return bg;
}
export function albumSwatch(
  palette: ReturnType<typeof coverPalette>,
  background: number[],
  dynamic: boolean,
  overlay: string,
  field: 'highlight' | 'accent',
  staticStyle?: 'cover' | 'solid',
  staticDim?: number,
  solidTint?: string,
) {
  return palette
    ? readableSwatch(palette[field], background, dynamic, overlay, field, staticStyle, staticDim, solidTint)
    : '#FFFFFF';
}

export function readableSwatch(
  swatch: HSV,
  background: number[],
  dynamic: boolean,
  overlay: string,
  field: 'highlight' | 'accent',
  staticStyle?: 'cover' | 'solid',
  staticDim?: number,
  solidTint?: string,
) {
  const bg = backdrop(background, dynamic, overlay, staticStyle, staticDim, solidTint);
  const saturation = Math.max(0.55, swatch.s);
  const target = field === 'highlight' ? 7 : 5;
  let best = '',
    highest = 0;
  // Preserve the hue. Bright covers can require a dark saturated foreground.
  for (let i = 0; i <= 24; i++) {
    const color = toHex({
      h: swatch.h,
      s: Math.min(field === 'highlight' ? 0.56 : 1, Math.max(0.34, saturation - i * 0.045)),
      v: 1,
    });
    const ratio = contrast(color, bg);
    if (ratio >= target) return color;
    if (ratio > highest) {
      best = color;
      highest = ratio;
    }
  }
  if (field === 'highlight' || highest >= 4.5) return best;
  for (let i = 18; i >= 3; i--) {
    const color = toHex({ h: swatch.h, s: saturation, v: i / 20 });
    const ratio = contrast(color, bg);
    if (ratio >= target) return color;
    if (ratio > highest) {
      best = color;
      highest = ratio;
    }
  }
  return best;
}
