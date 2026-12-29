/**
 * Hex colours, colour-space helpers, and ANSI utilities used by the UI.
 * OpenLauncher speaks 24-bit SGR colour directly so any #rrggbb value renders
 * exactly in supporting terminals and in the native window host.
 */

export interface Rgb {
  r: number;
  g: number;
  b: number;
}

export interface Hsv {
  /** Hue in degrees, 0 <= h < 360. */
  h: number;
  /** Saturation, 0..1. */
  s: number;
  /** Value/brightness, 0..1. */
  v: number;
}

function clampChannel(value: number): number {
  return Math.max(0, Math.min(255, Math.round(value)));
}

function clampUnit(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** Accept #rgb, #rrggbb, or the same without '#', and return lowercase #rrggbb. */
export function normalizeHex(input: string): string | null {
  const cleaned = input.trim().replace(/^#/, '');
  if (/^[0-9a-fA-F]{3}$/.test(cleaned)) {
    const expanded = cleaned
      .split('')
      .map((char) => `${char}${char}`)
      .join('');
    return `#${expanded.toLowerCase()}`;
  }
  if (/^[0-9a-fA-F]{6}$/.test(cleaned)) return `#${cleaned.toLowerCase()}`;
  return null;
}

export function parseHex(hex: string): Rgb {
  const normalized = normalizeHex(hex);
  if (!normalized) throw new Error(`Invalid hex colour: ${hex}`);
  return {
    r: Number.parseInt(normalized.slice(1, 3), 16),
    g: Number.parseInt(normalized.slice(3, 5), 16),
    b: Number.parseInt(normalized.slice(5, 7), 16),
  };
}

export function rgbToHex(rgb: Rgb): string {
  const toHex = (value: number): string => clampChannel(value).toString(16).padStart(2, '0');
  return `#${toHex(rgb.r)}${toHex(rgb.g)}${toHex(rgb.b)}`;
}

/** Blend `from` toward `to`; amount 0 returns `from`, amount 1 returns `to`. */
export function mixHex(from: string, to: string, amount: number): string {
  const a = parseHex(from);
  const b = parseHex(to);
  const t = clampUnit(amount);
  return rgbToHex({
    r: a.r + (b.r - a.r) * t,
    g: a.g + (b.g - a.g) * t,
    b: a.b + (b.b - a.b) * t,
  });
}

export function rgbToHsv(rgb: Rgb): Hsv {
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  let h = 0;
  if (delta > 0) {
    if (max === r) h = 60 * (((g - b) / delta) % 6);
    else if (max === g) h = 60 * ((b - r) / delta + 2);
    else h = 60 * ((r - g) / delta + 4);
  }
  if (h < 0) h += 360;
  return { h: h % 360, s: max === 0 ? 0 : delta / max, v: max };
}

export function hsvToRgb(hsv: Hsv): Rgb {
  const h = ((hsv.h % 360) + 360) % 360;
  const s = clampUnit(hsv.s);
  const v = clampUnit(hsv.v);
  const c = v * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = v - c;
  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (h < 60) [rp, gp, bp] = [c, x, 0];
  else if (h < 120) [rp, gp, bp] = [x, c, 0];
  else if (h < 180) [rp, gp, bp] = [0, c, x];
  else if (h < 240) [rp, gp, bp] = [0, x, c];
  else if (h < 300) [rp, gp, bp] = [x, 0, c];
  else [rp, gp, bp] = [c, 0, x];
  return {
    r: clampChannel((rp + m) * 255),
    g: clampChannel((gp + m) * 255),
    b: clampChannel((bp + m) * 255),
  };
}

export function hexToHsv(hex: string): Hsv {
  return rgbToHsv(parseHex(hex));
}

export function hsvToHex(hsv: Hsv): string {
  return rgbToHex(hsvToRgb(hsv));
}

/** Shift HSL lightness while keeping hue and saturation. */
export function adjustLightness(hex: string, delta: number): string {
  const rgb = parseHex(hex);
  const r = rgb.r / 255;
  const g = rgb.g / 255;
  const b = rgb.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  const d = max - min;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  let h = 0;
  if (d > 0) {
    if (max === r) h = 60 * (((g - b) / d) % 6);
    else if (max === g) h = 60 * ((b - r) / d + 2);
    else h = 60 * ((r - g) / d + 4);
  }
  if (h < 0) h += 360;
  const nextL = clampUnit(l + delta);
  const c = (1 - Math.abs(2 * nextL - 1)) * s;
  const x = c * (1 - Math.abs(((h / 60) % 2) - 1));
  const m = nextL - c / 2;
  let rp = 0;
  let gp = 0;
  let bp = 0;
  if (h < 60) [rp, gp, bp] = [c, x, 0];
  else if (h < 120) [rp, gp, bp] = [x, c, 0];
  else if (h < 180) [rp, gp, bp] = [0, c, x];
  else if (h < 240) [rp, gp, bp] = [0, x, c];
  else if (h < 300) [rp, gp, bp] = [x, 0, c];
  else [rp, gp, bp] = [c, 0, x];
  return rgbToHex({
    r: (rp + m) * 255,
    g: (gp + m) * 255,
    b: (bp + m) * 255,
  });
}

/** WCAG relative luminance for #rrggbb. */
export function relativeLuminance(hex: string): number {
  const { r, g, b } = parseHex(hex);
  const channel = (value: number): number => {
    const c = value / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
}

/** WCAG contrast ratio between two colours, from 1 to 21. */
export function contrastRatio(a: string, b: string): number {
  const la = relativeLuminance(a);
  const lb = relativeLuminance(b);
  const light = Math.max(la, lb);
  const dark = Math.min(la, lb);
  return (light + 0.05) / (dark + 0.05);
}

/** Pick black or white foreground text for a coloured swatch. */
export function contrastText(hex: string): string {
  return relativeLuminance(hex) > 0.42 ? '#000000' : '#ffffff';
}

const ANSI_CSI_PATTERN = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_PATTERN = /\x1b\][^\x07]*(?:\x07|\x1b\\)/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_OSC_PATTERN, '').replace(ANSI_CSI_PATTERN, '');
}

export function visibleLength(text: string): number {
  return stripAnsi(text).length;
}

interface ActiveStyle {
  type: 'fg' | 'bg' | 'bold';
  close: string;
}

function removeLastStyle(active: ActiveStyle[], type: ActiveStyle['type']): void {
  for (let index = active.length - 1; index >= 0; index -= 1) {
    if (active[index]!.type === type) {
      active.splice(index, 1);
      return;
    }
  }
}

function trackSgrState(sequence: string, active: ActiveStyle[]): void {
  if (!sequence.startsWith('\x1b[') || !sequence.endsWith('m')) return;
  const params = sequence.slice(2, -1);
  if (params === '' || params === '0') {
    active.length = 0;
    return;
  }
  const first = Number.parseInt(params.split(';')[0] || '0', 10);
  if (first === 0) {
    active.length = 0;
  } else if (first === 1) {
    active.push({ type: 'bold', close: '\x1b[22m' });
  } else if (first === 22) {
    removeLastStyle(active, 'bold');
  } else if (first === 39) {
    removeLastStyle(active, 'fg');
  } else if (first === 49) {
    removeLastStyle(active, 'bg');
  } else if (first === 38 || (first >= 30 && first <= 37) || (first >= 90 && first <= 97)) {
    active.push({ type: 'fg', close: '\x1b[39m' });
  } else if (first === 48 || (first >= 40 && first <= 47) || (first >= 100 && first <= 107)) {
    active.push({ type: 'bg', close: '\x1b[49m' });
  }
}

/**
 * Keep the first `maxUnits` visible UTF-16 code units of styled text, preserving
 * the ANSI state needed for the prefix and closing styles opened inside it.
 */
export function sliceAnsiPrefix(text: string, maxUnits: number): string {
  if (maxUnits <= 0) return '';
  const pattern = new RegExp(ANSI_CSI_PATTERN.source, 'g');
  let result = '';
  let used = 0;
  let cursor = 0;
  let full = false;
  const active: ActiveStyle[] = [];
  let match: RegExpExecArray | null;

  const appendPlain = (plain: string): boolean => {
    if (!plain) return true;
    const remaining = maxUnits - used;
    if (remaining <= 0) return false;
    if (plain.length <= remaining) {
      result += plain;
      used += plain.length;
      return true;
    }
    result += plain.slice(0, remaining);
    used += remaining;
    return false;
  };

  while ((match = pattern.exec(text)) !== null) {
    if (!appendPlain(text.slice(cursor, match.index))) {
      full = true;
      break;
    }
    if (used >= maxUnits) {
      full = true;
      break;
    }
    const sequence = match[0];
    result += sequence;
    trackSgrState(sequence, active);
    cursor = pattern.lastIndex;
  }

  if (!full && cursor < text.length) {
    const tail = text.slice(cursor);
    const remaining = maxUnits - used;
    result += tail.slice(0, Math.max(0, remaining));
  }

  for (let index = active.length - 1; index >= 0; index -= 1) {
    result += active[index]!.close;
  }
  return result;
}
