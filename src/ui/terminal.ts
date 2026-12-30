import readline from 'node:readline';
import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { APP_VERSION } from '../core/paths.js';
import type { AppPaths } from '../core/paths.js';
import {
  buildArtOverlayClearSequence,
  buildArtOverlaySequence,
  type ArtOverlayFrame,
  type ArtOverlaySlot,
} from './art-overlay.js';
import {
  bgT,
  brand,
  fit,
  hints,
  SCREEN_MARGIN_X,
  shortPath,
  t,
  truncate,
  visibleLength,
  type Hint,
} from './theme.js';

export interface KeyEvent {
  name: string;
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
  sequence: string;
  text: string;
}

export type MouseButton =
  | 'left'
  | 'middle'
  | 'right'
  | 'none'
  | 'wheel-up'
  | 'wheel-down'
  | 'wheel-left'
  | 'wheel-right';

export interface MouseEvent {
  /** Zero-based terminal column. */
  x: number;
  /** Zero-based terminal row. */
  y: number;
  button: MouseButton;
  action: 'press' | 'release' | 'drag' | 'move';
  ctrl: boolean;
  meta: boolean;
  shift: boolean;
}

export interface HitRegion {
  id: string;
  /** Zero-based terminal column. */
  x: number;
  /** Zero-based terminal row. */
  y: number;
  width: number;
  height: number;
}

export type TermEvent =
  | { type: 'key'; key: KeyEvent }
  | { type: 'mouse'; mouse: MouseEvent }
  | { type: 'resize' };

export class QuitRequested extends Error {
  constructor() {
    super('Quit requested');
    this.name = 'QuitRequested';
  }
}

const ENTER_SCREEN = '\x1b[?1049h\x1b[?25l\x1b[?7l\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[H';
const LEAVE_SCREEN = '\x1b[0m\x1b[?1006l\x1b[?1000l\x1b[?7h\x1b[?25h\x1b[?1049l';
const SYNC_BEGIN = '\x1b[?2026h';
const SYNC_END = '\x1b[?2026l';
const SGR_MOUSE_AT_START = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/;
const INCOMPLETE_SGR_MOUSE = /^\x1b\[<\d*(?:;\d*(?:;\d*)?)?$/;

/** Parse an SGR (1006) mouse report matched by the caller. */
function parseSgrMouse(match: RegExpExecArray): MouseEvent {
  const code = Number(match[1]);
  const x = Math.max(0, Number(match[2]) - 1);
  const y = Math.max(0, Number(match[3]) - 1);
  const released = match[4] === 'm';
  const ctrl = (code & 16) !== 0;
  const meta = (code & 8) !== 0;
  const shift = (code & 4) !== 0;
  const motion = (code & 32) !== 0;
  const wheel = (code & 64) !== 0;
  const low = code & 3;

  let button: MouseButton;
  let action: MouseEvent['action'];
  if (wheel) {
    button =
      low === 0
        ? 'wheel-up'
        : low === 1
          ? 'wheel-down'
          : low === 2
            ? 'wheel-left'
            : 'wheel-right';
    action = 'press';
  } else {
    button = low === 0 ? 'left' : low === 1 ? 'middle' : low === 2 ? 'right' : 'none';
    action = motion ? 'drag' : released ? 'release' : 'press';
  }
  return { x, y, button, action, ctrl, meta, shift };
}

/**
 * Owns the alternate screen, raw keyboard input, mouse reporting, and framing.
 * Widgets call nextEvent() and write full frames through Canvas.
 */
export class TerminalSession {
  active = false;
  private readonly queue: TermEvent[] = [];
  private waiter: ((event: TermEvent) => void) | null = null;
  private keypressReady = false;
  private readonly keyStream = new PassThrough();
  private decoder = new StringDecoder('utf8');
  private pendingInput = '';
  /** Overlay revisions currently known by the native window helper. */
  private readonly sentOverlayKeys = new Map<ArtOverlaySlot, string>();
  /** Observers used while a background task owns the screen (for example a launch). */
  private readonly eventListeners = new Set<(event: TermEvent) => void>();

  private readonly onKeypress = (str: string, key?: readline.Key): void => {
    if (!this.active) return;
    const event: KeyEvent = {
      name: key?.name ?? '',
      ctrl: Boolean(key?.ctrl),
      meta: Boolean(key?.meta),
      shift: Boolean(key?.shift),
      sequence: key?.sequence ?? str ?? '',
      text: str ?? '',
    };
    this.push({ type: 'key', key: event });
  };

  /** Split SGR mouse reports out of raw stdin before Node's keypress decoder sees them. */
  private readonly onStdinData = (chunk: Buffer | string): void => {
    if (!this.active) return;
    const text = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    let buffer = this.pendingInput + text;
    this.pendingInput = '';
    let pass = '';
    let cursor = 0;

    while (cursor < buffer.length) {
      const start = buffer.indexOf('\x1b[<', cursor);
      if (start === -1) {
        pass += buffer.slice(cursor);
        break;
      }
      pass += buffer.slice(cursor, start);
      const rest = buffer.slice(start);
      const match = SGR_MOUSE_AT_START.exec(rest);
      if (match) {
        this.push({ type: 'mouse', mouse: parseSgrMouse(match) });
        cursor = start + match[0].length;
        continue;
      }
      if (INCOMPLETE_SGR_MOUSE.test(rest)) {
        this.pendingInput = rest;
        break;
      }
      // Not a mouse report: let the keypress decoder handle the escape normally.
      pass += '\x1b';
      cursor = start + 1;
    }

    if (pass.length > 0) this.keyStream.write(pass);
  };

  private readonly onResize = (): void => {
    if (!this.active) return;
    this.push({ type: 'resize' });
  };

  private readonly onProcessExit = (): void => {
    if (!this.active) return;
    this.active = false;
    try {
      process.stdout.write(LEAVE_SCREEN);
    } catch {
      // Nothing we can do while exiting.
    }
  };

  constructor() {
    process.on('exit', this.onProcessExit);
  }

  get columns(): number {
    return Math.max(20, process.stdout.columns || 80);
  }

  get rows(): number {
    return Math.max(8, process.stdout.rows || 24);
  }

  get isRawActive(): boolean {
    return this.active;
  }

  private attach(): void {
    process.stdin.on('data', this.onStdinData);
    process.stdout.on('resize', this.onResize);
  }

  private detach(): void {
    process.stdin.off('data', this.onStdinData);
    process.stdout.off('resize', this.onResize);
    this.pendingInput = '';
    this.decoder = new StringDecoder('utf8');
  }

  private enterFullscreen(): void {
    if (!this.keypressReady) {
      readline.emitKeypressEvents(this.keyStream);
      this.keyStream.on('keypress', this.onKeypress);
      this.keypressReady = true;
    }
    this.pendingInput = '';
    this.decoder = new StringDecoder('utf8');
    this.sentOverlayKeys.clear();
    process.stdout.write(ENTER_SCREEN);
    this.attach();
    if (typeof process.stdin.setRawMode === 'function') process.stdin.setRawMode(true);
    process.stdin.resume();
  }

  enter(): void {
    if (this.active) return;
    this.active = true;
    this.queue.length = 0;
    this.enterFullscreen();
  }

  /** Temporarily hand the terminal back (used before launching a game or printing). */
  pause(): void {
    if (!this.active) return;
    this.active = false;
    this.detach();
    if (typeof process.stdin.setRawMode === 'function') {
      try {
        process.stdin.setRawMode(false);
      } catch {
        // Ignore terminals that disallow toggling raw mode.
      }
    }
    process.stdin.pause();
    this.sentOverlayKeys.clear();
    this.eventListeners.clear();
    process.stdout.write(LEAVE_SCREEN);
    this.queue.length = 0;
  }

  resume(): void {
    if (this.active) return;
    this.active = true;
    this.queue.length = 0;
    this.enterFullscreen();
  }

  close(): void {
    this.pause();
    process.off('exit', this.onProcessExit);
  }

  /** Drop keys typed while a full-screen task or progress view was running. */
  clearQueue(): void {
    this.queue.length = 0;
  }

  /**
   * Observe terminal input while an async operation owns the screen. Returns an
   * unsubscribe callback; queued events are still discarded with clearQueue().
   */
  onEvent(listener: (event: TermEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  /**
   * Paint one frame. Native GTK artwork overlays are synchronised alongside the
   * frame: unchanged art is not resent, and leaving an art screen clears it.
   */
  writeFrame(frame: string, overlays: readonly ArtOverlayFrame[] = []): void {
    if (!this.active) return;
    const desired = new Map<ArtOverlaySlot, ArtOverlayFrame>();
    for (const overlay of overlays) desired.set(overlay.slot, overlay);
    let osc = '';
    for (const slot of ['banner', 'poster'] as const) {
      const overlay = desired.get(slot);
      const sentKey = this.sentOverlayKeys.get(slot);
      if (!overlay) {
        if (sentKey !== undefined) {
          osc += buildArtOverlayClearSequence(slot);
          this.sentOverlayKeys.delete(slot);
        }
      } else if (overlay.key !== sentKey) {
        osc += buildArtOverlaySequence(overlay);
        this.sentOverlayKeys.set(slot, overlay.key);
      }
    }
    process.stdout.write(`${SYNC_BEGIN}${osc}\x1b[H${frame}${SYNC_END}`);
  }

  private push(event: TermEvent): void {
    for (const listener of [...this.eventListeners]) listener(event);
    if (this.waiter) {
      const resolve = this.waiter;
      this.waiter = null;
      resolve(event);
    } else {
      this.queue.push(event);
    }
  }

  async nextEvent(): Promise<TermEvent> {
    if (!this.active) throw new Error('Terminal session is not active.');
    let event: TermEvent;
    if (this.queue.length > 0) {
      event = this.queue.shift()!;
    } else {
      event = await new Promise<TermEvent>((resolve) => {
        this.waiter = resolve;
      });
    }
    if (event.type === 'key' && event.key.ctrl && event.key.name === 'c') {
      throw new QuitRequested();
    }
    return event;
  }
}

export interface Chrome {
  paths: AppPaths;
  crumb: string[];
  tagline?: string;
  runtimeReady: boolean;
}

/** Full-screen layout helper: pure black canvas with generous edge margins. */
export class Canvas {
  readonly cols: number;
  readonly rows: number;
  readonly width: number;
  readonly left: number;
  readonly marginY: number;

  constructor(cols: number, rows: number) {
    this.cols = Math.max(20, cols);
    this.rows = Math.max(8, rows);
    const marginX = this.cols >= 60 ? SCREEN_MARGIN_X : this.cols >= 40 ? 1 : 0;
    const available = Math.max(12, this.cols - marginX * 2);
    this.width = Math.min(available, 104);
    this.left = Math.max(marginX, Math.floor((this.cols - this.width) / 2));
    this.marginY = this.rows >= 18 ? 2 : this.rows >= 12 ? 1 : 0;
  }

  get bodyHeight(): number {
    return Math.max(1, this.rows - 6 - this.marginY * 2);
  }

  /** Fill one canvas row, applying the pure black background across the terminal. */
  line(content = ''): string {
    const inner = fit(content, this.width);
    const leftPad = ' '.repeat(this.left);
    const rightPad = ' '.repeat(Math.max(0, this.cols - this.left - this.width));
    return bgT.canvas(`${leftPad}${inner}${rightPad}`);
  }

  compose(chrome: Chrome, body: string[], footerHints: Hint[]): string {
    const lines: string[] = [];
    for (let i = 0; i < this.marginY; i += 1) lines.push('');

    const left = `${brand()} ${t.faint(`v${APP_VERSION}`)}`;
    const dot = chrome.runtimeReady ? t.mint('●') : t.peach('○');
    const status = chrome.runtimeReady ? t.mintSoft('ready') : t.peach('setup needed');
    const right = `${dot} ${status} ${t.faint('·')} ${t.muted('standalone')}`;
    lines.push(joinSides(left, right, this.width));

    const contextLeft = chrome.tagline ? t.muted(chrome.tagline) : crumbString(chrome.crumb);
    lines.push(joinSides(contextLeft, t.faint(shortPath(chrome.paths.root)), this.width));
    lines.push(t.border('─'.repeat(this.width)));
    lines.push('');

    const slots = this.bodyHeight;
    const bodyStart = lines.length;
    for (let i = 0; i < slots; i += 1) lines.push(body[i] ?? '');
    // Wide screens keep extra blank canvas rows, while shorter terminals clip gracefully.
    if (body.length > slots) {
      // Body was clipped; the last visible row signals that more content exists.
      lines[bodyStart + slots - 1] = truncate(body[slots - 1] ?? '', this.width);
    }

    lines.push(t.border('─'.repeat(this.width)));
    lines.push(truncate(hints(footerHints), this.width));
    for (let i = 0; i < this.marginY; i += 1) lines.push('');
    return lines.map((line) => this.line(line)).join('\r\n');
  }
}

export function joinSides(left: string, right: string, width: number): string {
  let l = left;
  let r = right;
  if (visibleLength(l) + visibleLength(r) + 2 > width) {
    if (visibleLength(r) + 4 < width) {
      l = truncate(l, Math.max(1, width - visibleLength(r) - 2));
    } else {
      r = '';
    }
  }
  if (!r) return fit(l, width);
  const gap = Math.max(1, width - visibleLength(l) - visibleLength(r));
  return `${l}${' '.repeat(gap)}${r}`;
}

export function crumbString(crumb: string[]): string {
  return crumb
    .map((part, index) =>
      index === crumb.length - 1 ? t.boldMint(part.toUpperCase()) : t.soft(part.toUpperCase()),
    )
    .join(t.faint('  ›  '));
}

export function makeCanvas(session: TerminalSession): Canvas {
  return new Canvas(session.columns, session.rows);
}

export function isEnterKey(key: KeyEvent): boolean {
  return key.name === 'return' || key.name === 'enter';
}

export function isEscapeKey(key: KeyEvent): boolean {
  return key.name === 'escape';
}

export function isBackspaceKey(key: KeyEvent): boolean {
  return key.name === 'backspace';
}
