import fs from 'node:fs';
import path from 'node:path';
import { appIdValidationError, readSteamAppIdFile, resolveAppId } from '../core/appid.js';
import { artworkCacheStatus } from '../core/artwork.js';
import { loadConfig } from '../core/config.js';
import { toLauncherError } from '../core/errors.js';
import {
  addGame,
  editGame,
  gameFileExists,
  loadLibrary,
  removeGame,
  saveLibrary,
  scanGameDir,
  type Game,
  type Library,
  type ScanCandidate,
} from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import { bindGameToPrefix } from '../core/prefixes.js';
import { installedProtonTags, resolveInstalledTag } from '../core/proton.js';
import {
  cleanInputPath,
  expandArgValues,
  formatBytes,
  formatDate,
  formatPlaytime,
  relativeTime,
} from '../core/util.js';
import { loadGameArtwork } from './artwork-actions.js';
import {
  artworkActionHint,
  artworkDetailLines,
  createGameArtworkProvider,
  describeGameArtwork,
} from './artwork-ui.js';
import { launchInteractive } from './launch-flow.js';
import { makeChrome } from './screen-kit.js';
import type { TerminalSession } from './terminal.js';
import { fit, t } from './theme.js';
import {
  confirmPrompt,
  inputPrompt,
  messageScreen,
  multiSelect,
  selectMenu,
  type MenuItem,
  type MultiItem,
  type Notice,
} from './widgets.js';

const MAX_DETAIL = 8;

function gameRuntimeLabel(paths: AppPaths, config: ReturnType<typeof loadConfig>, game: Game): string {
  const tag = game.proton ?? config.defaultProton;
  if (!tag) return 'no runtime';
  const installed = installedProtonTags(paths).includes(tag);
  return installed ? tag : `${tag} (missing)`;
}

function libraryDetailLines(paths: AppPaths, library: Library): string[] {
  const lines: string[] = [];
  if (library.games.length === 0) {
    lines.push(t.muted('No games registered yet. Add one by path or scan the lookup folder.'));
    return lines;
  }
  const recent = [...library.games]
    .filter((game) => game.lastPlayedAt)
    .sort((a, b) => (b.lastPlayedAt ?? '').localeCompare(a.lastPlayedAt ?? ''))[0];
  const missing = library.games.filter((game) => !gameFileExists(game)).length;
  lines.push(
    `${t.soft(String(library.games.length))} registered  ${t.faint('·')}  ${t.muted('last played')} ${recent ? t.soft(`${recent.name} (${relativeTime(recent.lastPlayedAt)})`) : t.faint('never')}${missing ? t.red(`  ·  ${missing} missing .exe`) : ''}`,
  );
  return lines;
}

export function candidateItems(candidates: ScanCandidate[]): MultiItem[] {
  return candidates.map((candidate) => {
    const badge = candidate.registered
      ? t.green('✓ registered')
      : candidate.recommended
        ? t.mintSoft('recommended')
        : '';
    return {
      value: candidate.exe,
      label: candidate.relativePath,
      hint: `${candidate.name}  ·  ${formatBytes(candidate.sizeBytes)}`,
      badge: badge || undefined,
      checked: candidate.registered ? true : candidate.recommended,
      disabled: candidate.registered,
    };
  });
}

export async function runLibraryScreen(session: TerminalSession, paths: AppPaths): Promise<void> {
  let notice: Notice | null = null;

  const refresh = (): { config: ReturnType<typeof loadConfig>; library: Library } => {
    return { config: loadConfig(paths), library: loadLibrary(paths) };
  };

  const performScan = async (): Promise<Notice> => {
    const config = loadConfig(paths);
    const library = loadLibrary(paths);
    const candidates = scanGameDir(config.gamesDir, library);
    if (candidates.length === 0) {
      return {
        kind: 'info',
        text: `No new executables found in ${config.gamesDir}. Drop standalone games there and scan again.`,
      };
    }
    const chrome = makeChrome(paths, { crumb: ['Library', 'Scan'] });
    const outcome = await multiSelect(session, {
      chrome,
      title: 'Scan results',
      subtitle: `${candidates.length} executable${candidates.length === 1 ? '' : 's'} in ${config.gamesDir}`,
      items: candidateItems(candidates),
      hints: [
        { key: '↑↓', label: 'move' },
        { key: 'space', label: 'toggle' },
        { key: '⏎', label: 'add selected' },
        { key: 'esc', label: 'cancel' },
      ],
    });
    if (outcome.type === 'back') return { kind: 'info', text: 'Scan cancelled. Nothing was added.' };

    const fresh = refresh();
    let added = 0;
    let skipped = '';
    try {
      for (const exe of outcome.values) {
        try {
          addGame(paths, fresh.library, exe, {}, process.cwd(), fresh.config.gamesDir);
          added += 1;
        } catch (error) {
          const err = toLauncherError(error);
          skipped = `Skipped ${exe}: ${err.message}`;
        }
      }
      if (added > 0) saveLibrary(paths, fresh.library);
    } catch (error) {
      return { kind: 'error', text: toLauncherError(error).message };
    }
    if (added > 0) {
      return {
        kind: 'success',
        text: `Added ${added} game${added === 1 ? '' : 's'} to the library with ${added === 1 ? 'its' : 'their'} own prefix${added === 1 ? '' : 'es'}.`,
      };
    }
    return { kind: 'warn', text: skipped || 'No games were added.' };
  };

  const editNameFlow = async (game: Game): Promise<Notice | null> => {
    const outcome = await inputPrompt(session, {
      chrome: makeChrome(paths, { crumb: ['Library', game.name, 'Rename'] }),
      title: 'Rename game',
      subtitle: `Game id: ${game.id}`,
      label: 'Display name',
      initialValue: game.name,
      validate: (value) => {
        const name = value.trim();
        if (!name) return 'A name is required.';
        if (name.length > 80) return 'Keep the name under 80 characters.';
        return null;
      },
    });
    if (outcome.type === 'back') return null;
    const fresh = refresh();
    const target = fresh.library.games.find((entry) => entry.id === game.id);
    if (!target) return { kind: 'error', text: 'That game is no longer in the library.' };
    try {
      editGame(fresh.library, target, { name: outcome.value });
      saveLibrary(paths, fresh.library);
      return { kind: 'success', text: `Renamed to "${target.name}".` };
    } catch (error) {
      return { kind: 'error', text: toLauncherError(error).message };
    }
  };

  const editArgsFlow = async (game: Game): Promise<Notice | null> => {
    const outcome = await inputPrompt(session, {
      chrome: makeChrome(paths, { crumb: ['Library', game.name, 'Arguments'] }),
      title: 'Default launch arguments',
      subtitle: 'Passed to the game on every launch, before any arguments after --',
      label: 'Arguments (leave empty for none)',
      initialValue: game.args.join(' '),
      placeholder: '--windowed --skip-intro',
      allowEmpty: true,
      hint: 'Use quotes for arguments containing spaces. Saved as a shell-like argument list.',
    });
    if (outcome.type === 'back') return null;
    const fresh = refresh();
    const target = fresh.library.games.find((entry) => entry.id === game.id);
    if (!target) return { kind: 'error', text: 'That game is no longer in the library.' };
    try {
      const args = expandArgValues([outcome.value]);
      editGame(fresh.library, target, { args });
      saveLibrary(paths, fresh.library);
      return {
        kind: 'success',
        text: args.length ? `Saved ${args.length} default argument${args.length === 1 ? '' : 's'}.` : 'Cleared saved arguments.',
      };
    } catch (error) {
      return { kind: 'error', text: toLauncherError(error).message };
    }
  };

  const editRuntimeFlow = async (game: Game): Promise<Notice | null> => {
    const config = loadConfig(paths);
    const tags = installedProtonTags(paths);
    const items: MenuItem[] = [
      {
        value: 'default',
        label: 'Follow launcher default',
        hint: config.defaultProton ? `currently ${config.defaultProton}` : 'no default runtime selected yet',
      },
    ];
    for (const tag of tags) {
      items.push({
        value: tag,
        label: tag,
        hint: tag === config.defaultProton ? 'launcher default' : undefined,
      });
    }
    const outcome = await selectMenu(session, {
      chrome: makeChrome(paths, { crumb: ['Library', game.name, 'Runtime'] }),
      title: 'Choose Proton runtime',
      subtitle: `Current: ${gameRuntimeLabel(paths, config, game)}`,
      items,
      initialValue: game.proton ?? 'default',
      emptyText: 'No Proton runtimes installed yet.',
    });
    if (outcome.type !== 'select') return null;
    const fresh = refresh();
    const target = fresh.library.games.find((entry) => entry.id === game.id);
    if (!target) return { kind: 'error', text: 'That game is no longer in the library.' };
    let noticeText: string;
    if (outcome.value === 'default') {
      target.proton = null;
      noticeText = `${target.name} now follows the launcher default runtime.`;
    } else {
      try {
        target.proton = resolveInstalledTag(paths, outcome.value);
      } catch (error) {
        return { kind: 'error', text: toLauncherError(error).message };
      }
      noticeText = `${target.name} will launch with ${target.proton}.`;
    }
    saveLibrary(paths, fresh.library);
    return { kind: 'success', text: noticeText };
  };

  const editPrefixFlow = async (game: Game): Promise<Notice | null> => {
    const outcome = await inputPrompt(session, {
      chrome: makeChrome(paths, { crumb: ['Library', game.name, 'Prefix'] }),
      title: 'Bind game to a prefix',
      subtitle: 'Use an existing prefix name to share it, or type a new name to create one.',
      label: 'Prefix name',
      initialValue: game.prefix,
      hint: 'Letters, numbers, and hyphens. Each prefix gets one Windows C: drive.',
      validate: (value) => {
        if (!value.trim()) return 'A prefix name is required.';
        return null;
      },
    });
    if (outcome.type === 'back') return null;
    const fresh = refresh();
    const target = fresh.library.games.find((entry) => entry.id === game.id);
    if (!target) return { kind: 'error', text: 'That game is no longer in the library.' };
    try {
      const result = bindGameToPrefix(paths, fresh.library, target, outcome.value);
      return {
        kind: 'success',
        text: `${target.name} is now bound to prefix "${result.prefix.name}"${result.prefixCreated ? ' (created)' : ''}.`,
      };
    } catch (error) {
      return { kind: 'error', text: toLauncherError(error).message };
    }
  };

  const editAppIdFlow = async (game: Game): Promise<Notice | null> => {
    const resolution = resolveAppId(game);
    const current =
      resolution.appId !== null
        ? `Current App ID: ${resolution.appId} (${resolution.source === 'steam_appid.txt' ? 'from steam_appid.txt' : 'saved in library'}).`
        : 'No App ID is saved yet.';
    const warning = resolution.warning ? `${resolution.warning} ` : '';
    const outcome = await inputPrompt(session, {
      chrome: makeChrome(paths, { crumb: ['Library', game.name, 'App ID'] }),
      title: 'Steam App ID for artwork',
      subtitle: `${warning}${current} Leave empty to clear the saved App ID.`,
      label: 'App ID (optional)',
      initialValue: game.appId ?? (resolution.source === 'steam_appid.txt' ? resolution.appId ?? '' : ''),
      placeholder: '242920',
      allowEmpty: true,
      validate: (value) => appIdValidationError(value, { allowEmpty: true }),
      hint: 'Saved in data/library.json so read-only game folders work. steam_appid.txt is only read, never written.',
    });
    if (outcome.type === 'back') return null;

    const fresh = refresh();
    const target = fresh.library.games.find((entry) => entry.id === game.id);
    if (!target) return { kind: 'error', text: 'That game is no longer in the library.' };
    const previousAppId = resolution.appId;
    try {
      editGame(fresh.library, target, { appId: outcome.value.trim() ? outcome.value.trim() : null });
      saveLibrary(paths, fresh.library);
    } catch (error) {
      return { kind: 'error', text: toLauncherError(error).message };
    }

    const next = resolveAppId(target);
    if (!next.appId) {
      return {
        kind: 'warn',
        text: next.warning ?? 'No App ID saved. Artwork will stay hidden until one is set.',
      };
    }
    const changed = next.appId !== previousAppId;
    const cached = artworkCacheStatus(paths, next.appId, { validate: true }).ready;
    if (!cached) {
      const loaded = await loadGameArtwork(
        session,
        paths,
        makeChrome(paths, { crumb: ['Library', game.name, 'Artwork'] }),
        target,
        { auto: false },
      );
      return loaded;
    }
    const suffix = changed ? ' Cached artwork already exists for this App ID.' : '';
    if (next.warning) return { kind: 'warn', text: `Saved App ID ${next.appId}.${suffix} ${next.warning}` };
    return { kind: 'success', text: `Saved App ID ${next.appId}.${suffix}` };
  };

  const refreshArtworkFlow = async (game: Game, refresh: boolean): Promise<Notice | null> => {
    return loadGameArtwork(
      session,
      paths,
      makeChrome(paths, { crumb: ['Library', game.name, 'Artwork'] }),
      game,
      { refresh, auto: false },
    );
  };

  const gameDetail = async (gameId: string): Promise<'back' | 'removed'> => {
    for (;;) {
      const { config, library } = refresh();
      const game = library.games.find((entry) => entry.id === gameId);
      if (!game) return 'back';
      const exists = gameFileExists(game);
      const chrome = makeChrome(paths, { crumb: ['Library', game.name] });
      const artworkInfo = describeGameArtwork(paths, game);

      if (notice && notice.kind === 'error') {
        await messageScreen(session, { chrome, tone: 'error', title: 'Something went wrong', lines: [notice.text] });
        notice = null;
      }

      const detailLines: string[] = [
        `${t.muted('id')} ${t.soft(game.id)}  ${t.faint('·')}  ${t.muted('added')} ${t.soft(formatDate(game.addedAt))}`,
        `${t.muted('exe')} ${exists ? t.soft(game.exe) : t.red(`${game.exe}  (missing)`)}`,
        `${t.muted('runtime')} ${t.soft(gameRuntimeLabel(paths, config, game))}  ${t.faint('·')}  ${t.muted('prefix')} ${t.soft(game.prefix)}`,
        `${t.muted('played')} ${t.soft(`${game.playCount} time${game.playCount === 1 ? '' : 's'}`)}  ${t.faint('·')}  ${t.muted('time')} ${t.soft(formatPlaytime(game.totalPlaySeconds))}  ${t.faint('·')}  ${t.muted('last')} ${game.lastPlayedAt ? t.soft(relativeTime(game.lastPlayedAt)) : t.faint('never')}`,
        `${t.muted('args')} ${game.args.length > 0 ? t.soft(game.args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')) : t.faint('none')}`,
        ...artworkDetailLines(paths, game),
      ];

      const items: MenuItem[] = [
        {
          value: 'launch',
          label: '▶  Launch',
          hint: exists
            ? `Run with ${gameRuntimeLabel(paths, config, game)}`
            : 'Executable is missing from disk',
          disabled: !exists,
          tone: 'success',
        },
        { value: 'rename', label: 'Rename', hint: 'Change the display name' },
        { value: 'runtime', label: 'Proton runtime', hint: 'Pick a runtime or follow the default' },
        { value: 'prefix', label: 'Prefix', hint: `Currently ${game.prefix}` },
        { value: 'args', label: 'Default arguments', hint: game.args.length ? game.args.join(' ') : 'None saved' },
        {
          value: 'appid',
          label: artworkInfo.appId ? 'App ID / artwork' : 'Set App ID',
          hint: artworkActionHint(game, artworkInfo),
        },
        {
          value: 'refresh',
          label: 'Refresh artwork',
          hint: 'Re-download poster artwork',
          disabled: !artworkInfo.appId,
        },
        { value: 'sep', label: '', separator: true },
        { value: 'remove', label: 'Remove from library', hint: 'Keeps game files and saves', tone: 'danger' },
        { value: 'back', label: 'Back', hint: 'Return to the library' },
      ];

      const outcome = await selectMenu(session, {
        chrome,
        title: game.name,
        subtitle: 'Manage this game entry',
        detailLines,
        notice,
        items,
        initialIndex: 0,
        hints: [
          { key: '↑↓', label: 'move' },
          { key: '⏎', label: 'select' },
          { key: 'esc', label: 'back' },
        ],
        artwork: {
          providerFor: () => createGameArtworkProvider(paths, game),
        },
      });
      if (outcome.type !== 'select' || outcome.value === 'back') return 'back';

      if (outcome.value === 'launch') {
        await launchInteractive(session, paths, game.id, ['Library', game.name]);
        notice = null;
        continue;
      }
      if (outcome.value === 'rename') {
        notice = await editNameFlow(game);
        continue;
      }
      if (outcome.value === 'runtime') {
        notice = await editRuntimeFlow(game);
        continue;
      }
      if (outcome.value === 'prefix') {
        notice = await editPrefixFlow(game);
        continue;
      }
      if (outcome.value === 'args') {
        notice = await editArgsFlow(game);
        continue;
      }
      if (outcome.value === 'appid') {
        notice = await editAppIdFlow(game);
        continue;
      }
      if (outcome.value === 'refresh') {
        notice = await refreshArtworkFlow(game, true);
        continue;
      }
      if (outcome.value === 'remove') {
        const confirm = await confirmPrompt(session, {
          chrome,
          tone: 'danger',
          title: `Remove "${game.name}" from the library?`,
          message:
            'The game entry is removed from OpenLauncher. Game files, save data, and the Windows prefix stay on disk and can be re-added later.',
          lines: [`${t.muted('Exe:')} ${t.soft(fit(game.exe, 68))}`],
        });
        if (confirm.type === 'back') {
          notice = null;
          continue;
        }
        const fresh = refresh();
        try {
          removeGame(fresh.library, game.id);
          saveLibrary(paths, fresh.library);
          notice = { kind: 'success', text: `Removed "${game.name}" from the library. Files were left untouched.` };
          return 'removed';
        } catch (error) {
          notice = { kind: 'error', text: toLauncherError(error).message };
        }
      }
    }
  };

  const gameOverview = async (gameId: string): Promise<'back' | 'removed'> => {
    let notice: Notice | null = null;
    const initial = refresh().library.games.find((entry) => entry.id === gameId);
    if (!initial) return 'back';
    // Load missing artwork once when the overview opens; failures stay non-fatal.
    const autoNotice = await loadGameArtwork(
      session,
      paths,
      makeChrome(paths, { crumb: ['Library', initial.name, 'Artwork'] }),
      initial,
      { auto: true },
    );
    if (autoNotice) notice = autoNotice;

    for (;;) {
      const { config, library } = refresh();
      const game = library.games.find((entry) => entry.id === gameId);
      if (!game) return 'back';
      const exists = gameFileExists(game);
      const info = describeGameArtwork(paths, game);
      const chrome = makeChrome(paths, { crumb: ['Library', game.name] });

      if (notice && notice.kind === 'error') {
        await messageScreen(session, { chrome, tone: 'error', title: 'Something went wrong', lines: [notice.text] });
        notice = null;
      }

      const detailLines: string[] = [
        `${t.muted('runtime')} ${t.soft(gameRuntimeLabel(paths, config, game))}  ${t.faint('·')}  ${t.muted('prefix')} ${t.soft(game.prefix)}`,
        `${t.muted('exe')} ${exists ? t.soft(game.exe) : t.red(`${game.exe}  (missing)`)}`,
        `${t.muted('played')} ${t.soft(`${game.playCount} time${game.playCount === 1 ? '' : 's'}`)}  ${t.faint('·')}  ${t.muted('time')} ${t.soft(formatPlaytime(game.totalPlaySeconds))}  ${t.faint('·')}  ${t.muted('last')} ${game.lastPlayedAt ? t.soft(relativeTime(game.lastPlayedAt)) : t.faint('never')}`,
        ...artworkDetailLines(paths, game),
      ];

      const items: MenuItem[] = [
        {
          value: 'launch',
          label: '▶  Launch',
          hint: exists ? `Run with ${gameRuntimeLabel(paths, config, game)}` : 'Executable is missing from disk',
          disabled: !exists,
          tone: 'success',
        },
        { value: 'manage', label: 'Manage game', hint: 'Name, runtime, prefix, arguments, or remove' },
        {
          value: 'appid',
          label: info.appId ? 'Change App ID' : 'Set App ID',
          hint: artworkActionHint(game, info),
        },
        {
          value: 'refresh',
          label: 'Refresh artwork',
          hint: 'Re-download poster artwork',
          disabled: !info.appId,
        },
        { value: 'sep', label: '', separator: true },
        { value: 'back', label: 'Back', hint: 'Return to the game list' },
      ];

      const outcome = await selectMenu(session, {
        chrome,
        title: game.name,
        subtitle: exists ? 'Game overview' : 'Game overview · executable missing',
        detailLines,
        notice,
        items,
        hints: [
          { key: '↑↓', label: 'move' },
          { key: '⏎', label: 'select' },
          { key: 'esc', label: 'back' },
        ],
        artwork: {
          providerFor: () => createGameArtworkProvider(paths, game),
        },
      });
      if (outcome.type !== 'select' || outcome.value === 'back') return 'back';

      if (outcome.value === 'launch') {
        await launchInteractive(session, paths, game.id, ['Library', game.name]);
        notice = null;
        continue;
      }
      if (outcome.value === 'manage') {
        const result = await gameDetail(game.id);
        if (result === 'removed') return 'removed';
        notice = null;
        continue;
      }
      if (outcome.value === 'appid') {
        notice = await editAppIdFlow(game);
        continue;
      }
      if (outcome.value === 'refresh') {
        notice = await refreshArtworkFlow(game, true);
        continue;
      }
    }
  };

  for (;;) {
    const { config, library } = refresh();
    const chrome = makeChrome(paths, { crumb: ['Library'] });
    const items: MenuItem[] = [
      { value: 'add', label: 'Add game by path', hint: 'Register a standalone Windows .exe' },
      {
        value: 'scan',
        label: 'Scan games folder',
        hint: `Look for .exe files in ${config.gamesDir}`,
      },
      {
        value: 'manage',
        label: 'Manage a game',
        hint: library.games.length > 0 ? 'Launch, rename, rebind, or remove' : 'No games registered yet',
        disabled: library.games.length === 0,
      },
      { value: 'sep', label: '', separator: true },
      { value: 'back', label: 'Back', hint: 'Return to the home screen' },
    ];

    const outcome = await selectMenu(session, {
      chrome,
      title: 'Library',
      subtitle: 'Your standalone games — files stay right where they are',
      detailLines: libraryDetailLines(paths, library),
      notice,
      items,
      hints: [
        { key: '↑↓', label: 'move' },
        { key: '⏎', label: 'select' },
        { key: 'esc', label: 'back' },
      ],
    });
    if (outcome.type !== 'select' || outcome.value === 'back') return;
    notice = null;

    if (outcome.value === 'add') {
      const addOutcome = await inputPrompt(session, {
        chrome: makeChrome(paths, { crumb: ['Library', 'Add game'] }),
        title: 'Add a standalone game',
        subtitle: 'Point OpenLauncher at the game’s Windows .exe. Nothing is moved or copied.',
        label: 'Path to the .exe',
        placeholder: `${config.gamesDir}/My Game/MyGame.exe`,
        hint: 'Paste a path or drag the .exe into this terminal. ~ and quoted paths are fine.',
        validate: (value) => {
          if (!value.trim()) return 'Paste the path to a game .exe.';
          return null;
        },
      });
      if (addOutcome.type === 'back') continue;

      // Optional App ID prompt for interactive path adds when no valid
      // steam_appid.txt is present. Folder scans never prompt.
      let appIdOption: string | undefined;
      const cleanedPath = cleanInputPath(addOutcome.value, process.cwd());
      let isExeFile = false;
      try {
        isExeFile = path.extname(cleanedPath).toLowerCase() === '.exe' && fs.statSync(cleanedPath).isFile();
      } catch {
        isExeFile = false;
      }
      if (isExeFile) {
        const fileCheck = readSteamAppIdFile(cleanedPath);
        if (fileCheck.status !== 'valid') {
          const appOutcome = await inputPrompt(session, {
            chrome: makeChrome(paths, { crumb: ['Library', 'Add game', 'App ID'] }),
            title: 'Steam App ID (optional)',
            subtitle:
              fileCheck.status === 'invalid'
                ? `${fileCheck.error} Enter an App ID to use instead, or leave empty.`
                : 'Used to fetch banner and poster artwork. Leave empty to skip.',
            label: 'App ID',
            placeholder: '242920',
            allowEmpty: true,
            validate: (value) => appIdValidationError(value, { allowEmpty: true }),
            hint: 'Saved in data/library.json so read-only folders work. steam_appid.txt is never created or modified.',
            hints: [
              { key: '⏎', label: 'continue' },
              { key: 'esc', label: 'skip' },
            ],
          });
          if (appOutcome.type === 'submit' && appOutcome.value.trim()) {
            appIdOption = appOutcome.value.trim();
          }
        }
      }

      const fresh = refresh();
      try {
        const added = addGame(
          paths,
          fresh.library,
          addOutcome.value,
          appIdOption !== undefined ? { appId: appIdOption } : {},
          process.cwd(),
          fresh.config.gamesDir,
        );
        saveLibrary(paths, fresh.library);
        const info = describeGameArtwork(paths, added.game);
        notice = {
          kind: 'success',
          text: `Added "${added.game.name}" with prefix "${added.game.prefix}".${info.appId ? ` Artwork App ID ${info.appId}.` : ''}`,
        };
      } catch (error) {
        notice = { kind: 'error', text: toLauncherError(error).message };
      }
      continue;
    }

    if (outcome.value === 'scan') {
      try {
        notice = await performScan();
      } catch (error) {
        const err = toLauncherError(error);
        notice = { kind: 'error', text: err.hint ? `${err.message} ${err.hint}` : err.message };
      }
      continue;
    }

    if (outcome.value === 'manage') {
      const choose = await selectMenu(session, {
        chrome: makeChrome(paths, { crumb: ['Library', 'Manage'] }),
        title: 'Choose a game',
        subtitle: `${library.games.length} registered game${library.games.length === 1 ? '' : 's'}`,
        items: library.games.map((game) => ({
          value: game.id,
          label: game.name,
          hint: `${gameRuntimeLabel(paths, config, game)}  ·  prefix ${game.prefix}`,
          badge: gameFileExists(game) ? undefined : t.red('missing .exe'),
        })),
        hints: [
          { key: '↑↓', label: 'move' },
          { key: '⏎', label: 'open' },
          { key: 'esc', label: 'back' },
        ],
        artwork: {
          providerFor: (gameId) => {
            const game = library.games.find((entry) => entry.id === gameId);
            return game ? createGameArtworkProvider(paths, game) : null;
          },
        },
      });
      if (choose.type === 'select') {
        const result = await gameOverview(choose.value);
        if (result === 'removed') {
          // Show the confirmation notice on the library home.
        }
      }
    }
  }
}
