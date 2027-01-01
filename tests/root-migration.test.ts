import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';
import { getPaths, ensureLayout } from '../src/core/paths.js';
import { migrateRoot, rebasePathUnderRoot, resolveAppPaths } from '../src/core/root-migration.js';

const tempDirs: string[] = [];

function makeRoot(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oslone-migration-'));
  tempDirs.push(dir);
  return dir;
}

function moveRoot(root: string, suffix: string): string {
  const target = `${root}-${suffix}`;
  fs.renameSync(root, target);
  tempDirs.push(target);
  return target;
}

function writeJson(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
}

function readJson(file: string): Record<string, any> {
  return JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, any>;
}

function createFixture(root: string) {
  const paths = getPaths(root);
  ensureLayout(paths);
  const gamesDir = path.join(root, 'My Games');
  const insideExe = path.join(gamesDir, 'Nested Game', 'game.exe');
  const outsideExe = path.join(path.dirname(root), 'External Game', 'external.exe');
  const config = {
    version: 1,
    gamesDir,
    defaultProton: 'GE-Proton11-20',
    accentColor: '#ff8844',
    futureSetting: { enabled: true, label: 'keep me' },
  };
  const insideGame = {
    id: 'inside',
    name: 'Inside Game',
    exe: insideExe,
    prefix: 'inside',
    proton: 'GE-Proton11-20',
    args: ['--windowed'],
    appId: '12345',
    addedAt: '2026-01-01T00:00:00.000Z',
    lastPlayedAt: '2026-01-02T00:00:00.000Z',
    playCount: 3,
    totalPlaySeconds: 420,
    lastExitCode: 0,
    futureEntryField: 'keep me too',
  };
  const outsideGame = {
    id: 'outside',
    name: 'External Game',
    exe: outsideExe,
    prefix: 'outside',
    proton: null,
    args: [],
    appId: null,
    addedAt: '2026-01-03T00:00:00.000Z',
    lastPlayedAt: null,
    playCount: 0,
    totalPlaySeconds: 0,
    lastExitCode: null,
  };
  const library = {
    version: 1,
    futureTopLevel: 'keep me as well',
    games: [insideGame, outsideGame],
  };
  writeJson(paths.configFile, config);
  writeJson(paths.libraryFile, library);
  return { paths, gamesDir, insideExe, outsideExe, config, library };
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('root relocation', () => {
  it('rebases only absolute paths inside the old root', () => {
    const oldRoot = path.join('/tmp', 'oslone-old');
    const newRoot = path.join('/mnt', 'Games', 'Oslone New');

    assert.equal(
      rebasePathUnderRoot(path.join(oldRoot, 'Games', 'My Game', 'game.exe'), oldRoot, newRoot),
      path.join(newRoot, 'Games', 'My Game', 'game.exe'),
    );
    assert.equal(rebasePathUnderRoot(oldRoot, oldRoot, newRoot), newRoot);
    assert.equal(
      rebasePathUnderRoot(path.join(`${oldRoot}-extra`, 'game.exe'), oldRoot, newRoot),
      path.join(`${oldRoot}-extra`, 'game.exe'),
    );
    assert.equal(rebasePathUnderRoot('/opt/Games/game.exe', oldRoot, newRoot), '/opt/Games/game.exe');
    assert.equal(rebasePathUnderRoot('Games/game.exe', oldRoot, newRoot), 'Games/game.exe');
    assert.equal(
      rebasePathUnderRoot(path.join(newRoot, 'Games', 'game.exe'), oldRoot, newRoot),
      path.join(newRoot, 'Games', 'game.exe'),
    );

    const nestedNewRoot = path.join(oldRoot, 'moved');
    assert.equal(
      rebasePathUnderRoot(path.join(oldRoot, 'Games', 'game.exe'), oldRoot, nestedNewRoot),
      path.join(nestedNewRoot, 'Games', 'game.exe'),
    );
    assert.equal(
      rebasePathUnderRoot(path.join(nestedNewRoot, 'Games', 'game.exe'), oldRoot, nestedNewRoot),
      path.join(nestedNewRoot, 'Games', 'game.exe'),
    );

    const parentRoot = path.dirname(oldRoot);
    assert.equal(
      rebasePathUnderRoot(path.join(oldRoot, 'Games', 'game.exe'), oldRoot, parentRoot),
      path.join(parentRoot, 'Games', 'game.exe'),
    );
    assert.equal(
      rebasePathUnderRoot(path.join(parentRoot, 'Games', 'game.exe'), oldRoot, parentRoot),
      path.join(parentRoot, 'Games', 'game.exe'),
    );
  });

  it('records the current root on first run without rewriting stored paths', () => {
    const root = makeRoot();
    const fixture = createFixture(root);
    const configBefore = fs.readFileSync(fixture.paths.configFile, 'utf8');
    const libraryBefore = fs.readFileSync(fixture.paths.libraryFile, 'utf8');

    const result = migrateRoot(fixture.paths);

    assert.deepEqual(result, {
      moved: false,
      from: null,
      to: path.resolve(root),
      configChanged: false,
      libraryChanged: false,
      markerUpdated: true,
    });
    assert.equal(fs.readFileSync(fixture.paths.configFile, 'utf8'), configBefore);
    assert.equal(fs.readFileSync(fixture.paths.libraryFile, 'utf8'), libraryBefore);
    assert.deepEqual(readJson(fixture.paths.rootStateFile), { version: 1, root: path.resolve(root) });
  });

  it('does nothing when the root marker matches the current root', () => {
    const root = makeRoot();
    const fixture = createFixture(root);
    migrateRoot(fixture.paths);
    const configBefore = fs.readFileSync(fixture.paths.configFile, 'utf8');
    const libraryBefore = fs.readFileSync(fixture.paths.libraryFile, 'utf8');
    const markerBefore = fs.readFileSync(fixture.paths.rootStateFile, 'utf8');

    const result = migrateRoot(fixture.paths);

    assert.deepEqual(result, {
      moved: false,
      from: path.resolve(root),
      to: path.resolve(root),
      configChanged: false,
      libraryChanged: false,
      markerUpdated: false,
    });
    assert.equal(fs.readFileSync(fixture.paths.configFile, 'utf8'), configBefore);
    assert.equal(fs.readFileSync(fixture.paths.libraryFile, 'utf8'), libraryBefore);
    assert.equal(fs.readFileSync(fixture.paths.rootStateFile, 'utf8'), markerBefore);
  });

  it('rebases config and library paths after the folder moves and preserves metadata', () => {
    const oldRoot = makeRoot();
    const fixture = createFixture(oldRoot);
    migrateRoot(fixture.paths);
    const newRoot = moveRoot(oldRoot, 'moved');
    const paths = getPaths(newRoot);

    const result = migrateRoot(paths);

    assert.deepEqual(result, {
      moved: true,
      from: path.resolve(oldRoot),
      to: path.resolve(newRoot),
      configChanged: true,
      libraryChanged: true,
      markerUpdated: true,
    });
    assert.deepEqual(readJson(paths.configFile), {
      ...fixture.config,
      gamesDir: path.join(newRoot, 'My Games'),
    });
    assert.deepEqual(readJson(paths.libraryFile), {
      ...fixture.library,
      games: [
        {
          ...fixture.library.games[0],
          exe: path.join(newRoot, 'My Games', 'Nested Game', 'game.exe'),
        },
        fixture.library.games[1],
      ],
    });
    assert.deepEqual(readJson(paths.rootStateFile), { version: 1, root: path.resolve(newRoot) });

    const configAfter = fs.readFileSync(paths.configFile, 'utf8');
    const libraryAfter = fs.readFileSync(paths.libraryFile, 'utf8');
    const repeated = migrateRoot(paths);
    assert.equal(repeated.moved, false);
    assert.equal(repeated.configChanged, false);
    assert.equal(repeated.libraryChanged, false);
    assert.equal(fs.readFileSync(paths.configFile, 'utf8'), configAfter);
    assert.equal(fs.readFileSync(paths.libraryFile, 'utf8'), libraryAfter);
  });

  it('supports repeated moves A -> B -> C', () => {
    const rootA = makeRoot();
    const fixture = createFixture(rootA);
    migrateRoot(fixture.paths);

    const rootB = moveRoot(rootA, 'b');
    const movedToB = migrateRoot(getPaths(rootB));
    assert.equal(movedToB.moved, true);
    assert.equal(movedToB.from, path.resolve(rootA));
    assert.equal(movedToB.to, path.resolve(rootB));

    const rootC = moveRoot(rootB, 'c');
    const pathsC = getPaths(rootC);
    const movedToC = migrateRoot(pathsC);
    assert.equal(movedToC.moved, true);
    assert.equal(movedToC.from, path.resolve(rootB));
    assert.equal(movedToC.to, path.resolve(rootC));
    assert.equal(readJson(pathsC.configFile).gamesDir, path.join(rootC, 'My Games'));
    assert.equal(
      readJson(pathsC.libraryFile).games[0].exe,
      path.join(rootC, 'My Games', 'Nested Game', 'game.exe'),
    );
    assert.deepEqual(readJson(pathsC.rootStateFile), { version: 1, root: path.resolve(rootC) });
  });

  it('leaves paths already pointing at the new root unchanged', () => {
    const oldRoot = makeRoot();
    const newRoot = makeRoot();
    const paths = getPaths(newRoot);
    ensureLayout(paths);
    const config = {
      version: 1,
      gamesDir: path.join(newRoot, 'Games'),
      defaultProton: null,
      accentColor: null,
    };
    const library = {
      version: 1,
      games: [
        { id: 'old', exe: path.join(oldRoot, 'Games', 'Old.exe') },
        { id: 'new', exe: path.join(newRoot, 'Games', 'Already.exe') },
      ],
    };
    writeJson(paths.configFile, config);
    writeJson(paths.libraryFile, library);
    writeJson(paths.rootStateFile, { version: 1, root: path.resolve(oldRoot) });

    const result = migrateRoot(paths);

    assert.equal(result.moved, true);
    assert.equal(result.configChanged, false);
    assert.equal(result.libraryChanged, true);
    assert.equal(result.markerUpdated, true);
    assert.deepEqual(readJson(paths.configFile), config);
    assert.deepEqual(readJson(paths.libraryFile), {
      ...library,
      games: [
        { id: 'old', exe: path.join(newRoot, 'Games', 'Old.exe') },
        { id: 'new', exe: path.join(newRoot, 'Games', 'Already.exe') },
      ],
    });
    assert.deepEqual(readJson(paths.rootStateFile), { version: 1, root: path.resolve(newRoot) });
  });

  it('keeps the old marker when the library is malformed and retries after repair', () => {
    const oldRoot = makeRoot();
    const fixture = createFixture(oldRoot);
    migrateRoot(fixture.paths);
    const newRoot = moveRoot(oldRoot, 'moved');
    const paths = getPaths(newRoot);
    fs.writeFileSync(paths.libraryFile, '{ broken json', 'utf8');

    const partial = migrateRoot(paths);

    assert.equal(partial.moved, true);
    assert.equal(partial.configChanged, true);
    assert.equal(partial.libraryChanged, false);
    assert.equal(partial.markerUpdated, false);
    assert.equal(readJson(paths.configFile).gamesDir, path.join(newRoot, 'My Games'));
    assert.equal(fs.readFileSync(paths.libraryFile, 'utf8'), '{ broken json');
    assert.deepEqual(readJson(paths.rootStateFile), { version: 1, root: path.resolve(oldRoot) });

    writeJson(paths.libraryFile, fixture.library);
    const retried = migrateRoot(paths);

    assert.equal(retried.moved, true);
    assert.equal(retried.from, path.resolve(oldRoot));
    assert.equal(retried.configChanged, false);
    assert.equal(retried.libraryChanged, true);
    assert.equal(retried.markerUpdated, true);
    assert.equal(readJson(paths.configFile).gamesDir, path.join(newRoot, 'My Games'));
    assert.equal(
      readJson(paths.libraryFile).games[0].exe,
      path.join(newRoot, 'My Games', 'Nested Game', 'game.exe'),
    );
    assert.equal(readJson(paths.libraryFile).games[1].exe, fixture.outsideExe);
    assert.deepEqual(readJson(paths.rootStateFile), { version: 1, root: path.resolve(newRoot) });
  });

  it('keeps the old marker when config has an unexpected shape and retries after repair', () => {
    const oldRoot = makeRoot();
    const fixture = createFixture(oldRoot);
    migrateRoot(fixture.paths);
    const newRoot = moveRoot(oldRoot, 'moved');
    const paths = getPaths(newRoot);
    fs.writeFileSync(paths.configFile, '[]\n', 'utf8');

    const partial = migrateRoot(paths);

    assert.equal(partial.moved, true);
    assert.equal(partial.configChanged, false);
    assert.equal(partial.libraryChanged, true);
    assert.equal(partial.markerUpdated, false);
    assert.equal(fs.readFileSync(paths.configFile, 'utf8'), '[]\n');
    assert.equal(
      readJson(paths.libraryFile).games[0].exe,
      path.join(newRoot, 'My Games', 'Nested Game', 'game.exe'),
    );
    assert.deepEqual(readJson(paths.rootStateFile), { version: 1, root: path.resolve(oldRoot) });

    writeJson(paths.configFile, fixture.config);
    const retried = migrateRoot(paths);

    assert.equal(retried.configChanged, true);
    assert.equal(retried.libraryChanged, false);
    assert.equal(retried.markerUpdated, true);
    assert.equal(readJson(paths.configFile).gamesDir, path.join(newRoot, 'My Games'));
    assert.equal(
      readJson(paths.libraryFile).games[0].exe,
      path.join(newRoot, 'My Games', 'Nested Game', 'game.exe'),
    );
    assert.deepEqual(readJson(paths.rootStateFile), { version: 1, root: path.resolve(newRoot) });
  });

  it('resolves OSLONE_HOME and migrates automatically on the next launch', () => {
    const oldRoot = makeRoot();
    const fixture = createFixture(oldRoot);
    resolveAppPaths({ ...process.env, OSLONE_HOME: oldRoot });

    const newRoot = moveRoot(oldRoot, 'moved');
    const paths = resolveAppPaths({ ...process.env, OSLONE_HOME: newRoot });

    assert.equal(paths.root, path.resolve(newRoot));
    assert.equal(readJson(paths.configFile).gamesDir, path.join(newRoot, 'My Games'));
    assert.equal(
      readJson(paths.libraryFile).games[0].exe,
      path.join(newRoot, 'My Games', 'Nested Game', 'game.exe'),
    );
    assert.equal(readJson(paths.libraryFile).games[1].exe, fixture.outsideExe);
    assert.deepEqual(readJson(paths.rootStateFile), { version: 1, root: path.resolve(newRoot) });
  });
});
