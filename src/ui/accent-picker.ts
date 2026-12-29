import {
  contrastRatio,
  contrastText,
  hexToHsv,
  hsvToHex,
  normalizeHex,
  type Hsv,
} from '../core/color.js';
import {
  type Canvas,
  type Chrome,
  type HitRegion,
  isBackspaceKey,
  isEnterKey,
  isEscapeKey,
  makeCanvas,
  type KeyEvent,
  type TerminalSession,
  type TermEvent,
} from './terminal.js';
import {
  bgT,
  DEFAULT_ACCENT,
  fit,
  openCanvasBackground,
  paintCell,
  setAccentColor,
  t,
  truncate,
  type Hint,
} from './theme.js';
import {
  bodyRow,
  hintMatchesKey,
  hintRegions,
  hitRegionAt,
  isLeftPress,
} from './widgets.js';

export type AccentPickerOutcome =
  | { type: 'save'; color: string | null }
  | { type: 'back' };

export interface AccentPickerOptions {
  chrome: Chrome;
  /** Effective starting colour as #rrggbb. */
  initialColor: string;
  /** The configured accent when the picker opened (null = built-in default). */
  originalAccent: string | null;
}

type Focus = 'picker' | 'hex';

const FIELD_LABEL_WIDTH = 7; // "  Hex  "

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function renderHexField(chars: string[], cursor: number, width: number, focused: boolean): string {
  const avail = Math.max(1, width - 4);
  const len = chars.length;
  let display: string;

  if (len === 0) {
    const placeholder = t.faint(fit('#ff8c42', Math.max(1, avail - (focused ? 1 : 0))));
    display = focused ? `${placeholder}${t.mint('▌')}` : placeholder;
  } else if (!focused) {
    const text = chars.join('');
    display = len <= avail ? t.text(text) : t.text(`…${text.slice(text.length - Math.max(1, avail - 1))}`);
  } else if (len + 1 <= avail) {
    const before = chars.slice(0, cursor).join('');
    const after = chars.slice(cursor).join('');
    display = `${t.text(before)}${t.mint('▌')}${t.text(after)}`;
  } else {
    const needLeft = cursor > avail - 2;
    const reserveLeft = needLeft ? 1 : 0;
    const start = Math.max(0, needLeft ? cursor - (avail - 2) : 0);
    let end = Math.min(len, start + avail - reserveLeft - 1);
    const needRight = end < len;
    if (!needRight) end = Math.min(len, start + avail - reserveLeft);
    const before = chars.slice(start, cursor).join('');
    const after = chars.slice(cursor, end).join('');
    display = `${start > 0 ? t.faint('…') : ''}${t.text(before)}${t.mint('▌')}${t.text(after)}${end < len ? t.faint('…') : ''}`;
  }

  const content = ` ${focused ? t.mint('›') : t.faint('›')} ${display}`;
  return (focused ? bgT.surfaceAlt : bgT.surface)(fit(content, width));
}

export async function pickAccentColor(
  session: TerminalSession,
  options: AccentPickerOptions,
): Promise<AccentPickerOutcome> {
  const starting = normalizeHex(options.initialColor) ?? DEFAULT_ACCENT;
  let color = starting;
  let hsv: Hsv = hexToHsv(starting);
  let resetDefault = options.originalAccent === null && starting === DEFAULT_ACCENT;
  let hexChars = Array.from(starting);
  let cursor = hexChars.length;
  let focus: Focus = 'picker';
  let infoError: string | null = null;
  let hits: HitRegion[] = [];
  let lastGridW = 32;
  let lastGridH = 8;

  const footerHints: Hint[] = [
    { key: 'tab', label: 'hex / picker' },
    { key: '↑↓←→', label: 'shade' },
    { key: 'h/l', label: 'hue' },
    { key: 'r', label: 'default' },
    { key: '⏎', label: 'save' },
    { key: 'esc', label: 'cancel' },
  ];

  const applyPreview = (): void => {
    setAccentColor(resetDefault ? null : color);
  };

  const syncHexChars = (): void => {
    hexChars = Array.from(color);
    cursor = hexChars.length;
  };

  const updateFromHsv = (): void => {
    color = hsvToHex(hsv);
    resetDefault = false;
    infoError = null;
    syncHexChars();
    applyPreview();
  };

  const syncFromTyped = (): void => {
    const normalized = normalizeHex(hexChars.join(''));
    if (!normalized) {
      infoError = 'Enter 3 or 6 hex digits, for example #ff8c42.';
      return;
    }
    color = normalized;
    hsv = hexToHsv(color);
    resetDefault = false;
    infoError = null;
    applyPreview();
  };

  const resetToDefault = (): void => {
    resetDefault = true;
    color = DEFAULT_ACCENT;
    hsv = hexToHsv(color);
    infoError = null;
    syncHexChars();
    applyPreview();
  };

  const cancel = (): AccentPickerOutcome => {
    setAccentColor(options.originalAccent);
    return { type: 'back' };
  };

  const trySave = (): AccentPickerOutcome | null => {
    const normalized = normalizeHex(hexChars.join(''));
    if (!normalized) {
      infoError = 'Enter 3 or 6 hex digits, for example #ff8c42.';
      return null;
    }
    if (resetDefault) {
      setAccentColor(null);
      return { type: 'save', color: null };
    }
    color = normalized;
    setAccentColor(color);
    return { type: 'save', color };
  };

  const moveFocus = (): void => {
    focus = focus === 'picker' ? 'hex' : 'picker';
    if (focus === 'hex') cursor = hexChars.length;
    infoError = null;
  };

  const nudgeShade = (dx: number, dy: number): void => {
    const width = Math.max(2, lastGridW);
    const height = Math.max(2, lastGridH);
    hsv = {
      ...hsv,
      s: clamp(hsv.s + dx / (width - 1), 0, 1),
      v: clamp(hsv.v + dy / (height - 1), 0, 1),
    };
    updateFromHsv();
  };

  const nudgeHue = (delta: number): void => {
    hsv = { ...hsv, h: ((hsv.h + delta) % 360 + 360) % 360 };
    updateFromHsv();
  };

  const draw = (): void => {
    const canvas: Canvas = makeCanvas(session);
    const body: string[] = [];
    const nextHits: HitRegion[] = [];
    const room = canvas.bodyHeight;
    const gridW = Math.max(4, Math.min(48, canvas.width - FIELD_LABEL_WIDTH));
    lastGridW = gridW;
    let gridH = 8;

    const ratio = contrastRatio(color, '#000000');
    const contrastWarning =
      ratio < 4.5
        ? `  ${t.yellow('!')} ${t.yellow('low contrast')} ${t.faint(`(${ratio.toFixed(1)}:1 on black)`)}`
        : '';

    const showTitle = room >= 3;
    const showPreview = room >= 5;
    const showSubtitle = room >= 10;
    const showSample = room >= 12;

    if (showTitle) body.push(t.boldText('Accent colour'));
    if (showSubtitle) {
      body.push(
        t.muted(
          truncate(
            'Pick a hue and shade, or type a hex code. The whole interface updates live.',
            canvas.width,
          ),
        ),
      );
    }
    if (showPreview) {
      const swatch = paintCell(contrastText(color), color, ' ◆ ');
      const tag = resetDefault ? t.faint('  default palette') : '';
      body.push(
        `  ${swatch} ${t.soft(color)}${tag}${contrastWarning}${openCanvasBackground()}`,
      );
    }
    if (showSample) {
      body.push(
        `  ${t.mint('◆')} ${t.soft('Soft text')}  ${t.text('Body text')}  ${t.boldText('Bold')}  ${t.mint('Accent')}`,
      );
    }

    const fieldWidth = Math.max(4, Math.min(24, canvas.width - FIELD_LABEL_WIDTH));
    const fieldLine = `  ${t.muted('Hex')}  ${renderHexField(hexChars, cursor, fieldWidth, focus === 'hex')}`;
    const fieldIndex = body.length;
    body.push(`${fieldLine}${openCanvasBackground()}`);

    let info: string;
    if (infoError) {
      info = `${t.red('✕')} ${t.redSoft(truncate(infoError, Math.max(8, canvas.width - 4)))}`;
    } else if (resetDefault) {
      info = t.faint('Press Enter to keep the built-in palette, or move the picker to customize.');
    } else if (focus === 'hex') {
      info = t.faint('Type #rgb or #rrggbb · ctrl+u clears · tab returns to picker');
    } else {
      info = t.faint('h/l changes hue · arrows adjust shade · tab edits hex · r resets');
    }
    body.push(`  ${info}`);

    if (fieldIndex < room) {
      nextHits.push({
        id: 'field',
        x: canvas.left,
        y: bodyRow(canvas, fieldIndex),
        width: canvas.cols,
        height: 1,
      });
    }

    let hueIndex = -1;
    let gridStart = -1;
    let gridHeight = 0;
    let remaining = room - body.length;
    if (remaining >= 3) {
      body.push('');
      const selectedHueX = clamp(Math.round((hsv.h / 359.999) * (gridW - 1)), 0, gridW - 1);
      let strip = '';
      for (let x = 0; x < gridW; x += 1) {
        const hue = (x / Math.max(1, gridW - 1)) * 359.999;
        const hex = hsvToHex({ h: hue, s: 1, v: 1 });
        const marker = x === selectedHueX ? '◆' : '─';
        strip += paintCell(contrastText(hex), hex, marker);
      }
      hueIndex = body.length;
      body.push(`  ${t.muted('Hue')}  ${strip}${openCanvasBackground()}`);
      remaining = room - body.length;
      if (remaining >= 2) {
        gridH = Math.min(10, remaining);
        gridHeight = gridH;
        gridStart = body.length;
        const selectedSX = clamp(Math.round(hsv.s * (gridW - 1)), 0, gridW - 1);
        const selectedSY = clamp(Math.round((1 - hsv.v) * (gridH - 1)), 0, gridH - 1);
        for (let y = 0; y < gridH; y += 1) {
          let row = '';
          const v = gridH > 1 ? 1 - y / (gridH - 1) : 1;
          for (let x = 0; x < gridW; x += 1) {
            const s = gridW > 1 ? x / (gridW - 1) : 0;
            const hex = hsvToHex({ h: hsv.h, s, v });
            const selected = x === selectedSX && y === selectedSY;
            const marker = selected ? '◆' : '·';
            row += paintCell(selected ? contrastText(hex) : hex, hex, marker);
          }
          body.push(`${' '.repeat(FIELD_LABEL_WIDTH)}${row}${openCanvasBackground()}`);
        }
      }
    }
    lastGridH = gridHeight > 0 ? gridHeight : 8;

    const bodyLimit = room;
    if (hueIndex >= 0 && hueIndex < bodyLimit) {
      nextHits.push({
        id: 'hue',
        x: canvas.left + FIELD_LABEL_WIDTH,
        y: bodyRow(canvas, hueIndex),
        width: gridW,
        height: 1,
      });
    }
    if (gridStart >= 0 && gridStart < bodyLimit) {
      const visibleHeight = Math.min(gridHeight, bodyLimit - gridStart);
      if (visibleHeight > 0) {
        nextHits.push({
          id: 'grid',
          x: canvas.left + FIELD_LABEL_WIDTH,
          y: bodyRow(canvas, gridStart),
          width: gridW,
          height: visibleHeight,
        });
      }
    }
    nextHits.push(...hintRegions(canvas, footerHints));
    hits = nextHits;
    session.writeFrame(canvas.compose(options.chrome, body, footerHints));
  };

  const handleHexKey = (key: KeyEvent): AccentPickerOutcome | null => {
    if (isEnterKey(key)) return trySave();
    if (key.ctrl) {
      if (key.name === 'u') {
        hexChars = hexChars.slice(cursor);
        cursor = 0;
        infoError = null;
        syncFromTyped();
      } else if (key.name === 'k') {
        hexChars = hexChars.slice(0, cursor);
        infoError = null;
        syncFromTyped();
      } else if (key.name === 'w') {
        let index = cursor;
        while (index > 0 && /\s/.test(hexChars[index - 1]!)) index -= 1;
        while (index > 0 && !/[\s#]/.test(hexChars[index - 1]!)) index -= 1;
        hexChars.splice(index, cursor - index);
        cursor = index;
        infoError = null;
        syncFromTyped();
      } else if (key.name === 'a') {
        cursor = 0;
      } else if (key.name === 'e') {
        cursor = hexChars.length;
      }
      return null;
    }
    if (key.meta) return null;

    if (isBackspaceKey(key)) {
      if (cursor > 0) {
        hexChars.splice(cursor - 1, 1);
        cursor -= 1;
        infoError = null;
        syncFromTyped();
      }
      return null;
    }
    if (key.name === 'delete') {
      if (cursor < hexChars.length) {
        hexChars.splice(cursor, 1);
        infoError = null;
        syncFromTyped();
      }
      return null;
    }
    if (key.name === 'left') {
      cursor = Math.max(0, cursor - 1);
      return null;
    }
    if (key.name === 'right') {
      cursor = Math.min(hexChars.length, cursor + 1);
      return null;
    }
    if (key.name === 'home') {
      cursor = 0;
      return null;
    }
    if (key.name === 'end') {
      cursor = hexChars.length;
      return null;
    }
    if (key.name === 'up' || key.name === 'down') return null;

    const insert = Array.from(key.text)
      .flatMap((char) => Array.from(char))
      .filter((char) => /^[0-9a-fA-F#]$/.test(char));
    if (insert.length > 0) {
      const roomLeft = Math.max(0, 7 - hexChars.length);
      const toInsert = insert.slice(0, roomLeft);
      if (toInsert.length > 0) {
        hexChars.splice(cursor, 0, ...toInsert);
        cursor += toInsert.length;
        infoError = null;
        syncFromTyped();
      }
    }
    return null;
  };

  const handlePickerKey = (key: KeyEvent): AccentPickerOutcome | null => {
    if (isEnterKey(key)) return trySave();
    if (key.name === 'r' || key.text === 'r' || key.text === 'R') {
      resetToDefault();
      return null;
    }
    if ((key.name === 'h' || key.text === 'h') && !key.ctrl && !key.meta) {
      nudgeHue(-5);
      return null;
    }
    if ((key.name === 'l' || key.text === 'l') && !key.ctrl && !key.meta) {
      nudgeHue(5);
      return null;
    }
    if (key.name === 'left') {
      nudgeShade(-1, 0);
      return null;
    }
    if (key.name === 'right') {
      nudgeShade(1, 0);
      return null;
    }
    if (key.name === 'up') {
      nudgeShade(0, 1);
      return null;
    }
    if (key.name === 'down') {
      nudgeShade(0, -1);
      return null;
    }
    if (key.name === 'pageup') {
      nudgeHue(15);
      return null;
    }
    if (key.name === 'pagedown') {
      nudgeHue(-15);
      return null;
    }
    return null;
  };

  for (;;) {
    draw();
    const event: TermEvent = await session.nextEvent();
    if (event.type === 'resize') continue;
    if (event.type === 'mouse') {
      if (!isLeftPress(event.mouse)) continue;
      const hit = hitRegionAt(hits, event.mouse.x, event.mouse.y);
      if (!hit) continue;
      if (hit.id === 'field') {
        focus = 'hex';
        cursor = hexChars.length;
        infoError = null;
        continue;
      }
      if (hit.id === 'hue') {
        focus = 'picker';
        const local = clamp(event.mouse.x - hit.x, 0, Math.max(0, hit.width - 1));
        hsv = {
          ...hsv,
          h: (local / Math.max(1, hit.width - 1)) * 359.999,
        };
        updateFromHsv();
        continue;
      }
      if (hit.id === 'grid') {
        focus = 'picker';
        const localX = clamp(event.mouse.x - hit.x, 0, Math.max(0, hit.width - 1));
        const localY = clamp(event.mouse.y - hit.y, 0, Math.max(0, hit.height - 1));
        hsv = {
          ...hsv,
          s: hit.width > 1 ? localX / (hit.width - 1) : 0,
          v: hit.height > 1 ? 1 - localY / (hit.height - 1) : 1,
        };
        updateFromHsv();
        continue;
      }
      if (hit.id.startsWith('hint:')) {
        const hint = footerHints[Number(hit.id.slice(5))];
        if (!hint) continue;
        if (hintMatchesKey(hint, 'esc')) {
          return cancel();
        }
        if (hintMatchesKey(hint, 'tab')) {
          moveFocus();
          continue;
        }
        if (hintMatchesKey(hint, 'r')) {
          resetToDefault();
          continue;
        }
        if (hintMatchesKey(hint, '⏎', 'enter', 'return')) {
          const outcome = trySave();
          if (outcome) return outcome;
        }
      }
      continue;
    }

    const key = event.key;
    if (isEscapeKey(key)) return cancel();
    if (key.name === 'tab') {
      moveFocus();
      continue;
    }

    const outcome = focus === 'hex' ? handleHexKey(key) : handlePickerKey(key);
    if (outcome) return outcome;
  }
}
