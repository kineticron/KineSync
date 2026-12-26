/**
 * Colour helpers for the share screen's colour picker: #RRGGBB to hue,
 * saturation and brightness and back, and reading what someone types as a
 * colour. Pure, so they are tested directly.
 */
export type Hsv = { h: number; s: number; v: number };

/** A typed colour as #RRGGBB (with or without #, three or six digits), or null if it is not one. */
export function normalizeHex(text: string): string | null {
  const match = /^#?([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(text.trim());
  if (!match) return null;
  const digits = match[1].length === 3 ? match[1].split('').map((digit) => digit + digit).join('') : match[1];
  return `#${digits.toUpperCase()}`;
}

/** #RRGGBB to hue (0 to 360), saturation and brightness (0 to 1). */
export function hexToHsv(hex: string): Hsv {
  const color = normalizeHex(hex) ?? '#FFFFFF';
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16) / 255);
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta) {
    if (max === r) h = ((g - b) / delta) % 6;
    else if (max === g) h = (b - r) / delta + 2;
    else h = (r - g) / delta + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max ? delta / max : 0, v: max };
}

/** Hue, saturation and brightness to #RRGGBB. */
export function hsvToHex({ h, s, v }: Hsv): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(1, s));
  const val = Math.max(0, Math.min(1, v));
  const c = val * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = val - c;
  const [r, g, b] = hue < 60 ? [c, x, 0] : hue < 120 ? [x, c, 0] : hue < 180 ? [0, c, x] : hue < 240 ? [0, x, c] : hue < 300 ? [x, 0, c] : [c, 0, x];
  return `#${[r, g, b].map((part) => Math.round((part + m) * 255).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

/** Whether a #RRGGBB colour is light enough to need dark marks on it. */
export function isLightHex(hex: string) {
  const color = normalizeHex(hex) ?? '#FFFFFF';
  const [r, g, b] = [1, 3, 5].map((at) => parseInt(color.slice(at, at + 2), 16) / 255);
  return 0.2126 * r + 0.7152 * g + 0.0722 * b > 0.55;
}

/** The lyrics' size on Photo and Clear, as a share of the usual size. */
export const TEXT_SCALE = { min: 0.6, max: 1.6, step: 0.05 };
