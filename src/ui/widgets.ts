import type { LauncherError } from '../core/errors.js';
import {
  type ArtOverlayFrame,
  makeArtOverlayFrame,
  nativeArtOverlaysEnabled,
} from './art-overlay.js';
import type { ArtworkProvider } from './artwork-ui.js';
import { fitArtworkGrid, type ArtworkGrid } from './ascii-art.js';
import {
  type Canvas,
  type Chrome,
  type HitRegion,
  isBackspaceKey,
  isEnterKey,
  isEscapeKey,
  makeCanvas,
  type KeyEvent,
  type MouseEvent,
  type TerminalSession,
  type TermEvent,
} from './terminal.js';
import {
  bgT,
  box,
  fit,
  hints as formatHints,
  t,
  truncate,
  visibleLength,
  type Hint,
} from './theme.js';

// ---------------------------------------------------------------------------
// Shared look
// ---------------------------------------------------------------------------

export type Tone = 'default' | 'danger' | 'accent' | 'success' | 'warning';

export interface MenuItem {
  value: string;
  label: string;
  hint?: string;
  /** Extra styled text appended after the hint on unselected rows. */
  badge?: string;
  disabled?: boolean;
  separator?: boolean;
  tone?: Tone;
}

export interface Notice {
  kind: 'success' | 'error' | 'info' | 'warn';
  text: string;
}

export function noticeLine(notice: Notice): string {
  if (notice.kind === 'success') return `${t.green('✓')} ${t.soft(notice.text)}`;
  if (notice.kind === 'error') return `${t.red('✕')} ${t.soft(notice.text)}`;
  if (notice.kind === 'warn') return `${t.yellow('!')} ${t.soft(notice.text)}`;
  return `${t.skySoft('›')} ${t.soft(notice.text)}`;
}

function toneForLabel(tone: Tone | undefined, disabled: boolean | undefined): (text: string) => string {
  if (disabled) return t.faint;
  if (tone === 'danger') return t.redSoft;
  if (tone === 'accent') return t.mint;
  if (tone === 'success') return t.green;
  if (tone === 'warning') return t.yellow;
  return t.soft;
}

function toneForSelected(tone: Tone | undefined): (text: string) => string {
  if (tone === 'danger') return (text) => t.bold(t.redSoft(text));
  if (tone === 'accent') return (text) => t.bold(t.mint(text));
  if (tone === 'success') return (text) => t.bold(t.green(text));
  if (tone === 'warning') return (text) => t.bold(t.yellow(text));
  return (text) => t.bold(t.text(text));
}

/** One row of a menu. Selected rows get a full-width soft highlight and mint bar. */
export function renderMenuRow(
  item: MenuItem,
  selected: boolean,
  width: number,
  labelWidth: number,
): string {
  if (item.separator) return t.border('─'.repeat(Math.max(1, width)));
  const hintText = item.hint ?? '';

  if (selected) {
    const label = toneForSelected(item.tone)(item.label);
    const badge = item.badge ? `  ${item.badge}` : '';
    const hintStyled = item.disabled ? t.faint(hintText) : t.soft(hintText);
    const content = `${t.mint('▌')} ${fit(label, labelWidth)}  ${hintStyled}${badge}`;
    return bgT.highlight(fit(content, width));
  }

  const label = fit(toneForLabel(item.tone, item.disabled)(item.label), labelWidth);
  const hintStyled = t.muted(hintText);
  const badge = item.badge ? `  ${item.badge}` : '';
  return fit(`  ${label}  ${hintStyled}${badge}`, width);
}

// ---------------------------------------------------------------------------
// Invisible mouse hit regions
// ---------------------------------------------------------------------------

/** Number of composed rows above the body: brand, context, border, blank. */
const BODY_ROW_OFFSET = 4;

/** Zero-based terminal row for a body line index. */
export function bodyRow(canvas: Canvas, bodyIndex: number): number {
  return canvas.marginY + BODY_ROW_OFFSET + bodyIndex;
}

/** Full-row hit region for one body line, using terminal coordinates. */
export function rowRegion(
  canvas: Canvas,
  id: string,
  bodyIndex: number,
  x = 0,
  width = canvas.cols,
): HitRegion {
  return { id, x, y: bodyRow(canvas, bodyIndex), width, height: 1 };
}

/** Hit regions for each footer hint, matching the rendered hint spacing exactly. */
export function hintRegions(canvas: Canvas, footerHints: Hint[]): HitRegion[] {
  const regions: HitRegion[] = [];
  const y = canvas.rows - canvas.marginY - 1;
  let offset = 0;
  for (let index = 0; index < footerHints.length; index += 1) {
    const hint = footerHints[index]!;
    const width = visibleLength(hint.key) + 1 + visibleLength(hint.label);
    if (offset < canvas.width && width > 0) {
      regions.push({
        id: `hint:${index}`,
        x: canvas.left + offset,
        y,
        width: Math.min(width, canvas.width - offset),
        height: 1,
      });
    }
    offset += width + 5; // "  ·  " separator between hints
  }
  return regions;
}

export function hitRegionAt(regions: readonly HitRegion[], x: number, y: number): HitRegion | undefined {
  return regions.find(
    (region) => x >= region.x && x < region.x + region.width && y >= region.y && y < region.y + region.height,
  );
}

export function isLeftPress(mouse: MouseEvent): boolean {
  return mouse.button === 'left' && mouse.action === 'press';
}

/** -1 on wheel up, +1 on wheel down, 0 for any other mouse event. */
export function wheelDelta(mouse: MouseEvent): number {
  if (mouse.action !== 'press') return 0;
  if (mouse.button === 'wheel-up') return -1;
  if (mouse.button === 'wheel-down') return 1;
  return 0;
}

export function hintMatchesKey(hint: Hint, ...keys: string[]): boolean {
  const raw = hint.key.trim().toLowerCase();
  const tokens = raw.split(/[\s/]+/).filter(Boolean);
  return keys.some((key) => {
    const wanted = key.toLowerCase();
    return raw === wanted || tokens.includes(wanted);
  });
}

export function wrapPlain(text: string, width: number): string[] {
  const safeWidth = Math.max(8, width);
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) current = word;
    else if (current.length + 1 + word.length <= safeWidth) current += ` ${word}`;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

function labelWidthFor(items: MenuItem[], minimum = 10, maximum = 30): number {
  const lengths = items.filter((item) => !item.separator).map((item) => visibleLength(item.label));
  return Math.min(maximum, Math.max(minimum, ...lengths));
}

export interface WindowSlice {
  start: number;
  end: number;
  topHidden: number;
  bottomHidden: number;
}

/** Scrolling window that accounts for the rows taken by its overflow indicators. */
export function computeWindow(
  total: number,
  selected: number,
  maxRows: number,
  previousStart = 0,
): WindowSlice {
  if (total <= 0) return { start: 0, end: 0, topHidden: 0, bottomHidden: 0 };
  if (total <= maxRows) return { start: 0, end: total, topHidden: 0, bottomHidden: 0 };

  let rows = Math.max(1, maxRows);
  let start = 0;
  let end = 0;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    start = Math.max(0, Math.min(previousStart, total - rows));
    if (selected < start) start = selected;
    if (selected >= start + rows) start = selected - rows + 1;
    start = Math.max(0, Math.min(start, total - rows));
    end = Math.min(total, start + rows);
    const top = start > 0 ? 1 : 0;
    const bottom = end < total ? 1 : 0;
    const capacity = Math.max(1, maxRows - top - bottom);
    if (capacity === rows) break;
    rows = capacity;
  }
  return { start, end, topHidden: start, bottomHidden: total - end };
}

// ---------------------------------------------------------------------------
// Select menu
// ---------------------------------------------------------------------------

export type SelectOutcome =
  | { type: 'select'; value: string; index: number }
  | { type: 'back' }
  | { type: 'quit' };

export interface SelectOptions {
  chrome: Chrome;
  title: string;
  subtitle?: string;
  items: MenuItem[];
  initialValue?: string;
  initialIndex?: number;
  hints?: Hint[];
  notice?: Notice | null;
  /** Extra information lines rendered between the subtitle and the menu. */
  detailLines?: string[];
  emptyText?: string;
  /** When true, q returns {type:'quit'}; otherwise q behaves like Escape. */
  qQuits?: boolean;
  backHintLabel?: string;
  /**
   * Optional poster artwork for the currently selected item. Wide screens show
   * a poster-left / menu-right split; small screens gracefully fall back to the
   * plain menu.
   */
  artwork?: {
    providerFor: (selectedValue: string) => ArtworkProvider | null;
    /** Called when the highlighted item changes (for lazy artwork loading). */
    onSelectionChange?: (selectedValue: string) => void | Promise<void>;
  };
}

function isDown(key: KeyEvent): boolean {
  return key.name === 'down' || key.name === 'j';
}

function isUp(key: KeyEvent): boolean {
  return key.name === 'up' || key.name === 'k';
}

/** 200-column Steam hero capsule posters render at about a 120-row aspect ratio. */
const POSTER_ASPECT_RATIO = 120 / 200;

/** Match the fitted width real poster art would occupy inside the poster slot. */
function posterSlotWidth(maxColumns: number, maxRows: number): number {
  const limitColumns = Math.max(1, Math.floor(maxColumns));
  const limitRows = Math.max(1, Math.floor(maxRows));
  let columns = limitColumns;
  let rows = Math.max(1, Math.round(columns * POSTER_ASPECT_RATIO));
  if (rows > limitRows) {
    rows = limitRows;
    columns = Math.max(1, Math.round(rows / POSTER_ASPECT_RATIO));
  }
  return Math.max(1, Math.min(columns, limitColumns));
}

/** A fixed-size text box used when no poster is cached yet. */
function posterPlaceholder(lines: string[], width: number, height: number): string[] {
  const safeWidth = Math.max(6, width);
  const safeHeight = Math.max(1, height);
  const innerWidth = Math.max(1, safeWidth - 2);
  if (safeHeight <= 2) {
    return Array.from({ length: safeHeight }, (_, index) =>
      fit(t.faint(index === 0 ? (lines[0] ?? 'No artwork') : ''), safeWidth),
    );
  }
  const top = t.border(`╭${'─'.repeat(innerWidth)}╮`);
  const bottom = t.border(`╰${'─'.repeat(innerWidth)}╯`);
  const innerHeight = safeHeight - 2;
  const padded = safeWidth >= 12;
  const textWidth = padded ? Math.max(1, safeWidth - 4) : innerWidth;
  const wrapped: string[] = [];
  for (const line of lines) {
    for (const part of wrapPlain(line, textWidth)) wrapped.push(part);
  }
  const middle: string[] = [];
  for (let index = 0; index < innerHeight; index += 1) {
    const text = wrapped[index] ?? '';
    const content = padded
      ? ` ${fit(t.muted(text), textWidth)} `
      : fit(t.muted(text), innerWidth);
    middle.push(`${t.border('│')}${content}${t.border('│')}`);
  }
  return [top, ...middle, bottom];
}

export async function selectMenu(session: TerminalSession, options: SelectOptions): Promise<SelectOutcome> {
  const { chrome, items } = options;
  const navigable = items
    .map((item, index) => ({ item, index }))
    .filter((entry) => !entry.item.separator && !entry.item.disabled)
    .map((entry) => entry.index);

  let selectedIndex = 0;
  const initialByValue = options.initialValue
    ? items.findIndex((item) => item.value === options.initialValue && !item.separator && !item.disabled)
    : -1;
  if (initialByValue >= 0) selectedIndex = initialByValue;
  else if (options.initialIndex !== undefined) {
    const match = navigable.find((index) => index >= options.initialIndex!);
    selectedIndex = match ?? navigable[0] ?? Math.max(0, options.initialIndex);
  } else {
    selectedIndex = navigable[0] ?? 0;
  }

  let scrollStart = 0;
  let hits: HitRegion[] = [];
  const defaultHints: Hint[] = [
    { key: '↑↓', label: 'move' },
    { key: '⏎', label: 'select' },
    { key: 'esc', label: 'back' },
  ];
  if (options.qQuits) defaultHints.push({ key: 'q', label: 'quit' });
  const footerHints = options.hints ?? defaultHints;

  const selectIndex = (index: number): SelectOutcome | null => {
    if (!navigable.includes(index)) return null;
    return { type: 'select', value: items[index]!.value, index };
  };

  const moveBy = (delta: number): void => {
    if (navigable.length === 0) return;
    const pos = navigable.indexOf(selectedIndex);
    selectedIndex = navigable[(pos + delta + navigable.length) % navigable.length]!;
  };

  const currentValue = (): string => items[selectedIndex]?.value ?? '';

  const draw = (): void => {
    const canvas: Canvas = makeCanvas(session);
    const nextHits: HitRegion[] = [];
    const provider = options.artwork ? options.artwork.providerFor(currentValue()) : null;
    const nativeOverlays = nativeArtOverlaysEnabled() && Boolean(provider?.grid);

    if (provider && canvas.width >= 64 && canvas.bodyHeight >= 12) {
      const contentRows = canvas.bodyHeight;
      const posterMaxCols = Math.max(8, Math.min(Math.floor(canvas.width * 0.3), 30));
      let posterLines: string[] | null = null;
      let posterWidth = 0;
      let posterOverlay: ArtOverlayFrame | null = null;
      if (nativeOverlays && provider.grid && contentRows > 0) {
        const grid = provider.grid('poster');
        if (grid) {
          const fitted = fitArtworkGrid(grid, posterMaxCols, contentRows);
          if (fitted) {
            const frame = makeArtOverlayFrame(
              'poster',
              canvas.left,
              bodyRow(canvas, 0),
              fitted.columns,
              fitted.rows,
              grid,
            );
            if (frame) {
              posterOverlay = frame;
              posterWidth = fitted.columns;
              // Blank cells reserve the poster slot; the native helper paints the art.
              posterLines = [];
            }
          }
        }
      }
      if (!posterLines) {
        const renderedPoster = contentRows > 0 ? provider.render('poster', posterMaxCols, contentRows) : null;
        if (renderedPoster && renderedPoster.length > 0) {
          posterLines = renderedPoster;
          posterWidth = Math.max(...renderedPoster.map((line) => visibleLength(line)));
        } else {
          posterWidth = posterSlotWidth(posterMaxCols, contentRows);
          posterLines = posterPlaceholder(provider.placeholder('poster'), posterWidth, Math.max(1, contentRows));
        }
      }
      const columnGap = 2;
      const rightWidth = canvas.width - posterWidth - columnGap;

      if (contentRows >= 5 && rightWidth >= 34) {
        const rightFixed: string[] = [t.boldText(truncate(options.title, rightWidth))];
        if (options.subtitle) rightFixed.push(t.muted(truncate(options.subtitle, rightWidth)));
        if (options.detailLines && options.detailLines.length > 0) {
          for (const line of options.detailLines) rightFixed.push(fit(line, rightWidth));
        }
        if (options.notice) rightFixed.push(truncate(noticeLine(options.notice), rightWidth));
        rightFixed.push('');
        // Always leave room for at least the selected menu row.
        const fixedCapacity = Math.max(1, contentRows - 1);
        if (rightFixed.length > fixedCapacity) rightFixed.length = fixedCapacity;

        const maxList = Math.max(1, contentRows - rightFixed.length);
        const labelWidth = Math.min(labelWidthFor(items), Math.max(10, rightWidth - 34));
        const visible = computeWindow(items.length, selectedIndex, maxList, scrollStart);
        scrollStart = visible.start;

        const rightLines: string[] = [...rightFixed];
        if (visible.topHidden > 0) rightLines.push(t.faint(`  ↑ ${visible.topHidden} more`));
        for (let index = visible.start; index < visible.end; index += 1) {
          const item = items[index]!;
          const rightIndex = rightLines.length;
          rightLines.push(renderMenuRow(item, index === selectedIndex, rightWidth, labelWidth));
          if (!item.separator && !item.disabled) {
            const bodyIndex = rightIndex;
            nextHits.push(
              rowRegion(canvas, `item:${index}`, bodyIndex, canvas.left + posterWidth + columnGap, rightWidth),
            );
          }
        }
        if (visible.bottomHidden > 0) rightLines.push(t.faint(`  ↓ ${visible.bottomHidden} more`));
        if (navigable.length === 0) {
          const emptyLines = (options.emptyText ?? 'Nothing here yet.').split('\n');
          for (const line of emptyLines) rightLines.push(`  ${t.muted(line)}`);
        }

        const body: string[] = [];
        for (let row = 0; row < contentRows; row += 1) {
          const posterCell = fit(posterLines[row] ?? '', posterWidth);
          const rightCell = fit(rightLines[row] ?? '', rightWidth);
          body.push(`${posterCell}${' '.repeat(columnGap)}${rightCell}`);
        }

        const overlays: ArtOverlayFrame[] = [];
        if (posterOverlay) overlays.push(posterOverlay);
        nextHits.push(...hintRegions(canvas, footerHints));
        hits = nextHits;
        session.writeFrame(canvas.compose(chrome, body, footerHints), overlays);
        return;
      }
    }

    const fixed: string[] = [];
    fixed.push(t.boldText(options.title));
    if (options.subtitle) fixed.push(t.muted(truncate(options.subtitle, canvas.width)));
    if (options.detailLines && options.detailLines.length > 0) {
      for (const line of options.detailLines) fixed.push(fit(line, canvas.width));
    }
    if (options.notice) fixed.push(noticeLine(options.notice));
    fixed.push('');

    const maxList = Math.max(1, canvas.bodyHeight - fixed.length);
    const labelWidth = labelWidthFor(items);
    const visible = computeWindow(items.length, selectedIndex, maxList, scrollStart);
    scrollStart = visible.start;

    const listLines: string[] = [];
    let bodyIndex = fixed.length;
    if (visible.topHidden > 0) {
      listLines.push(t.faint(`  ↑ ${visible.topHidden} more`));
      bodyIndex += 1;
    }
    for (let index = visible.start; index < visible.end; index += 1) {
      const item = items[index]!;
      listLines.push(renderMenuRow(item, index === selectedIndex, canvas.width, labelWidth));
      if (!item.separator && !item.disabled) {
        nextHits.push(rowRegion(canvas, `item:${index}`, bodyIndex));
      }
      bodyIndex += 1;
    }
    if (visible.bottomHidden > 0) listLines.push(t.faint(`  ↓ ${visible.bottomHidden} more`));

    if (navigable.length === 0) {
      const emptyLines = (options.emptyText ?? 'Nothing here yet.').split('\n');
      for (const line of emptyLines) listLines.push(`  ${t.muted(line)}`);
    }

    nextHits.push(...hintRegions(canvas, footerHints));
    hits = nextHits;
    session.writeFrame(canvas.compose(chrome, [...fixed, ...listLines], footerHints));
  };

  let lastNotified: string | undefined;
  for (;;) {
    if (options.artwork?.onSelectionChange) {
      const value = currentValue();
      if (value !== lastNotified) {
        lastNotified = value;
        await options.artwork.onSelectionChange(value);
        continue;
      }
    }
    draw();
    const event: TermEvent = await session.nextEvent();
    if (event.type === 'resize') continue;
    if (event.type === 'mouse') {
      const wheel = wheelDelta(event.mouse);
      if (wheel !== 0) {
        moveBy(wheel);
        continue;
      }
      if (!isLeftPress(event.mouse)) continue;
      const hit = hitRegionAt(hits, event.mouse.x, event.mouse.y);
      if (!hit) continue;
      if (hit.id.startsWith('item:')) {
        const outcome = selectIndex(Number(hit.id.slice(5)));
        if (outcome) return outcome;
        continue;
      }
      if (hit.id.startsWith('hint:')) {
        const hint = footerHints[Number(hit.id.slice(5))];
        if (!hint) continue;
        if (hintMatchesKey(hint, 'esc')) return { type: 'back' };
        if (hintMatchesKey(hint, 'q')) return options.qQuits ? { type: 'quit' } : { type: 'back' };
        if (hintMatchesKey(hint, '⏎', 'enter', 'return')) {
          const outcome = selectIndex(selectedIndex);
          if (outcome) return outcome;
        }
      }
      continue;
    }
    const key = event.key;

    if (isEscapeKey(key)) return { type: 'back' };
    if (key.name === 'q') {
      if (options.qQuits) return { type: 'quit' };
      return { type: 'back' };
    }

    if (isDown(key)) {
      moveBy(1);
      continue;
    }
    if (isUp(key)) {
      moveBy(-1);
      continue;
    }
    if (key.name === 'pagedown') {
      if (navigable.length === 0) continue;
      const pos = navigable.indexOf(selectedIndex);
      selectedIndex = navigable[Math.min(navigable.length - 1, pos + 6)]!;
      continue;
    }
    if (key.name === 'pageup') {
      if (navigable.length === 0) continue;
      const pos = navigable.indexOf(selectedIndex);
      selectedIndex = navigable[Math.max(0, pos - 6)]!;
      continue;
    }
    if (key.name === 'home') {
      selectedIndex = navigable[0] ?? 0;
      continue;
    }
    if (key.name === 'end') {
      selectedIndex = navigable[navigable.length - 1] ?? 0;
      continue;
    }
    if (isEnterKey(key)) {
      const outcome = selectIndex(selectedIndex);
      if (outcome) return outcome;
    }
  }
}

// ---------------------------------------------------------------------------
// Multi-select checklist
// ---------------------------------------------------------------------------

export interface MultiItem {
  value: string;
  label: string;
  hint?: string;
  badge?: string;
  checked: boolean;
  disabled?: boolean;
}

export type MultiOutcome = { type: 'submit'; values: string[] } | { type: 'back' };

export interface MultiSelectOptions {
  chrome: Chrome;
  title: string;
  subtitle?: string;
  items: MultiItem[];
  hints?: Hint[];
  notice?: Notice | null;
}

export async function multiSelect(session: TerminalSession, options: MultiSelectOptions): Promise<MultiOutcome> {
  const { chrome } = options;
  const items = options.items.map((item) => ({ ...item }));
  let selectedIndex = 0;
  let scrollStart = 0;
  let notice: Notice | null = options.notice ?? null;
  let hits: HitRegion[] = [];
  const footerHints = options.hints ?? [
    { key: '↑↓', label: 'move' },
    { key: 'space', label: 'toggle' },
    { key: '⏎', label: 'add selected' },
    { key: 'esc', label: 'cancel' },
  ];

  const moveBy = (delta: number): void => {
    const count = Math.max(1, items.length);
    selectedIndex = (selectedIndex + delta + count) % count;
    notice = null;
  };

  const toggleSelected = (): void => {
    const item = items[selectedIndex];
    if (item && !item.disabled) {
      item.checked = !item.checked;
      notice = null;
    }
  };

  const submit = (): MultiOutcome | null => {
    const values = items.filter((item) => item.checked && !item.disabled).map((item) => item.value);
    if (values.length === 0) {
      notice = { kind: 'warn', text: 'Select at least one item with space first.' };
      return null;
    }
    return { type: 'submit', values };
  };

  const draw = (): void => {
    const canvas = makeCanvas(session);
    const nextHits: HitRegion[] = [];
    const fixed: string[] = [t.boldText(options.title)];
    if (options.subtitle) fixed.push(t.muted(truncate(options.subtitle, canvas.width)));
    if (notice) fixed.push(noticeLine(notice));
    fixed.push('');

    const maxList = Math.max(1, canvas.bodyHeight - fixed.length);
    const labelWidth = Math.min(48, Math.max(16, ...items.map((item) => visibleLength(item.label))));
    const visible = computeWindow(items.length, selectedIndex, maxList, scrollStart);
    scrollStart = visible.start;
    const list: string[] = [];
    let bodyIndex = fixed.length;
    if (visible.topHidden > 0) {
      list.push(t.faint(`  ↑ ${visible.topHidden} more`));
      bodyIndex += 1;
    }

    for (let index = visible.start; index < visible.end; index += 1) {
      const item = items[index]!;
      const selected = index === selectedIndex;
      const marker = selected ? t.mint('▌') : ' ';
      const check = item.checked ? t.mint('☑') : t.faint('☐');
      const label = fit(
        selected ? t.bold(t.text(truncate(item.label, labelWidth))) : item.disabled ? t.faint(item.label) : t.soft(item.label),
        labelWidth,
      );
      const hint = item.hint ? (selected ? t.soft(item.hint) : t.muted(item.hint)) : '';
      const badge = item.badge ? `  ${item.badge}` : '';
      const row = `${marker} ${check} ${label}  ${hint}${badge}`;
      list.push(selected ? bgT.highlight(fit(row, canvas.width)) : fit(row, canvas.width));
      if (!item.disabled) nextHits.push(rowRegion(canvas, `item:${index}`, bodyIndex));
      bodyIndex += 1;
    }
    if (visible.bottomHidden > 0) list.push(t.faint(`  ↓ ${visible.bottomHidden} more`));
    if (items.length === 0) list.push(`  ${t.muted('No candidates to show.')}`);

    nextHits.push(...hintRegions(canvas, footerHints));
    hits = nextHits;
    session.writeFrame(canvas.compose(chrome, [...fixed, ...list], footerHints));
  };

  for (;;) {
    draw();
    const event = await session.nextEvent();
    if (event.type === 'resize') continue;
    if (event.type === 'mouse') {
      const wheel = wheelDelta(event.mouse);
      if (wheel !== 0) {
        moveBy(wheel);
        continue;
      }
      if (!isLeftPress(event.mouse)) continue;
      const hit = hitRegionAt(hits, event.mouse.x, event.mouse.y);
      if (!hit) continue;
      if (hit.id.startsWith('item:')) {
        const index = Number(hit.id.slice(5));
        const item = items[index];
        if (item && !item.disabled) {
          selectedIndex = index;
          item.checked = !item.checked;
          notice = null;
        }
        continue;
      }
      if (hit.id.startsWith('hint:')) {
        const hint = footerHints[Number(hit.id.slice(5))];
        if (!hint) continue;
        if (hintMatchesKey(hint, 'esc', 'q')) return { type: 'back' };
        if (hintMatchesKey(hint, 'space')) {
          toggleSelected();
          continue;
        }
        if (hintMatchesKey(hint, '⏎', 'enter', 'return')) {
          const outcome = submit();
          if (outcome) return outcome;
        }
      }
      continue;
    }
    const key = event.key;

    if (isEscapeKey(key) || key.name === 'q') return { type: 'back' };
    if (isDown(key)) {
      moveBy(1);
      continue;
    }
    if (isUp(key)) {
      moveBy(-1);
      continue;
    }
    if (key.text === ' ' || key.name === 'space') {
      toggleSelected();
      continue;
    }
    if (isEnterKey(key)) {
      const outcome = submit();
      if (outcome) return outcome;
    }
  }
}

// ---------------------------------------------------------------------------
// Text input
// ---------------------------------------------------------------------------

export type ValidationResult = string | null | undefined;

export interface InputOptions {
  chrome: Chrome;
  title: string;
  subtitle?: string;
  label?: string;
  hint?: string;
  placeholder?: string;
  initialValue?: string;
  allowEmpty?: boolean;
  validate?: (value: string) => ValidationResult;
  hints?: Hint[];
}

export type InputOutcome = { type: 'submit'; value: string } | { type: 'back' };

function renderInputField(
  chars: string[],
  cursor: number,
  fieldWidth: number,
  placeholder: string | undefined,
): string {
  const avail = Math.max(4, fieldWidth - 4); // " › " leading, one column breathing room
  const len = chars.length;
  let display: string;

  if (len === 0) {
    const ghost = placeholder ? fit(t.faint(placeholder), Math.max(1, avail - 1)) : ' '.repeat(Math.max(0, avail - 1));
    display = `${t.faint(ghost)}${t.mint('▌')}`;
  } else if (len + 1 <= avail) {
    const before = chars.slice(0, cursor).join('');
    const after = chars.slice(cursor).join('');
    display = `${t.text(before)}${t.mint('▌')}${t.text(after)}`;
  } else {
    // Keep the cursor visible; reserve columns for ellipses that actually appear.
    const needLeft = cursor > avail - 2;
    const reserveLeft = needLeft ? 1 : 0;
    let start = needLeft ? cursor - (avail - 2) : 0;
    let end = Math.min(len, start + avail - reserveLeft - 1);
    const needRight = end < len;
    if (!needRight) end = Math.min(len, start + avail - reserveLeft);
    if (start < 0) start = 0;
    const before = chars.slice(start, cursor).join('');
    const after = chars.slice(cursor, end).join('');
    display = `${start > 0 ? t.faint('…') : ''}${t.text(before)}${t.mint('▌')}${t.text(after)}${end < len ? t.faint('…') : ''}`;
  }

  const content = ` ${t.mint('›')} ${display}`;
  return bgT.surfaceAlt(fit(content, fieldWidth));
}

export async function inputPrompt(session: TerminalSession, options: InputOptions): Promise<InputOutcome> {
  const { chrome } = options;
  let chars = Array.from(options.initialValue ?? '');
  let cursor = chars.length;
  let error: string | null = null;
  let hits: HitRegion[] = [];
  const footerHints: Hint[] = options.hints ?? [
    { key: '⏎', label: 'save' },
    { key: 'esc', label: 'cancel' },
    { key: 'ctrl+u', label: 'clear' },
  ];

  const submit = (): InputOutcome | null => {
    const value = chars.join('');
    error = null;
    if (!value.trim() && !options.allowEmpty) {
      error = 'A value is required.';
      return null;
    }
    if (options.validate) {
      const result = options.validate(value);
      if (typeof result === 'string' && result.length > 0) {
        error = result;
        return null;
      }
    }
    return { type: 'submit', value };
  };

  const draw = (): void => {
    const canvas = makeCanvas(session);
    const body: string[] = [t.boldText(options.title)];
    if (options.subtitle) body.push(t.muted(truncate(options.subtitle, canvas.width)));
    body.push('');

    if (options.label) body.push(`  ${t.muted(options.label)}`);
    const fieldWidth = Math.min(canvas.width, 88);
    body.push(`  ${renderInputField(chars, cursor, fieldWidth - 2, options.placeholder)}`);
    if (error) {
      body.push(`  ${t.red('✕')} ${t.redSoft(truncate(error, canvas.width - 4))}`);
    } else if (options.hint) {
      body.push(`  ${t.faint(truncate(options.hint, canvas.width - 2))}`);
    }

    hits = hintRegions(canvas, footerHints);
    session.writeFrame(canvas.compose(chrome, body, footerHints));
  };

  for (;;) {
    draw();
    const event = await session.nextEvent();
    if (event.type === 'resize') continue;
    if (event.type === 'mouse') {
      if (!isLeftPress(event.mouse)) continue;
      const hit = hitRegionAt(hits, event.mouse.x, event.mouse.y);
      if (!hit || !hit.id.startsWith('hint:')) continue;
      const hint = footerHints[Number(hit.id.slice(5))];
      if (!hint) continue;
      if (hintMatchesKey(hint, 'esc')) return { type: 'back' };
      if (hintMatchesKey(hint, '⏎', 'enter', 'return')) {
        const outcome = submit();
        if (outcome) return outcome;
        continue;
      }
      if (hintMatchesKey(hint, 'ctrl+u')) {
        chars = [];
        cursor = 0;
        error = null;
      }
      continue;
    }
    const key = event.key;

    if (isEscapeKey(key)) return { type: 'back' };
    if (isEnterKey(key)) {
      const outcome = submit();
      if (outcome) return outcome;
      continue;
    }
    if (key.ctrl) {
      if (key.name === 'u') {
        chars = chars.slice(cursor);
        cursor = 0;
        error = null;
      } else if (key.name === 'k') {
        chars = chars.slice(0, cursor);
        error = null;
      } else if (key.name === 'w') {
        let index = cursor;
        while (index > 0 && /\s/.test(chars[index - 1]!)) index -= 1;
        while (index > 0 && !/\s/.test(chars[index - 1]!)) index -= 1;
        chars.splice(index, cursor - index);
        cursor = index;
        error = null;
      } else if (key.name === 'a') {
        cursor = 0;
      } else if (key.name === 'e') {
        cursor = chars.length;
      }
      continue;
    }
    if (key.meta) continue;

    if (isBackspaceKey(key)) {
      if (cursor > 0) {
        chars.splice(cursor - 1, 1);
        cursor -= 1;
      }
      error = null;
      continue;
    }
    if (key.name === 'delete') {
      if (cursor < chars.length) chars.splice(cursor, 1);
      error = null;
      continue;
    }
    if (key.name === 'left') {
      cursor = Math.max(0, cursor - 1);
      continue;
    }
    if (key.name === 'right') {
      cursor = Math.min(chars.length, cursor + 1);
      continue;
    }
    if (key.name === 'home') {
      cursor = 0;
      continue;
    }
    if (key.name === 'end') {
      cursor = chars.length;
      continue;
    }
    if (key.name === 'up' || key.name === 'down' || key.name === 'tab') continue;

    // Printable input, including pasted chunks containing several characters.
    const insert = Array.from(key.text).filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code >= 32 && code !== 127;
    });
    if (insert.length > 0) {
      chars.splice(cursor, 0, ...insert);
      cursor += insert.length;
      error = null;
    }
  }
}

// ---------------------------------------------------------------------------
// Confirmation and message screens
// ---------------------------------------------------------------------------

export type ConfirmOutcome = { type: 'confirm' } | { type: 'back' };

export interface ConfirmOptions {
  chrome: Chrome;
  title: string;
  message?: string;
  lines?: string[];
  tone?: 'danger' | 'default';
  hints?: Hint[];
}

export async function confirmPrompt(session: TerminalSession, options: ConfirmOptions): Promise<ConfirmOutcome> {
  const { chrome } = options;
  const footerHints = options.hints ?? [
    { key: 'y', label: 'confirm' },
    { key: 'n / esc', label: 'cancel' },
  ];
  const tone = options.tone ?? 'danger';
  let hits: HitRegion[] = [];

  const draw = (): void => {
    const canvas = makeCanvas(session);
    const icon = tone === 'danger' ? t.red('◆') : t.mint('◆');
    const body: string[] = [`${icon} ${t.boldText(options.title)}`, ''];
    const textWidth = Math.min(canvas.width - 4, 78);
    if (options.message) {
      for (const line of wrapPlain(options.message, textWidth)) body.push(`  ${t.soft(line)}`);
    }
    if (options.lines && options.lines.length > 0) {
      if (options.message) body.push('');
      for (const line of options.lines) body.push(`  ${truncate(line, canvas.width - 4)}`);
    }
    const boxWidth = Math.min(canvas.width, 86);
    body.push('');
    body.push(
      ...box({
        width: boxWidth,
        title: tone === 'danger' ? 'CONFIRM' : 'PLEASE CONFIRM',
        titleStyle: tone === 'danger' ? t.redSoft : t.mintSoft,
        lines: [
          `${t.muted('Press')} ${t.mintSoft('y')} ${t.muted('to continue, or')} ${t.mintSoft('n')} ${t.muted('/')} ${t.mintSoft('esc')} ${t.muted('to cancel.')}`,
        ],
      }),
    );
    hits = hintRegions(canvas, footerHints);
    session.writeFrame(canvas.compose(chrome, body, footerHints));
  };

  for (;;) {
    draw();
    const event = await session.nextEvent();
    if (event.type === 'resize') continue;
    if (event.type === 'mouse') {
      if (!isLeftPress(event.mouse)) continue;
      const hit = hitRegionAt(hits, event.mouse.x, event.mouse.y);
      if (!hit || !hit.id.startsWith('hint:')) continue;
      const hint = footerHints[Number(hit.id.slice(5))];
      if (!hint) continue;
      if (hintMatchesKey(hint, 'y')) return { type: 'confirm' };
      if (hintMatchesKey(hint, 'n', 'esc', 'q')) return { type: 'back' };
      continue;
    }
    const key = event.key;
    if (isEscapeKey(key) || key.name === 'q' || key.name === 'n') return { type: 'back' };
    if (key.name === 'y') return { type: 'confirm' };
  }
}

export interface MessageOptions {
  chrome: Chrome;
  tone?: 'info' | 'success' | 'error' | 'warn';
  title: string;
  lines?: string[];
  hints?: Hint[];
}

export async function messageScreen(session: TerminalSession, options: MessageOptions): Promise<void> {
  const { chrome } = options;
  const tone = options.tone ?? 'info';
  const footerHints = options.hints ?? [{ key: '⏎', label: 'continue' }];

  const draw = (): void => {
    const canvas = makeCanvas(session);
    const icon =
      tone === 'success'
        ? t.green('✓')
        : tone === 'error'
          ? t.red('✕')
          : tone === 'warn'
            ? t.yellow('!')
            : t.skySoft('◆');
    const body: string[] = [`${icon} ${t.boldText(options.title)}`, ''];
    for (const raw of options.lines ?? []) {
      const hasAnsi = raw.includes('\x1b[');
      if (hasAnsi) {
        body.push(`  ${truncate(raw, canvas.width - 2)}`);
      } else if (raw.trim() === '') {
        body.push('');
      } else {
        for (const wrapped of wrapPlain(raw, canvas.width - 4)) body.push(`  ${t.soft(wrapped)}`);
      }
    }
    session.writeFrame(canvas.compose(chrome, body, footerHints));
  };

  for (;;) {
    draw();
    const event = await session.nextEvent();
    if (event.type === 'resize') continue;
    // A click anywhere—including the footer hint—continues past an informational screen.
    if (event.type === 'mouse') {
      if (isLeftPress(event.mouse)) return;
      continue;
    }
    // A stray key should never dismiss a result or error the user has not read yet.
    if (isEnterKey(event.key) || isEscapeKey(event.key) || event.key.name === 'q' || event.key.name === 'space') return;
  }
}

export function errorLines(error: LauncherError | Error, width: number): { title: string; lines: string[] } {
  const hint = 'hint' in error && typeof (error as { hint?: unknown }).hint === 'string' ? (error as { hint?: string }).hint : undefined;
  const lines = hint ? wrapPlain(hint, Math.max(20, width - 4)) : [];
  return { title: error.message, lines };
}

export async function errorScreen(
  session: TerminalSession,
  chrome: Chrome,
  error: LauncherError | Error,
  title = 'Something went wrong',
): Promise<void> {
  const canvas = makeCanvas(session);
  const wrappedTitle = wrapPlain(error.message, Math.max(20, canvas.width - 6));
  const first = wrappedTitle[0] ?? title;
  const rest = wrappedTitle.slice(1);
  const hint = 'hint' in error && typeof (error as { hint?: unknown }).hint === 'string' ? (error as { hint?: string }).hint : undefined;
  const lines: string[] = [];
  if (wrappedTitle.length > 1) lines.push(...rest.map((line) => t.soft(line)));
  if (hint) {
    if (lines.length > 0) lines.push('');
    for (const wrapped of wrapPlain(hint, Math.max(20, canvas.width - 6))) lines.push(t.faint(wrapped));
  }
  await messageScreen(session, {
    chrome,
    tone: 'error',
    title: first || title,
    lines,
    hints: [{ key: '⏎', label: 'continue' }],
  });
}

export { formatHints, boxWidthFor };

function boxWidthFor(canvas: Canvas, preferred = 86): number {
  return Math.min(canvas.width, preferred);
}

// ---------------------------------------------------------------------------
// Task screens (spinners while awaiting network or disk work)
// ---------------------------------------------------------------------------

export function taskFrame(session: TerminalSession, chrome: Chrome, title: string, detail: string, tick: number): string {
  const canvas = makeCanvas(session);
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const body = [
    t.boldText(title),
    '',
    `  ${t.mint(frames[tick % frames.length] ?? '⠋')} ${t.soft(detail)}`,
  ];
  return canvas.compose(chrome, body, [{ key: '…', label: 'working' }]);
}

/** Run an async task while painting a lightweight 12 fps spinner screen. */
export async function runWithSpinner<T>(
  session: TerminalSession,
  chrome: Chrome,
  title: string,
  detail: string | (() => string),
  task: () => Promise<T>,
): Promise<T> {
  let tick = 0;
  const paint = (): void => {
    const current = typeof detail === 'function' ? detail() : detail;
    session.writeFrame(taskFrame(session, chrome, title, current, tick));
    tick += 1;
  };
  paint();
  const timer = setInterval(paint, 85);
  try {
    return await task();
  } finally {
    clearInterval(timer);
    session.clearQueue();
  }
}
