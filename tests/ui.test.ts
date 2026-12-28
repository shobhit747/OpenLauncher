import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Canvas, type Chrome, type MouseEvent } from '../src/ui/terminal.js';
import {
  bgT,
  configureColor,
  PALETTE,
  SCREEN_MARGIN_X,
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
  it('uses a pure black canvas and cli-color shades 218, 224, and 230', () => {
    assert.equal(PALETTE.canvas, 16);
    assert.equal(PALETTE.mint, 218);
    assert.equal(PALETTE.mintSoft, 224);
    assert.equal(PALETTE.text, 230);

    withColor(true, () => {
      const sampled = `${bgT.canvas('x')}${t.mint('a')}${t.mintSoft('b')}${t.text('c')}`;
      assert.match(sampled, /\u001b\[48;5;16m/);
      assert.match(sampled, /\u001b\[38;5;218m/);
      assert.match(sampled, /\u001b\[38;5;224m/);
      assert.match(sampled, /\u001b\[38;5;230m/);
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
