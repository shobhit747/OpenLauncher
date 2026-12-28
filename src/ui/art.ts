import { t, visibleLength } from './theme.js';

/** Minimal four-row diamond drawn with slashes only. */
const EMBLEM = ['  /\\  ', ' /  \\ ', ' \\  / ', '  \\/  '];

/** Cool analogous gradient for the emblem, alternating two close shades per side. */
const EMBLEM_COLORS = [t.mint, t.mintSoft, t.sky, t.mintSoft];

export const EMBLEM_HEIGHT = EMBLEM.length;
export const EMBLEM_WIDTH = EMBLEM[0]!.length;

/** Render the compact slash emblem. Empty when the available width is too small. */
export function emblemArt(maxWidth: number): string[] {
  if (maxWidth < EMBLEM_WIDTH) return [];
  return EMBLEM.map((row, index) => EMBLEM_COLORS[index % EMBLEM_COLORS.length]!(row));
}

/** The emblem centered inside `width` visible columns. */
export function centeredEmblem(width: number): string[] {
  const art = emblemArt(width);
  if (art.length === 0) return [];
  const indent = ' '.repeat(Math.max(0, Math.floor((width - EMBLEM_WIDTH) / 2)));
  return art.map((line) => `${indent}${line}`);
}

/** Visible width of a rendered emblem line (used by tests and callers). */
export function emblemLineWidth(line: string): number {
  return visibleLength(line);
}
