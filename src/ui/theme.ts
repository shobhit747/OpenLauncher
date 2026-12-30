import os from 'node:os';
import path from 'node:path';
import {
  mixHex,
  normalizeHex,
  parseHex,
  sliceAnsiPrefix,
  stripAnsi as stripAnsiCodes,
} from '../core/color.js';

/** Roles for the default rose accent, warm-neutral greys, and status colours. */
const ROSE_PALETTE = {
  canvas: '#000000',
  surface: '#0c0c0e',
  highlight: '#0c0c0e',
  border: '#26262b',
  text: '#f4f4f5',
  soft: '#a1a1aa',
  muted: '#5c5c66',
  accent: '#fb7185',
  accentSoft: '#fda4af',
  accentDeep: '#be123c',
  success: '#34d399',
  warning: '#fbbf24',
  danger: '#f87171',
  info: '#93c5fd',
} as const;

/**
 * OpenLauncher's default palette: a pure black canvas with rose accents,
 * warm-neutral greys, and distinct semantic status colours.
 */
export const DEFAULT_PALETTE = {
  canvas: ROSE_PALETTE.canvas,
  surface: ROSE_PALETTE.surface,
  surfaceAlt: ROSE_PALETTE.surface,
  highlight: ROSE_PALETTE.highlight,
  border: ROSE_PALETTE.border,
  borderBright: ROSE_PALETTE.border,
  text: ROSE_PALETTE.text,
  soft: ROSE_PALETTE.soft,
  muted: ROSE_PALETTE.muted,
  faint: ROSE_PALETTE.muted,
  mint: ROSE_PALETTE.accent,
  mintSoft: ROSE_PALETTE.accentSoft,
  mintDeep: ROSE_PALETTE.accentDeep,
  sky: ROSE_PALETTE.info,
  skySoft: ROSE_PALETTE.info,
  skyDeep: ROSE_PALETTE.info,
  lilac: ROSE_PALETTE.accentSoft,
  peach: ROSE_PALETTE.warning,
  rose: ROSE_PALETTE.accent,
  green: ROSE_PALETTE.success,
  yellow: ROSE_PALETTE.warning,
  red: ROSE_PALETTE.danger,
  redSoft: ROSE_PALETTE.danger,
} as const;

export type Palette = { [K in keyof typeof DEFAULT_PALETTE]: string };

/** The built-in rose accent used when no custom accent is configured. */
export const DEFAULT_ACCENT = DEFAULT_PALETTE.mint;

/** The active palette. Updated by setAccentColor(). */
export let PALETTE: Palette = DEFAULT_PALETTE;

/** Build a palette around a custom accent while keeping neutral chrome fixed. */
export function derivePalette(accentColor: string | null): Palette {
  if (!accentColor) return { ...DEFAULT_PALETTE };
  const accent = normalizeHex(accentColor);
  if (!accent) return { ...DEFAULT_PALETTE };

  const soft = mixHex(accent, '#ffffff', 0.55);
  const deep = mixHex(accent, '#000000', 0.18);
  const text = mixHex(accent, '#ffffff', 0.8);

  return {
    ...DEFAULT_PALETTE,
    text,
    soft,
    mint: accent,
    mintSoft: soft,
    mintDeep: deep,
    lilac: soft,
    rose: accent,
  };
}

function rgbSequence(rgb: { r: number; g: number; b: number }): string {
  return `${rgb.r};${rgb.g};${rgb.b}`;
}

function fgSequence(hex: string): string {
  return `\x1b[38;2;${rgbSequence(parseHex(hex))}m`;
}

function bgSequence(hex: string): string {
  return `\x1b[48;2;${rgbSequence(parseHex(hex))}m`;
}

type PaletteKey = keyof Palette;
type AnsiSet = Record<PaletteKey, { fg: string; bg: string }>;

function buildAnsi(palette: Palette): AnsiSet {
  const result = {} as AnsiSet;
  for (const key of Object.keys(palette) as PaletteKey[]) {
    const hex = palette[key];
    result[key] = { fg: fgSequence(hex), bg: bgSequence(hex) };
  }
  return result;
}

let ansi = buildAnsi(PALETTE);
let activeAccent: string | null = null;

/**
 * Switch the active accent colour. `null` restores the built-in default
 * palette (including its warm-neutral text shades); any valid #rgb/#rrggbb
 * value changes the accent/text family across the whole interface.
 */
export function setAccentColor(accentColor: string | null): string | null {
  const normalized = accentColor ? normalizeHex(accentColor) : null;
  activeAccent = normalized;
  PALETTE = derivePalette(normalized);
  ansi = buildAnsi(PALETTE);
  if (process.env.OPENLAUNCHER_WINDOW_HOST === '1' && process.stdout.isTTY) {
    try {
      process.stdout.write(`\x1b]777;accent=${normalized ?? DEFAULT_ACCENT}\x07`);
    } catch {
      // Header colour sync is best-effort.
    }
  }
  return normalized;
}

/** Configured custom accent, or null when the built-in default is active. */
export function activeAccentColor(): string | null {
  return activeAccent;
}

/** Effective accent hex (configured custom accent or the built-in rose). */
export function effectiveAccentColor(): string {
  return activeAccent ?? DEFAULT_ACCENT;
}

/** Minimum blank columns at the left and right edges of the TUI. */
export const SCREEN_MARGIN_X = 2;
/** Outer margin used by static CLI output. */
export const CLI_MARGIN_X = 2;

function fg(key: PaletteKey): (text: string) => string {
  return (text: string): string => {
    if (!colorEnabled()) return text;
    return `${ansi[key].fg}${text}\x1b[39m`;
  };
}

function bg(key: PaletteKey): (text: string) => string {
  return (text: string): string => {
    if (!colorEnabled()) return text;
    return `${ansi[key].bg}${text}\x1b[49m`;
  };
}

function boldFg(key: PaletteKey): (text: string) => string {
  return (text: string): string => {
    if (!colorEnabled()) return text;
    return `\x1b[1m${ansi[key].fg}${text}\x1b[39m\x1b[22m`;
  };
}

/** Paint text with an arbitrary #rrggbb foreground colour. */
export function paintFg(hex: string, text: string): string {
  if (!colorEnabled()) return text;
  return `${fgSequence(hex)}${text}\x1b[39m`;
}

/** Paint text with an arbitrary #rrggbb background colour. */
export function paintBg(hex: string, text: string): string {
  if (!colorEnabled()) return text;
  return `${bgSequence(hex)}${text}\x1b[49m`;
}

/** Paint text with explicit foreground and background #rrggbb colours. */
export function paintCell(foreground: string, background: string, text: string): string {
  if (!colorEnabled()) return text;
  return `${fgSequence(foreground)}${bgSequence(background)}${text}\x1b[39m\x1b[49m`;
}

/** Re-open the canvas background after custom-coloured cells reset SGR 49. */
export function openCanvasBackground(): string {
  if (!colorEnabled()) return '';
  return bgSequence(PALETTE.canvas);
}

/**
 * Paint a contiguous row of solid colour cells. Each swatch is `width` cells
 * wide and uses background fills (not block glyphs) so blocks touch with zero
 * gap and each swatch is width cells by one cell tall.
 */
export function paintSwatches(colors: string[], width = 2): string {
  const cellCount = Math.max(1, Math.floor(width));
  if (!colorEnabled()) return '█'.repeat(cellCount * colors.length);
  const cells = ' '.repeat(cellCount);
  return `${colors.map((hex) => `${bgSequence(hex)}${cells}`).join('')}${openCanvasBackground()}`;
}

export const t = {
  text: fg('text'),
  soft: fg('soft'),
  muted: fg('muted'),
  faint: fg('faint'),
  mint: fg('mint'),
  mintSoft: fg('mintSoft'),
  mintDeep: fg('mintDeep'),
  sky: fg('sky'),
  skySoft: fg('skySoft'),
  skyDeep: fg('skyDeep'),
  lilac: fg('lilac'),
  peach: fg('peach'),
  rose: fg('rose'),
  green: fg('green'),
  yellow: fg('yellow'),
  red: fg('red'),
  redSoft: fg('redSoft'),
  border: fg('border'),
  borderBright: fg('borderBright'),
  bold: (text: string): string => (colorEnabled() ? `\x1b[1m${text}\x1b[22m` : text),
  boldMint: boldFg('mint'),
  boldText: boldFg('text'),
  boldSoft: boldFg('soft'),
} as const;

export const bgT = {
  canvas: bg('canvas'),
  surface: bg('surface'),
  surfaceAlt: bg('surfaceAlt'),
  highlight: bg('highlight'),
  mint: bg('mint'),
} as const;

/** Enable/disable colour output globally (honours NO_COLOR at call time). */
export function configureColor(enabled: boolean): void {
  if (enabled) {
    delete process.env.NO_COLOR;
  } else {
    process.env.NO_COLOR = '1';
  }
}

export function colorEnabled(): boolean {
  return !process.env.NO_COLOR;
}

export function visibleLength(text: string): number {
  return stripAnsiCodes(text).length;
}

export function stripAnsi(text: string): string {
  return stripAnsiCodes(text);
}

/** Clip styled text to a visible width, appending an ellipsis when shortened. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return '';
  if (visibleLength(text) <= width) return text;
  if (width === 1) return '…';
  return `${sliceAnsiPrefix(text, width - 1)}…`;
}

/** Fit styled text to an exact visible width, truncating or padding as needed. */
export function fit(text: string, width: number, align: 'left' | 'right' = 'left'): string {
  if (width <= 0) return '';
  const fitted = truncate(text, width);
  const gap = width - visibleLength(fitted);
  if (gap <= 0) return fitted;
  return align === 'right' ? `${' '.repeat(gap)}${fitted}` : `${fitted}${' '.repeat(gap)}`;
}

export function fitBoth(text: string, width: number): string {
  return fit(text, width);
}

export function plainTruncate(text: string, width: number): string {
  if (width <= 0) return '';
  if (text.length <= width) return text;
  if (width === 1) return '…';
  return `${text.slice(0, width - 1)}…`;
}

/** Shorten absolute paths under the user's home directory to use ~. */
export function shortPath(target: string, maxWidth?: number): string {
  const home = os.homedir();
  let display = target;
  if (target === home) display = '~';
  else if (target.startsWith(home + path.sep)) display = `~${target.slice(home.length)}`;
  if (maxWidth !== undefined && visibleLength(display) > maxWidth) {
    const keepTail = Math.max(4, maxWidth - 2);
    const tail = display.slice(-keepTail);
    display = `…${tail}`;
  }
  return display;
}

/** Shorten a long path in the middle so both the root and filename remain readable. */
export function middlePath(target: string, maxWidth: number): string {
  const display = shortPath(target);
  if (maxWidth <= 4 || display.length <= maxWidth) return display;
  const head = Math.ceil((maxWidth - 1) / 2);
  const tail = Math.floor((maxWidth - 1) / 2);
  return `${display.slice(0, head)}…${display.slice(display.length - tail)}`;
}

export interface Hint {
  key: string;
  label: string;
}

export function hints(items: Hint[]): string {
  return items.map((item) => `${t.mintSoft(item.key)} ${t.muted(item.label)}`).join(t.faint('  ·  '));
}

export function brand(): string {
  return `${t.mint('◆')} ${t.boldText('OPENLAUNCHER')}`;
}

export function brandRight(version: string): string {
  return `${t.bold(version)} ${t.faint('·')} ${t.muted('standalone')} ${t.faint('·')} ${t.muted('linux')}`;
}

export function sectionHeading(title: string, meta?: string, width?: number): string {
  const left = `${t.boldText(title.toUpperCase())}`;
  const right = meta ? t.muted(meta) : '';
  if (width === undefined) return right ? `${left}  ${t.faint('·')}  ${right}` : left;
  const gap = Math.max(2, width - visibleLength(left) - visibleLength(right));
  return `${left}${' '.repeat(gap)}${right}`;
}

export function hr(width: number, style: (text: string) => string = t.border): string {
  return style('─'.repeat(Math.max(1, width)));
}

export interface BoxOptions {
  width: number;
  title?: string;
  lines: string[];
  padding?: number;
  titleStyle?: (text: string) => string;
  surface?: boolean;
}

/**
 * Draw a rounded box. Every returned line has exactly `width` visible columns.
 * Lines are padded/truncated to the inner width, so callers can pass styled strings.
 */
export function box(options: BoxOptions): string[] {
  const width = Math.max(12, options.width);
  const padding = options.padding ?? 1;
  const innerWidth = Math.max(1, width - 2 - padding * 2);
  const border = t.border;
  const titleStyle = options.titleStyle ?? t.mintSoft;
  const pad = ' '.repeat(padding);
  const wrap = (line: string): string => (options.surface ? bgT.surface(line) : line);

  let top: string;
  if (options.title) {
    const maxTitle = Math.max(1, width - 6);
    const titlePlain = truncate(options.title, maxTitle);
    const rest = Math.max(0, width - 5 - visibleLength(titlePlain));
    top = wrap(border('╭─') + titleStyle(` ${titlePlain} `) + border(`${'─'.repeat(rest)}╮`));
  } else {
    top = wrap(border(`╭${'─'.repeat(width - 2)}╮`));
  }

  const middle = options.lines.map((line) => {
    const content = `${border('│')}${pad}${fit(line, innerWidth)}${pad}${border('│')}`;
    return wrap(content);
  });
  const bottom = wrap(border(`╰${'─'.repeat(width - 2)}╯`));
  return [top, ...middle, bottom];
}

export function terminalWidth(fallback = 100): number {
  return Math.max(40, process.stdout.columns || fallback);
}

export function terminalHeight(fallback = 24): number {
  return Math.max(12, process.stdout.rows || fallback);
}

/** Available width for static CLI blocks, leaving breathing room at both edges. */
export function contentColumns(max = 104): number {
  const columns = terminalWidth(100);
  const margin = columns >= 60 ? CLI_MARGIN_X : 0;
  return Math.max(36, Math.min(columns - margin * 2, max));
}

/** Indent every non-empty line of a CLI block by the outer screen margin. */
export function withScreenMargin(text: string): string {
  const pad = ' '.repeat(CLI_MARGIN_X);
  return text
    .split('\n')
    .map((line) => (line.length > 0 ? `${pad}${line}` : line))
    .join('\n');
}
