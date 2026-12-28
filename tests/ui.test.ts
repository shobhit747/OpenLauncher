import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { centeredEmblem, EMBLEM_HEIGHT, EMBLEM_WIDTH, emblemArt, emblemLineWidth } from '../src/ui/art.js';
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
  it('uses a pure black canvas with a cool analogous cli-color palette', () => {
    assert.equal(PALETTE.canvas, 16);
    assert.equal(PALETTE.mint, 44);
    assert.equal(PALETTE.mintSoft, 80);
    assert.equal(PALETTE.sky, 39);
    assert.equal(PALETTE.text, 231);
    assert.equal(PALETTE.highlight, 24);
    // Normal accents stay within a small analogous cool family.
    const accents = new Set([PALETTE.mint, PALETTE.mintSoft, PALETTE.sky, PALETTE.lilac, PALETTE.peach, PALETTE.rose, PALETTE.green, PALETTE.yellow]);
    assert.deepEqual([...accents].sort((a, b) => a - b), [39, 44, 75, 80]);

    withColor(true, () => {
      const sampled = `${bgT.canvas('x')}${t.mint('a')}${t.mintSoft('b')}${t.sky('c')}${t.text('d')}${bgT.highlight('e')}`;
      assert.match(sampled, /\u001b\[48;5;16m/);
      assert.match(sampled, /\u001b\[38;5;44m/);
      assert.match(sampled, /\u001b\[38;5;80m/);
      assert.match(sampled, /\u001b\[38;5;39m/);
      assert.match(sampled, /\u001b\[38;5;231m/);
      assert.match(sampled, /\u001b\[48;5;24m/);
    });
  });

  it('renders a small slash-only ASCII emblem when it fits', () => {
    withColor(true, () => {
      const art = emblemArt(EMBLEM_WIDTH);
      assert.equal(EMBLEM_HEIGHT, 4);
      assert.equal(EMBLEM_WIDTH, 6);
      assert.equal(art.length, EMBLEM_HEIGHT);
      for (const line of art) {
        assert.equal(emblemLineWidth(line), EMBLEM_WIDTH);
        assert.match(line, /\u001b\[38;5;/);
      }
      const rendered = art.join('\n');
      for (const shade of [44, 80, 39]) {
        assert.match(rendered, new RegExp(`\\u001b\\[38;5;${shade}m`));
      }
      assert.deepEqual(emblemArt(EMBLEM_WIDTH - 1), []);
      const centered = centeredEmblem(EMBLEM_WIDTH + 10);
      assert.equal(centered.length, EMBLEM_HEIGHT);
      assert.ok(centered.every((line) => line.startsWith(' '.repeat(5))));
      assert.ok(centered.every((line) => emblemLineWidth(line) === EMBLEM_WIDTH + 5));
    });

    withColor(false, () => {
      const art = emblemArt(EMBLEM_WIDTH);
      assert.ok(art.every((line) => emblemLineWidth(line) === EMBLEM_WIDTH));
      const plain = art.join('\n');
      assert.match(plain, /\//);
      assert.match(plain, /\\/);
      assert.doesNotMatch(plain, /#/);
      assert.doesNotMatch(plain, /\u001b\[/);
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
