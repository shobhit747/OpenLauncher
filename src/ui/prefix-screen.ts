import { toLauncherError } from '../core/errors.js';
import { loadLibrary } from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import { normalizePrefixName } from '../core/prefix-store.js';
import {
  bindGameToPrefix,
  createPrefix,
  deletePrefix,
  getPrefixInfo,
  listPrefixes,
  resetPrefix,
  type PrefixInfo,
} from '../core/prefixes.js';
import { formatBytes, formatDate, relativeTime } from '../core/util.js';
import { makeChrome } from './screen-kit.js';
import type { TerminalSession } from './terminal.js';
import { t } from './theme.js';
import {
  confirmPrompt,
  inputPrompt,
  selectMenu,
  type MenuItem,
  type Notice,
} from './widgets.js';

function prefixStateText(prefix: PrefixInfo): string {
  if (prefix.lockedBy) return t.peach(`● in use by ${prefix.lockedBy.gameId}`);
  if (prefix.initialized) return t.green('● initialized');
  if (prefix.exists) return t.muted('○ empty');
  return '';
}

function prefixHint(prefix: PrefixInfo): string {
  const state = prefix.lockedBy
    ? 'in use'
    : prefix.initialized
      ? 'initialized'
      : prefix.exists
        ? 'empty'
        : '';
  const size = prefix.exists ? formatBytes(prefix.sizeBytes) : '—';
  const games = `${prefix.gameIds.length} game${prefix.gameIds.length === 1 ? '' : 's'}`;
  return [state, size, games].filter(Boolean).join('  ·  ');
}

export async function runPrefixScreen(session: TerminalSession, paths: AppPaths): Promise<void> {
  let notice: Notice | null = null;
  let pendingDetail: string | null = null;

  const createFlow = async (): Promise<Notice | null> => {
    const outcome = await inputPrompt(session, {
      chrome: makeChrome(paths, { crumb: ['Prefixes', 'Create'] }),
      title: 'Create a prefix',
      subtitle: 'A prefix holds a virtual Windows C: drive, registry, and game saves.',
      label: 'Prefix name',
      placeholder: 'shared-32',
      hint: 'Letters, numbers, and hyphens. Share it by binding more than one game to it.',
      validate: (value) => {
        if (!value.trim()) return 'Enter a prefix name.';
        try {
          normalizePrefixName(value);
          return null;
        } catch (error) {
          return toLauncherError(error).message;
        }
      },
    });
    if (outcome.type === 'back') return null;
    try {
      const info = createPrefix(paths, outcome.value);
      return { kind: 'success', text: `Created prefix "${info.name}".` };
    } catch (error) {
      return { kind: 'error', text: toLauncherError(error).message };
    }
  };

  const prefixDetail = async (name: string): Promise<'back' | 'deleted'> => {
    for (;;) {
      const library = loadLibrary(paths);
      const prefix = getPrefixInfo(paths, name, library, true);
      if (!prefix.exists) return 'back';
      const games = library.games.filter((game) => game.prefix === prefix.name);
      const chrome = makeChrome(paths, { crumb: ['Prefixes', prefix.name] });

      const state = prefixStateText(prefix);
      const detailLines: string[] = [
        state ? `${t.muted('status')} ${state}   ${t.faint(prefix.dir)}` : t.faint(prefix.dir),
        `${t.muted('size')} ${t.soft(prefix.exists ? formatBytes(prefix.sizeBytes) : 'not on disk')}  ${t.faint('·')}  ${t.muted('created')} ${prefix.createdAt ? t.soft(formatDate(prefix.createdAt)) : t.faint('—')}  ${t.faint('·')}  ${t.muted('games')} ${t.soft(String(games.length))}`,
        `${t.muted('last proton')} ${prefix.lastProton ? t.soft(prefix.lastProton) : t.faint('never launched')}${prefix.lastLaunchedAt ? `  ${t.faint('·')}  ${t.muted('last used')} ${t.soft(relativeTime(prefix.lastLaunchedAt))}` : ''}`,
        `${t.muted('bound')} ${games.length > 0 ? t.soft(games.map((game) => game.name).join(', ')) : t.faint('no games bound')}`,
      ];

      const items: MenuItem[] = [
        {
          value: 'bind',
          label: 'Bind a game',
          hint: library.games.length > 0 ? 'Share this prefix with a game in your library' : 'No games registered yet',
          disabled: library.games.length === 0,
        },
        {
          value: 'reset',
          label: 'Reset prefix',
          hint: prefix.exists ? 'Wipe Windows files and saves, keep the binding' : 'Prefix folder does not exist yet',
          disabled: !prefix.exists,
          tone: 'danger',
        },
        {
          value: 'delete',
          label: 'Delete prefix',
          hint: prefix.exists || games.length > 0 ? 'Remove the prefix folder from disk' : 'Nothing to delete',
          disabled: !prefix.exists && games.length === 0,
          tone: 'danger',
        },
        { value: 'sep', label: '', separator: true },
        { value: 'back', label: 'Back', hint: 'Return to prefixes' },
      ];

      const outcome = await selectMenu(session, {
        chrome,
        title: `Prefix · ${prefix.name}`,
        subtitle: 'One game at a time can run inside a prefix',
        detailLines,
        notice,
        items,
        hints: [
          { key: '↑↓', label: 'move' },
          { key: '⏎', label: 'select' },
          { key: 'esc', label: 'back' },
        ],
      });
      if (outcome.type !== 'select' || outcome.value === 'back') return 'back';
      notice = null;

      if (outcome.value === 'bind') {
        const pick = await selectMenu(session, {
          chrome: makeChrome(paths, { crumb: ['Prefixes', prefix.name, 'Bind game'] }),
          title: `Bind a game to "${prefix.name}"`,
          subtitle: 'The game’s next launch uses this prefix. Move it back by binding it to another prefix.',
          items: library.games.map((game) => ({
            value: game.id,
            label: game.name,
            hint: game.prefix === prefix.name ? 'already bound here' : `currently ${game.prefix}`,
            badge: game.prefix === prefix.name ? t.mint('●') : undefined,
          })),
          initialIndex: Math.max(0, library.games.findIndex((game) => game.prefix === prefix.name)),
          hints: [
            { key: '↑↓', label: 'move' },
            { key: '⏎', label: 'bind' },
            { key: 'esc', label: 'back' },
          ],
        });
        if (pick.type === 'select') {
          const freshLibrary = loadLibrary(paths);
          const game = freshLibrary.games.find((entry) => entry.id === pick.value);
          if (!game) {
            notice = { kind: 'error', text: 'That game is no longer in the library.' };
          } else if (game.prefix === prefix.name) {
            notice = { kind: 'info', text: `${game.name} is already bound to "${prefix.name}".` };
          } else {
            const previous = game.prefix;
            try {
              bindGameToPrefix(paths, freshLibrary, game, prefix.name);
              notice = { kind: 'success', text: `${game.name} moved from "${previous}" to "${prefix.name}".` };
            } catch (error) {
              notice = { kind: 'error', text: toLauncherError(error).message };
            }
          }
        }
        continue;
      }

      if (outcome.value === 'reset') {
        const confirm = await confirmPrompt(session, {
          chrome,
          tone: 'danger',
          title: `Reset prefix "${prefix.name}"?`,
          message:
            'Every Windows file, registry entry, and save game inside this prefix is permanently deleted. The launcher will re-initialize the prefix on the next launch.',
          lines: [
            `${t.muted('Freeing:')} ${t.soft(prefix.exists ? formatBytes(prefix.sizeBytes) : 'nothing')}`,
            `${t.muted('Bound games:')} ${t.soft(games.length > 0 ? games.map((game) => game.name).join(', ') : 'none')}`,
            `${t.muted('Bindings are kept.')}`,
          ],
        });
        if (confirm.type === 'back') continue;
        try {
          const result = resetPrefix(paths, prefix.name);
          notice = { kind: 'success', text: `Reset "${result.name}"  ·  removed ${result.removedEntries} entr${result.removedEntries === 1 ? 'y' : 'ies'}  ·  freed ${formatBytes(result.sizeBytes)}` };
        } catch (error) {
          notice = { kind: 'error', text: toLauncherError(error).message };
        }
        continue;
      }

      if (outcome.value === 'delete') {
        const lines: string[] = [];
        if (games.length > 0) {
          lines.push(
            t.yellow(
              `${games.length} game${games.length === 1 ? '' : 's'} will move to ${games.length === 1 ? 'its own prefix' : 'their own prefixes'}: ${games.map((game) => game.name).join(', ')}.`,
            ),
          );
          lines.push(t.muted('Their game files and saves are not moved.'));
        }
        lines.push(`${t.muted('Freed space:')} ${t.soft(prefix.exists ? formatBytes(prefix.sizeBytes) : 'nothing')}`);
        const confirm = await confirmPrompt(session, {
          chrome,
          tone: 'danger',
          title: `Delete prefix "${prefix.name}"?`,
          message: 'The prefix folder and everything inside it—Windows files, registry, and saves—is permanently removed from disk.',
          lines,
        });
        if (confirm.type === 'back') continue;
        try {
          const result = deletePrefix(paths, prefix.name, { force: true });
          const extras = [`freed ${formatBytes(result.sizeBytes)}`];
          if (result.reboundGames.length > 0) {
            extras.push(`${result.reboundGames.length} game${result.reboundGames.length === 1 ? '' : 's'} now use${result.reboundGames.length === 1 ? 's its' : ' their'} own prefix`);
          }
          notice = { kind: 'success', text: `Deleted prefix "${result.name}"  ·  ${extras.join('  ·  ')}` };
          return 'deleted';
        } catch (error) {
          notice = { kind: 'error', text: toLauncherError(error).message };
        }
      }
    }
  };

  for (;;) {
    const library = loadLibrary(paths);
    const prefixes = listPrefixes(paths, library, true);
    const chrome = makeChrome(paths, { crumb: ['Prefixes'] });
    const initialized = prefixes.filter((prefix) => prefix.initialized).length;
    const detailLines: string[] = [];
    if (prefixes.length === 0) {
      detailLines.push(t.muted('No prefixes yet. Prefixes are created automatically when you add a game.'));
      detailLines.push(t.faint('Create one ahead of time to share a pre-configured Windows environment.'));
    } else {
      detailLines.push(
        `${t.soft(String(prefixes.length))} prefix${prefixes.length === 1 ? '' : 'es'}  ${t.faint('·')}  ${t.mintSoft(`${initialized} initialized`)}  ${t.faint('·')}  ${t.muted('only one game can use a prefix at a time')}`,
      );
    }

    const items: MenuItem[] = prefixes.map((prefix) => ({
      value: `open:${prefix.name}`,
      label: prefix.name,
      hint: prefixHint(prefix),
      badge: prefix.lockedBy ? t.peach('● running') : undefined,
    }));
    if (prefixes.length > 0) items.push({ value: 'sep', label: '', separator: true });
    items.push({ value: 'create', label: 'Create new prefix', hint: 'Start an empty Windows prefix' });
    items.push({ value: 'back', label: 'Back', hint: 'Return to the home screen' });

    const outcome = await selectMenu(session, {
      chrome,
      title: 'Prefixes',
      subtitle: 'Isolated Windows environments for your games',
      detailLines,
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

    if (outcome.value === 'create') {
      notice = await createFlow();
      continue;
    }
    if (outcome.value.startsWith('open:')) {
      pendingDetail = outcome.value.slice(5);
    }
    if (pendingDetail) {
      const name = pendingDetail;
      pendingDetail = null;
      const result = await prefixDetail(name);
      if (result === 'deleted') {
        // The success notice stays visible on the prefixes list.
      }
    }
  }
}

