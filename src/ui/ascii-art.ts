import fs from 'node:fs';
import { colorEnabled } from './theme.js';

export interface ArtworkCell {
  char: string;
  /** Foreground colour as #rrggbb. */
  color: string;
}

export interface ArtworkGrid {
  columns: number;
  rows: number;
  cells: ArtworkCell[][];
}

const DEFAULT_COLOR = '#ffffff';

function normalizeColor(raw: string | undefined): string {
  if (!raw) return DEFAULT_COLOR;
  const value = raw.trim().toLowerCase();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/.exec(value);
  if (hexMatch) {
    const digits = hexMatch[1]!;
    if (digits.length === 3 || digits.length === 4) {
      return `#${digits[0]}${digits[0]}${digits[1]}${digits[1]}${digits[2]}${digits[2]}`;
    }
    return `#${digits.slice(0, 6)}`;
  }
  const rgbMatch = /^rgba?\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})(?:\s*,\s*[\d.]+)?\s*\)$/.exec(value);
  if (rgbMatch) {
    const channel = (part: string): string =>
      Math.max(0, Math.min(255, Number(part))).toString(16).padStart(2, '0');
    return `#${channel(rgbMatch[1]!)}${channel(rgbMatch[2]!)}${channel(rgbMatch[3]!)}`;
  }
  return DEFAULT_COLOR;
}

function decodeEntities(text: string): string {
  return text.replace(/&(#x?[0-9a-fA-F]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith('#x') || body.startsWith('#X')) {
      const code = Number.parseInt(body.slice(2), 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    if (body.startsWith('#')) {
      const code = Number.parseInt(body.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : match;
    }
    switch (body.toLowerCase()) {
      case 'amp':
        return '&';
      case 'lt':
        return '<';
      case 'gt':
        return '>';
      case 'quot':
        return '"';
      case 'apos':
        return "'";
      case 'nbsp':
        return ' ';
      default:
        return match;
    }
  });
}

function colorFromStyle(attributes: string): string | null {
  const styleMatch = /style\s*=\s*("([^"]*)"|'([^']*)')/i.exec(attributes);
  const style = styleMatch ? (styleMatch[2] ?? styleMatch[3] ?? '') : attributes;
  const colorMatch = /(?:^|[;\s])color\s*:\s*(#[0-9a-fA-F]{3,8}|rgba?\([^)]*\))/i.exec(style);
  return colorMatch ? normalizeColor(colorMatch[1]) : null;
}

/**
 * Parse the HTML emitted by ascii-magic's `to_html_file()` into a grid of
 * character cells with 24-bit foreground colours. Returns null when the markup
 * does not contain a `<pre>` block.
 */
export function parseAsciiArtHtml(html: string): ArtworkGrid | null {
  const preMatch = /<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/i.exec(html);
  if (!preMatch) return null;
  const rowHtml = preMatch[1]!.split(/<br\s*\/?>/i);
  const cellRows: ArtworkCell[][] = [];
  const tokenPattern = /<span\b([^>]*)>|<\/span\s*>|([^<]+)|<[^>]*>/gi;

  for (const rawRow of rowHtml) {
    const cells: ArtworkCell[] = [];
    const colorStack: string[] = [DEFAULT_COLOR];
    let match: RegExpExecArray | null;
    tokenPattern.lastIndex = 0;
    while ((match = tokenPattern.exec(rawRow)) !== null) {
      if (match[1] !== undefined) {
        // Opening span; an outer wrapper without a style keeps the current colour.
        const previous = colorStack[colorStack.length - 1] ?? DEFAULT_COLOR;
        const next = colorFromStyle(match[1]);
        colorStack.push(next ?? previous);
        continue;
      }
      if (/^<\/span/i.test(match[0])) {
        if (colorStack.length > 1) colorStack.pop();
        continue;
      }
      if (match[2] !== undefined) {
        const text = decodeEntities(match[2]);
        const color = colorStack[colorStack.length - 1] ?? DEFAULT_COLOR;
        for (const char of Array.from(text)) {
          if (char === '\r' || char === '\n') continue;
          if (char === '\t') {
            for (let i = 0; i < 4; i += 1) cells.push({ char: ' ', color });
            continue;
          }
          cells.push({ char, color });
        }
      }
    }
    // Trailing empty rows after the final <br /> are not part of the art.
    while (cells.length > 0 && cells[cells.length - 1]!.char === ' ') cells.pop();
    if (cells.length > 0) cellRows.push(cells);
  }

  if (cellRows.length === 0) return null;
  const columns = Math.max(...cellRows.map((row) => row.length));
  if (columns <= 0) return null;
  for (const row of cellRows) {
    while (row.length < columns) row.push({ char: ' ', color: DEFAULT_COLOR });
  }
  return { columns, rows: cellRows.length, cells: cellRows };
}

export interface ScaleOptions {
  /** Enable 24-bit ANSI output; defaults to the active theme colour setting. */
  color?: boolean;
}

/** Nearest-neighbour resize preserving the grid's character aspect ratio. */
export function scaleArtworkGrid(grid: ArtworkGrid, columns: number, rows: number): ArtworkGrid {
  const targetColumns = Math.max(1, Math.floor(columns));
  const targetRows = Math.max(1, Math.floor(rows));
  if (targetColumns === grid.columns && targetRows === grid.rows) return grid;
  const cells: ArtworkCell[][] = [];
  for (let y = 0; y < targetRows; y += 1) {
    const sourceY = Math.min(grid.rows - 1, Math.floor(((y + 0.5) * grid.rows) / targetRows));
    const sourceRow = grid.cells[sourceY]!;
    const row: ArtworkCell[] = [];
    for (let x = 0; x < targetColumns; x += 1) {
      const sourceX = Math.min(grid.columns - 1, Math.floor(((x + 0.5) * grid.columns) / targetColumns));
      const cell = sourceRow[sourceX];
      row.push(cell ? { char: cell.char === '\u00a0' ? ' ' : cell.char, color: cell.color } : { char: ' ', color: DEFAULT_COLOR });
    }
    cells.push(row);
  }
  return { columns: targetColumns, rows: targetRows, cells };
}

/** Fit a grid inside a box while preserving its aspect ratio. */
export function fitArtworkGrid(grid: ArtworkGrid, maxColumns: number, maxRows: number): ArtworkGrid | null {
  const limitColumns = Math.floor(maxColumns);
  const limitRows = Math.floor(maxRows);
  if (limitColumns < 1 || limitRows < 1) return null;
  const aspect = grid.rows / grid.columns;
  let columns = limitColumns;
  let rows = Math.max(1, Math.round(columns * aspect));
  if (rows > limitRows) {
    rows = limitRows;
    columns = Math.max(1, Math.round(rows / aspect));
  }
  columns = Math.max(1, Math.min(columns, limitColumns));
  rows = Math.max(1, Math.min(rows, limitRows));
  return scaleArtworkGrid(grid, columns, rows);
}

function fgSequence(hex: string): string {
  const value = hex.replace('#', '');
  const r = Number.parseInt(value.slice(0, 2), 16) || 0;
  const g = Number.parseInt(value.slice(2, 4), 16) || 0;
  const b = Number.parseInt(value.slice(4, 6), 16) || 0;
  return `\x1b[38;2;${r};${g};${b}m`;
}

/** Convert a scaled grid into terminal rows (grouped 24-bit foreground SGR). */
export function renderArtworkGrid(grid: ArtworkGrid, options: ScaleOptions = {}): string[] {
  const color = options.color ?? colorEnabled();
  const lines: string[] = [];
  for (const row of grid.cells) {
    let out = '';
    let runColor: string | null = null;
    let run = '';
    const flush = (): void => {
      if (!run) return;
      if (color && runColor) out += `${fgSequence(runColor)}${run}\x1b[39m`;
      else out += run;
      run = '';
      runColor = null;
    };
    for (const cell of row) {
      if (cell.char === ' ' || cell.char === '\u00a0') {
        flush();
        out += ' ';
        continue;
      }
      if (color && run && runColor !== cell.color) flush();
      if (color) runColor = cell.color;
      run += cell.char;
    }
    flush();
    lines.push(out);
  }
  return lines;
}

interface ParsedCacheEntry {
  mtimeMs: number;
  size: number;
  grid: ArtworkGrid | null;
}

const parsedCache = new Map<string, ParsedCacheEntry>();
const renderedCache = new Map<string, string[]>();
const MAX_RENDER_CACHE = 96;

/** Load and parse cached artwork HTML, reusing the parse until the file changes. */
export function loadArtworkGrid(file: string): ArtworkGrid | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
    if (!stat.isFile()) return null;
  } catch {
    parsedCache.delete(file);
    return null;
  }
  const cached = parsedCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached.grid;
  let grid: ArtworkGrid | null = null;
  try {
    const html = fs.readFileSync(file, 'utf8');
    grid = parseAsciiArtHtml(html);
  } catch {
    grid = null;
  }
  parsedCache.set(file, { mtimeMs: stat.mtimeMs, size: stat.size, grid });
  return grid;
}

/**
 * Load cached ASCII HTML and render it to fit a rectangle. Returns null when
 * the cached file is absent or unreadable, letting callers show a placeholder.
 */
export function renderArtworkFile(
  file: string,
  maxColumns: number,
  maxRows: number,
  options: ScaleOptions = {},
): string[] | null {
  const grid = loadArtworkGrid(file);
  if (!grid) return null;
  const fitted = fitArtworkGrid(grid, maxColumns, maxRows);
  if (!fitted) return null;
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  const color = options.color ?? colorEnabled();
  const key = `${file}\u0000${stat.mtimeMs}\u0000${stat.size}\u0000${fitted.columns}x${fitted.rows}\u0000${color ? 1 : 0}`;
  const cached = renderedCache.get(key);
  if (cached) return cached;
  const lines = renderArtworkGrid(fitted, { color });
  if (renderedCache.size >= MAX_RENDER_CACHE) renderedCache.clear();
  renderedCache.set(key, lines);
  return lines;
}

/** Clear in-memory artwork caches (used by tests). */
export function clearArtworkCaches(): void {
  parsedCache.clear();
  renderedCache.clear();
}
