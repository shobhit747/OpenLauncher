import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, it } from 'node:test';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_ENTRY = path.join(PROJECT_ROOT, 'src', 'index.ts');

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
  text: string;
}

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'oslone-cli-'));
}

function writeExe(file: string, content = 'MZ'): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

function fakeRuntime(root: string, tag: string, exitCode = 0): string {
  const dir = path.join(root, 'runtimes', 'proton', tag);
  fs.mkdirSync(dir, { recursive: true });
  const proton = path.join(dir, 'proton');
  fs.writeFileSync(
    proton,
    `#!/usr/bin/env bash\nprintf 'FAKE_PROTON:%s\\n' "$*"\nexit ${exitCode}\n`,
  );
  fs.chmodSync(proton, 0o755);
  fs.writeFileSync(path.join(dir, 'version'), `${tag.replace(/^GE-Proton/, '')}\n`);
  return dir;
}

function seedReleaseCache(root: string, releases: Array<{ tag: string; asset?: string }>): void {
  const cacheFile = path.join(root, 'data', 'cache', 'proton-releases.json');
  fs.mkdirSync(path.dirname(cacheFile), { recursive: true });
  const entries = releases.map(({ tag, asset }) => ({
    tag,
    name: tag,
    publishedAt: '2026-12-26T00:00:00Z',
    prerelease: false,
    htmlUrl: null,
    asset: asset
      ? { name: asset, url: `https://example.invalid/${asset}`, size: 1024 }
      : null,
    checksumUrl: null,
    checksumName: null,
  }));
  fs.writeFileSync(cacheFile, JSON.stringify({ version: 1, fetchedAt: new Date().toISOString(), releases: entries }));
}

describe('Oslone CLI', () => {
  let root: string;

  function run(
    args: string[],
    options: { cwd?: string; input?: string; env?: Record<string, string | undefined> } = {},
  ): CliResult {
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      OSLONE_HOME: root,
      OSLONE_TUI: '1',
      NO_COLOR: '1',
      GITHUB_TOKEN: '',
      GH_TOKEN: '',
    };
    for (const [key, value] of Object.entries(options.env ?? {})) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
    const result = spawnSync(process.execPath, ['--import', 'tsx', CLI_ENTRY, ...args], {
      cwd: options.cwd ?? PROJECT_ROOT,
      env,
      encoding: 'utf8',
      input: options.input ?? '',
      timeout: 30000,
    });
    const stdout = result.stdout ?? '';
    const stderr = result.stderr ?? '';
    return { status: result.status, stdout, stderr, text: `${stdout}${stderr}` };
  }

  function json<T>(result: CliResult): T {
    assert.equal(result.status, 0, result.text);
    return JSON.parse(result.stdout) as T;
  }

  beforeEach(() => {
    root = makeRoot();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('prints help and version, and reports unknown commands cleanly', () => {
    const bare = run([]);
    assert.equal(bare.status, 0);
    assert.match(bare.stdout, /USAGE/);
    assert.match(bare.stdout, /OSLONE/);

    const help = run(['--help']);
    assert.equal(help.status, 0);
    assert.match(help.stdout, /oslone games/);

    const playHelp = run(['help', 'play']);
    assert.equal(playHelp.status, 0);
    assert.match(playHelp.stdout, /oslone play \[game\]/);
    assert.match(playHelp.stdout, /--dry-run/);

    const version = run(['version']);
    assert.equal(version.status, 0);
    assert.match(version.stdout, /Oslone 0\.1\.0/);

    const versionJson = json<{ name: string; version: string }>(run(['version', '--json']));
    assert.deepEqual(versionJson, { name: 'Oslone', version: '0.1.0' });

    const flagHelp = run(['--help', 'prefix']);
    assert.equal(flagHelp.status, 0);
    assert.match(flagHelp.stdout, /prefix/);

    const unknown = run(['bogus']);
    assert.equal(unknown.status, 1);
    assert.match(unknown.stderr, /Unknown command "bogus"/);
    assert.match(unknown.stderr, /oslone --help/);
    assert.equal(unknown.stdout, '');

    const unknownTopic = run(['help', 'nope']);
    assert.equal(unknownTopic.status, 1);
    assert.match(unknownTopic.stderr, /Unknown help topic/);

    const dryRunHelp = run(['play', '--help']);
    assert.equal(dryRunHelp.status, 0);
    assert.match(dryRunHelp.stdout, /--dry-run/);

    const unknownOption = run(['play', 'x', '--frobnicate']);
    assert.equal(unknownOption.status, 1);
    assert.match(unknownOption.stderr, /Unknown option --frobnicate/);
  });

  it('shows, changes, and resets the games lookup folder', () => {
    const initial = json<{ config: { gamesDir: string }; paths: { configFile: string; defaultGamesDir: string } }>(
      run(['settings', '--json']),
    );
    assert.equal(initial.config.gamesDir, path.join(root, 'Games'));
    assert.equal(initial.paths.defaultGamesDir, path.join(root, 'Games'));
    assert.equal(fs.existsSync(initial.paths.configFile), true);

    const custom = path.join(root, 'Elsewhere', 'More Games');
    const changed = run(['settings', 'games-dir', custom]);
    assert.equal(changed.status, 0, changed.text);
    assert.match(changed.stdout, /Games folder updated/);
    assert.equal(fs.existsSync(custom), true);
    assert.equal(json<{ config: { gamesDir: string } }>(run(['settings', 'show', '--json'])).config.gamesDir, custom);

    const unchanged = run(['settings', 'games-dir', custom]);
    assert.equal(unchanged.status, 0);
    assert.match(unchanged.stdout, /Games folder unchanged/);

    const missing = run(['settings', 'games-dir']);
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /Missing folder path/);

    const reset = run(['settings', 'reset-games-dir']);
    assert.equal(reset.status, 0, reset.text);
    assert.match(reset.stdout, /Games folder reset to default/);
    assert.equal(
      json<{ config: { gamesDir: string } }>(run(['settings', '--json'])).config.gamesDir,
      path.join(root, 'Games'),
    );

    const text = run(['settings']);
    assert.equal(text.status, 0, text.text);
    assert.match(text.stdout, /SETTINGS/);
    assert.match(text.stdout, /Games folder/);
  });

  it('rebases stored config and game paths when the launcher root moves', () => {
    const gamesDir = path.join(root, 'Custom Games');
    const exe = path.join(gamesDir, 'Portable Demo', 'demo.exe');
    writeExe(exe);
    const changed = run(['settings', 'games-dir', gamesDir]);
    assert.equal(changed.status, 0, changed.text);
    const added = run(['games', 'add', exe, '--name', 'Portable Demo']);
    assert.equal(added.status, 0, added.text);

    const before = json<{
      config: { gamesDir: string };
      library: { count: number; missing: Array<{ id: string }> };
    }>(run(['settings', 'show', '--json']));
    assert.equal(before.config.gamesDir, gamesDir);
    assert.equal(before.library.count, 1);
    assert.deepEqual(before.library.missing, []);
    assert.equal(fs.existsSync(path.join(root, 'data', 'root.json')), true);

    const movedRoot = `${root}-moved`;
    fs.renameSync(root, movedRoot);
    root = movedRoot;

    const movedGamesDir = path.join(movedRoot, 'Custom Games');
    const movedExe = path.join(movedGamesDir, 'Portable Demo', 'demo.exe');
    const after = json<{
      root: string;
      config: { gamesDir: string };
      library: { count: number; missing: Array<{ id: string }> };
    }>(run(['settings', 'show', '--json']));
    assert.equal(after.root, path.resolve(movedRoot));
    assert.equal(after.config.gamesDir, movedGamesDir);
    assert.equal(after.library.count, 1);
    assert.deepEqual(after.library.missing, []);

    const listed = json<{ games: Array<{ id: string; exe: string }> }>(run(['games', 'list', '--json']));
    assert.equal(listed.games[0]!.id, 'portable-demo');
    assert.equal(listed.games[0]!.exe, movedExe);
    assert.equal(fs.existsSync(movedExe), true);
    assert.deepEqual(
      JSON.parse(fs.readFileSync(path.join(movedRoot, 'data', 'root.json'), 'utf8')) as {
        version: number;
        root: string;
      },
      { version: 1, root: path.resolve(movedRoot) },
    );
  });

  it('sets, persists, and resets a custom accent colour', () => {
    const initial = json<{ config: { accentColor: string | null } }>(run(['settings', '--json']));
    assert.equal(initial.config.accentColor, null);

    const set = run(['settings', 'accent', '#F84']);
    assert.equal(set.status, 0, set.text);
    assert.match(set.stdout, /Accent colour updated/);
    assert.match(set.stdout, /#ff8844/);
    assert.equal(
      json<{ config: { accentColor: string | null } }>(run(['settings', '--json'])).config.accentColor,
      '#ff8844',
    );

    const colored = run(['--color', 'settings'], { env: { NO_COLOR: undefined } });
    assert.equal(colored.status, 0, colored.text);
    assert.match(colored.stdout, /\u001b\[38;2;255;136;68m/);
    assert.match(colored.stdout, /\u001b\[38;2;255;201;171m/);

    const unchanged = run(['settings', 'color', 'ff8844']);
    assert.equal(unchanged.status, 0, unchanged.text);
    assert.match(unchanged.stdout, /Accent colour unchanged/);

    const invalid = run(['settings', 'accent', 'nope']);
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Invalid accent colour/);

    const accentHelp = run(['settings', 'accent', '--help']);
    assert.equal(accentHelp.status, 0, accentHelp.text);
    assert.match(accentHelp.stdout, /settings accent/);

    const reset = run(['settings', 'reset-accent']);
    assert.equal(reset.status, 0, reset.text);
    assert.match(reset.stdout, /Accent colour reset to default/);
    assert.equal(
      json<{ config: { accentColor: string | null } }>(run(['settings', 'show', '--json'])).config.accentColor,
      null,
    );
  });

  it('adds, scans, lists, edits, and removes library games', () => {
    const gamesDir = path.join(root, 'Games');
    writeExe(path.join(gamesDir, 'Celeste', 'Celeste.exe'));
    writeExe(path.join(gamesDir, 'Hollow Knight', 'hollow_knight.exe'));
    writeExe(path.join(gamesDir, 'Hollow Knight', 'Support', 'UnityCrashHandler64.exe'));

    const scan = json<{ folder: string; candidates: Array<{ relativePath: string; recommended: boolean; registered: boolean }> }>(
      run(['games', 'scan', '--json']),
    );
    assert.equal(scan.folder, gamesDir);
    assert.equal(scan.candidates.length, 2);
    assert.equal(scan.candidates.every((candidate) => candidate.recommended && !candidate.registered), true);

    const listedScan = run(['games', 'scan']);
    assert.equal(listedScan.status, 0);
    assert.match(listedScan.stdout, /SCAN RESULTS/);
    assert.match(listedScan.stdout, /--add/);
    assert.match(listedScan.stdout, /—|--add/);

    const addedScan = run(['games', 'scan', '--add']);
    assert.equal(addedScan.status, 0, addedScan.text);
    assert.match(addedScan.stdout, /Added 2 games/);

    const library = json<{
      games: Array<{ id: string; name: string; prefix: string; proton: string | null; args: string[] }>;
    }>(run(['games', 'ls', '--json']));
    assert.deepEqual(library.games.map((game) => game.id), ['celeste', 'hollow-knight']);
    assert.equal(library.games[0]!.prefix, 'celeste');
    assert.equal(library.games[0]!.name, 'Celeste');

    const newExe = path.join(gamesDir, 'New Game', 'New Game.exe');
    writeExe(newExe);
    const add = run([
      'games',
      'add',
      newExe,
      '--name',
      'New Game',
      '--prefix',
      'My Shared Prefix',
      '--args',
      '--windowed --name "My Save"',
      '--args=--fullscreen',
    ]);
    assert.equal(add.status, 0, add.text);
    assert.match(add.stdout, /Added New Game/);
    assert.equal(fs.existsSync(path.join(root, 'prefixes', 'my-shared-prefix')), true);

    const duplicate = run(['games', 'add', newExe]);
    assert.equal(duplicate.status, 1);
    assert.match(duplicate.stderr, /already registered/);

    const notExe = path.join(gamesDir, 'readme.txt');
    fs.writeFileSync(notExe, 'x');
    assert.match(run(['games', 'add', notExe]).stderr, /Only Windows \.exe files/);

    const afterAdd = json<{ games: Array<{ id: string; prefix: string; args: string[] }> }>(run(['games', 'list', '--json']));
    const newGame = afterAdd.games.find((game) => game.id === 'new-game')!;
    assert.equal(newGame.prefix, 'my-shared-prefix');
    assert.deepEqual(newGame.args, ['--windowed', '--name', 'My Save', '--fullscreen']);

    fakeRuntime(root, 'GE-Proton11-20');
    const edit = run([
      'games',
      'edit',
      'celeste',
      '--name',
      'Celeste Classic',
      '--prefix',
      'shared',
      '--proton',
      '11-20',
      '--args',
      '--skip-intro',
    ]);
    assert.equal(edit.status, 0, edit.text);
    assert.match(edit.stdout, /Updated Celeste Classic/);
    const afterEdit = json<{ games: Array<{ id: string; name: string; prefix: string; proton: string | null; args: string[] }> }>(
      run(['games', 'list', '--json']),
    );
    const celeste = afterEdit.games.find((game) => game.id === 'celeste')!;
    assert.equal(celeste.name, 'Celeste Classic');
    assert.equal(celeste.prefix, 'shared');
    assert.equal(celeste.proton, 'GE-Proton11-20');
    assert.deepEqual(celeste.args, ['--skip-intro']);

    const editDefaultProton = run(['games', 'edit', 'celeste', '--proton', 'default']);
    assert.equal(editDefaultProton.status, 0, editDefaultProton.text);
    assert.equal(
      json<{ games: Array<{ id: string; proton: string | null }> }>(run(['games', 'list', '--json'])).games.find(
        (game) => game.id === 'celeste',
      )!.proton,
      null,
    );

    const editNothing = run(['games', 'edit', 'celeste']);
    assert.equal(editNothing.status, 1);
    assert.match(editNothing.stderr, /Nothing to change/);

    const editMissing = run(['games', 'edit', 'ghost', '--name', 'Ghost']);
    assert.equal(editMissing.status, 1);
    assert.match(editMissing.stderr, /No game matches/);

    const removeNoForce = run(['games', 'remove', 'new-game']);
    assert.equal(removeNoForce.status, 1);
    assert.match(removeNoForce.stderr, /Confirmation required/);
    assert.match(removeNoForce.stderr, /--force/);
    assert.equal(fs.existsSync(newExe), true);

    const remove = run(['games', 'rm', 'new-game', '--force']);
    assert.equal(remove.status, 0, remove.text);
    assert.match(remove.stdout, /Removed New Game from the library/);
    assert.equal(fs.existsSync(newExe), true, 'game files must never be deleted');
    assert.equal(fs.existsSync(path.join(root, 'prefixes', 'my-shared-prefix')), true);
    assert.equal(
      json<{ games: Array<{ id: string }> }>(run(['games', 'list', '--json'])).games.some((game) => game.id === 'new-game'),
      false,
    );

    const textList = run(['games', 'list']);
    assert.equal(textList.status, 0);
    assert.match(textList.stdout, /LIBRARY/);
    assert.match(textList.stdout, /Celeste Classic/);

    const bareGames = run(['games', 'bogus']);
    assert.equal(bareGames.status, 1);
    assert.match(bareGames.stderr, /Unknown games subcommand/);
  });

  it('stores artwork App IDs, reads steam_appid.txt, and reports cached artwork', () => {
    const gameDir = path.join(root, 'Games', 'From File');
    const fileExe = path.join(gameDir, 'game.exe');
    writeExe(fileExe);
    fs.writeFileSync(path.join(gameDir, 'steam_appid.txt'), ' 242920 \n');

    const addFromFile = run(['games', 'add', fileExe]);
    assert.equal(addFromFile.status, 0, addFromFile.text);
    assert.match(addFromFile.stdout, /app id\s+242920/);

    const explicitExe = path.join(root, 'Games', 'Explicit', 'game.exe');
    writeExe(explicitExe);
    const addExplicit = run(['games', 'add', explicitExe, '--app-id', '504230']);
    assert.equal(addExplicit.status, 0, addExplicit.text);
    assert.equal(fs.existsSync(path.join(root, 'Games', 'Explicit', 'steam_appid.txt')), false);

    const invalidExe = path.join(root, 'Games', 'Invalid', 'game.exe');
    writeExe(invalidExe);
    const addInvalid = run(['games', 'add', invalidExe, '--app-id', 'abc']);
    assert.equal(addInvalid.status, 1);
    assert.match(addInvalid.stderr, /Invalid Steam App ID/);
    assert.equal(fs.existsSync(path.join(root, 'prefixes', 'invalid')), false, 'failed add must not create a prefix');

    const badFileExe = path.join(root, 'Games', 'Bad File', 'game.exe');
    writeExe(badFileExe);
    fs.writeFileSync(path.join(root, 'Games', 'Bad File', 'steam_appid.txt'), 'not-a-number\n');
    const addBadFile = run(['games', 'add', badFileExe, '--app-id', '777']);
    assert.equal(addBadFile.status, 0, addBadFile.text);
    assert.match(addBadFile.stdout, /steam_appid\.txt does not contain a numeric App ID/);
    assert.equal(fs.readFileSync(path.join(root, 'Games', 'Bad File', 'steam_appid.txt'), 'utf8'), 'not-a-number\n');

    const library = json<{ games: Array<{ id: string; appId: string | null }> }>(
      run(['games', 'list', '--json']),
    );
    assert.equal(library.games.find((game) => game.id === 'from-file')!.appId, '242920');
    assert.equal(library.games.find((game) => game.id === 'explicit')!.appId, '504230');
    assert.equal(library.games.find((game) => game.id === 'bad-file')!.appId, '777');

    // The App ID read at add time was saved into library.json, so it still
    // applies after steam_appid.txt is removed from a read-only game folder.
    fs.rmSync(path.join(gameDir, 'steam_appid.txt'));
    const withoutFile = json<{ games: Array<{ id: string; appId: string | null }> }>(
      run(['games', 'list', '--json']),
    );
    assert.equal(withoutFile.games.find((game) => game.id === 'from-file')!.appId, '242920');

    const removeFile = run(['games', 'edit', 'from-file', '--app-id', '']);
    assert.equal(removeFile.status, 0, removeFile.text);
    const cleared = json<{ games: Array<{ id: string; appId: string | null }> }>(
      run(['games', 'list', '--json']),
    );
    assert.equal(cleared.games.find((game) => game.id === 'from-file')!.appId, null);

    const missingId = run(['games', 'artwork', 'from-file']);
    assert.equal(missingId.status, 1);
    assert.match(missingId.stderr, /No App ID is set/);
    assert.match(missingId.stderr, /games edit/);

    // Seed valid cached ASCII HTML so the command reports cached files without network access.
    const cacheDir = path.join(root, 'data', 'cache', 'artwork', '504230');
    fs.mkdirSync(cacheDir, { recursive: true });
    const makeHtml = (columns: number): string =>
      `<pre><span><span style="color:#ff0000">${'x'.repeat(columns)}</span></span></pre>`;
    fs.writeFileSync(path.join(cacheDir, 'banner.html'), makeHtml(400));
    fs.writeFileSync(path.join(cacheDir, 'poster.html'), makeHtml(200));

    const cached = json<{
      gameId: string;
      appId: string;
      source: string;
      ok: boolean;
      banner: { status: string; path: string };
      poster: { status: string; path: string };
    }>(run(['games', 'artwork', 'explicit', '--json']));
    assert.equal(cached.gameId, 'explicit');
    assert.equal(cached.appId, '504230');
    assert.equal(cached.source, 'library');
    assert.equal(cached.ok, true);
    assert.equal(cached.banner.status, 'cached');
    assert.equal(cached.poster.status, 'cached');
    assert.deepEqual(fs.readdirSync(cacheDir).sort(), ['banner.html', 'poster.html']);

    const cachedText = run(['games', 'artwork', 'explicit']);
    assert.equal(cachedText.status, 0, cachedText.text);
    assert.match(cachedText.stdout, /Artwork ready for Explicit/);
    assert.match(cachedText.stdout, /banner\s+cached/);
    assert.match(cachedText.stdout, /poster\s+cached/);

    const artworkHelp = run(['games', 'artwork', '--help']);
    assert.equal(artworkHelp.status, 0, artworkHelp.text);
    assert.match(artworkHelp.stdout, /--refresh/);
    assert.match(artworkHelp.stdout, /data\/cache\/artwork\/<app_id>\//);
  });

  it('manages Proton runtimes, defaults, prefix bindings, and destructive confirmations', () => {
    const listingEmpty = json<{ defaultProton: string | null; runtimes: unknown[] }>(run(['proton', 'list', '--json']));
    assert.deepEqual(listingEmpty, { defaultProton: null, runtimes: [] });

    fakeRuntime(root, 'GE-Proton11-20');
    fakeRuntime(root, 'GE-Proton11-19');
    seedReleaseCache(root, [
      { tag: 'GE-Proton11-20', asset: 'GE-Proton11-20-x86_64.tar.gz' },
      { tag: 'GE-Proton11-19', asset: 'GE-Proton11-19-x86_64.tar.gz' },
      { tag: 'GE-Proton12-1' },
    ]);

    const listing = json<{ defaultProton: string | null; runtimes: Array<{ tag: string; isDefault: boolean }> }>(
      run(['proton', 'list', '--json']),
    );
    assert.equal(listing.defaultProton, null);
    assert.deepEqual(listing.runtimes.map((runtime) => runtime.tag), ['GE-Proton11-20', 'GE-Proton11-19']);
    assert.equal(listing.runtimes.every((runtime) => !runtime.isDefault), true);

    const setDefault = run(['proton', 'default', '11-20']);
    assert.equal(setDefault.status, 0, setDefault.text);
    assert.match(setDefault.stdout, /Default Proton runtime: GE-Proton11-20/);
    assert.equal(run(['proton', 'default', 'GE-Proton11-20']).stdout.includes('already the default'), true);
    assert.equal(run(['proton', 'default', 'missing']).status, 1);

    const available = json<{ releases: Array<{ tag: string; asset: unknown }>; stale: boolean }>(
      run(['proton', 'available', '--json']),
    );
    assert.equal(available.stale, false);
    assert.deepEqual(available.releases.map((release) => release.tag), ['GE-Proton11-20', 'GE-Proton11-19', 'GE-Proton12-1']);
    assert.equal(available.releases.find((release) => release.tag === 'GE-Proton12-1')!.asset, null);
    const availableText = run(['proton', 'available']);
    assert.equal(availableText.status, 0, availableText.text);
    assert.match(availableText.stdout, /AVAILABLE PROTON-GE/);
    assert.match(availableText.stdout, /installed/);
    assert.match(availableText.stdout, /no build for this architecture/);

    const alreadyInstalled = run(['proton', 'install', '11-20']);
    assert.equal(alreadyInstalled.status, 1);
    assert.match(alreadyInstalled.stderr, /already installed/);

    const noBuild = run(['proton', 'install', '12-1']);
    assert.equal(noBuild.status, 1);
    assert.match(noBuild.stderr, /does not offer a build/);

    // Bindings and prefix commands.
    const exe = path.join(root, 'Games', 'Celeste', 'Celeste.exe');
    writeExe(exe);
    assert.equal(run(['games', 'add', exe, '--prefix', 'shared']).status, 0);

    const prefixList = json<{ prefixes: Array<{ name: string; gameIds: string[]; initialized: boolean }> }>(
      run(['prefix', 'list', '--json']),
    );
    assert.deepEqual(prefixList.prefixes.map((prefix) => prefix.name), ['shared']);
    assert.deepEqual(prefixList.prefixes[0]!.gameIds, ['celeste']);

    const bind = run(['prefix', 'bind', 'celeste', 'Another_Prefix']);
    assert.equal(bind.status, 0, bind.text);
    assert.match(bind.stdout, /another-prefix/);
    assert.equal(
      json<{ games: Array<{ id: string; prefix: string }> }>(run(['games', 'list', '--json'])).games[0]!.prefix,
      'another-prefix',
    );

    const create = run(['prefix', 'create', 'Empty Prefix']);
    assert.equal(create.status, 0, create.text);
    assert.equal(fs.existsSync(path.join(root, 'prefixes', 'empty-prefix')), true);
    assert.equal(run(['prefix', 'create', 'empty-prefix']).status, 1);

    const prefixText = run(['prefix', 'list']);
    assert.equal(prefixText.status, 0);
    assert.match(prefixText.stdout, /PREFIXES/);
    assert.match(prefixText.stdout, /another-prefix/);

    assert.equal(run(['prefix', 'reset', 'empty-prefix']).status, 1);
    assert.match(run(['prefix', 'reset', 'another-prefix']).stderr, /Confirmation required/);
    const reset = run(['prefix', 'reset', 'another-prefix', '--force']);
    assert.equal(reset.status, 0, reset.text);
    assert.match(reset.stdout, /Reset prefix "another-prefix"/);

    const deletePrefix = run(['prefix', 'remove', 'another-prefix', '--force']);
    assert.equal(deletePrefix.status, 0, deletePrefix.text);
    assert.match(deletePrefix.stdout, /rebound/);
    assert.equal(fs.existsSync(path.join(root, 'prefixes', 'another-prefix')), false);
    assert.equal(
      json<{ games: Array<{ id: string; prefix: string }> }>(run(['games', 'list', '--json'])).games[0]!.prefix,
      'celeste',
    );

    // A referenced prefix whose folder was deleted is hidden entirely, never shown as "not created".
    fs.rmSync(path.join(root, 'prefixes', 'celeste'), { recursive: true, force: true });
    const missingPrefixText = run(['prefix', 'list']);
    assert.equal(missingPrefixText.status, 0);
    assert.doesNotMatch(missingPrefixText.stdout, /celeste/);
    assert.doesNotMatch(missingPrefixText.stdout, /not created/);
    const missingPrefixJson = json<{ prefixes: Array<{ name: string }> }>(run(['prefix', 'list', '--json']));
    assert.equal(missingPrefixJson.prefixes.some((prefix) => prefix.name === 'celeste'), false);

    // Removing the default runtime requires --force outside a terminal and falls back to the other build.
    const removeRuntimeNoForce = run(['proton', 'remove', '11-20']);
    assert.equal(removeRuntimeNoForce.status, 1);
    assert.match(removeRuntimeNoForce.stderr, /Confirmation required/);
    assert.match(removeRuntimeNoForce.stderr, /--force/);
    const removeRuntime = run(['proton', 'remove', 'GE-Proton11-20', '--force']);
    assert.equal(removeRuntime.status, 0, removeRuntime.text);
    assert.match(removeRuntime.stdout, /Removed GE-Proton11-20/);
    assert.match(removeRuntime.stdout, /GE-Proton11-19/);
    const afterRemove = json<{ defaultProton: string | null; runtimes: Array<{ tag: string; isDefault: boolean }> }>(
      run(['proton', 'list', '--json']),
    );
    assert.equal(afterRemove.defaultProton, 'GE-Proton11-19');
    assert.deepEqual(afterRemove.runtimes.map((runtime) => runtime.tag), ['GE-Proton11-19']);
    assert.equal(afterRemove.runtimes[0]!.isDefault, true);
  });

  it('launches games, forwards arguments, and propagates the game exit code', () => {
    const runtimeDir = fakeRuntime(root, 'GE-Proton99-01', 13);
    const exe = path.join(root, 'Games', 'Exit Test', 'exit.exe');
    writeExe(exe);
    assert.equal(run(['proton', 'default', '99-01']).status, 0);
    assert.equal(run(['games', 'add', exe, '--args', '--saved']).status, 0);

    const dry = run(['play', 'exit-test', '--dry-run', '--', '--after']);
    assert.equal(dry.status, 0, dry.text);
    assert.match(dry.stdout, /DRY RUN/);
    assert.match(dry.stdout, /GE-Proton99-01/);
    assert.match(dry.stdout, /--saved --after/);
    assert.doesNotMatch(dry.stdout, /FAKE_PROTON/);
    assert.equal(fs.existsSync(path.join(root, 'data', 'logs', 'launches.jsonl')), false);

    const real = run(['play', 'exit-test', '--', '--after', '--color']);
    assert.equal(real.status, 13, real.text);
    assert.match(real.stdout, /LAUNCHING/);
    assert.match(real.stdout, /FAKE_PROTON:waitforexitandrun .*exit\.exe --saved --after --color/);
    assert.match(real.stdout, /exited with code 13/);

    const logs = fs.readFileSync(path.join(root, 'data', 'logs', 'launches.jsonl'), 'utf8').trim().split('\n');
    const entry = JSON.parse(logs.at(-1)!) as { exitCode: number; args: string[]; gameId: string };
    assert.equal(entry.exitCode, 13);
    assert.equal(entry.gameId, 'exit-test');
    assert.deepEqual(entry.args, ['--saved', '--after', '--color']);

    // An empty prefix is initialized on the next launch.
    const nonZero = run(['play', 'exit-test', '--prefix', 'Fresh Prefix', '--dry-run']);
    assert.equal(nonZero.status, 0, nonZero.text);
    assert.match(nonZero.stdout, /fresh-prefix/);

    assert.equal(run(['play']).status, 1);
    assert.match(run(['play', 'missing']).stderr, /No game matches/);

    fs.rmSync(runtimeDir, { recursive: true, force: true });
    const noRuntime = run(['play', 'exit-test']);
    assert.equal(noRuntime.status, 1);
    assert.match(noRuntime.stderr, /Proton runtime/);
  });

  it('runs the system doctor and reports machine-readable output', () => {
    const doctor = run(['doctor']);
    assert.equal(doctor.status, 0, doctor.text);
    assert.match(doctor.stdout, /SYSTEM CHECK/);

    const report = json<{ ok: boolean; checks: Array<{ label: string; status: string; detail: string }> }>(
      run(['doctor', '--json']),
    );
    assert.equal(report.ok, true);
    assert.equal(report.checks.some((check) => check.label === 'Platform' && check.status === 'ok'), true);
    assert.equal(report.checks.some((check) => check.label === 'Games folder' && check.status === 'ok'), true);

    const badArg = run(['doctor', 'extra']);
    assert.equal(badArg.status, 1);
    assert.match(badArg.stderr, /Unexpected argument/);
  });

  it('strips --color before -- and keeps passthrough flags intact', () => {
    const runtimeDir = fakeRuntime(root, 'GE-Proton99-02');
    const exe = path.join(root, 'Games', 'Color Test', 'color.exe');
    writeExe(exe);
    assert.equal(run(['proton', 'default', '99-02']).status, 0);
    assert.equal(run(['games', 'add', exe]).status, 0);

    const colored = run(['--color', '--help']);
    assert.equal(colored.status, 0);
    assert.match(colored.stdout, /\u001b\[/);

    const noColor = run(['--help', '--no-color']);
    assert.equal(noColor.status, 0);
    assert.doesNotMatch(noColor.stdout, /\u001b\[/);

    const dry = run(['play', 'color-test', '--dry-run', '--', '--color']);
    assert.equal(dry.status, 0, dry.text);
    assert.match(dry.stdout, /--color/);
    assert.equal(fs.existsSync(runtimeDir), true);
  });
  it('routes interactive launches between native window and inline TUI modes', () => {
    const marker = path.join(root, 'helper-capture.txt');
    const helper = path.join(root, 'fake-window-helper.sh');
    fs.writeFileSync(
      helper,
      `#!/bin/sh
{
  printf 'ARGS=%s\n' "$*"
  printf 'HOME=%s\n' "$OSLONE_HOME"
  printf 'NO_COLOR=%s\n' "\${NO_COLOR-__unset__}"
} > "${marker}"
printf 'READY\n'
`,
      { mode: 0o755 },
    );
    fs.chmodSync(helper, 0o755);

    const windowEnv = {
      OSLONE_TUI: undefined,
      OSLONE_WINDOW_HELPER: helper,
      OSLONE_WINDOW: undefined,
      NO_COLOR: undefined,
      DISPLAY: undefined,
      WAYLAND_DISPLAY: undefined,
    };

    // --window forces the native host even without a display, and passes the
    // explicit colour preference through to the child TUI.
    const forced = run(['--window'], { env: windowEnv });
    assert.equal(forced.status, 0, forced.text);
    let capture = fs.readFileSync(marker, 'utf8');
    assert.match(capture, /ARGS=--title Oslone -- .*--tui/m);
    assert.match(capture, /^HOME=.*oslone-cli-/m);
    assert.match(capture, /^NO_COLOR=__unset__$/m);
    fs.rmSync(marker);

    const noColor = run(['--window', '--no-color'], { env: windowEnv });
    assert.equal(noColor.status, 0, noColor.text);
    assert.match(fs.readFileSync(marker, 'utf8'), /^NO_COLOR=1$/m);
    fs.rmSync(marker);

    const forceColor = run(['--window', '--color'], { env: { ...windowEnv, NO_COLOR: '1' } });
    assert.equal(forceColor.status, 0, forceColor.text);
    assert.match(fs.readFileSync(marker, 'utf8'), /^NO_COLOR=__unset__$/m);
    fs.rmSync(marker);

    // Auto mode opens the window when DISPLAY is set, even without a TTY.
    const autoWindow = run([], { env: { ...windowEnv, DISPLAY: ':0' } });
    assert.equal(autoWindow.status, 0, autoWindow.text);
    assert.match(fs.readFileSync(marker, 'utf8'), /ARGS=--title Oslone -- .*--tui/m);
    fs.rmSync(marker);

    // OSLONE_TUI=1 and --tui keep the inline TUI; without a TTY that
    // prints help and never invokes the window helper.
    const envTui = run([], { env: { ...windowEnv, DISPLAY: ':0', OSLONE_TUI: '1' } });
    assert.equal(envTui.status, 0, envTui.text);
    assert.match(envTui.stdout, /USAGE/);
    assert.equal(fs.existsSync(marker), false);

    const forcedTui = run(['--tui'], { env: { ...windowEnv, DISPLAY: ':0' } });
    assert.equal(forcedTui.status, 0, forcedTui.text);
    assert.match(forcedTui.stdout, /USAGE/);
    assert.equal(fs.existsSync(marker), false);

    // OSLONE_WINDOW=1 forces the window like --window.
    const envWindow = run([], { env: { ...windowEnv, OSLONE_WINDOW: '1' } });
    assert.equal(envWindow.status, 0, envWindow.text);
    assert.match(fs.readFileSync(marker, 'utf8'), /ARGS=--title Oslone -- .*--tui/m);
    fs.rmSync(marker);

    // Mode flags are only valid for the bare interactive launcher.
    const combined = run(['--window', '--tui'], { env: windowEnv });
    assert.equal(combined.status, 1);
    assert.match(combined.stderr, /cannot be combined/);

    const withCommand = run(['--window', 'version'], { env: windowEnv });
    assert.equal(withCommand.status, 1);
    assert.match(withCommand.stderr, /only be used when starting the interactive launcher/);

    const modeHelp = run(['--tui', '--help'], { env: windowEnv });
    assert.equal(modeHelp.status, 0, modeHelp.text);
    assert.match(modeHelp.stdout, /--window/);
    assert.match(modeHelp.stdout, /--tui/);

    // A failing helper is reported when --window is explicit.
    const failing = path.join(root, 'failing-helper.sh');
    fs.writeFileSync(failing, '#!/bin/sh\necho "no display available" >&2\nexit 1\n', { mode: 0o755 });
    fs.chmodSync(failing, 0o755);
    const failed = run(['--window'], { env: { ...windowEnv, OSLONE_WINDOW_HELPER: failing } });
    assert.equal(failed.status, 1);
    assert.match(failed.stderr, /Could not open the Oslone window: no display available/);

    // In auto mode without a TTY a failed window open is an error, not silent success.
    const autoFailed = run([], { env: { ...windowEnv, DISPLAY: ':0', OSLONE_WINDOW_HELPER: failing } });
    assert.equal(autoFailed.status, 1);
    assert.match(autoFailed.stderr, /Could not open the Oslone window/);
  });

});
