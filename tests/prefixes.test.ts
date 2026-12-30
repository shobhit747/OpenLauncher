import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { addGame, loadLibrary, saveLibrary } from '../src/core/library.js';
import { ensureLayout, getPaths, type AppPaths } from '../src/core/paths.js';
import { normalizePrefixName } from '../src/core/prefix-store.js';
import {
  acquirePrefixLock,
  bindGameToPrefix,
  createPrefix,
  deletePrefix,
  getPrefixInfo,
  listPrefixes,
  readPrefixLock,
  resetPrefix,
} from '../src/core/prefixes.js';

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlauncher-prefix-'));
}

function writeExe(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'MZ');
}

describe('prefix management', () => {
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

  it('normalises prefix names and rejects empty results', () => {
    assert.equal(normalizePrefixName('  My Shared_32 Prefix! '), 'my-shared-32-prefix');
    assert.equal(normalizePrefixName('Café Games'), 'cafe-games');
    assert.throws(() => normalizePrefixName('!!!'), /Invalid prefix name/);
    assert.throws(() => normalizePrefixName(''), /Invalid prefix name/);
  });

  it('creates, inspects, and deletes prefixes', () => {
    const empty = createPrefix(paths, 'Shared Prefix');
    assert.equal(empty.name, 'shared-prefix');
    assert.equal(empty.exists, true);
    assert.equal(empty.initialized, false);
    assert.equal(empty.createdAt !== null, true);
    assert.equal(fs.existsSync(path.join(empty.dir, '.openlauncher.json')), true);
    assert.throws(() => createPrefix(paths, 'shared-prefix'), /already exists/);

    // Simulate an initialized prefix (Proton creates a "pfx" directory and files).
    fs.mkdirSync(path.join(empty.dir, 'pfx', 'drive_c'), { recursive: true });
    fs.writeFileSync(path.join(empty.dir, 'pfx', 'system.reg'), 'x'.repeat(4096));
    const info = getPrefixInfo(paths, 'shared-prefix', loadLibrary(paths));
    assert.equal(info.initialized, true);
    assert.ok(info.sizeBytes > 4000);

    const reset = resetPrefix(paths, 'shared-prefix');
    assert.equal(reset.name, 'shared-prefix');
    assert.equal(reset.removedEntries, 1);
    assert.equal(fs.existsSync(path.join(empty.dir, 'pfx')), false);
    assert.equal(fs.existsSync(path.join(empty.dir, '.openlauncher.json')), true);
    assert.equal(getPrefixInfo(paths, 'shared-prefix', loadLibrary(paths)).initialized, false);

    const deleted = deletePrefix(paths, 'shared-prefix');
    assert.equal(deleted.reboundGames.length, 0);
    assert.equal(fs.existsSync(empty.dir), false);
    assert.throws(() => resetPrefix(paths, 'shared-prefix'), /does not exist/);
    assert.throws(() => deletePrefix(paths, 'shared-prefix'), /does not exist/);
  });

  it('binds games to shared prefixes and handles forced deletion', () => {
    const exeA = path.join(root, 'Games', 'Alpha', 'alpha.exe');
    const exeB = path.join(root, 'Games', 'Beta', 'beta.exe');
    writeExe(exeA);
    writeExe(exeB);
    const library = loadLibrary(paths);
    const a = addGame(paths, library, exeA, {}, root, paths.defaultGamesDir).game;
    const b = addGame(paths, library, exeB, {}, root, paths.defaultGamesDir).game;
    assert.equal(a.prefix, 'alpha');
    assert.equal(b.prefix, 'beta');

    const bound = bindGameToPrefix(paths, library, b, 'Shared 32');
    assert.equal(bound.prefix.name, 'shared-32');
    assert.equal(bound.prefixCreated, true);
    assert.equal(b.prefix, 'shared-32');
    const again = bindGameToPrefix(paths, library, a, 'shared-32');
    assert.equal(again.prefixCreated, false);
    assert.equal(getPrefixInfo(paths, 'shared-32', library).gameIds.sort().join(','), 'alpha,beta');

    assert.throws(() => deletePrefix(paths, 'shared-32'), /used by 2 games/);
    const deleted = deletePrefix(paths, 'shared-32', { force: true });
    assert.deepEqual(deleted.reboundGames.sort(), ['alpha', 'beta']);
    assert.equal(fs.existsSync(path.join(paths.prefixesDir, 'shared-32')), false);
    // Reload from disk to confirm the rebinding was persisted.
    const reloaded = loadLibrary(paths);
    assert.equal(reloaded.games.find((game) => game.id === 'alpha')!.prefix, 'alpha');
    assert.equal(reloaded.games.find((game) => game.id === 'beta')!.prefix, 'beta');

    const listed = listPrefixes(paths, reloaded, false).map((prefix) => prefix.name);
    assert.deepEqual(listed, ['alpha', 'beta']);
  });

  it('hides prefixes whose directories were never created or were deleted', () => {
    const exe = path.join(root, 'Games', 'Delta', 'delta.exe');
    writeExe(exe);
    const library = loadLibrary(paths);
    addGame(paths, library, exe, { prefix: 'missing-prefix' }, root, paths.defaultGamesDir);
    const missingDir = path.join(paths.prefixesDir, 'missing-prefix');
    fs.rmSync(missingDir, { recursive: true, force: true });
    assert.equal(getPrefixInfo(paths, 'missing-prefix', library, false).exists, false);
    assert.deepEqual(listPrefixes(paths, library, false), []);

    createPrefix(paths, 'present');
    assert.deepEqual(listPrefixes(paths, library, false).map((prefix) => prefix.name), ['present']);
  });

  it('locks a prefix exclusively and clears stale locks', () => {
    createPrefix(paths, 'shared');
    const release = acquirePrefixLock(paths, 'shared', 'game-a');
    assert.equal(readPrefixLock(paths, 'shared')?.gameId, 'game-a');
    assert.throws(() => acquirePrefixLock(paths, 'shared', 'game-b'), /already in use by "game-a"/);

    const info = listPrefixes(paths, loadLibrary(paths), false).find((prefix) => prefix.name === 'shared');
    assert.equal(info?.lockedBy?.gameId, 'game-a');
    assert.throws(() => resetPrefix(paths, 'shared'), /currently in use/);
    assert.throws(() => deletePrefix(paths, 'shared'), /currently in use/);

    release();
    assert.equal(readPrefixLock(paths, 'shared'), null);
    const secondRelease = acquirePrefixLock(paths, 'shared', 'game-b');
    secondRelease();

    // A lock file pointing at a dead process is treated as stale and removed.
    fs.writeFileSync(
      path.join(paths.locksDir, 'shared.lock'),
      JSON.stringify({
        pid: 999999,
        gameId: 'ghost',
        startedAt: new Date().toISOString(),
        token: 't',
        hostname: os.hostname(),
      }),
    );
    assert.equal(readPrefixLock(paths, 'shared'), null);
    assert.equal(fs.existsSync(path.join(paths.locksDir, 'shared.lock')), false);

    // Malformed lock files are also cleaned up and do not block acquisition.
    fs.writeFileSync(path.join(paths.locksDir, 'shared.lock'), 'not json');
    const thirdRelease = acquirePrefixLock(paths, 'shared', 'game-c');
    assert.equal(readPrefixLock(paths, 'shared')?.gameId, 'game-c');
    thirdRelease();

    // A lock owned by another host is respected even when the PID looks dead locally.
    fs.writeFileSync(
      path.join(paths.locksDir, 'shared.lock'),
      JSON.stringify({
        pid: 999999,
        gameId: 'remote',
        startedAt: new Date().toISOString(),
        token: 't',
        hostname: 'some-other-host',
      }),
    );
    assert.equal(readPrefixLock(paths, 'shared')?.gameId, 'remote');
    assert.throws(() => acquirePrefixLock(paths, 'shared', 'game-d'), /already in use by "remote"/);
  });

  it('persists library updates for bind operations', () => {
    const exe = path.join(root, 'Games', 'Gamma', 'gamma.exe');
    writeExe(exe);
    const library = loadLibrary(paths);
    const game = addGame(paths, library, exe, {}, root, paths.defaultGamesDir).game;
    saveLibrary(paths, library);
    const fresh = loadLibrary(paths);
    bindGameToPrefix(paths, fresh, fresh.games[0]!, 'other');
    assert.equal(loadLibrary(paths).games[0]!.prefix, 'other');
    assert.equal(fresh.games[0]!.prefix, 'other');
    assert.equal(game.prefix, 'gamma');
  });
});
