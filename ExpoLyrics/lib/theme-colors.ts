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

// Deterministic k-means over a 40x40 cover thumbnail. Farthest-first seeds
// keep small colorful regions separate from large neutral foregrounds.
export function coverPalette(pixels: Uint8Array | Float32Array) {
  'worklet';
  const centers: number[][] = [];
  const distances = new Float32Array(pixels.length / 4).fill(Infinity);
  let seed = 0;
  for (let k = 0; k < 10; k++) {
    const center = [pixels[seed], pixels[seed + 1], pixels[seed + 2], 0];
    centers.push(center);
    let farthest = 0;
    for (let i = 0; i < pixels.length; i += 4) {
      const d =
        (pixels[i] - center[0]) ** 2 + (pixels[i + 1] - center[1]) ** 2 + (pixels[i + 2] - center[2]) ** 2;
      distances[i / 4] = Math.min(distances[i / 4], d);
      if (distances[i / 4] > farthest) {
        farthest = distances[i / 4];
        seed = i;
      }
    }
    if (farthest < 16) break;
  }
  for (let pass = 0; pass < 6; pass++) {
    const sums = centers.map(() => [0, 0, 0, 0]);
    for (let i = 0; i < pixels.length; i += 4) {
      let best = 0,
        distance = Infinity;
      for (let k = 0; k < centers.length; k++) {
        const c = centers[k];
        const d = (pixels[i] - c[0]) ** 2 + (pixels[i + 1] - c[1]) ** 2 + (pixels[i + 2] - c[2]) ** 2;
        if (d < distance) {
          best = k;
          distance = d;
        }
      }
      const sum = sums[best];
      sum[0] += pixels[i];
      sum[1] += pixels[i + 1];
      sum[2] += pixels[i + 2];
      sum[3]++;
    }
    for (let k = 0; k < centers.length; k++) {
      const [r, g, b, n] = sums[k];
      if (n) centers[k] = [r / n, g / n, b / n, n];
    }
  }
  const ranked = centers
    .map(([r, g, b, n]) => {
      const hsv = rgbToHsv(r, g, b);
      const population = (n * 4) / pixels.length;
      const score = hsv.s * Math.sqrt(hsv.v) * Math.min(1, population / 0.04) * population ** 0.18;
      return { hsv, score, chroma: Math.max(r, g, b) - Math.min(r, g, b) };
    })
    .filter((c) => c.chroma > 3)
    .sort((a, b) => b.score - a.score);
  const first = ranked[0];
  if (!first) return null;
  const second = ranked.find((c) => {
    const delta = Math.abs(c.hsv.h - first.hsv.h);
    return Math.min(delta, 1 - delta) > 0.1 && c.score >= first.score * 0.45;
  });
  return { highlight: first.hsv, accent: (second ?? first).hsv };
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

export function backdrop(background: number[], dynamic: boolean, overlay: string) {
  const bg =
    '#' +
    background
      .map((c, i) => {
        const shaded = dynamic ? c * 0.42 + [5, 5, 8][i] : c * staticShade(background);
        const channel =
          dynamic && overlay !== 'native'
            ? shaded * 0.4 + parseInt(overlay.slice(1 + i * 2, 3 + i * 2), 16) * 0.6
            : shaded;
        return Math.round(channel).toString(16).padStart(2, '0');
      })
      .join('');
  return bg;
}
export function readableSwatch(
  swatch: HSV,
  background: number[],
  dynamic: boolean,
  overlay: string,
  field: 'highlight' | 'accent',
) {
  const bg = backdrop(background, dynamic, overlay);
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
