import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Canvas, type Chrome, type MouseEvent } from '../src/ui/terminal.js';
import {
  bgT,
  configureColor,
  DEFAULT_PALETTE,
  derivePalette,
  PALETTE,
  paintSwatches,
  SCREEN_MARGIN_X,
  setAccentColor,
  t,
  withScreenMargin,
} from '../src/ui/theme.js';
import {
  bodyRow,
  hintMatchesKey,
  hintRegions,
  hitRegionAt,
  isLeftPress,
  rowRegion,
  wheelDelta,
} from '../src/ui/widgets.js';

function withColor(enabled: boolean, fn: () => void): void {
  const saved = process.env.NO_COLOR;
  configureColor(enabled);
  try {
    fn();
  } finally {
    if (saved === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = saved;
  }
}

describe('theme and screen layout', () => {
  it('uses a pure black canvas with rose accents and warm-neutral greys', () => {
    assert.equal(PALETTE.canvas, '#000000');
    assert.equal(PALETTE.surface, '#0c0c0e');
    assert.equal(PALETTE.highlight, '#0c0c0e');
    assert.equal(PALETTE.border, '#26262b');
    assert.equal(PALETTE.borderBright, '#26262b');
    assert.equal(PALETTE.text, '#f4f4f5');
    assert.equal(PALETTE.soft, '#a1a1aa');
    assert.equal(PALETTE.muted, '#5c5c66');
    assert.equal(PALETTE.faint, '#5c5c66');
    assert.equal(PALETTE.mint, '#fb7185');
    assert.equal(PALETTE.mintSoft, '#fda4af');
    assert.equal(PALETTE.mintDeep, '#be123c');
    assert.equal(PALETTE.green, '#34d399');
    assert.equal(PALETTE.yellow, '#fbbf24');
    assert.equal(PALETTE.peach, '#fbbf24');
    assert.equal(PALETTE.red, '#f87171');
    assert.equal(PALETTE.sky, '#93c5fd');

    withColor(true, () => {
      setAccentColor(null);
      try {
        const sampled = `${bgT.canvas('x')}${bgT.highlight('e')}${t.mint('a')}${t.mintSoft('b')}${t.text('c')}${t.green('d')}`;
        assert.match(sampled, /\u001b\[48;2;0;0;0m/);
        assert.match(sampled, /\u001b\[48;2;12;12;14m/);
        assert.match(sampled, /\u001b\[38;2;251;113;133m/);
        assert.match(sampled, /\u001b\[38;2;253;164;175m/);
        assert.match(sampled, /\u001b\[38;2;244;244;245m/);
        assert.match(sampled, /\u001b\[38;2;52;211;153m/);
      } finally {
        setAccentColor(null);
      }
    });
  });

  it('changes the accent and text family while keeping neutral chrome fixed', () => {
    withColor(true, () => {
      try {
        const normalized = setAccentColor('#FF8C42');
        assert.equal(normalized, '#ff8c42');
        const palette = derivePalette('#ff8c42');
        assert.equal(palette.canvas, '#000000');
        assert.equal(palette.surface, DEFAULT_PALETTE.surface);
        assert.equal(palette.border, DEFAULT_PALETTE.border);
        assert.equal(palette.red, DEFAULT_PALETTE.red);
        assert.equal(palette.green, DEFAULT_PALETTE.green);
        assert.equal(palette.yellow, DEFAULT_PALETTE.yellow);
        assert.equal(palette.sky, DEFAULT_PALETTE.sky);
        assert.equal(palette.peach, DEFAULT_PALETTE.peach);
        assert.equal(palette.mint, '#ff8c42');
        assert.equal(palette.rose, '#ff8c42');
        assert.notEqual(palette.text, DEFAULT_PALETTE.text);

        assert.match(t.mint('a'), /\u001b\[38;2;255;140;66m/);
        assert.match(t.text('a'), /\u001b\[38;2;\d+;\d+;\d+m/);
        assert.match(bgT.canvas('x'), /\u001b\[48;2;0;0;0m/);

        setAccentColor(null);
        assert.equal(PALETTE.mint, '#fb7185');
        assert.equal(PALETTE.text, '#f4f4f5');
      } finally {
        setAccentColor(null);
      }
    });
  });

  it('paints contiguous background-cell swatches without gaps', () => {
    withColor(true, () => {
      const swatches = paintSwatches(['#ff0000', '#00ff00'], 2);
      assert.equal(
        swatches,
        '\u001b[48;2;255;0;0m  \u001b[48;2;0;255;0m  \u001b[48;2;0;0;0m',
      );
    });
  });

  it('keeps breathing room on every edge of the TUI canvas', () => {
    withColor(false, () => {
      const canvas = new Canvas(100, 30);
      assert.ok(canvas.left >= SCREEN_MARGIN_X);
      assert.equal(canvas.width, 96);
      assert.equal(canvas.bodyHeight, 20);

      const chrome = {
        paths: { root: '/tmp/openlauncher' },
        crumb: ['Home'],
        runtimeReady: true,
      } as Chrome;
      const frame = canvas.compose(chrome, ['hello'], [{ key: 'q', label: 'quit' }]);
      const lines = frame.split('\r\n');
      assert.equal(lines.length, 30);
      assert.equal(lines[0]!.trim(), '');
      assert.equal(lines[1]!.trim(), '');
      assert.equal(lines.at(-1)!.trim(), '');
      assert.equal(lines.at(-2)!.trim(), '');
      for (const line of lines.filter((entry) => entry.trim().length > 0)) {
        assert.ok(line.startsWith(' '.repeat(SCREEN_MARGIN_X)), `missing left margin: ${JSON.stringify(line)}`);
      }
      assert.ok(lines.some((line) => line.includes('hello')));
    });
  });

  it('indents static CLI blocks while leaving blank lines untouched', () => {
    assert.equal(withScreenMargin('alpha\n\nbeta'), '  alpha\n\n  beta');
  });

  it('maps invisible mouse regions to the composed frame geometry', () => {
    const canvas = new Canvas(100, 30);
    assert.equal(bodyRow(canvas, 0), 6);
    assert.equal(bodyRow(canvas, 4), 10);

    const row = rowRegion(canvas, 'item:2', 4);
    assert.deepEqual(row, { id: 'item:2', x: 0, y: 10, width: 100, height: 1 });
    assert.equal(hitRegionAt([row], 50, 10)?.id, 'item:2');
    assert.equal(hitRegionAt([row], 50, 11), undefined);

    const hints = hintRegions(canvas, [
      { key: 'q', label: 'quit' },
      { key: 'n / esc', label: 'cancel' },
    ]);
    assert.equal(hints.length, 2);
    assert.equal(hints[0]!.x, canvas.left);
    assert.equal(hints[0]!.y, 27);
    assert.equal(hints[0]!.width, 6);
    assert.equal(hints[1]!.x, canvas.left + 11);
    assert.equal(hints[1]!.width, 14);
    assert.equal(hitRegionAt(hints, hints[1]!.x + 2, 27)?.id, 'hint:1');
    assert.equal(hitRegionAt(hints, hints[1]!.x + 2, 26), undefined);
  });

  it('classifies mouse presses, wheel events, and footer hint keys', () => {
    const base: MouseEvent = {
      x: 0,
      y: 0,
      button: 'left',
      action: 'press',
      ctrl: false,
      meta: false,
      shift: false,
    };
    assert.equal(isLeftPress(base), true);
    assert.equal(isLeftPress({ ...base, action: 'release' }), false);
    assert.equal(isLeftPress({ ...base, button: 'right' }), false);
    assert.equal(wheelDelta({ ...base, button: 'wheel-up' }), -1);
    assert.equal(wheelDelta({ ...base, button: 'wheel-down' }), 1);
    assert.equal(wheelDelta(base), 0);
    assert.equal(wheelDelta({ ...base, button: 'wheel-down', action: 'release' }), 0);

    assert.equal(hintMatchesKey({ key: 'n / esc', label: 'cancel' }, 'esc'), true);
    assert.equal(hintMatchesKey({ key: 'n / esc', label: 'cancel' }, 'n'), true);
    assert.equal(hintMatchesKey({ key: 'ctrl+u', label: 'clear' }, 'ctrl+u'), true);
    assert.equal(hintMatchesKey({ key: 'q', label: 'quit' }, 'esc'), false);
  });
});
