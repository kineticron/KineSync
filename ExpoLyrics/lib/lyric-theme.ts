export type Theme = {
  style: 'spicy' | 'amll';
  size: number;
  highlight: string;
  accent: string;
  dynamic: boolean;
  /** Fallback only when album art is unavailable. */
  tint: string;
  overlay: string;
  surrounding: number;
  /** Distinguish an explicit slider setting from stock renderer opacity. */
  explicitBrightness?: true;
  /** Static background presentation mode, inspired by Spicy Lyrics. */
  staticStyle?: 'cover' | 'solid';
  /** Static cover blur strength (0-100, default 60). */
  staticBlur?: number;
  /** Static cover dim scrim (0-90, default 50). */
  staticDim?: number;
  /** Translated line size, relative to the lyric style's own (80-160, default 100). */
  translationSize?: number;
  /** Spicy only: light the whole translated line at once. */
  translationWholeLine?: boolean;
};

/** Curated coolors.co-inspired swatch palettes with pure white included for reveal & UI accent. */
export const HIGHLIGHT_SWATCHES = [
  '#FFFFFF',
  '#7CF5D8',
  '#A8DADC',
  '#F4D35E',
  '#F7B267',
  '#F28482',
  '#C8B6FF',
] as const;

export const ACCENT_SWATCHES = [
  '#FFFFFF',
  '#56CFE1',
  '#4EA8DE',
  '#90BE6D',
  '#F9C74F',
  '#F28482',
  '#B8C0FF',
] as const;

export const OVERLAY_SWATCHES = [
  '#0B132B',
  '#1C2541',
  '#231942',
  '#1B263B',
  '#2B1B17',
  '#0F2A24',
] as const;

export const presetDescriptions: Record<string, string> = {
  Tide: 'Wade in the water',
  Dusk: 'After the last light',
  Moon: 'Quiet silver glow',
  Ember: 'Warmth after midnight',
  Orchid: 'Velvet neon bloom',
  Pure: 'Clean timeless ink',
};

export const defaultTheme: Theme = {
  style: 'spicy',
  size: 100,
  highlight: 'native',
  accent: 'native',
  tint: 'native',
  overlay: 'native',
  dynamic: true,
  surrounding: 60,
};
export const presets: Record<string, Theme> = {
  Tide: {
    style: 'spicy',
    size: 100,
    highlight: '#7CF5D8',
    accent: '#3FA7FF',
    overlay: 'native',
    tint: '#06202B',
    dynamic: true,
    surrounding: 60,
  },
  Dusk: {
    style: 'amll',
    size: 105,
    highlight: '#FFB38A',
    accent: '#FF5E8F',
    overlay: 'native',
    tint: '#2A0F2E',
    dynamic: false,
    surrounding: 55,
  },
  Moon: {
    style: 'amll',
    size: 110,
    highlight: '#C9D6FF',
    accent: '#9D8CFF',
    overlay: 'native',
    tint: '#0D1030',
    dynamic: false,
    surrounding: 60,
  },
  Ember: {
    style: 'spicy',
    size: 105,
    highlight: '#FFD36E',
    accent: '#FF6B3D',
    overlay: 'native',
    tint: '#24100A',
    dynamic: true,
    surrounding: 55,
  },
  Orchid: {
    style: 'amll',
    size: 100,
    highlight: '#F5A8FF',
    accent: '#7BFFB2',
    overlay: 'native',
    tint: '#1A0B24',
    dynamic: true,
    surrounding: 65,
  },
  Pure: {
    style: 'spicy',
    size: 100,
    highlight: '#F4F1EA',
    accent: '#E8C872',
    overlay: 'native',
    tint: '#111111',
    dynamic: false,
    surrounding: 60,
  },
};

export const isHex = (s: string) => /^#[0-9a-f]{6}$/i.test(s);
export function contrast(a: string, b: string) {
  function luminance(hex: string) {
    const [r, g, b] = [1, 3, 5]
      .map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
      .map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
    return 0.05 + r * 0.2126 + g * 0.7152 + b * 0.0722;
  }
  const ratio = luminance(a) / luminance(b);
  return Math.max(ratio, 1 / ratio);
}

export function rendererTheme(theme: Theme, reveal: string) {
  const stock = theme.highlight === 'native' && theme.surrounding === 60 && !theme.explicitBrightness;
  return {
    size: theme.size,
    highlight: stock ? '' : reveal,
    surrounding: theme.surrounding,
    translationSize: theme.translationSize ?? 100,
    translationWholeLine: !!theme.translationWholeLine,
  };
}

export function encodeTheme(t: Theme) {
  const color = (v: string) => (v === 'native' ? '-' : v === 'album' ? '*' : v.slice(1));
  return [
    'KS1',
    's=' + t.style[0],
    'z=' + t.size,
    'h=' + color(t.highlight),
    'a=' + color(t.accent),
    'd=' + Number(t.dynamic),
    'b=' + color(t.tint),
    ...(t.overlay === 'native' ? [] : ['o=' + color(t.overlay).toUpperCase()]),
    'l=' + t.surrounding,
    ...(t.explicitBrightness ? ['u=1'] : []),
    ...(t.staticStyle === 'solid' ? ['ss=o'] : []),
    ...(t.staticBlur !== undefined && t.staticBlur !== 60 ? ['sb=' + t.staticBlur] : []),
    ...(t.staticDim !== undefined && t.staticDim !== 50 ? ['sd=' + t.staticDim] : []),
    ...(t.translationSize !== undefined && t.translationSize !== 100 ? ['ts=' + t.translationSize] : []),
    ...(t.translationWholeLine ? ['tw=1'] : []),
  ].join(';');
}

function invalid(): never {
  throw new Error('Invalid theme code. Copy the entire KS1 code and try again.');
}
export function decodeTheme(code: string): Theme {
  if (code.length > 1024) invalid();
  const [version, ...parts] = code.trim().split(';');
  if (!/^KS[1-9]\d*$/.test(version)) invalid();
  const t = { ...defaultTheme };
  const seen = new Set<string>();
  const number = (v: string, lo: number, hi: number) =>
    /^\d+$/.test(v) && +v >= lo && +v <= hi && +v % 5 === 0 ? +v : invalid();
  for (const part of parts) {
    const match = /^([a-z]\w*)=([^;\s]+)$/i.exec(part);
    if (!match) invalid();
    const [, k, v] = match;
    if (seen.has(k)) invalid();
    switch (k) {
      case 's':
        t.style = v === 's' ? 'spicy' : v === 'a' ? 'amll' : invalid();
        break;
      case 'z':
        t.size = number(v, 80, 130);
        break;
      case 'l':
        t.surrounding = number(v, 40, 90);
        break;
      case 'u':
        if (v !== '1') invalid();
        t.explicitBrightness = true;
        break;
      case 'ss':
        t.staticStyle = v === 'o' ? 'solid' : v === 'c' ? 'cover' : invalid();
        break;
      case 'sb':
        t.staticBlur = number(v, 0, 100);
        break;
      case 'sd':
        t.staticDim = number(v, 0, 90);
        break;
      case 'ts':
        t.translationSize = number(v, 80, 160);
        break;
      case 'tw':
        if (v !== '1') invalid();
        t.translationWholeLine = true;
        break;
      case 'd':
        t.dynamic = v === '1' ? true : v === '0' ? false : invalid();
        break;
      case 'h':
      case 'a':
      case 'o':
      case 'b': {
        const value = '#' + v.toUpperCase();
        // Before custom overlays, six-digit palette tints also shipped in mixed case.
        if (k === 'o' && v !== v.toUpperCase() && !Object.values(presets).some(p => p.tint === value)) invalid();
        t[k === 'h' ? 'highlight' : k === 'a' ? 'accent' : k === 'o' ? 'overlay' : 'tint'] =
          v === '-'
            ? 'native'
            : v === '*' && (k === 'h' || k === 'a')
              ? 'album'
              : isHex(value)
                ? value
                : invalid();
        break;
      }
      default:
        continue;
    }
    seen.add(k);
  }
  const paletteColor = (v: string) => v === 'native' || Object.values(presets).some((p) => p.tint === v);
  if (!seen.size || !paletteColor(t.tint)) invalid();
  return t;
}

// Preserve locally saved codes from versions that wrote mixed-case overlays.
export function decodeStoredTheme(code: string): Theme {
  return decodeTheme(code.replace(/;o=([a-f0-9]{6})(?=;|$)/gi, (_, hex: string) => ';o=' + hex.toUpperCase()));
}
