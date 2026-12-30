import { APP_VERSION } from '../core/paths.js';
import { brand, brandRight, contentColumns, fit, t, visibleLength } from './theme.js';

interface HelpSection {
  heading: string;
  rows?: Array<[string, string]>;
  /** Prose lines shown before any definition rows. */
  paragraphs?: string[];
}

interface HelpSpec {
  title: string;
  summary: string;
  usage: string[];
  sections?: HelpSection[];
  examples?: string[];
}

const OPTIONS_TAIL: Array<[string, string]> = [
  ['--color', 'Force ANSI colour even when output is redirected'],
  ['--no-color', 'Disable ANSI colour for this run'],
  ['-h, --help', 'Show help for the command'],
];

const SPECS: Record<string, HelpSpec> = {
  '': {
    title: 'OpenLauncher',
    summary: 'Standalone Windows game launcher for Linux, powered by Proton-GE.',
    usage: ['openlauncher', 'openlauncher <command> [options]', 'openlauncher <command> --help'],
    sections: [
      {
        heading: 'Commands',
        rows: [
          ['play [game] [-- args...]', 'Launch a game, or pick one interactively'],
          ['games ...', 'Library: list, add, scan, edit, remove, artwork'],
          ['proton ...', 'Runtimes: list, available, install, default, remove'],
          ['prefix ...', 'Prefixes: list, create, bind, reset, remove'],
          ['settings ...', 'Show settings, change the game lookup folder, or pick an accent'],
          ['doctor', 'Check the system for common blockers'],
          ['help [command]', 'Show help for a command or subcommand'],
          ['version', 'Print the OpenLauncher version'],
        ],
      },
      {
        heading: 'How it works',
        paragraphs: [
          'OpenLauncher keeps everything in one portable folder: Games/ is the default lookup',
          'folder, runtimes/proton/ holds downloaded GE-Proton builds, prefixes/ holds Windows',
          'prefixes, and data/ stores settings, the library, caches and logs.',
          '',
          'Run it with no arguments to open the interactive pure-black interface in its own',
          'native window when a graphical session is available, or inline in the terminal',
          'otherwise. Both are navigable by keyboard or mouse. Every screen is also a',
          'script-friendly subcommand: see "openlauncher help <command>".',
        ],
      },
      {
        heading: 'Global options',
        rows: [
          ['--window', 'Open the interactive launcher in its own native window'],
          ['--tui', 'Run the interactive launcher inline in this terminal'],
          ...OPTIONS_TAIL,
        ],
      },
    ],
    examples: [
      'openlauncher',
      'openlauncher --tui',
      'openlauncher proton install latest',
      'openlauncher games add "~/Games/My Game/game.exe"',
      'openlauncher play my-game -- --windowed',
      'openlauncher games scan --add',
    ],
  },

  play: {
    title: 'play',
    summary: 'Launch a standalone game with the selected Proton-GE runtime and prefix.',
    usage: ['openlauncher play [game] [options] [-- game args...]'],
    sections: [
      {
        heading: 'Arguments',
        rows: [
          ['game', 'Game id or name. Omit it in a terminal to pick from the library.'],
          ['-- args...', 'Everything after -- is passed straight to the game executable.'],
        ],
      },
      {
        heading: 'Options',
        rows: [
          ['--proton <version>', 'Use this installed runtime for this launch only'],
          ['--prefix <name>', 'Use this prefix for this launch only (created if missing)'],
          ['--verbose', 'Enable Wine error and debug-string output'],
          ['--proton-log', 'Write Proton’s own log into data/logs/proton/'],
          ['--dry-run', 'Print the launch plan and exit without starting anything'],
          ...OPTIONS_TAIL,
        ],
      },
    ],
    examples: [
      'openlauncher play celeste',
      'openlauncher play hollow-knight --proton GE-Proton11-20 -- --skip-intro',
      'openlauncher play my-game --dry-run',
    ],
  },

  games: {
    title: 'games',
    summary: 'Manage the standalone game library. Files stay where they are; only paths are stored.',
    usage: ['openlauncher games', 'openlauncher games <subcommand> [options]'],
    sections: [
      {
        heading: 'Subcommands',
        rows: [
          ['list', 'Show every registered game (default outside a terminal)'],
          ['add <exe>', 'Register a standalone .exe'],
          ['scan [folder]', 'Find games in the lookup folder and add them interactively'],
          ['edit <game>', 'Change a game’s name, runtime, prefix, arguments, or App ID'],
          ['remove <game>', 'Unregister a game (never deletes game files)'],
          ['artwork <game>', 'Download and cache banner/poster ASCII artwork for a game'],
        ],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'With no subcommand in a terminal, "openlauncher games" opens the interactive Library.',
          'Each new game gets its own prefix named after the game id. Use "games edit --prefix"',
          'or "prefix bind" to share a prefix between games.',
          '',
          'Artwork uses an optional numeric Steam App ID, resolved from a valid steam_appid.txt',
          'beside the .exe first, then from the App ID saved in data/library.json. steam_appid.txt',
          'is only ever read, never created or modified. Generated ASCII HTML is cached under',
          'data/cache/artwork/<app_id>/; missing artwork never blocks launching.',
        ],
      },
    ],
    examples: [
      'openlauncher games add "~/Projects/OpenLauncher/Games/Celeste/Celeste.exe"',
      'openlauncher games scan',
      'openlauncher games list --json',
    ],
  },

  'games list': {
    title: 'games list',
    summary: 'List registered games with their runtime, prefix, and last played time.',
    usage: ['openlauncher games list [--json]'],
    sections: [
      {
        heading: 'Options',
        rows: [
          ['--json', 'Print the library as JSON (no colour, headings, or hints)'],
          ...OPTIONS_TAIL,
        ],
      },
    ],
    examples: ['openlauncher games list', 'openlauncher games list --json'],
  },

  'games add': {
    title: 'games add',
    summary: 'Register a standalone Windows executable. The file is never moved or modified.',
    usage: ['openlauncher games add <exe> [options]'],
    sections: [
      {
        heading: 'Arguments',
        rows: [['exe', 'Path to the game’s .exe. ~ and quoted drag-and-drop paths are supported.']],
      },
      {
        heading: 'Options',
        rows: [
          ['--name <name>', 'Display name (defaults to a cleaned-up filename or folder name)'],
          ['--prefix <name>', 'Bind to an existing prefix or create one with this name'],
          ['--proton <version>', 'Pin the game to an installed runtime (defaults to the launcher default)'],
          ['--args <string>', 'Save default arguments for every launch (repeatable, shell-like quoting)'],
          ['--app-id <id>', 'Save a numeric App ID for artwork instead of reading steam_appid.txt'],
          ...OPTIONS_TAIL,
        ],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'If --app-id is omitted, a valid steam_appid.txt beside the .exe is read into the',
          'library entry. The file itself is never created or changed.',
        ],
      },
    ],
    examples: [
      'openlauncher games add "~/Games/Hollow Knight/hollow_knight.exe"',
      'openlauncher games add ./setup/game.exe --name "My Game" --prefix shared-32',
      'openlauncher games add ./game.exe --app-id 504230',
    ],
  },

  'games scan': {
    title: 'games scan',
    summary: 'Find playable .exe files in the lookup folder. Installers and crash handlers are ignored.',
    usage: ['openlauncher games scan [folder] [options]'],
    sections: [
      {
        heading: 'Arguments',
        rows: [['folder', 'Optional folder to scan instead of the configured games folder']],
      },
      {
        heading: 'Options',
        rows: [
          ['--add', 'Register every recommended game without prompting'],
          ['--json', 'Print scan candidates as JSON'],
          ...OPTIONS_TAIL,
        ],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'In a terminal, scan shows a checklist with recommended entry points pre-selected.',
          'Use space to toggle a candidate and Enter to register the selected ones. Already',
          'registered executables are shown but locked.',
        ],
      },
    ],
    examples: ['openlauncher games scan', 'openlauncher games scan --add', 'openlauncher games scan --json'],
  },

  'games edit': {
    title: 'games edit',
    summary: 'Change a registered game’s display name, runtime, prefix, saved arguments, or App ID.',
    usage: ['openlauncher games edit <game> [options]'],
    sections: [
      {
        heading: 'Options',
        rows: [
          ['--name <name>', 'New display name'],
          ['--proton <version|default>', 'Pin to an installed runtime, or use "default" to follow the launcher default'],
          ['--prefix <name>', 'Bind the game to another prefix (created if missing)'],
          ['--args <string>', 'Replace saved default arguments (repeatable, shell-like quoting)'],
          ['--app-id <id>', 'Save a numeric App ID for artwork (empty string clears the saved ID)'],
          ...OPTIONS_TAIL,
        ],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'A valid steam_appid.txt beside the .exe takes precedence over the saved App ID.',
          'When it is missing or invalid, the App ID stored in data/library.json is used.',
        ],
      },
    ],
    examples: [
      'openlauncher games edit celeste --proton GE-Proton11-20',
      'openlauncher games edit celeste --prefix celeste-shared',
      'openlauncher games edit celeste --proton default',
      'openlauncher games edit celeste --app-id 504230',
    ],
  },

  'games artwork': {
    title: 'games artwork',
    summary: 'Download banner and poster art for a game and cache it as ASCII HTML.',
    usage: ['openlauncher games artwork <game> [--refresh] [--json]'],
    sections: [
      {
        heading: 'Arguments',
        rows: [['game', 'Game id or name']],
      },
      {
        heading: 'Options',
        rows: [
          ['--refresh', 'Re-download and regenerate even when cached HTML is valid'],
          ['--json', 'Print the result and cache paths as JSON'],
          ...OPTIONS_TAIL,
        ],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'The App ID comes from a valid steam_appid.txt beside the game .exe, or from the',
          'saved App ID in data/library.json. Only the generated banner.html and poster.html',
          'are cached under data/cache/artwork/<app_id>/; downloaded images are temporary.',
          '',
          'ascii-magic is installed automatically into an isolated Python venv under',
          'data/tools/ascii-venv/ on first use. System Python packages are never modified.',
        ],
      },
    ],
    examples: [
      'openlauncher games artwork celeste',
      'openlauncher games artwork celeste --refresh',
    ],
  },

  'games remove': {
    title: 'games remove',
    summary: 'Unregister a game from OpenLauncher. Its files, saves, and prefix are left untouched.',
    usage: ['openlauncher games remove <game> [--force]'],
    sections: [
      {
        heading: 'Options',
        rows: [
          ['--force', 'Do not ask for confirmation'],
          ...OPTIONS_TAIL,
        ],
      },
    ],
    examples: ['openlauncher games remove celeste'],
  },

  proton: {
    title: 'proton',
    summary: 'Download and manage GE-Proton builds from the official GitHub releases feed.',
    usage: ['openlauncher proton', 'openlauncher proton <subcommand> [options]'],
    sections: [
      {
        heading: 'Subcommands',
        rows: [
          ['list', 'Show installed runtimes, sizes, and the current default'],
          ['available', 'List downloadable GE-Proton releases (latest first)'],
          ['install [version]', 'Download, verify, and install a release (defaults to latest)'],
          ['default <version>', 'Choose the runtime used by games without a pinned runtime'],
          ['remove <version>', 'Delete an installed runtime'],
        ],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'In a terminal, "openlauncher proton" opens the interactive Proton manager. Downloads',
          'are checked against the release SHA-512 file when one is published. The release list',
          'is cached for 10 minutes in data/cache/proton-releases.json.',
          '',
          'Set GITHUB_TOKEN in your environment if you hit GitHub’s anonymous API rate limit.',
        ],
      },
    ],
    examples: ['openlauncher proton install latest', 'openlauncher proton install 11-20', 'openlauncher proton default GE-Proton11-20'],
  },

  'proton list': {
    title: 'proton list',
    summary: 'List installed GE-Proton runtimes in newest-first order.',
    usage: ['openlauncher proton list [--json]'],
    sections: [
      {
        heading: 'Options',
        rows: [['--json', 'Print installed runtimes and their metadata as JSON'], ...OPTIONS_TAIL],
      },
    ],
  },

  'proton available': {
    title: 'proton available',
    summary: 'List GE-Proton releases available from GitHub, marking installed and latest builds.',
    usage: ['openlauncher proton available [--refresh] [--json]'],
    sections: [
      {
        heading: 'Options',
        rows: [
          ['--refresh', 'Ignore the 10-minute cache and ask GitHub for a fresh list'],
          ['--json', 'Print the release feed as JSON'],
          ...OPTIONS_TAIL,
        ],
      },
    ],
  },

  'proton install': {
    title: 'proton install',
    summary: 'Download a GE-Proton build, verify its checksum, unpack it, and select a default.',
    usage: ['openlauncher proton install [version]'],
    sections: [
      {
        heading: 'Arguments',
        rows: [
          ['version', 'Release tag or unique suffix such as 11-20. Defaults to the latest stable release.'],
        ],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'Archives are unpacked under runtimes/proton/<tag>/ and only appear there after',
          'verification succeeds. SHA-512 verification is used whenever the release publishes',
          'a checksum file. If no default runtime is set yet, the new build becomes the default.',
        ],
      },
    ],
    examples: ['openlauncher proton install latest', 'openlauncher proton install 11-20'],
  },

  'proton default': {
    title: 'proton default',
    summary: 'Set the runtime that games use when they have no pinned Proton version.',
    usage: ['openlauncher proton default <version>'],
    sections: [{ heading: 'Arguments', rows: [['version', 'An installed runtime tag or unique suffix']] }],
    examples: ['openlauncher proton default GE-Proton11-20'],
  },

  'proton remove': {
    title: 'proton remove',
    summary: 'Remove an installed GE-Proton runtime from runtimes/proton/.',
    usage: ['openlauncher proton remove <version> [--force]'],
    sections: [
      {
        heading: 'Arguments',
        rows: [['version', 'An installed runtime tag or unique suffix']],
      },
      {
        heading: 'Options',
        rows: [
          ['--force', 'Allow removal when games are pinned to it (they switch back to the default)'],
          ...OPTIONS_TAIL,
        ],
      },
    ],
  },

  prefix: {
    title: 'prefix',
    summary: 'Manage Proton prefixes. A prefix contains the virtual Windows C: drive for a game.',
    usage: ['openlauncher prefix', 'openlauncher prefix <subcommand> [options]'],
    sections: [
      {
        heading: 'Subcommands',
        rows: [
          ['list', 'Show prefixes with state, disk size, bound games, and last runtime'],
          ['create <name>', 'Create an empty prefix'],
          ['bind <game> <prefix>', 'Point a game at a prefix (created if missing)'],
          ['reset <name>', 'Delete the Windows drive and logs but keep the prefix binding'],
          ['remove <name>', 'Delete a prefix; games can be moved to their own prefixes with --force'],
        ],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'Prefixes live at prefixes/<name>/ and are passed to Proton as STEAM_COMPAT_DATA_PATH.',
          'Only one game can use a prefix at a time; OpenLauncher locks busy prefixes while a',
          'game is running and cleans up stale locks automatically.',
        ],
      },
    ],
    examples: ['openlauncher prefix list', 'openlauncher prefix create shared-32', 'openlauncher prefix bind celeste shared-32'],
  },

  'prefix list': {
    title: 'prefix list',
    summary: 'Show all prefixes with their initialization state, size, and bound game count.',
    usage: ['openlauncher prefix list [--json]'],
    sections: [{ heading: 'Options', rows: [['--json', 'Print prefix metadata as JSON'], ...OPTIONS_TAIL] }],
  },

  'prefix create': {
    title: 'prefix create',
    summary: 'Create a new empty prefix directory under prefixes/.',
    usage: ['openlauncher prefix create <name>'],
    sections: [
      {
        heading: 'Arguments',
        rows: [['name', 'Letters, numbers, and hyphens (spaces and underscores become hyphens)']],
      },
    ],
  },

  'prefix bind': {
    title: 'prefix bind',
    summary: 'Bind a game to a prefix, creating the prefix if it does not exist yet.',
    usage: ['openlauncher prefix bind <game> <prefix>'],
    sections: [
      {
        heading: 'Arguments',
        rows: [
          ['game', 'Game id or name'],
          ['prefix', 'Prefix name; use quotes for names with spaces'],
        ],
      },
    ],
    examples: ['openlauncher prefix bind celeste celeste-shared'],
  },

  'prefix reset': {
    title: 'prefix reset',
    summary: 'Wipe a prefix’s contents while keeping the prefix itself and every game binding.',
    usage: ['openlauncher prefix reset <name> [--force]'],
    sections: [
      {
        heading: 'Options',
        rows: [['--force', 'Do not ask for confirmation'], ...OPTIONS_TAIL],
      },
      {
        heading: 'Warning',
        paragraphs: ['This permanently removes the prefix’s Windows files, registry, and save data inside it.'],
      },
    ],
  },

  'prefix remove': {
    title: 'prefix remove',
    summary: 'Delete a prefix directory. Fails if games are bound to it unless --force is given.',
    usage: ['openlauncher prefix remove <name> [--force]'],
    sections: [
      {
        heading: 'Options',
        rows: [
          ['--force', 'Move bound games to their own (game-id) prefixes and delete this prefix'],
          ...OPTIONS_TAIL,
        ],
      },
    ],
  },

  settings: {
    title: 'settings',
    summary: 'Show launcher settings, change the game lookup folder, or pick an accent colour.',
    usage: [
      'openlauncher settings [show]',
      'openlauncher settings games-dir <path>',
      'openlauncher settings reset-games-dir',
      'openlauncher settings accent <#rrggbb>',
      'openlauncher settings reset-accent',
    ],
    sections: [
      {
        heading: 'Subcommands',
        rows: [
          ['show', 'Print paths, accent, default Proton, and library summary (default)'],
          ['games-dir <path>', 'Change the game lookup folder (created if missing)'],
          ['reset-games-dir', 'Point the lookup folder back to <root>/Games'],
          ['accent <#rrggbb>', 'Set the accent and text colour family (also accepts #rgb)'],
          ['reset-accent', 'Restore the built-in rose accent and warm-neutral text'],
        ],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'Games are always looked up from the configured folder when scanning. Registered',
          'games keep their absolute .exe paths, so changing the lookup folder never breaks or',
          'moves existing library entries.',
          '',
          'In the interactive Settings screen, Change accent colour opens a live picker with',
          'a hue strip, a saturation/brightness grid, and a typeable hex field. The chosen',
          'colour changes the accent and pale text family; the black canvas, neutral borders,',
          'and semantic status colours stay fixed. Poor contrast on black is allowed but warned about.',
        ],
      },
    ],
    examples: [
      'openlauncher settings games-dir /mnt/games',
      'openlauncher settings accent "#ff8c42"',
      'openlauncher settings show --json',
    ],
  },

  'settings show': {
    title: 'settings show',
    summary: 'Print the launcher root, lookup folder, default runtime, and library summary.',
    usage: ['openlauncher settings show [--json]'],
    sections: [{ heading: 'Options', rows: [['--json', 'Print settings and paths as JSON'], ...OPTIONS_TAIL] }],
  },

  'settings games-dir': {
    title: 'settings games-dir',
    summary: 'Change the folder scanned by "games scan" and shown throughout the launcher.',
    usage: ['openlauncher settings games-dir <path>'],
    sections: [
      {
        heading: 'Arguments',
        rows: [['path', 'Directory to use. Created if missing; ~ is expanded.']],
      },
    ],
    examples: ['openlauncher settings games-dir /mnt/games', 'openlauncher settings games-dir "~/Games"'],
  },

  'settings reset-games-dir': {
    title: 'settings reset-games-dir',
    summary: 'Point the game lookup folder back to the built-in <root>/Games directory.',
    usage: ['openlauncher settings reset-games-dir'],
    sections: [
      {
        heading: 'Notes',
        paragraphs: ['Registered games keep their absolute .exe paths. Only future scans use the reset folder.'],
      },
    ],
  },

  'settings accent': {
    title: 'settings accent',
    summary: 'Set a custom accent colour that changes the accent and pale text family.',
    usage: ['openlauncher settings accent <hex>'],
    sections: [
      {
        heading: 'Arguments',
        rows: [['hex', '3 or 6 hex digits, with or without a leading # (for example #ff8c42 or #f84).']],
      },
      {
        heading: 'Notes',
        paragraphs: [
          'The chosen value is stored in data/config.json as accentColor. The pure-black',
          'canvas, neutral borders and surfaces, and status colours remain fixed. Very dark or',
          'low-contrast accents are accepted; the interactive picker warns about contrast.',
        ],
      },
    ],
    examples: ['openlauncher settings accent "#ff8c42"', 'openlauncher settings accent f84'],
  },

  'settings reset-accent': {
    title: 'settings reset-accent',
    summary: 'Restore the built-in rose accent and warm-neutral text palette.',
    usage: ['openlauncher settings reset-accent'],
    sections: [
      {
        heading: 'Notes',
        paragraphs: ['Clears accentColor in data/config.json back to null (the default palette).'],
      },
    ],
  },

  doctor: {
    title: 'doctor',
    summary: 'Run local, read-only checks for common blockers: tools, GPU node, folders, and runtimes.',
    usage: ['openlauncher doctor [--json]'],
    sections: [{ heading: 'Options', rows: [['--json', 'Print check results as JSON'], ...OPTIONS_TAIL] }],
  },

  help: {
    title: 'help',
    summary: 'Show the main help page or detailed help for a command.',
    usage: ['openlauncher help [command ...]'],
    examples: ['openlauncher help play', 'openlauncher help games add', 'openlauncher help proton install'],
  },

  version: {
    title: 'version',
    summary: 'Print the OpenLauncher version.',
    usage: ['openlauncher version [--json]'],
    sections: [{ heading: 'Options', rows: [['--json', 'Print {"name":"OpenLauncher","version":"…"}'], ...OPTIONS_TAIL] }],
  },
};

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
  show: 'show',
};

/** Normalise a help topic such as "prefixes rm" into its canonical command key. */
export function normalizeHelpKey(topic: string): string {
  const parts = topic.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  const first = COMMAND_ALIASES[parts[0]!] ?? parts[0]!;

  if (parts.length === 1) return first;

  const secondRaw = parts[1]!;
  const second = SUBCOMMAND_ALIASES[secondRaw] ?? secondRaw;

  if (first === 'prefix' && secondRaw === 'add') return 'prefix create';

  if (first === 'settings' && (secondRaw === 'reset' || secondRaw === 'reset-games-dir' || secondRaw === 'default')) {
    return 'settings reset-games-dir';
  }
  if (first === 'settings' && (secondRaw === 'color' || secondRaw === 'colour')) {
    return 'settings accent';
  }
  if (first === 'settings' && (secondRaw === 'reset-color' || secondRaw === 'reset-colour')) {
    return 'settings reset-accent';
  }
  return `${first} ${second}`;
}

function wrapParagraph(text: string, width: number): string[] {
  const words = text.split(/\s+/).filter(Boolean);
  const lines: string[] = [];
  let current = '';
  for (const word of words) {
    if (!current) current = word;
    else if (current.length + 1 + word.length <= width) current += ` ${word}`;
    else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function hasHelp(topic: string): boolean {
  return Boolean(SPECS[normalizeHelpKey(topic)]);
}

/** Render a help page. Returns null when the topic is unknown. */
export function renderHelp(topic = ''): string | null {
  const key = normalizeHelpKey(topic);
  const spec = SPECS[key];
  if (!spec) return null;

  const width = contentColumns(104);
  const lines: string[] = [];
  const isRoot = key === '';

  if (isRoot) {
    const left = `${brand()} ${t.faint(`v${APP_VERSION}`)}`;
    const right = brandRight('');
    const gap = Math.max(2, width - visibleLength(left) - visibleLength(right));
    lines.push(`${left}${' '.repeat(gap)}${right}`);
    lines.push(t.muted(spec.summary));
    lines.push(t.border('─'.repeat(width)));
  } else {
    lines.push(`${t.mint('◆')} ${t.boldText('OPENLAUNCHER')} ${t.faint('·')} ${t.boldMint(spec.title)}`);
    lines.push(t.soft(spec.summary));
    lines.push(t.border('─'.repeat(width)));
  }

  const labelWidth = 27;
  lines.push('');
  lines.push(t.boldSoft('USAGE'));
  for (const usage of spec.usage) lines.push(`  ${t.mint(usage)}`);

  for (const section of spec.sections ?? []) {
    lines.push('');
    lines.push(t.boldSoft(section.heading.toUpperCase()));
    for (const paragraph of section.paragraphs ?? []) {
      if (!paragraph) {
        lines.push('');
        continue;
      }
      for (const wrapped of wrapParagraph(paragraph, width - 2)) lines.push(`  ${t.muted(wrapped)}`);
    }
    if (section.paragraphs?.length) {
      // Give definition rows a little breathing room after prose.
      if ((section.rows?.length ?? 0) > 0) lines.push('');
    }
    for (const [left, right] of section.rows ?? []) {
      if (visibleLength(left) + 2 <= labelWidth) {
        lines.push(`  ${t.mintSoft(fit(left, labelWidth))}${t.soft(right)}`);
      } else {
        lines.push(`  ${t.mintSoft(left)}`);
        lines.push(`  ${' '.repeat(labelWidth)}${t.soft(right)}`);
      }
    }
  }

  if (spec.examples?.length) {
    lines.push('');
    lines.push(t.boldSoft('EXAMPLES'));
    for (const example of spec.examples) lines.push(`  ${t.muted('$')} ${t.text(example)}`);
  }

  return lines.join('\n');
}

export function helpFooter(): string {
  return `${t.faint('OpenLauncher')} ${t.faint(`v${APP_VERSION}`)} ${t.faint('·')} ${t.faint('standalone Windows games on Linux')}`;
}
