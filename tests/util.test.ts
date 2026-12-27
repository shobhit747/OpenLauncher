import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  cleanInputPath,
  compareProtonTags,
  expandArgValues,
  formatBytes,
  formatPlaytime,
  prettifyName,
  slugify,
  splitShellWords,
} from '../src/core/util.js';
import { parseArgs } from '../src/args.js';

describe('argument parsing', () => {
  it('supports long flags, inline values, repeated options, and passthrough', () => {
    const parsed = parseArgs(
      ['my-game', '--proton=GE-Proton11-20', '--verbose', '--args', '--a', '--args=--b "c d"', '--', '--windowed', 'x'],
      { booleans: ['verbose'], values: ['proton'], multi: ['args'], command: 'play' },
    );
    assert.equal(parsed.help, false);
    assert.deepEqual(parsed.positionals, ['my-game']);
    assert.equal(parsed.flags.proton, 'GE-Proton11-20');
    assert.equal(parsed.flags.verbose, true);
    assert.deepEqual(parsed.flags.args, ['--a', '--b "c d"']);
    assert.deepEqual(parsed.passthrough, ['--windowed', 'x']);
  });

  it('recognises -h and rejects unknown or malformed options', () => {
    assert.equal(parseArgs(['-h']).help, true);
    assert.throws(() => parseArgs(['--bogus'], { command: 'games' }), /Unknown option --bogus/);
    assert.throws(() => parseArgs(['--proton'], { values: ['proton'] }), /needs a value/);
    assert.throws(() => parseArgs(['--verbose=1'], { booleans: ['verbose'] }), /does not take a value/);
  });
});

describe('shell-like argument splitting', () => {
  it('handles quotes, escapes, and empty words', () => {
    assert.deepEqual(splitShellWords('--windowed --name "My Save"'), ['--windowed', '--name', 'My Save']);
    assert.deepEqual(splitShellWords("--title 'It is fine' a\\ b"), ['--title', 'It is fine', 'a b']);
    assert.deepEqual(splitShellWords('--empty "" tail'), ['--empty', '', 'tail']);
    assert.deepEqual(expandArgValues(['-a', '-b "two words" -c \\d']), ['-a', '-b', 'two words', '-c', 'd']);
    assert.deepEqual(expandArgValues(undefined), []);
    assert.throws(() => splitShellWords('"unterminated'), /Unterminated quote/);
  });
});

describe('path cleanup', () => {
  it('strips wrapping quotes, expands ~, decodes file URLs, and resolves relative paths', () => {
    const cwd = '/tmp/base';
    assert.equal(cleanInputPath('"Games/My Game/game.exe"', cwd), path.resolve(cwd, 'Games/My Game/game.exe'));
    assert.equal(cleanInputPath("'~/a b.exe'", cwd), path.join(os.homedir(), 'a b.exe'));
    assert.equal(cleanInputPath('~/x.exe', cwd), path.join(os.homedir(), 'x.exe'));
    assert.equal(cleanInputPath('file:///tmp/My%20Game/run.exe', cwd), '/tmp/My Game/run.exe');
    assert.equal(cleanInputPath('/tmp/My\\ Games/a.exe', cwd), '/tmp/My Games/a.exe');
    assert.equal(cleanInputPath('   ', cwd), '');
  });
});

describe('formatting helpers', () => {
  it('slugifies and prettifies game names', () => {
    assert.equal(slugify('Hollow Knight: Voidheart Edition!'), 'hollow-knight-voidheart-edition');
    assert.equal(slugify('  ???  '), 'game');
    assert.equal(prettifyName('hollow_knight.exe'), 'Hollow Knight');
    assert.equal(prettifyName('Celeste'), 'Celeste');
    assert.equal(prettifyName('The Witness'), 'The Witness');
    assert.equal(prettifyName(''), 'Untitled Game');
  });

  it('formats bytes and play time', () => {
    assert.equal(formatBytes(0), '0 B');
    assert.equal(formatBytes(1536), '1.5 KB');
    assert.equal(formatBytes(599302131), '572 MB');
    assert.equal(formatPlaytime(42), '42s');
    assert.equal(formatPlaytime(125), '2m');
    assert.equal(formatPlaytime(3 * 3600 + 5 * 60), '3h 5m');
    assert.equal(formatPlaytime(50 * 3600), '2d 2h');
  });
});

describe('compareProtonTags', () => {
  it('sorts GE-Proton tags newest first using numeric components', () => {
    const tags = ['GE-Proton9-20', 'GE-Proton11-2', 'GE-Proton11-20', 'GE-Proton10-25.1', 'GE-Proton11-20.1', 'GE-Proton10-9'];
    assert.deepEqual([...tags].sort(compareProtonTags), [
      'GE-Proton11-20.1',
      'GE-Proton11-20',
      'GE-Proton11-2',
      'GE-Proton10-25.1',
      'GE-Proton10-9',
      'GE-Proton9-20',
    ]);
  });
});
