import fs from 'node:fs';
import { loadConfig } from '../core/config.js';
import { gameFileExists, loadLibrary, type Game } from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import { isProtonInstalled, installedProtonTags } from '../core/proton.js';
import { listPrefixes } from '../core/prefixes.js';
import { launchInteractive } from './launch-flow.js';
import { loadGameArtwork } from './artwork-actions.js';
import { createGameArtworkProvider, describeGameArtwork } from './artwork-ui.js';
import { makeChrome, type RootRoute } from './screen-kit.js';
import {
  type Canvas,
  type Chrome,
  type HitRegion,
  isEnterKey,
  isEscapeKey,
  makeCanvas,
  type TerminalSession,
  type TermEvent,
} from './terminal.js';
import { box, PALETTE, paintSwatches, shortPath, t, visibleLength, type Hint } from './theme.js';
import {
  computeWindow,
  hintMatchesKey,
  hintRegions,
  hitRegionAt,
  isLeftPress,
  messageScreen,
  renderMenuRow,
  rowRegion,
  selectMenu,
  type MenuItem,
  wheelDelta,
} from './widgets.js';

function greetingForHour(hour = new Date().getHours()): string {
  if (hour < 5) return 'Still up?';
  if (hour < 12) return 'Good morning.';
  if (hour < 18) return 'Good afternoon.';
  return 'Good evening.';
}

function isDown(key: { name: string }): boolean {
  return key.name === 'down' || key.name === 'j';
}

function isUp(key: { name: string }): boolean {
  return key.name === 'up' || key.name === 'k';
}

/** Compact accent-family squares beside the greeting; never prints the hex code. */
function accentSwatches(): string {
  // Background-filled cells are exactly two cells wide and one cell tall, which
  // reads as a square in a ~1:2 terminal cell grid with zero gaps between boxes.
  return paintSwatches([PALETTE.mint, PALETTE.mintSoft, PALETTE.mintDeep, PALETTE.text], 2);
}

/** Greedily pack styled status items into lines of at most `width` visible columns. */
function packInlineItems(items: string[], width: number): string[] {
  const separator = t.faint('  ·  ');
  const sepWidth = visibleLength(separator);
  const lines: string[] = [];
  let current = '';
  let currentWidth = 0;
  for (const item of items) {
    const itemWidth = visibleLength(item);
    if (currentWidth === 0) {
      current = item;
      currentWidth = itemWidth;
    } else if (currentWidth + sepWidth + itemWidth <= width) {
      current += separator + item;
      currentWidth += sepWidth + itemWidth;
    } else {
      lines.push(current);
      current = item;
      currentWidth = itemWidth;
    }
  }
  if (currentWidth > 0) lines.push(current);
  return lines.length > 0 ? lines : [''];
}

export async function homeScreen(
  session: TerminalSession,
  paths: AppPaths,
): Promise<{ type: 'route'; route: RootRoute } | { type: 'quit' }> {
  const config = loadConfig(paths);
  const library = loadLibrary(paths);
  const runtimeTags = installedProtonTags(paths);
  const prefixes = listPrefixes(paths, library, false);
  const initialized = prefixes.filter((prefix) => prefix.initialized).length;
  const defaultRuntime =
    config.defaultProton && isProtonInstalled(paths, config.defaultProton) ? config.defaultProton : null;
  const missing = library.games.filter((game) => !gameFileExists(game)).length;
  const recent = [...library.games]
    .filter((game) => game.lastPlayedAt)
    .sort((a, b) => (b.lastPlayedAt ?? '').localeCompare(a.lastPlayedAt ?? ''))[0];

  const menuItems: MenuItem[] = [
    {
      value: 'play',
      label: 'PLAY',
      hint: library.games.length > 0 ? `Launch a game · ${library.games.length} in library` : 'Launch a game',
    },
    {
      value: 'library',
      label: 'LIBRARY',
      hint: library.games.length > 0 ? `${library.games.length} game${library.games.length === 1 ? '' : 's'} · add, scan & manage` : 'Add, scan & manage games',
    },
    {
      value: 'proton',
      label: 'PROTON',
      hint:
        runtimeTags.length > 0
          ? `${runtimeTags.length} installed${defaultRuntime ? ` · default ${defaultRuntime}` : ' · no default'}`
          : 'Download GE-Proton runtimes',
    },
    {
      value: 'prefix',
      label: 'PREFIXES',
      hint: `${prefixes.length} total · ${initialized} initialized`,
    },
    {
      value: 'settings',
      label: 'SETTINGS',
      hint: 'Lookup folder, defaults & system check',
    },
    {
      value: 'quit',
      label: 'QUIT',
      hint: 'Leave OpenLauncher',
    },
  ];

  let selectedIndex = 0;
  let hits: HitRegion[] = [];
  const labelWidth = 10;
  const footerHints: Hint[] = [
    { key: '↑↓', label: 'move' },
    { key: '⏎', label: 'select' },
    { key: 'q', label: 'quit' },
  ];
  const chrome: Chrome = makeChrome(paths, {
    crumb: ['Home'],
    tagline: 'Standalone Windows games on Linux — Proton-GE.',
  });

  const activate = (): { type: 'route'; route: RootRoute } | { type: 'quit' } => {
    const value = menuItems[selectedIndex]!.value;
    if (value === 'quit') return { type: 'quit' };
    return { type: 'route', route: value as RootRoute };
  };

  const moveBy = (delta: number): void => {
    selectedIndex = (selectedIndex + delta + menuItems.length) % menuItems.length;
  };

  const draw = (): void => {
    const canvas: Canvas = makeCanvas(session);
    const nextHits: HitRegion[] = [];
    const greeting = greetingForHour();
    const subtitle = 'Pick a game or tune your setup.';

    const protonValue = defaultRuntime
      ? t.mintSoft(defaultRuntime)
      : config.defaultProton
        ? t.red(`${config.defaultProton} missing`)
        : runtimeTags.length > 0
          ? t.yellow('not selected')
          : t.yellow('not installed');
    const protonDot = defaultRuntime ? t.mint('●') : t.yellow('●');
    const statusItems = [
      `${protonDot} ${t.muted('Proton')} ${protonValue}`,
      `${t.muted('Library')} ${t.soft(`${library.games.length} game${library.games.length === 1 ? '' : 's'}`)}${missing > 0 ? t.red(` · ${missing} missing`) : ''}`,
      `${t.muted('Prefixes')} ${t.soft(String(prefixes.length))} ${t.muted('total')} ${t.faint('·')} ${t.soft(String(initialized))} ${t.muted('initialized')}`,
      `${t.muted('Folder')} ${t.faint(shortPath(config.gamesDir))}`,
      `${t.muted('Recent')} ${recent ? t.soft(recent.name) : t.faint('—')}`,
    ];
    const systemBox = box({
      width: canvas.width,
      title: 'SYSTEM',
      surface: false,
      lines: packInlineItems(statusItems, Math.max(1, canvas.width - 4)),
    });

    const content: string[] = [`${t.boldText(greeting)}  ${accentSwatches()}`, t.muted(subtitle), ''];
    for (let index = 0; index < menuItems.length; index += 1) {
      nextHits.push(rowRegion(canvas, `menu:${index}`, content.length));
      content.push(renderMenuRow(menuItems[index]!, index === selectedIndex, canvas.width, labelWidth));
    }

    // Anchor the compact full-width SYSTEM box to the bottom of the canvas.
    const slack = canvas.bodyHeight - content.length - systemBox.length;
    if (slack > 0) content.push(...Array<string>(slack).fill(''));
    content.push(...systemBox);

    nextHits.push(...hintRegions(canvas, footerHints));
    hits = nextHits;
    session.writeFrame(canvas.compose(chrome, content, footerHints));
  };

  for (;;) {
    draw();
    const event: TermEvent = await session.nextEvent();
    if (event.type === 'resize') continue;
    if (event.type === 'mouse') {
      const wheel = wheelDelta(event.mouse);
      if (wheel !== 0) {
        moveBy(wheel);
        continue;
      }
      if (!isLeftPress(event.mouse)) continue;
      const hit = hitRegionAt(hits, event.mouse.x, event.mouse.y);
      if (!hit) continue;
      if (hit.id.startsWith('menu:')) {
        const index = Number(hit.id.slice(5));
        if (menuItems[index]) {
          selectedIndex = index;
          return activate();
        }
        continue;
      }
      if (hit.id.startsWith('hint:')) {
        const hint = footerHints[Number(hit.id.slice(5))];
        if (!hint) continue;
        if (hintMatchesKey(hint, 'q')) return { type: 'quit' };
        if (hintMatchesKey(hint, '⏎', 'enter', 'return')) return activate();
      }
      continue;
    }
    const key = event.key;

    if (key.name === 'q') return { type: 'quit' };
    if (isEscapeKey(key)) continue;
    if (isDown(key)) {
      moveBy(1);
      continue;
    }
    if (isUp(key)) {
      moveBy(-1);
      continue;
    }
    if (key.name === 'home') {
      selectedIndex = 0;
      continue;
    }
    if (key.name === 'end') {
      selectedIndex = menuItems.length - 1;
      continue;
    }
    if (isEnterKey(key)) return activate();
  }
}

function sortedGames(games: Game[]): Game[] {
  return [...games].sort((a, b) => {
    const aTime = a.lastPlayedAt ? new Date(a.lastPlayedAt).getTime() : 0;
    const bTime = b.lastPlayedAt ? new Date(b.lastPlayedAt).getTime() : 0;
    if (bTime !== aTime) return bTime - aTime;
    return a.name.localeCompare(b.name);
  });
}

export async function playPickerScreen(session: TerminalSession, paths: AppPaths): Promise<void> {
  const chrome = makeChrome(paths, { crumb: ['Home', 'Play'] });
  const config = loadConfig(paths);
  const library = loadLibrary(paths);
  if (library.games.length === 0) {
    await messageScreen(session, {
      chrome,
      tone: 'info',
      title: 'Your library is empty',
      lines: [
        'Register a standalone .exe to get started. From the home screen open Library,',
        'or run this from a shell:',
        '',
        `${t.mint('openlauncher games add <path-to-exe>')}`,
        '',
        `${t.muted('You can also drop games into the lookup folder and scan it.')}`,
      ],
    });
    return;
  }

  const games = sortedGames(library.games);
  const items: MenuItem[] = games.map((game) => {
    const runtime = game.proton ?? config.defaultProton;
    const exists = gameFileExists(game);
    const hint = `${runtime ?? 'no runtime'}  ·  prefix ${game.prefix}`;
    return {
      value: game.id,
      label: game.name,
      hint,
      badge: exists ? undefined : t.red('missing .exe'),
    };
  });

  const artworkFailures = new Map<string, string>();
  const attemptedArtwork = new Set<string>();

  const outcome = await selectMenu(session, {
    chrome,
    title: 'Play',
    subtitle: `${library.games.length} standalone game${library.games.length === 1 ? '' : 's'} · choose one to launch with Proton-GE`,
    items,
    initialValue: games[0]!.id,
    hints: [
      { key: '↑↓', label: 'move' },
      { key: '⏎', label: 'launch' },
      { key: 'esc', label: 'back' },
    ],
    artwork: {
      providerFor: (gameId) => {
        const game = games.find((entry) => entry.id === gameId);
        if (!game) return null;
        return createGameArtworkProvider(paths, game, { error: artworkFailures.get(gameId) });
      },
      onSelectionChange: async (gameId) => {
        if (attemptedArtwork.has(gameId)) return;
        attemptedArtwork.add(gameId);
        const game = games.find((entry) => entry.id === gameId);
        if (!game) return;
        const info = describeGameArtwork(paths, game);
        if (!info.appId || info.ready) return;
        // Preparation is lazy per highlighted game; failures stay non-fatal.
        const notice = await loadGameArtwork(
          session,
          paths,
          makeChrome(paths, { crumb: ['Home', 'Play', 'Artwork'] }),
          game,
          { auto: true },
        );
        if (notice?.kind === 'warn') artworkFailures.set(gameId, notice.text);
      },
    },
  });

  if (outcome.type === 'select') {
    await launchInteractive(session, paths, outcome.value, ['Home', 'Play']);
  }
}
