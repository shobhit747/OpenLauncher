import { t, visibleLength } from './theme.js';

/** Uppercase ASCII glyphs used by the five-row OPENLAUNCHER wordmark. */
const GLYPHS: Record<string, readonly string[]> = {
  O: [' ### ', '#   #', '#   #', '#   #', ' ### '],
  P: ['#### ', '#   #', '#### ', '#    ', '#    '],
  E: ['#####', '#    ', '#### ', '#    ', '#####'],
  N: ['#   #', '##  #', '# # #', '#  ##', '#   #'],
  L: ['#    ', '#    ', '#    ', '#    ', '#####'],
  A: [' ### ', '#   #', '#####', '#   #', '#   #'],
  U: ['#   #', '#   #', '#   #', '#   #', ' ### '],
  C: [' ####', '#    ', '#    ', '#    ', ' ####'],
  H: ['#   #', '#   #', '#####', '#   #', '#   #'],
  R: ['#### ', '#   #', '#### ', '# #  ', '#  # '],
};

const WORDMARK = 'OPENLAUNCHER';
const GLYPH_WIDTH = 5;
const LETTER_GAP = 1;
export const ART_HEIGHT = 5;
export const ART_WIDTH = WORDMARK.length * GLYPH_WIDTH + (WORDMARK.length - 1) * LETTER_GAP;

/** Neon gradient applied one letter at a time across the wordmark. */
const GRADIENT = [t.mintSoft, t.sky, t.lilac, t.rose, t.mint, t.peach, t.yellow, t.green];

/**
 * Render the OPENLAUNCHER ASCII wordmark as a vibrant gradient. Returns an
 * empty array when the available width cannot fit the artwork.
 */
export function wordmarkArt(maxWidth: number): string[] {
  if (maxWidth < ART_WIDTH) return [];
  const rows: string[] = [];
  for (let row = 0; row < ART_HEIGHT; row += 1) {
    let line = '';
    for (let index = 0; index < WORDMARK.length; index += 1) {
      const glyph = GLYPHS[WORDMARK[index]!]![row]!;
      const paint = GRADIENT[index % GRADIENT.length]!;
      line += paint(glyph);
      if (index < WORDMARK.length - 1) line += ' '.repeat(LETTER_GAP);
    }
    rows.push(line);
  }
  return rows;
}

/** The wordmark centered inside `width` visible columns. */
export function centeredWordmark(width: number): string[] {
  const art = wordmarkArt(width);
  if (art.length === 0) return [];
  const indent = ' '.repeat(Math.max(0, Math.floor((width - ART_WIDTH) / 2)));
  return art.map((line) => `${indent}${line}`);
}

/** Visible width of a rendered wordmark line (used by tests and callers). */
export function wordmarkLineWidth(line: string): number {
  return visibleLength(line);
}
