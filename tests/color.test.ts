import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  contrastRatio,
  contrastText,
  hexToHsv,
  hsvToHex,
  mixHex,
  normalizeHex,
  relativeLuminance,
  sliceAnsiPrefix,
  stripAnsi,
  visibleLength,
} from '../src/core/color.js';

describe('hex colour helpers', () => {
  it('normalizes and validates colours', () => {
    assert.equal(normalizeHex('#ABC'), '#aabbcc');
    assert.equal(normalizeHex('ff8c42'), '#ff8c42');
    assert.equal(normalizeHex('  #FF8C42  '), '#ff8c42');
    assert.equal(normalizeHex('#12'), null);
    assert.equal(normalizeHex('#gggggg'), null);
    assert.equal(normalizeHex(''), null);
  });

  it('mixes colours and round-trips through HSV', () => {
    assert.equal(mixHex('#000000', '#ffffff', 0.5), '#808080');
    assert.equal(mixHex('#ff0000', '#0000ff', 0), '#ff0000');
    assert.equal(mixHex('#ff0000', '#0000ff', 1), '#0000ff');
    assert.equal(hsvToHex(hexToHsv('#ff8c42')), '#ff8c42');
    assert.equal(hsvToHex(hexToHsv('#000000')), '#000000');
    assert.equal(hsvToHex(hexToHsv('#ffffff')), '#ffffff');
    assert.equal(hsvToHex(hexToHsv('#808080')), '#808080');
  });

  it('computes luminance, contrast, and readable swatch text', () => {
    assert.equal(relativeLuminance('#000000'), 0);
    assert.equal(relativeLuminance('#ffffff'), 1);
    assert.ok(contrastRatio('#ffffff', '#000000') > 20);
    assert.equal(contrastRatio('#ff8c42', '#ff8c42'), 1);
    assert.equal(contrastText('#000000'), '#ffffff');
    assert.equal(contrastText('#ffffff'), '#000000');
  });

  it('strips ANSI and truncates styled text while keeping SGR balanced', () => {
    const styled = '\x1b[1m\x1b[38;2;255;140;66mhello\x1b[39m world';
    assert.equal(stripAnsi(styled), 'hello world');
    assert.equal(visibleLength(styled), 11);
    assert.equal(stripAnsi('\x1b]777;accent=#ff8c42\x07abc'), 'abc');

    const clipped = sliceAnsiPrefix(styled, 5);
    assert.equal(stripAnsi(clipped), 'hello');
    assert.match(clipped, /\x1b\[39m/);
    // Re-applying a reset must be enough to leave no stale colour behind.
    assert.equal(stripAnsi(`${clipped}\x1b[0m`), 'hello');
    assert.equal(sliceAnsiPrefix(styled, 0), '');
  });
});
