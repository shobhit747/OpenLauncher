import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { Canvas, type Chrome } from '../src/ui/terminal.js';
import {
  bgT,
  configureColor,
  PALETTE,
  SCREEN_MARGIN_X,
  t,
  withScreenMargin,
} from '../src/ui/theme.js';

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
});
