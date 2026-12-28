import clc from 'cli-color';
import os from 'node:os';
import path from 'node:path';

/**
 * OpenLauncher's palette: a pure black canvas with a restrained, cool analogous
 * palette — cyan-teal, light aqua, azure, and deep ocean blue — taken from
 * cli-color's xterm-256 shades. All colour output goes through cli-color's
 * xterm()/bgXterm() formatters.
 */
export const PALETTE = {
  canvas: 16, // #000000
  surface: 233, // near-black panel on the pure black canvas
  surfaceAlt: 235,
  highlight: 24, // deep ocean blue selection band
  border: 239,
  borderBright: 244,
  text: 231, // pure white
  soft: 255, // bright cool white
  muted: 250,
  faint: 245,
  mint: 44, // cyan-teal primary accent
  mintSoft: 80, // light aqua secondary accent
  mintDeep: 30, // deep teal
  sky: 39, // azure
  skySoft: 75, // soft ice blue
  skyDeep: 32,
  lilac: 75, // soft ice blue
  peach: 80, // light aqua
  rose: 39, // azure
  green: 44, // cyan-teal success
  yellow: 80, // light aqua warning
  red: 203, // muted coral for errors only
  redSoft: 210,
} as const;

/** Minimum blank columns at the left and right edges of the TUI. */
export const SCREEN_MARGIN_X = 2;
/** Outer margin used by static CLI output. */
export const CLI_MARGIN_X = 2;

const fg = (code: number): ((text: string) => string) => clc.xterm(code);
const bg = (code: number): ((text: string) => string) => clc.bgXterm(code);

export const t = {
  text: fg(PALETTE.text),
  soft: fg(PALETTE.soft),
  muted: fg(PALETTE.muted),
  faint: fg(PALETTE.faint),
  mint: fg(PALETTE.mint),
  mintSoft: fg(PALETTE.mintSoft),
  mintDeep: fg(PALETTE.mintDeep),
  sky: fg(PALETTE.sky),
  skySoft: fg(PALETTE.skySoft),
  skyDeep: fg(PALETTE.skyDeep),
  lilac: fg(PALETTE.lilac),
  peach: fg(PALETTE.peach),
  rose: fg(PALETTE.rose),
  green: fg(PALETTE.green),
  yellow: fg(PALETTE.yellow),
  red: fg(PALETTE.red),
  redSoft: fg(PALETTE.redSoft),
  border: fg(PALETTE.border),
  borderBright: fg(PALETTE.borderBright),
  bold: (text: string): string => clc.bold(text),
  boldMint: (text: string): string => clc.bold(clc.xterm(PALETTE.mint)(text)),
  boldText: (text: string): string => clc.bold(clc.xterm(PALETTE.text)(text)),
  boldSoft: (text: string): string => clc.bold(clc.xterm(PALETTE.soft)(text)),
} as const;

export const bgT = {
  canvas: bg(PALETTE.canvas),
  surface: bg(PALETTE.surface),
  surfaceAlt: bg(PALETTE.surfaceAlt),
  highlight: bg(PALETTE.highlight),
  mint: bg(PALETTE.mint),
} as const;

/** Enable/disable cli-color output globally (cli-color reads NO_COLOR at call time). */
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
  return clc.getStrippedLength(text);
}

export function stripAnsi(text: string): string {
  return clc.strip(text);
}

/** Clip styled text to a visible width, appending an ellipsis when shortened. */
export function truncate(text: string, width: number): string {
  if (width <= 0) return '';
  if (visibleLength(text) <= width) return text;
  if (width === 1) return '…';
  return `${clc.slice(text, 0, width - 1)}…`;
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
