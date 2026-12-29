import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import {
  loadConfig,
  resetAccentColor,
  resetGamesDir,
  setAccentColorSetting,
  setGamesDir,
} from '../src/core/config.js';
import { LauncherError } from '../src/core/errors.js';
import {
  addGame,
  editGame,
  loadLibrary,
  removeGame,
  resolveGame,
  saveLibrary,
  scanGameDir,
  suggestGameName,
} from '../src/core/library.js';
import { ensureLayout, getPaths, type AppPaths } from '../src/core/paths.js';

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlauncher-lib-'));
}

function writeExe(file: string, content = 'MZ'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('config and lookup folder', () => {
  let root: string;
  let paths: AppPaths;

  beforeEach(() => {
    root = makeRoot();
    paths = getPaths(root);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('defaults the games lookup folder to <root>/Games', () => {
    const config = loadConfig(paths);
    assert.equal(config.gamesDir, paths.defaultGamesDir);
    assert.equal(config.gamesDir, path.join(root, 'Games'));
    assert.equal(config.defaultProton, null);
    assert.equal(config.accentColor, null);
    assert.equal(fs.existsSync(paths.configFile), true);
  });

  it('changes and resets the games folder without creating duplicates or touching games', () => {
    const config = loadConfig(paths);
    const target = path.join(root, 'external games');
    const result = setGamesDir(paths, config, target);
    assert.equal(result.changed, true);
    assert.equal(result.created, true);
    assert.equal(result.config.gamesDir, target);
    assert.equal(loadConfig(paths).gamesDir, target);

    const same = setGamesDir(paths, result.config, target);
    assert.equal(same.changed, false);
    assert.equal(same.created, false);

    const reset = resetGamesDir(paths, same.config);
    assert.equal(reset.gamesDir, paths.defaultGamesDir);
    assert.equal(fs.existsSync(paths.defaultGamesDir), true);
  });

  it('persists, normalizes, and resets the accent colour', () => {
    const config = loadConfig(paths);
    const initial = setAccentColorSetting(paths, config, null);
    assert.equal(initial.changed, false);
    assert.equal(initial.config.accentColor, null);

    const set = setAccentColorSetting(paths, config, '#F84');
    assert.equal(set.changed, true);
    assert.equal(set.previous, null);
    assert.equal(set.config.accentColor, '#ff8844');
    assert.equal(loadConfig(paths).accentColor, '#ff8844');

    const same = setAccentColorSetting(paths, set.config, '#ff8844');
    assert.equal(same.changed, false);

    const reset = resetAccentColor(paths, set.config);
    assert.equal(reset.accentColor, null);
    assert.equal(loadConfig(paths).accentColor, null);

    assert.throws(() => setAccentColorSetting(paths, loadConfig(paths), 'not-a-color'), LauncherError);
    assert.equal(loadConfig(paths).accentColor, null);
  });

  it('expands ~ and relative paths, and rejects file paths', () => {
    const config = loadConfig(paths);
    const relative = setGamesDir(paths, config, 'relative/games');
    assert.equal(relative.config.gamesDir, path.join(process.cwd(), 'relative/games'));
    fs.rmSync(path.dirname(relative.config.gamesDir), { recursive: true, force: true });

    const file = path.join(root, 'not-a-dir');
    fs.writeFileSync(file, 'x');
    assert.throws(() => setGamesDir(paths, loadConfig(paths), file), /Not a folder/);
  });
});

describe('game library', () => {
  let root: string;
  let paths: AppPaths;

  beforeEach(() => {
    root = makeRoot();
    paths = getPaths(root);
    ensureLayout(paths);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('registers an exe and creates a per-game prefix, never moving the exe', () => {
    const exe = path.join(root, 'Games', 'Hollow Knight', 'hollow_knight.exe');
    writeExe(exe);
    const library = loadLibrary(paths);
    const { game, prefixCreated } = addGame(paths, library, exe, {}, root, paths.defaultGamesDir);
    assert.equal(game.id, 'hollow-knight');
    assert.equal(game.name, 'Hollow Knight');
    assert.equal(game.exe, exe);
    assert.equal(game.prefix, 'hollow-knight');
    assert.equal(game.proton, null);
    assert.equal(prefixCreated, true);
    assert.equal(fs.existsSync(path.join(paths.prefixesDir, 'hollow-knight')), true);
    assert.equal(fs.existsSync(exe), true);

    saveLibrary(paths, library);
    const reloaded = loadLibrary(paths);
    assert.equal(reloaded.games.length, 1);
    assert.equal(reloaded.games[0]!.name, 'Hollow Knight');
  });

  it('rejects non-exe files, missing files, and duplicate executables', () => {
    const txt = path.join(root, 'readme.txt');
    fs.writeFileSync(txt, 'x');
    const exe = path.join(root, 'Game', 'game.exe');
    writeExe(exe);
    const library = loadLibrary(paths);
    assert.throws(() => addGame(paths, library, txt), /Only Windows \.exe files/);
    assert.throws(() => addGame(paths, library, path.join(root, 'nope.exe')), /not found/);
    assert.throws(() => addGame(paths, library, path.dirname(exe)), /Not a file/);
    addGame(paths, library, exe, { name: 'My Game' }, root, paths.defaultGamesDir);
    assert.throws(() => addGame(paths, library, exe, {}, root, paths.defaultGamesDir), /already registered/);
  });

  it('supports explicit names, shared prefixes, runtime pins, saved args, and edits', () => {
    const one = path.join(root, 'Games', 'one', 'game.exe');
    const two = path.join(root, 'Games', 'two', 'launch.exe');
    writeExe(one);
    writeExe(two);
    const library = loadLibrary(paths);
    const first = addGame(
      paths,
      library,
      one,
      { name: 'First', prefix: 'Shared_32', proton: 'GE-Proton11-20', args: ['--windowed'] },
      root,
      paths.defaultGamesDir,
    );
    assert.equal(first.game.id, 'first');
    assert.equal(first.game.prefix, 'shared-32');
    assert.equal(first.game.proton, 'GE-Proton11-20');
    assert.deepEqual(first.game.args, ['--windowed']);

    const second = addGame(paths, library, two, { name: 'Second', prefix: 'shared 32' }, root, paths.defaultGamesDir);
    assert.equal(second.prefixCreated, false);
    assert.equal(second.game.prefix, 'shared-32');
    assert.equal(second.game.id, 'second');

    editGame(library, first.game, { name: 'First Remake', proton: null, args: ['--fullscreen'] });
    assert.equal(first.game.name, 'First Remake');
    assert.equal(first.game.proton, null);
    assert.deepEqual(first.game.args, ['--fullscreen']);
    assert.throws(() => editGame(library, second.game, { name: 'first remake' }), /already registered/);

    assert.equal(resolveGame(library, 'first').id, 'first');
    assert.equal(resolveGame(library, 'FIRST REMAKE').id, 'first');
    assert.equal(resolveGame(library, 'sec').id, 'second');
    assert.throws(() => resolveGame(library, 'zzz'), LauncherError);

    removeGame(library, 'first');
    assert.deepEqual(library.games.map((game) => game.id), ['second']);
  });

  it('suggests names from the folder when the exe has a generic name', () => {
    assert.equal(
      suggestGameName(path.join(root, 'Games', 'Celeste', 'Celeste.exe'), paths.defaultGamesDir),
      'Celeste',
    );
    assert.equal(
      suggestGameName(path.join(root, 'Games', 'Dead Cells', 'game.exe'), paths.defaultGamesDir),
      'Dead Cells',
    );
    assert.equal(suggestGameName(path.join(root, 'Elsewhere', 'game.exe'), paths.defaultGamesDir), 'Elsewhere');
  });

  it('scans for recommended games, skips support executables, and marks registered files', () => {
    const games = path.join(root, 'Games');
    writeExe(path.join(games, 'Hollow Knight', 'hollow_knight.exe'));
    writeExe(path.join(games, 'Hollow Knight', 'Support', 'UnityCrashHandler64.exe'));
    writeExe(path.join(games, 'Hollow Knight', 'vcredist_x64.exe'));
    writeExe(path.join(games, 'Celeste', 'Celeste.exe'));
    writeExe(path.join(games, 'Celeste', 'unins000.exe'));
    writeExe(path.join(games, 'Celeste', 'Celeste.exe.bak.exe'));
    writeExe(path.join(games, 'Mystery', 'game.exe'));
    writeExe(path.join(games, 'Loose', 'tool.exe'));
    writeExe(path.join(games, 'Loose', 'launcher.exe'));
    fs.writeFileSync(path.join(games, 'Celeste', 'readme.txt'), 'x');

    const library = loadLibrary(paths);
    addGame(paths, library, path.join(games, 'Celeste', 'Celeste.exe'), {}, root, games);

    const candidates = scanGameDir(games, library);
    const byRel = new Map(candidates.map((candidate) => [candidate.relativePath.split(path.sep).join('/'), candidate]));
    assert.equal(byRel.has('Hollow Knight/hollow_knight.exe'), true);
    assert.equal(byRel.has('Hollow Knight/Support/UnityCrashHandler64.exe'), false);
    assert.equal(byRel.has('Hollow Knight/vcredist_x64.exe'), false);
    assert.equal(byRel.has('Celeste/unins000.exe'), false);
    assert.equal(byRel.has('Celeste/Celeste.exe'), true);
    assert.equal(byRel.get('Celeste/Celeste.exe')!.registered, true);
    assert.equal(byRel.get('Celeste/Celeste.exe')!.recommended, true);
    assert.equal(byRel.get('Hollow Knight/hollow_knight.exe')!.registered, false);
    assert.equal(byRel.get('Hollow Knight/hollow_knight.exe')!.recommended, true);
    assert.equal(byRel.get('Hollow Knight/hollow_knight.exe')!.name, 'Hollow Knight');
    // Two generic executables in one folder cancel each other out, so neither is pre-selected.
    assert.equal(byRel.get('Loose/launcher.exe')!.recommended, false);
    assert.equal(byRel.get('Loose/tool.exe')!.recommended, false);
    // A lone generic-sounding exe in its own subfolder is still recommended.
    assert.equal(byRel.get('Mystery/game.exe')!.recommended, true);
    assert.equal(byRel.get('Mystery/game.exe')!.name, 'Mystery');
    assert.throws(() => scanGameDir(path.join(games, 'missing'), library), /Games folder not found/);
  });
});
