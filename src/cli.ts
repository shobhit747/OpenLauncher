import path from 'node:path';
import { flagBool, flagList, flagString, hasFlag, parseArgs } from './args.js';
import { readSteamAppIdFile, resolveAppId } from './core/appid.js';
import { describeArtworkFailure, generateArtwork } from './core/artwork.js';
import {
  loadConfig,
  resetAccentColor,
  resetGamesDir,
  setAccentColorSetting,
  setGamesDir,
} from './core/config.js';
import { doctorHasFailures, doctorSummary, runDoctor } from './core/doctor.js';
import { LauncherError, toLauncherError } from './core/errors.js';
import {
  addGame,
  editGame,
  gameFileExists,
  loadLibrary,
  removeGame,
  resolveGame,
  saveLibrary,
  scanGameDir,
  type EditGamePatch,
  type Game,
  type Library,
} from './core/library.js';
import { APP_NAME, APP_VERSION, detectRoot, getPaths, type AppPaths } from './core/paths.js';
import { normalizePrefixName } from './core/prefix-store.js';
import {
  bindGameToPrefix,
  createPrefix,
  deletePrefix,
  listPrefixes,
  resetPrefix,
} from './core/prefixes.js';
import {
  getProtonReleases,
  installProton,
  installedProtonTags,
  isProtonInstalled,
  listInstalledProtons,
  removeProton,
  resolveInstalledTag,
  resolveRelease,
  setDefaultProton,
} from './core/proton.js';
import { buildLaunchPlan, launchGame, type LaunchOptions } from './core/runner.js';
import {
  cleanInputPath,
  expandArgValues,
  formatBytes,
} from './core/util.js';
import { helpFooter, normalizeHelpKey, renderHelp } from './ui/help.js';
import { candidateItems } from './ui/library-screen.js';
import { runInteractive } from './ui/interactive.js';
import { graphicalSessionAvailable, launchInWindow } from './ui/window-host.js';
import { makeChrome } from './ui/screen-kit.js';
import {
  ConsoleInstallerReporter,
  printBanner,
  printError,
  printExitSummary,
  printSuccess,
  renderAvailableReleases,
  renderDoctor,
  renderGamesList,
  renderPrefixList,
  renderProtonList,
  renderScanCandidates,
  renderSettings,
} from './ui/static.js';
import { TerminalSession } from './ui/terminal.js';
import {
  configureColor,
  DEFAULT_ACCENT,
  setAccentColor,
  shortPath,
  t,
  terminalWidth,
  withScreenMargin,
} from './ui/theme.js';
import { multiSelect } from './ui/widgets.js';
import { requireConfirmation } from './ui/prompt.js';

const COMMAND_ALIASES: Record<string, string> = {
  run: 'play',
  library: 'games',
  prefixes: 'prefix',
  prefixs: 'prefix',
  config: 'settings',
  runtime: 'proton',
  runtimes: 'proton',
};

const SUBCOMMAND_ALIASES: Record<string, string> = {
  ls: 'list',
  rm: 'remove',
  delete: 'remove',
  new: 'create',
};

function isInteractive(): boolean {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

function write(text: string): void {
  process.stdout.write(`${withScreenMargin(text)}\n`);
}

function writeJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** Load the configured accent colour and apply it to the UI palette. */
function applyConfigAccent(paths: AppPaths): void {
  try {
    setAccentColor(loadConfig(paths).accentColor);
  } catch {
    setAccentColor(null);
  }
}

type UiMode = 'auto' | 'window' | 'tui';

interface UiFlags {
  argv: string[];
  window: boolean;
  tui: boolean;
}

interface UiContext {
  mode: UiMode;
  /** True when --window or --tui was explicitly supplied. */
  explicit: boolean;
  /** Colour preference passed to the child TUI when opened in a window. */
  windowColor: boolean;
}

function envEnabled(value: string | undefined): boolean {
  if (!value) return false;
  const normalized = value.trim().toLowerCase();
  return normalized.length > 0 && normalized !== '0' && normalized !== 'false' && normalized !== 'no' && normalized !== 'off';
}

/** Pull the interactive launch flags out of argv, leaving "--" game args untouched. */
function extractUiFlags(argv: string[]): UiFlags {
  const rest: string[] = [];
  let window = false;
  let tui = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--') {
      rest.push(...argv.slice(index));
      break;
    }
    if (token === '--window') {
      window = true;
      continue;
    }
    if (token === '--tui') {
      tui = true;
      continue;
    }
    rest.push(token);
  }
  if (window && tui) {
    throw new LauncherError('Options --window and --tui cannot be combined.', {
      hint: 'Choose one interactive mode, or omit both to use the default.',
    });
  }
  return { argv: rest, window, tui };
}

function resolveUiMode(flags: UiFlags, env: NodeJS.ProcessEnv): { mode: UiMode; explicit: boolean } {
  if (flags.tui) return { mode: 'tui', explicit: true };
  if (flags.window) return { mode: 'window', explicit: true };
  if (envEnabled(env.OPENLAUNCHER_TUI)) return { mode: 'tui', explicit: false };
  if (envEnabled(env.OPENLAUNCHER_WINDOW)) return { mode: 'window', explicit: false };
  return { mode: 'auto', explicit: false };
}

/**
 * Pull global colour flags out of argv (stopping at "--" so game arguments are
 * untouched) and configure ANSI colour output before anything is rendered.
 */
function prepareColor(argv: string[]): { argv: string[]; explicit: boolean | null } {
  const rest: string[] = [];
  let explicit: boolean | null = null;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (token === '--') {
      rest.push(...argv.slice(index));
      break;
    }
    if (token === '--color') {
      explicit = true;
      continue;
    }
    if (token === '--no-color') {
      explicit = false;
      continue;
    }
    rest.push(token);
  }
  const defaultEnabled = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;
  configureColor(explicit ?? defaultEnabled);
  return { argv: rest, explicit };
}

function showHelp(topic: string): number {
  const text = renderHelp(topic);
  if (text === null) {
    const label = normalizeHelpKey(topic);
    throw new LauncherError(`Unknown help topic "${topic}".`, {
      hint: label && label !== topic ? `Run "openlauncher help ${topic}" or "openlauncher --help".` : 'Run "openlauncher --help" to see all commands.',
    });
  }
  write(text);
  write(helpFooter());
  return 0;
}

function requireNoPositionals(positionals: string[], command: string): void {
  if (positionals.length > 0) {
    throw new LauncherError(`Unexpected argument "${positionals[0]}".`, {
      hint: `Run "openlauncher ${command} --help" to see usage.`,
    });
  }
}

function singlePositional(positionals: string[], what: string, command: string): string {
  const value = positionals[0];
  if (!value) {
    throw new LauncherError(`Missing ${what}.`, { hint: `Run "openlauncher ${command} --help" to see usage.` });
  }
  if (positionals.length > 1) {
    throw new LauncherError(`Unexpected argument "${positionals[1]}".`, {
      hint: `Run "openlauncher ${command} --help" to see usage.`,
    });
  }
  return value;
}

// ---------------------------------------------------------------------------
// play
// ---------------------------------------------------------------------------

async function cmdPlay(paths: AppPaths, tokens: string[]): Promise<number> {
  const parsed = parseArgs(tokens, {
    booleans: ['verbose', 'proton-log', 'dry-run'],
    values: ['proton', 'prefix'],
    command: 'play',
  });
  if (parsed.help) return showHelp('play');

  const gameQuery = parsed.positionals[0];
  if (parsed.positionals.length > 1) {
    throw new LauncherError(`Unexpected argument "${parsed.positionals[1]}".`, {
      hint: 'Pass game arguments after "--", for example: openlauncher play my-game -- --windowed',
    });
  }
  if (!gameQuery) {
    if (isInteractive()) return runInteractive(paths, { startRoute: 'play' });
    throw new LauncherError('No game specified.', {
      hint: 'Usage: openlauncher play <game> [-- game args...] · run "openlauncher games list" to see your games.',
    });
  }

  const library = loadLibrary(paths);
  const game = resolveGame(library, gameQuery);
  const options: LaunchOptions = {
    proton: flagString(parsed, 'proton'),
    prefix: flagString(parsed, 'prefix'),
    extraArgs: parsed.passthrough,
    verbose: flagBool(parsed, 'verbose'),
    protonLog: flagBool(parsed, 'proton-log'),
    dryRun: flagBool(parsed, 'dry-run'),
  };

  // Validate everything and print the banner before starting the game.
  const plan = buildLaunchPlan(paths, game, options);
  printBanner(plan);
  if (plan.dryRun) return 0;

  const result = await launchGame(paths, game, options);
  process.stdout.write('\n');
  printExitSummary(result);
  return result.exitCode;
}

// ---------------------------------------------------------------------------
// games
// ---------------------------------------------------------------------------

function cmdGamesList(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { booleans: ['json'], command: 'games list' });
  if (parsed.help) return showHelp('games list');
  requireNoPositionals(parsed.positionals, 'games list');
  const library = loadLibrary(paths);
  if (flagBool(parsed, 'json')) {
    writeJson(library);
    return 0;
  }
  const config = loadConfig(paths);
  write(renderGamesList(paths, config, library));
  return 0;
}

function cmdGamesAdd(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, {
    values: ['name', 'prefix', 'proton', 'app-id'],
    multi: ['args'],
    command: 'games add',
  });
  if (parsed.help) return showHelp('games add');
  const exeInput = singlePositional(parsed.positionals, 'path to the game .exe', 'games add');

  const config = loadConfig(paths);
  const library = loadLibrary(paths);
  const protonRaw = flagString(parsed, 'proton');
  let proton: string | null | undefined;
  if (protonRaw !== undefined) {
    if (!protonRaw.trim() || /^(default|none)$/i.test(protonRaw.trim())) proton = null;
    else proton = resolveInstalledTag(paths, protonRaw);
  }
  const args = expandArgValues(flagList(parsed, 'args'));
  const added = addGame(
    paths,
    library,
    exeInput,
    {
      name: flagString(parsed, 'name'),
      prefix: flagString(parsed, 'prefix'),
      proton,
      args,
      ...(hasFlag(parsed, 'app-id') ? { appId: flagString(parsed, 'app-id') ?? '' } : {}),
    },
    process.cwd(),
    config.gamesDir,
  );
  saveLibrary(paths, library);

  const { game } = added;
  printSuccess(`Added ${game.name}`, [
    `${t.muted('id')}        ${t.soft(game.id)}`,
    `${t.muted('exe')}       ${t.soft(shortPath(game.exe))}`,
    `${t.muted('prefix')}    ${t.soft(game.prefix)}${added.prefixCreated ? t.faint('  (created)') : t.faint('  (existing)')}`,
    `${t.muted('runtime')}   ${game.proton ? t.soft(game.proton) : t.faint('launcher default')}`,
    `${t.muted('app id')}    ${game.appId ? t.soft(game.appId) : t.faint('not set')}`,
    `${t.muted('launch')}    ${t.mint(`openlauncher play ${game.id}`)}`,
  ]);
  const appIdFile = readSteamAppIdFile(game.exe);
  if (appIdFile.status === 'invalid') {
    write(
      `${t.yellow('!')} ${t.soft(appIdFile.error ?? 'steam_appid.txt is invalid.')} ${
        game.appId ? t.faint('Using the saved App ID instead.') : t.faint('Artwork will stay hidden until an App ID is saved.')
      }`,
    );
  }
  return 0;
}

function addCandidatesToLibrary(
  paths: AppPaths,
  library: Library,
  exePaths: string[],
  gamesDir: string,
): { added: Game[]; skipped: string[] } {
  const added: Game[] = [];
  const skipped: string[] = [];
  for (const exe of exePaths) {
    try {
      const result = addGame(paths, library, exe, {}, process.cwd(), gamesDir);
      added.push(result.game);
    } catch (error) {
      skipped.push(`${exe}: ${toLauncherError(error).message}`);
    }
  }
  if (added.length > 0) saveLibrary(paths, library);
  return { added, skipped };
}

async function cmdGamesScan(paths: AppPaths, tokens: string[]): Promise<number> {
  const parsed = parseArgs(tokens, { booleans: ['add', 'json'], command: 'games scan' });
  if (parsed.help) return showHelp('games scan');
  if (parsed.positionals.length > 1) {
    throw new LauncherError(`Unexpected argument "${parsed.positionals[1]}".`, {
      hint: 'Usage: openlauncher games scan [folder] [--add] [--json]',
    });
  }
  const config = loadConfig(paths);
  const library = loadLibrary(paths);
  const folder = parsed.positionals[0]
    ? cleanInputPath(parsed.positionals[0], process.cwd())
    : config.gamesDir;
  const candidates = scanGameDir(folder, library);

  if (flagBool(parsed, 'json')) {
    writeJson({ folder, candidates });
    return 0;
  }

  if (flagBool(parsed, 'add')) {
    const toAdd = candidates.filter((candidate) => candidate.recommended && !candidate.registered).map((candidate) => candidate.exe);
    if (toAdd.length === 0) {
      write(`${t.mint('✓')} ${t.soft('No new games found to add.')} ${t.muted(`Scanned ${shortPath(folder)} · ${candidates.length} executable${candidates.length === 1 ? '' : 's'} found.`)}`);
      return 0;
    }
    const fresh = loadLibrary(paths);
    const { added, skipped } = addCandidatesToLibrary(paths, fresh, toAdd, folder);
    printSuccess(`Added ${added.length} game${added.length === 1 ? '' : 's'}`, [
      ...added.map((game) => `${t.mint('◆')} ${t.boldSoft(game.name)}  ${t.faint('·')}  ${t.muted(game.id)}  ${t.faint('·')}  ${t.soft(`prefix ${game.prefix}`)}`),
      ...(skipped.length > 0 ? ['', ...skipped.map((line) => t.yellow(`! ${line}`))] : []),
      '',
      `${t.muted('Play with')} ${t.mint(`openlauncher play ${added[0]!.id}`)}`,
    ]);
    return 0;
  }

  if (candidates.length === 0) {
    write(renderScanCandidates(folder, candidates));
    write('');
    write(`  ${t.muted('No playable .exe files were found. Drop standalone games into this folder and scan again.')}`);
    return 0;
  }

  if (!isInteractive()) {
    write(renderScanCandidates(folder, candidates));
    write('');
    write(`  ${t.muted('Re-run with')} ${t.mint('--add')} ${t.muted('to register every recommended game, or run in a terminal to pick from the list.')}`);
    return 0;
  }

  // Interactive checklist on the alternate screen, then hand back a normal terminal.
  const session = new TerminalSession();
  session.enter();
  let selected: string[] = [];
  try {
    const outcome = await multiSelect(session, {
      chrome: makeChrome(paths, { crumb: ['Library', 'Scan'] }),
      title: 'Scan results',
      subtitle: `${candidates.length} executable${candidates.length === 1 ? '' : 's'} in ${folder}`,
      items: candidateItems(candidates),
      hints: [
        { key: '↑↓', label: 'move' },
        { key: 'space', label: 'toggle' },
        { key: '⏎', label: 'add selected' },
        { key: 'esc', label: 'cancel' },
      ],
    });
    if (outcome.type === 'submit') selected = outcome.values;
  } finally {
    session.close();
  }

  if (selected.length === 0) {
    write(`${t.muted('Scan cancelled. Nothing was added.')}`);
    return 0;
  }
  const fresh = loadLibrary(paths);
  const { added, skipped } = addCandidatesToLibrary(paths, fresh, selected, folder);
  if (added.length === 0) {
    write(`${t.yellow('!')} ${t.soft('No games were added.')}${skipped.length > 0 ? ` ${t.muted(skipped[0]!)}` : ''}`);
    return 0;
  }
  printSuccess(`Added ${added.length} game${added.length === 1 ? '' : 's'}`, [
    ...added.map((game) => `${t.mint('◆')} ${t.boldSoft(game.name)}  ${t.faint('·')}  ${t.muted(game.id)}  ${t.faint('·')}  ${t.soft(`prefix ${game.prefix}`)}`),
    ...(skipped.length > 0 ? ['', ...skipped.map((line) => t.yellow(`! ${line}`))] : []),
    '',
    `${t.muted('Play with')} ${t.mint(`openlauncher play ${added[0]!.id}`)}`,
  ]);
  return 0;
}

function cmdGamesEdit(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, {
    values: ['name', 'proton', 'prefix', 'app-id'],
    multi: ['args'],
    command: 'games edit',
  });
  if (parsed.help) return showHelp('games edit');
  const gameQuery = singlePositional(parsed.positionals, 'game', 'games edit');
  const touches =
    hasFlag(parsed, 'name') ||
    hasFlag(parsed, 'proton') ||
    hasFlag(parsed, 'prefix') ||
    hasFlag(parsed, 'args') ||
    hasFlag(parsed, 'app-id');
  if (!touches) {
    throw new LauncherError('Nothing to change.', {
      hint: 'Pass at least one of --name, --proton, --prefix, --args, or --app-id. Run "openlauncher games edit --help".',
    });
  }

  const library = loadLibrary(paths);
  const game = resolveGame(library, gameQuery);
  const patch: EditGamePatch = {};
  if (hasFlag(parsed, 'name')) patch.name = flagString(parsed, 'name') ?? '';
  if (hasFlag(parsed, 'args')) patch.args = expandArgValues(flagList(parsed, 'args'));
  if (hasFlag(parsed, 'app-id')) patch.appId = flagString(parsed, 'app-id') ?? '';
  if (hasFlag(parsed, 'proton')) {
    const raw = (flagString(parsed, 'proton') ?? '').trim();
    patch.proton = !raw || /^(default|none)$/i.test(raw) ? null : resolveInstalledTag(paths, raw);
  }
  editGame(library, game, patch);
  let prefixNote = '';
  if (hasFlag(parsed, 'prefix')) {
    const rawPrefix = flagString(parsed, 'prefix') ?? '';
    if (!rawPrefix.trim()) {
      throw new LauncherError('Prefix name cannot be empty.', {
        hint: 'Pass --prefix <name> with letters, numbers, and hyphens.',
      });
    }
    const bound = bindGameToPrefix(paths, library, game, rawPrefix);
    prefixNote = `${bound.prefix.name}${bound.prefixCreated ? ' (created)' : ''}`;
  } else {
    saveLibrary(paths, library);
  }

  printSuccess(`Updated ${game.name}`, [
    `${t.muted('id')}       ${t.soft(game.id)}`,
    `${t.muted('name')}     ${t.soft(game.name)}`,
    `${t.muted('runtime')}  ${game.proton ? t.soft(game.proton) : t.faint('launcher default')}`,
    `${t.muted('prefix')}   ${t.soft(prefixNote || game.prefix)}`,
    `${t.muted('args')}     ${game.args.length > 0 ? t.soft(game.args.join(' ')) : t.faint('none')}`,
    `${t.muted('app id')}   ${game.appId ? t.soft(game.appId) : t.faint('not set')}`,
  ]);
  return 0;
}

async function cmdGamesRemove(paths: AppPaths, tokens: string[]): Promise<number> {
  const parsed = parseArgs(tokens, { booleans: ['force'], command: 'games remove' });
  if (parsed.help) return showHelp('games remove');
  const gameQuery = singlePositional(parsed.positionals, 'game', 'games remove');
  const library = loadLibrary(paths);
  const game = resolveGame(library, gameQuery);
  const confirmed = await requireConfirmation(
    `Remove "${game.name}" from the library? Files, saves, and its prefix stay on disk.`,
    flagBool(parsed, 'force'),
    `Game files and prefix "${game.prefix}" are never deleted by this command.`,
  );
  if (!confirmed) {
    write(`${t.muted('Cancelled.')}`);
    return 0;
  }
  removeGame(library, game.id);
  saveLibrary(paths, library);
  printSuccess(`Removed ${game.name} from the library`, [
    `${t.muted('Unregistered')} ${t.soft(game.id)}`,
    `${t.muted('Untouched')}    ${t.faint(shortPath(game.exe))} ${t.faint('·')} ${t.soft(`prefix ${game.prefix}`)}`,
  ]);
  return 0;
}

async function cmdGamesArtwork(paths: AppPaths, tokens: string[]): Promise<number> {
  const parsed = parseArgs(tokens, {
    booleans: ['refresh', 'json'],
    command: 'games artwork',
  });
  if (parsed.help) return showHelp('games artwork');
  const gameQuery = singlePositional(parsed.positionals, 'game', 'games artwork');
  const library = loadLibrary(paths);
  const game = resolveGame(library, gameQuery);
  const resolution = resolveAppId(game);
  if (!resolution.appId) {
    throw new LauncherError(
      resolution.warning
        ? `No usable App ID for "${game.name}": ${resolution.warning}`
        : `No App ID is set for "${game.name}".`,
      {
        hint: 'Add a numeric steam_appid.txt beside the executable, or save one with "openlauncher games edit <game> --app-id <id>".',
      },
    );
  }

  const result = await generateArtwork(paths, resolution.appId, { refresh: flagBool(parsed, 'refresh') });
  if (flagBool(parsed, 'json')) {
    const { appId: _resultAppId, ...artworkResult } = result;
    writeJson({
      gameId: game.id,
      appId: resolution.appId,
      source: resolution.source,
      warning: resolution.warning ?? null,
      ...artworkResult,
    });
    return result.ok ? 0 : 1;
  }
  if (resolution.warning) write(`${t.yellow('!')} ${t.soft(resolution.warning)}`);
  if (!result.ok) {
    throw new LauncherError(`Could not prepare artwork for ${game.name}.`, {
      hint: describeArtworkFailure(result) || 'Check the App ID and your network connection.',
    });
  }
  const statusLine = (entry: { kind: string; status: string; path: string }): string =>
    `${t.muted(entry.kind.padEnd(7))}${entry.status === 'cached' ? t.faint('cached') : t.mint('generated')}  ${t.faint('·')}  ${t.soft(shortPath(entry.path))}`;
  printSuccess(`Artwork ready for ${game.name}`, [
    `${t.muted('app id')}  ${t.soft(resolution.appId)} ${t.faint(`(${resolution.source === 'steam_appid.txt' ? 'steam_appid.txt' : 'saved'})`)}`,
    statusLine({ kind: result.banner.kind, status: result.banner.status, path: result.banner.path }),
    statusLine({ kind: result.poster.kind, status: result.poster.status, path: result.poster.path }),
    `${t.muted('cache')}   ${t.faint(shortPath(result.dir))}`,
  ]);
  return 0;
}

async function cmdGames(paths: AppPaths, tokens: string[]): Promise<number> {
  if (tokens.length === 0) {
    if (isInteractive()) return runInteractive(paths, { startRoute: 'library' });
    return cmdGamesList(paths, []);
  }
  if (tokens[0] === '--help' || tokens[0] === '-h') return showHelp('games');
  const first = tokens[0]!;
  if (first.startsWith('-')) {
    throw new LauncherError(`Unknown option ${first} for "games".`, { hint: 'Run "openlauncher games --help".' });
  }
  const sub = SUBCOMMAND_ALIASES[first] ?? first;
  const rest = tokens.slice(1);
  if (sub === 'list') return cmdGamesList(paths, rest);
  if (sub === 'add') return cmdGamesAdd(paths, rest);
  if (sub === 'scan') return cmdGamesScan(paths, rest);
  if (sub === 'edit') return cmdGamesEdit(paths, rest);
  if (sub === 'remove') return cmdGamesRemove(paths, rest);
  if (sub === 'artwork') return cmdGamesArtwork(paths, rest);
  throw new LauncherError(`Unknown games subcommand "${first}".`, {
    hint: 'Available: list, add, scan, edit, remove, artwork. Run "openlauncher games --help".',
  });
}

// ---------------------------------------------------------------------------
// proton
// ---------------------------------------------------------------------------

function cmdProtonList(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { booleans: ['json'], command: 'proton list' });
  if (parsed.help) return showHelp('proton list');
  requireNoPositionals(parsed.positionals, 'proton list');
  const config = loadConfig(paths);
  const library = loadLibrary(paths);
  const runtimes = listInstalledProtons(paths, config, library, true);
  if (flagBool(parsed, 'json')) {
    writeJson({ defaultProton: config.defaultProton, runtimes });
    return 0;
  }
  write(renderProtonList(paths, runtimes));
  return 0;
}

async function cmdProtonAvailable(paths: AppPaths, tokens: string[]): Promise<number> {
  const parsed = parseArgs(tokens, { booleans: ['json', 'refresh'], command: 'proton available' });
  if (parsed.help) return showHelp('proton available');
  requireNoPositionals(parsed.positionals, 'proton available');
  const result = await getProtonReleases(paths, { refresh: flagBool(parsed, 'refresh') });
  if (flagBool(parsed, 'json')) {
    writeJson(result);
    return 0;
  }
  write(renderAvailableReleases(result, installedProtonTags(paths)));
  return 0;
}

async function cmdProtonInstall(paths: AppPaths, tokens: string[]): Promise<number> {
  const parsed = parseArgs(tokens, { command: 'proton install' });
  if (parsed.help) return showHelp('proton install');
  if (parsed.positionals.length > 1) {
    throw new LauncherError(`Unexpected argument "${parsed.positionals[1]}".`, {
      hint: 'Usage: openlauncher proton install [version]',
    });
  }
  const query = parsed.positionals[0];
  const feed = await getProtonReleases(paths);
  const release = resolveRelease(feed.releases, query);
  if (!release.asset) {
    throw new LauncherError(`${release.tag} does not offer a build for this architecture.`, {
      hint: 'Run "openlauncher proton available" to see versions with assets for your system.',
    });
  }
  if (isProtonInstalled(paths, release.tag)) {
    throw new LauncherError(`Proton runtime "${release.tag}" is already installed.`, {
      hint: `Set it as default with "openlauncher proton default ${release.tag}", or remove it first.`,
    });
  }

  const reporter = new ConsoleInstallerReporter(path.basename(release.asset.name), terminalWidth(100) - 2);
  let installed;
  try {
    installed = await installProton(paths, release, { onProgress: reporter.onProgress });
  } catch (error) {
    reporter.finish();
    throw error;
  }
  reporter.finish();

  const config = loadConfig(paths);
  printSuccess(`Installed ${installed.tag}`, [
    `${t.muted('location')}  ${t.soft(shortPath(installed.dir))}`,
    `${t.muted('size')}      ${t.soft(formatBytes(installed.sizeBytes))}`,
    `${t.muted('checksum')}  ${installed.checksumVerified ? t.green('SHA-512 verified') : t.yellow('not published for this build')}`,
    `${t.muted('default')}   ${installed.defaultChanged ? t.mint('set as default runtime') : t.soft(config.defaultProton ?? 'not set')}`,
    '',
    `${t.muted('Launch a game')} ${t.mint('openlauncher play <game>')}  ${t.faint('·')}  ${t.muted('or open')} ${t.mint('openlauncher')}`,
  ]);
  return 0;
}

function cmdProtonDefault(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { command: 'proton default' });
  if (parsed.help) return showHelp('proton default');
  const query = singlePositional(parsed.positionals, 'installed runtime version', 'proton default');
  const result = setDefaultProton(paths, query);
  if (result.changed) {
    printSuccess(`Default Proton runtime: ${result.tag}`, [
      `${t.muted('Games without a pinned runtime now launch with')} ${t.soft(result.tag)}.`,
    ]);
  } else {
    write(`${t.mint('✓')} ${t.soft(`${result.tag} is already the default runtime.`)}`);
  }
  return 0;
}

async function cmdProtonRemove(paths: AppPaths, tokens: string[]): Promise<number> {
  const parsed = parseArgs(tokens, { booleans: ['force'], command: 'proton remove' });
  if (parsed.help) return showHelp('proton remove');
  const query = singlePositional(parsed.positionals, 'installed runtime version', 'proton remove');
  const tag = resolveInstalledTag(paths, query);
  const library = loadLibrary(paths);
  const bound = library.games.filter((game) => game.proton === tag);
  const confirmed = await requireConfirmation(
    `Remove Proton runtime "${tag}"? This deletes its files under runtimes/proton/${tag}.${bound.length ? ` ${bound.length} game${bound.length === 1 ? '' : 's'} pinned to it will follow the default runtime.` : ''}`,
    flagBool(parsed, 'force'),
    'Prefixes, game files, and saves are not touched by this command.',
  );
  if (!confirmed) {
    write(`${t.muted('Cancelled.')}`);
    return 0;
  }
  const result = removeProton(paths, tag, { force: true });
  printSuccess(`Removed ${result.tag}`, [
    `${t.muted('freed')}      ${t.soft(formatBytes(result.removedBytes))}`,
    `${t.muted('default')}    ${result.newDefault ? t.soft(result.newDefault) : t.yellow('none selected')}`,
    ...(result.reboundGames.length > 0
      ? [`${t.muted('switched')}   ${t.soft(`${result.reboundGames.length} game${result.reboundGames.length === 1 ? '' : 's'} now follow the default: ${result.reboundGames.join(', ')}`)}`]
      : []),
  ]);
  return 0;
}

async function cmdProton(paths: AppPaths, tokens: string[]): Promise<number> {
  if (tokens.length === 0) {
    if (isInteractive()) return runInteractive(paths, { startRoute: 'proton' });
    return cmdProtonList(paths, []);
  }
  if (tokens[0] === '--help' || tokens[0] === '-h') return showHelp('proton');
  const first = tokens[0]!;
  if (first.startsWith('-')) {
    throw new LauncherError(`Unknown option ${first} for "proton".`, { hint: 'Run "openlauncher proton --help".' });
  }
  const sub = SUBCOMMAND_ALIASES[first] ?? first;
  const rest = tokens.slice(1);
  if (sub === 'list') return cmdProtonList(paths, rest);
  if (sub === 'available') return cmdProtonAvailable(paths, rest);
  if (sub === 'install') return cmdProtonInstall(paths, rest);
  if (sub === 'default') return cmdProtonDefault(paths, rest);
  if (sub === 'remove') return cmdProtonRemove(paths, rest);
  throw new LauncherError(`Unknown proton subcommand "${first}".`, {
    hint: 'Available: list, available, install, default, remove. Run "openlauncher proton --help".',
  });
}

// ---------------------------------------------------------------------------
// prefix
// ---------------------------------------------------------------------------

function cmdPrefixList(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { booleans: ['json'], command: 'prefix list' });
  if (parsed.help) return showHelp('prefix list');
  requireNoPositionals(parsed.positionals, 'prefix list');
  const library = loadLibrary(paths);
  const prefixes = listPrefixes(paths, library, true);
  if (flagBool(parsed, 'json')) {
    writeJson({ prefixes });
    return 0;
  }
  write(renderPrefixList(prefixes));
  return 0;
}

function cmdPrefixCreate(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { command: 'prefix create' });
  if (parsed.help) return showHelp('prefix create');
  const name = singlePositional(parsed.positionals, 'prefix name', 'prefix create');
  const info = createPrefix(paths, name);
  printSuccess(`Created prefix "${info.name}"`, [
    `${t.muted('location')}  ${t.soft(shortPath(info.dir))}`,
    `${t.muted('bind')}      ${t.mint(`openlauncher prefix bind <game> ${info.name}`)}`,
  ]);
  return 0;
}

function cmdPrefixBind(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { command: 'prefix bind' });
  if (parsed.help) return showHelp('prefix bind');
  if (parsed.positionals.length < 2) {
    throw new LauncherError('Both a game and a prefix name are required.', {
      hint: 'Usage: openlauncher prefix bind <game> <prefix>',
    });
  }
  if (parsed.positionals.length > 2) {
    throw new LauncherError(`Unexpected argument "${parsed.positionals[2]}".`, {
      hint: 'Quote prefix names that contain spaces: openlauncher prefix bind <game> "My Prefix"',
    });
  }
  const [gameQuery, rawPrefix] = parsed.positionals as [string, string];
  const library = loadLibrary(paths);
  const game = resolveGame(library, gameQuery);
  const previous = game.prefix;
  const result = bindGameToPrefix(paths, library, game, rawPrefix);
  printSuccess(`Bound ${game.name} to prefix "${result.prefix.name}"`, [
    `${t.muted('game')}     ${t.soft(`${game.name} (${game.id})`)}`,
    `${t.muted('prefix')}   ${t.soft(result.prefix.dir)}${result.prefixCreated ? t.faint('  (created)') : ''}`,
    ...(previous !== result.prefix.name ? [`${t.muted('previous')} ${t.faint(previous)}`] : []),
  ]);
  return 0;
}

async function cmdPrefixReset(paths: AppPaths, tokens: string[]): Promise<number> {
  const parsed = parseArgs(tokens, { booleans: ['force'], command: 'prefix reset' });
  if (parsed.help) return showHelp('prefix reset');
  const query = singlePositional(parsed.positionals, 'prefix name', 'prefix reset');
  const name = normalizePrefixName(query);
  const confirmed = await requireConfirmation(
    `Reset prefix "${name}"? All Windows files, registry entries, and saves inside it are deleted. Bindings stay.`,
    flagBool(parsed, 'force'),
    'Prefix bindings are kept; the next launch initializes a fresh Windows prefix.',
  );
  if (!confirmed) {
    write(`${t.muted('Cancelled.')}`);
    return 0;
  }
  const result = resetPrefix(paths, name);
  printSuccess(`Reset prefix "${result.name}"`, [
    `${t.muted('removed')}  ${t.soft(`${result.removedEntries} top-level entr${result.removedEntries === 1 ? 'y' : 'ies'}`)}`,
    `${t.muted('freed')}    ${t.soft(formatBytes(result.sizeBytes))}`,
    `${t.muted('kept')}     ${t.faint('prefix bindings and metadata')}`,
  ]);
  return 0;
}

async function cmdPrefixRemove(paths: AppPaths, tokens: string[]): Promise<number> {
  const parsed = parseArgs(tokens, { booleans: ['force'], command: 'prefix remove' });
  if (parsed.help) return showHelp('prefix remove');
  const query = singlePositional(parsed.positionals, 'prefix name', 'prefix remove');
  const name = normalizePrefixName(query);
  const library = loadLibrary(paths);
  const bound = library.games.filter((game) => game.prefix === name);
  const confirmed = await requireConfirmation(
    `Delete prefix "${name}" from disk? Everything inside it is deleted.${bound.length ? ` ${bound.length} game${bound.length === 1 ? '' : 's'} using it will be moved to ${bound.length === 1 ? 'its own prefix' : 'their own prefixes'}.` : ''}`,
    flagBool(parsed, 'force'),
    'Bound games are moved to their own prefixes, not deleted.',
  );
  if (!confirmed) {
    write(`${t.muted('Cancelled.')}`);
    return 0;
  }
  const result = deletePrefix(paths, name, { force: true });
  printSuccess(`Deleted prefix "${result.name}"`, [
    `${t.muted('freed')}     ${t.soft(formatBytes(result.sizeBytes))}`,
    ...(result.reboundGames.length > 0
      ? [`${t.muted('rebound')}   ${t.soft(result.reboundGames.join(', '))} ${t.faint('(now using their own prefixes)')}`]
      : []),
  ]);
  return 0;
}

async function cmdPrefix(paths: AppPaths, tokens: string[]): Promise<number> {
  if (tokens.length === 0) {
    if (isInteractive()) return runInteractive(paths, { startRoute: 'prefix' });
    return cmdPrefixList(paths, []);
  }
  if (tokens[0] === '--help' || tokens[0] === '-h') return showHelp('prefix');
  const first = tokens[0]!;
  if (first.startsWith('-')) {
    throw new LauncherError(`Unknown option ${first} for "prefix".`, { hint: 'Run "openlauncher prefix --help".' });
  }
  const sub = SUBCOMMAND_ALIASES[first] ?? first;
  const rest = tokens.slice(1);
  if (sub === 'list') return cmdPrefixList(paths, rest);
  if (sub === 'create') return cmdPrefixCreate(paths, rest);
  if (sub === 'bind') return cmdPrefixBind(paths, rest);
  if (sub === 'reset') return cmdPrefixReset(paths, rest);
  if (sub === 'remove') return cmdPrefixRemove(paths, rest);
  throw new LauncherError(`Unknown prefix subcommand "${first}".`, {
    hint: 'Available: list, create, bind, reset, remove. Run "openlauncher prefix --help".',
  });
}

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

function cmdSettingsShow(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { booleans: ['json'], command: 'settings show' });
  if (parsed.help) return showHelp('settings show');
  requireNoPositionals(parsed.positionals, 'settings show');
  const config = loadConfig(paths);
  const library = loadLibrary(paths);
  const prefixes = listPrefixes(paths, library, false);
  if (flagBool(parsed, 'json')) {
    const missingGames = library.games.filter((game) => !gameFileExists(game));
    writeJson({
      root: paths.root,
      config,
      paths: {
        dataDir: paths.dataDir,
        configFile: paths.configFile,
        libraryFile: paths.libraryFile,
        logsDir: paths.logsDir,
        protonDir: paths.protonDir,
        prefixesDir: paths.prefixesDir,
        defaultGamesDir: paths.defaultGamesDir,
      },
      library: {
        count: library.games.length,
        missing: missingGames.map((game) => ({ id: game.id, name: game.name, exe: game.exe })),
      },
      prefixes: prefixes.map((prefix) => ({
        name: prefix.name,
        exists: prefix.exists,
        initialized: prefix.initialized,
        gameIds: prefix.gameIds,
        lastProton: prefix.lastProton,
        lockedBy: prefix.lockedBy,
      })),
    });
    return 0;
  }
  write(renderSettings(paths, config, library, prefixes));
  return 0;
}

function cmdSettingsSetGamesDir(paths: AppPaths, tokens: string[]): number {
  if (tokens[0] === '--help' || tokens[0] === '-h') return showHelp('settings games-dir');
  const parsed = parseArgs(tokens, { command: 'settings games-dir' });
  if (parsed.help) return showHelp('settings games-dir');
  const target = singlePositional(parsed.positionals, 'folder path', 'settings games-dir');
  const config = loadConfig(paths);
  const result = setGamesDir(paths, config, target);
  printSuccess(result.changed ? 'Games folder updated' : 'Games folder unchanged', [
    `${t.muted('previous')}  ${t.faint(shortPath(result.previous))}`,
    `${t.muted('now')}       ${t.soft(result.config.gamesDir)}${result.created ? t.faint('  (created)') : ''}`,
    '',
    `${t.muted('Scan it with')} ${t.mint('openlauncher games scan')}`,
  ]);
  return 0;
}

function cmdSettingsResetGamesDir(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { command: 'settings reset-games-dir' });
  if (parsed.help) return showHelp('settings reset-games-dir');
  requireNoPositionals(parsed.positionals, 'settings reset-games-dir');
  const config = loadConfig(paths);
  const previous = config.gamesDir;
  const next = resetGamesDir(paths, config);
  printSuccess('Games folder reset to default', [
    `${t.muted('previous')}  ${t.faint(shortPath(previous))}`,
    `${t.muted('now')}       ${t.soft(next.gamesDir)}`,
  ]);
  return 0;
}

function describeAccent(color: string | null): string {
  return color ?? `built-in default (${DEFAULT_ACCENT})`;
}

function cmdSettingsSetAccent(paths: AppPaths, tokens: string[]): number {
  if (tokens[0] === '--help' || tokens[0] === '-h') return showHelp('settings accent');
  const parsed = parseArgs(tokens, { command: 'settings accent' });
  if (parsed.help) return showHelp('settings accent');
  const target = singlePositional(parsed.positionals, 'hex colour', 'settings accent');
  const config = loadConfig(paths);
  const result = setAccentColorSetting(paths, config, target);
  setAccentColor(result.config.accentColor);
  printSuccess(result.changed ? 'Accent colour updated' : 'Accent colour unchanged', [
    `${t.muted('previous')}  ${t.faint(describeAccent(result.previous))}`,
    `${t.muted('now')}       ${t.soft(describeAccent(result.config.accentColor))}`,
  ]);
  return 0;
}

function cmdSettingsResetAccent(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { command: 'settings reset-accent' });
  if (parsed.help) return showHelp('settings reset-accent');
  requireNoPositionals(parsed.positionals, 'settings reset-accent');
  const config = loadConfig(paths);
  const previous = config.accentColor;
  const next = resetAccentColor(paths, config);
  setAccentColor(next.accentColor);
  printSuccess('Accent colour reset to default', [
    `${t.muted('previous')}  ${t.faint(describeAccent(previous))}`,
    `${t.muted('now')}       ${t.soft(describeAccent(next.accentColor))}`,
  ]);
  return 0;
}

async function cmdSettings(paths: AppPaths, tokens: string[]): Promise<number> {
  if (tokens.length === 0) {
    if (isInteractive()) return runInteractive(paths, { startRoute: 'settings' });
    return cmdSettingsShow(paths, []);
  }
  const first = tokens[0]!;
  if (first === '--help' || first === '-h') return showHelp('settings');
  const rest = tokens.slice(1);
  if (first === 'show') return cmdSettingsShow(paths, rest);
  if (first === 'games-dir') return cmdSettingsSetGamesDir(paths, rest);
  if (first === 'reset-games-dir' || first === 'reset' || first === 'default') {
    return cmdSettingsResetGamesDir(paths, rest);
  }
  if (first === 'accent' || first === 'colour' || first === 'color') {
    return cmdSettingsSetAccent(paths, rest);
  }
  if (first === 'reset-accent' || first === 'reset-colour' || first === 'reset-color') {
    return cmdSettingsResetAccent(paths, rest);
  }
  if (first.startsWith('-')) {
    const parsed = parseArgs(tokens, { booleans: ['json'], command: 'settings show' });
    if (parsed.help) return showHelp('settings');
    return cmdSettingsShow(paths, tokens);
  }
  throw new LauncherError(`Unknown settings subcommand "${first}".`, {
    hint: 'Available: show, games-dir <path>, reset-games-dir, accent <hex>, reset-accent. Run "openlauncher settings --help".',
  });
}

// ---------------------------------------------------------------------------
// doctor / version / help
// ---------------------------------------------------------------------------

function cmdDoctor(paths: AppPaths, tokens: string[]): number {
  const parsed = parseArgs(tokens, { booleans: ['json'], command: 'doctor' });
  if (parsed.help) return showHelp('doctor');
  requireNoPositionals(parsed.positionals, 'doctor');
  const checks = runDoctor(paths);
  if (flagBool(parsed, 'json')) {
    writeJson({ ok: !doctorHasFailures(checks), summary: doctorSummary(checks), checks });
  } else {
    write(renderDoctor(checks).join('\n'));
  }
  return doctorHasFailures(checks) ? 1 : 0;
}

function cmdVersion(tokens: string[]): number {
  const parsed = parseArgs(tokens, { booleans: ['json'], command: 'version' });
  if (parsed.help) return showHelp('version');
  requireNoPositionals(parsed.positionals, 'version');
  if (flagBool(parsed, 'json')) {
    writeJson({ name: APP_NAME, version: APP_VERSION });
  } else {
    write(`${APP_NAME} ${APP_VERSION}`);
  }
  return 0;
}

function cmdHelp(tokens: string[]): number {
  const topic = tokens.join(' ').trim();
  return showHelp(topic);
}

async function runLauncherEntry(paths: AppPaths, ui: UiContext): Promise<number> {
  const tryWindow = ui.mode === 'window' || (ui.mode === 'auto' && graphicalSessionAvailable());
  if (tryWindow) {
    let accentColor: string | null = null;
    try {
      accentColor = loadConfig(paths).accentColor;
    } catch {
      accentColor = null;
    }
    const result = await launchInWindow(paths, { color: ui.windowColor, accentColor });
    if (result.started) return 0;

    if (ui.mode === 'window') {
      throw new LauncherError(`Could not open the OpenLauncher window: ${result.reason}`, {
        hint:
          result.detail ??
          (isInteractive()
            ? 'Run "openlauncher --tui" to use the terminal interface instead.'
            : 'Run "openlauncher --tui" from a terminal, or check that GTK 3 is installed.'),
      });
    }

    if (process.env.OPENLAUNCHER_DEBUG) {
      process.stderr.write(
        `[openlauncher] window host unavailable (${result.reason}); falling back to the terminal interface.\n`,
      );
    }
    if (!isInteractive()) {
      throw new LauncherError(`Could not open the OpenLauncher window: ${result.reason}`, {
        hint: result.detail ?? 'Run "openlauncher --tui" from a terminal to use the inline interface.',
      });
    }
  }

  if (isInteractive()) return runInteractive(paths, { startRoute: 'home' });
  return showHelp('');
}

async function dispatch(argv: string[], ui: UiContext): Promise<number> {
  if (argv.length === 0) {
    const paths = getPaths(detectRoot());
    applyConfigAccent(paths);
    return runLauncherEntry(paths, ui);
  }

  const first = argv[0]!;
  if (first === '--help' || first === '-h') {
    return cmdHelp(argv.slice(1));
  }
  if (first === '--version' || first === '-V') {
    return cmdVersion(argv.slice(1));
  }
  if (ui.explicit) {
    throw new LauncherError('Options --window and --tui can only be used when starting the interactive launcher.', {
      hint: 'Run "openlauncher" with no command, or "openlauncher --help".',
    });
  }
  if (first.startsWith('-')) {
    throw new LauncherError(`Unknown option ${first}.`, { hint: 'Run "openlauncher --help" to see available commands.' });
  }

  const command = COMMAND_ALIASES[first] ?? first;
  const tokens = argv.slice(1);

  if (command === 'version') return cmdVersion(tokens);
  if (command === 'help') return cmdHelp(tokens);

  // Everything below works with the launcher's data root.
  const paths = getPaths(detectRoot());
  applyConfigAccent(paths);

  if (command === 'play') return cmdPlay(paths, tokens);
  if (command === 'games') return cmdGames(paths, tokens);
  if (command === 'proton') return cmdProton(paths, tokens);
  if (command === 'prefix') return cmdPrefix(paths, tokens);
  if (command === 'settings') return cmdSettings(paths, tokens);
  if (command === 'doctor') return cmdDoctor(paths, tokens);
  if (command === 'version') return cmdVersion(tokens);

  throw new LauncherError(`Unknown command "${first}".`, {
    hint: 'Run "openlauncher --help" to see available commands, or just "openlauncher" for the interactive interface.',
  });
}

export async function main(rawArgv: string[] = process.argv.slice(2)): Promise<number> {
  const initialNoColor = process.env.NO_COLOR !== undefined;
  try {
    const flags = extractUiFlags(rawArgv);
    const resolved = resolveUiMode(flags, process.env);
    const prepared = prepareColor(flags.argv);
    const ui: UiContext = {
      mode: resolved.mode,
      explicit: resolved.explicit,
      windowColor: prepared.explicit ?? !initialNoColor,
    };
    return await dispatch(prepared.argv, ui);
  } catch (error) {
    const err = toLauncherError(error);
    printError(err);
    return err.exitCode;
  }
}
