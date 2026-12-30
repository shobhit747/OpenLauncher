import type { ArtworkGrid } from './ascii-art.js';
import { colorEnabled } from './theme.js';

/** Limits mirrored by the native GTK helper's OSC art decoder. */
export const MAX_ART_OVERLAY_COLUMNS = 1024;
export const MAX_ART_OVERLAY_ROWS = 1024;
export const MAX_ART_OVERLAY_CELLS = 200000;

export type ArtOverlaySlot = 'banner' | 'poster';

export interface ArtOverlayFrame {
  slot: ArtOverlaySlot;
  /** Reserved rectangle in zero-based terminal cells. */
  x: number;
  y: number;
  width: number;
  height: number;
  /** Stable identity used to avoid resending unchanged art. */
  key: string;
  /** Base64-encoded binary grid payload. */
  payload: string;
}

const payloadCache = new WeakMap<ArtworkGrid, string | null>();
const gridIds = new WeakMap<ArtworkGrid, number>();
let nextGridId = 1;

function gridId(grid: ArtworkGrid): number {
  let id = gridIds.get(grid);
  if (id === undefined) {
    id = nextGridId;
    nextGridId += 1;
    gridIds.set(grid, id);
  }
  return id;
}

function parseHexColor(hex: string): [number, number, number] {
  const value = hex.startsWith('#') ? hex.slice(1) : hex;
  if (value.length < 6) return [255, 255, 255];
  const r = Number.parseInt(value.slice(0, 2), 16);
  const g = Number.parseInt(value.slice(2, 4), 16);
  const b = Number.parseInt(value.slice(4, 6), 16);
  return [
    Number.isFinite(r) ? Math.max(0, Math.min(255, r)) : 255,
    Number.isFinite(g) ? Math.max(0, Math.min(255, g)) : 255,
    Number.isFinite(b) ? Math.max(0, Math.min(255, b)) : 255,
  ];
}

/**
 * Encode an artwork grid as a compact binary (big-endian header + RGBA-like
 * cell records) base64 payload understood by the GTK window helper:
 *   [u16 columns][u16 rows] then per cell [r][g][b][ascii]
 */
export function encodeArtworkGridPayload(grid: ArtworkGrid): string | null {
  const cached = payloadCache.get(grid);
  if (cached !== undefined) return cached;
  const columns = grid.columns;
  const rows = grid.rows;
  if (
    !Number.isInteger(columns) ||
    !Number.isInteger(rows) ||
    columns < 1 ||
    rows < 1 ||
    columns > MAX_ART_OVERLAY_COLUMNS ||
    rows > MAX_ART_OVERLAY_ROWS ||
    columns * rows > MAX_ART_OVERLAY_CELLS ||
    grid.cells.length !== rows
  ) {
    payloadCache.set(grid, null);
    return null;
  }

  const buffer = Buffer.allocUnsafe(4 + columns * rows * 4);
  buffer.writeUInt16BE(columns, 0);
  buffer.writeUInt16BE(rows, 2);
  let offset = 4;
  for (let y = 0; y < rows; y += 1) {
    const row = grid.cells[y];
    if (!row || row.length < columns) {
      payloadCache.set(grid, null);
      return null;
    }
    for (let x = 0; x < columns; x += 1) {
      const cell = row[x]!;
      const [r, g, b] = parseHexColor(cell.color);
      const code = cell.char.codePointAt(0) ?? 32;
      const ascii = code >= 0x20 && code <= 0x7e ? code : 32;
      buffer[offset] = r;
      buffer[offset + 1] = g;
      buffer[offset + 2] = b;
      buffer[offset + 3] = ascii;
      offset += 4;
    }
  }
  const payload = buffer.toString('base64');
  payloadCache.set(grid, payload);
  return payload;
}

export function buildArtOverlaySequence(frame: ArtOverlayFrame): string {
  return `\x1b]777;art=${frame.slot};${frame.x};${frame.y};${frame.width};${frame.height};${frame.payload}\x07`;
}

export function buildArtOverlayClearSequence(slot?: ArtOverlaySlot): string {
  return slot ? `\x1b]777;art=clear;${slot}\x07` : '\x1b]777;art=clear\x07';
}

/** True when the TUI runs inside the native GTK window helper with colour enabled. */
export function nativeArtOverlaysEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.OPENLAUNCHER_WINDOW_HOST === '1' && colorEnabled();
}

/** Build one overlay frame (or null when the grid cannot be sent). */
export function makeArtOverlayFrame(
  slot: ArtOverlaySlot,
  x: number,
  y: number,
  width: number,
  height: number,
  grid: ArtworkGrid,
): ArtOverlayFrame | null {
  if (width < 1 || height < 1 || x < 0 || y < 0) return null;
  const payload = encodeArtworkGridPayload(grid);
  if (!payload) return null;
  return {
    slot,
    x,
    y,
    width,
    height,
    payload,
    key: `${slot}:${x},${y},${width},${height}:${gridId(grid)}`,
  };
}
