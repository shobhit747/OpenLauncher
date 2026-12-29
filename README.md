# OpenLauncher

A standalone, modern CLI and full-screen terminal launcher for running Windows
`.exe` games on Linux through **Proton-GE** — no Steam client, no Steam library,
no Steam integration. Game files stay wherever they are; OpenLauncher tracks
paths, manages Proton runtimes and isolated Windows prefixes, and launches games
directly.

- **Portable single-folder layout** — games, runtimes, prefixes, settings, logs
  and caches all live under one root directory.
- **Interactive TUI + scriptable CLI** — a pure-black, minimal terminal interface
  with blush, rose, and cream accents by default (or a custom `#rrggbb` accent
  and matching text family) that can run in its own native desktop window, plus
  subcommands that work in scripts and non-TTY shells.
- **Proton-GE manager** — browse, download, SHA-512 verify, install, pin, and
  remove GE-Proton builds from the official GitHub releases feed.
- **Prefix management** — one prefix per game by default, or share a prefix
  between games, with exclusive runtime locks and safe cleanup.
- **Bring your own games** — register an `.exe` path directly or scan the built-in
  `Games/` lookup folder (changeable at any time).
- **Self-contained executable** — `npm run build` produces `./openlauncher`, a
  single native executable with Node embedded; no Node or npm needed to run it.

## Quick start (portable executable)

Grab the built `./openlauncher` file (or build it once, see below) and run:

```sh
./openlauncher
```

The interactive interface opens on the dashboard in its own native window when a
graphical session is available (`DISPLAY` or `WAYLAND_DISPLAY`); the shell returns
as soon as the window is ready, and the same interface can still run inline in a
terminal with `./openlauncher --tui`. Typical first run:

1. Open **PROTON → Install latest runtime** (downloads GE-Proton from GitHub).
2. Put game folders under `Games/` or use **LIBRARY → Add game by path**.
   Use **LIBRARY → Scan games folder** to discover `.exe` files under `Games/`.
3. Open **PLAY**, choose a game, and press Enter.
4. Press `q` on the dashboard, or close the window, to quit.

Run `./openlauncher doctor` to check Linux tooling, GPU render node, folders and
runtimes.

## Running from source

Requires Node.js 22+ (developed and tested on Node 24), Linux with `tar`, and
GTK 3 development files to build the native window host (`cc`, `pkg-config`,
`libgtk-3-dev`, `libcairo2-dev`, `libpango1.0-dev` on Debian/Ubuntu; the
equivalent `gtk3`/`cairo`/`pango` packages elsewhere).

```sh
npm install
npm run dev                # same as: npx tsx src/index.ts
npm run dev -- --help
npm run typecheck
npm test
npm run check              # typecheck + tests
npm run build              # builds ./openlauncher (Node SEA executable)
```

`npm run build` compiles the GTK3/Cairo/Pango window host from `native/window.c`
and embeds it in the SEA assets, bundles the TypeScript sources with esbuild,
turns them into a Node Single Executable Application blob, copies portable Node
to `./openlauncher`, and injects the blob with `postject`. The binary is
gitignored but left in place for immediate use.

## Interactive interface

Running `openlauncher` with no arguments opens the interactive interface:

- **Native window (default)** — when `DISPLAY` or `WAYLAND_DISPLAY` is set,
  OpenLauncher opens its own pure-black desktop window (GTK 3 with a custom
  header bar) and runs the TUI inside it. The window is independent of the
  system terminal: it keeps the same keyboard/mouse interface, resizes live,
  and closes when you quit (`q`) or press the window close button. The shell
  returns immediately after the window appears.
- **Inline terminal** — when no graphical session is detected, or with
  `--tui`, the TUI takes over the current terminal's alternate screen as
  before.

Mode flags (bare interactive launch only; recognized before `--`):

- `--window` — force the native window even when auto-detection would choose
  the terminal; reports an error if the window cannot open.
- `--tui` — force the inline terminal interface.
- `OPENLAUNCHER_TUI=1` — prefer the inline terminal interface by default.
- `OPENLAUNCHER_WINDOW=1` — request the native window by default.
- If automatic window launch fails in an interactive terminal, OpenLauncher
  falls back to the inline TUI; `--window` turns the failure into an error.

Both modes share the same controls:

- `↑`/`↓` (or `k`/`j`) move; `Enter` selects; `Esc` goes back; `q` quits.
- Mouse: click a menu row to activate it, click a checklist row to toggle it,
  scroll with the wheel, click footer hints (such as `esc back`, `y confirm` or
  `⏎ save`), and click anywhere on a message or result screen to continue.
  In the native window, the wheel and mouse clicks are translated from the
  window grid into the same SGR mouse events as the terminal.
- Screens: **Play**, **Library** (add by path, scan checklist, manage a game),
  **Proton** (install latest/specific release, set default, remove),
  **Prefixes** (create, bind, reset, delete), and **Settings** (games folder,
  system check, about).
- Starting a game keeps the TUI active on the alternate screen: a live running
  view shows the runtime, prefix, executable and elapsed time while Proton's
  stdio stays detached from the terminal. When the game exits, an in-TUI result
  summary appears and Enter returns to the screen you launched from.
- Confirmation prompts like deleting a prefix or removing a runtime require `y`.
- The TUI has generous margins on all four screen edges, redraws cleanly on
  terminal or window resize, and restores the cursor, mouse reporting and
  primary screen on exit, Ctrl+C, or errors.
- Closing the native window cleanly ends the TUI and any child it started; the
  helper exits with the TUI's status.

The same screens are available directly from the CLI:

```sh
openlauncher play                 # pick a game interactively
openlauncher games                # interactive library
openlauncher proton               # interactive Proton manager
openlauncher prefix               # interactive prefix manager
openlauncher settings             # interactive settings
```

## CLI reference

Every command supports `--help`; `openlauncher help <command>` also works.

### Launching games

```sh
openlauncher play <game> [options] [-- game args...]
```

- `<game>` is a game id or display name (case-insensitive; partial names work
  when unambiguous).
- Everything after `--` is forwarded to the game executable.
- `--proton <version>` — override the runtime for this launch only.
- `--prefix <name>` — override the prefix for this launch only (created if needed).
- `--verbose` — enable Proton debug output (`WINEDEBUG=-all,+debugstr,err+all`).
- `--proton-log` — write Proton's own log to `data/logs/proton/`.
- `--dry-run` — print the resolved launch plan and exit without running anything.

The game's exit code is propagated (signals map to `128 + signal`). Play count,
total playtime and last-exit status are saved; each launch is appended to
`data/logs/launches.jsonl`.

### Library (`games`)

```sh
openlauncher games list [--json]
openlauncher games add <exe> [--name <name>] [--prefix <name>]
                            [--proton <version>] [--args <string>]...
openlauncher games scan [folder] [--add] [--json]
openlauncher games edit <game> [--name <n>] [--proton <v|default>]
                               [--prefix <p>] [--args <string>]...
openlauncher games remove <game> [--force]
```

- `add` registers a standalone `.exe` wherever it lives (relative paths, `~`,
  quoted/dragged paths and `file://` URLs are normalized). It never copies or moves
  game files. New games get their own prefix named from the game id.
- `scan` looks in the configured games folder (default `<root>/Games`, or a folder
  passed on the command line). Installers, uninstallers, crash handlers and
  redistributables are scored down; recommended entry points are pre-selected in
  the interactive checklist. `--add` adds recommendations without prompting.
- `edit` updates display name, pinned runtime (`default` clears the pin so it
  follows the launcher default), shared prefix binding, or saved launch arguments
  (`--args` accepts repeated values and shell-like quoting).
- `remove` only unregisters the entry; files, saves and the prefix stay on disk.
  Non-TTY shells require `--force` for confirmation-guarded operations.

### Proton-GE runtimes (`proton`)

```sh
openlauncher proton list [--json]
openlauncher proton available [--refresh] [--json]
openlauncher proton install [latest|<tag>|<suffix>]
openlauncher proton default <version>
openlauncher proton remove <version> [--force]
```

- Releases are fetched from `GloriousEggroll/proton-ge-custom` on GitHub and cached
  for 10 minutes in `data/cache/proton-releases.json`. `available --refresh`
  bypasses the cache; `GITHUB_TOKEN` raises the API rate limit.
- `install` picks the newest asset-bearing release, or resolves an exact tag or a
  unique suffix such as `11-20`. The archive is downloaded to `data/cache/downloads/`,
  SHA-512 checked against the published `.sha512sum` when available, extracted with
  `tar`, and atomically moved into `runtimes/proton/<tag>/`. Partial downloads and
  staging folders are removed on failure. The first installed runtime becomes the
  default if no usable default is selected.
- `default` selects the runtime used by games without a pin. `remove` deletes a
  runtime; with `--force` (or confirmation in the TUI) games pinned to it fall
  back to the default, and removing the default automatically switches to another
  installed runtime if one exists.

### Prefixes (`prefix`)

```sh
openlauncher prefix list [--json]
openlauncher prefix create <name>
openlauncher prefix bind <game> <prefix>
openlauncher prefix reset <name> [--force]
openlauncher prefix remove <name> [--force]
```

- Prefixes live in `<root>/prefixes/<name>/` and are passed to Proton as
  `STEAM_COMPAT_DATA_PATH`.
- `bind` points a game at an existing prefix or creates a new one; several games
  can share one prefix.
- `reset` deletes the Windows drive contents while keeping the prefix binding.
- `remove` deletes the prefix folder. Games bound to it are moved to their own
  per-game prefixes when `--force` is used (or confirmed in the TUI).
- Only one game may use a prefix at a time. Launch locks live in `data/locks/`;
  stale locks from dead processes are cleaned up automatically.

### Settings & diagnostics

```sh
openlauncher settings [show] [--json]
openlauncher settings games-dir <path>
openlauncher settings reset-games-dir
openlauncher settings accent <#rrggbb>
openlauncher settings reset-accent
openlauncher doctor [--json]
openlauncher version
```

- `settings games-dir` changes the lookup folder used by scans (created if
  missing); `reset-games-dir` returns to `<root>/Games`. Registered games keep
  their absolute paths, so changing the lookup folder never moves or breaks them.
- `settings accent` stores a custom accent colour (`#rgb` or `#rrggbb`, with or
  without `#`) in `data/config.json`. The accent and pale text family follow the
  chosen hue while the pure-black canvas, neutral borders and surfaces, and error
  red stay fixed. `reset-accent` restores the built-in blush palette.
- In the interactive Settings screen, **Change accent colour…** opens a live
  in-TUI picker: type a hex code or use the hue strip, saturation/brightness
  grid, arrow keys (`↑↓←→` shade, `h`/`l` hue), `r` to reset, `Enter` to save,
  and `Esc` to cancel. Every interaction is also clickable with the mouse, and
  low-contrast colours are allowed with a visible contrast warning.
- `doctor` checks platform, architecture, `tar`, `du`, GPU render node, games
  folder writability, Proton runtime state, library executables and prefixes.
- Global colour flags: `--color` forces ANSI colour, `--no-color` disables it.
  Colour is off by default when stdout is not a TTY or when `NO_COLOR` is set.
  In window mode, colour defaults to on unless `NO_COLOR` is set; an explicit
  `--color` or `--no-color` overrides the environment for the windowed TUI.
  Global flags are recognized before `--`; flags after `--` belong to the game.

## Folder layout and configuration

```
<root>/
├── openlauncher              portable executable (built)
├── Games/                    default game lookup folder
├── runtimes/proton/<tag>/    installed GE-Proton runtimes
├── prefixes/<name>/          Windows prefixes
└── data/
    ├── config.json           gamesDir + defaultProton
    ├── library.json          registered games, pins, args, stats
    ├── cache/                release cache, downloads, extracted window host
    ├── logs/                 launches.jsonl + proton logs
    ├── locks/                per-prefix launch locks
    └── fakesteam/            standalone Steam compatibility stub path
```

Root resolution: `OPENLAUNCHER_HOME` if set, otherwise the directory containing the
portable executable, otherwise the project root when run from source. Set
`OPENLAUNCHER_HOME=/path/to/dir` to keep multiple isolated setups (useful for
testing or separate game collections).

See [docs/architecture.md](docs/architecture.md) for the launch environment,
installation pipeline, and source map.

## Standalone launch behavior

OpenLauncher intentionally mirrors proven standalone Proton launch conventions
without Steam:

- Runs `<runtime>/proton waitforexitandrun <exe> [args...]` with the working
  directory set to the game's `.exe` folder.
- Sets `STEAM_COMPAT_CLIENT_INSTALL_PATH` to `<root>/data/fakesteam`,
  `STEAM_COMPAT_DATA_PATH` to the selected prefix, `STEAM_COMPAT_INSTALL_PATH` to
  the game folder, and `SteamAppId` / `SteamGameId` to `0`.
- Defaults `WINEDEBUG=-all` and removes inherited `PROTON_LOG*` variables unless
  requested.
- Propagates the game process exit code and records launch statistics and logs.

Proton-GE itself still provides the Windows compatibility layer; OpenLauncher
does not patch or redistribute Proton.

## Requirements

- Linux (x86_64 or aarch64 for GE-Proton builds; `doctor` warns otherwise)
- `tar` for unpacking Proton archives and `du`/`df` for disk usage reporting
- Working Vulkan/GPU drivers and access to `/dev/dri/renderD*` for GPU-accelerated
  games (depends on the game and Proton)
- GTK 3 runtime libraries (GTK 3, Cairo, Pango) for the native window; the
  portable binary can still run inline with `--tui` where only a terminal exists
- Node.js 22+ and npm only if building from source (not needed to run the portable
  binary); building also needs a C compiler, `pkg-config`, and GTK 3/Cairo/Pango
  development headers

## Development notes

- Runtime dependencies: none (the UI emits 24-bit SGR colour directly).
  Development: TypeScript, esbuild, tsx, postject, Node types.
- Tests use Node's built-in test runner via `tsx` (`npm test`) covering
  config/library, prefixes and locks, Proton release parsing and install (local
  HTTP server + tar fixtures), launch runner behavior with fake Proton scripts,
  palette/layout rules, window-host extraction/handshake/fallback behavior, and
  end-to-end CLI flows.
- Interactive screens are implemented with a small custom terminal toolkit
  (`src/ui/terminal.ts`, `widgets.ts`, `theme.ts`) — alternate screen, raw key
  parsing, resize-aware full-frame rendering, and internal 24-bit SGR styling on
  a pure black canvas with blush (`#ffafd7`), rose, and cream accents. Hex and
  HSV helpers, contrast checks, and ANSI-aware truncation live in
  `src/core/color.ts`; the picker is `src/ui/accent-picker.ts`.
- The native window is a small C helper (`native/window.c`) using GTK 3,
  Cairo, and Pango. It runs the same TUI in a PTY, parses its output into a cell
  grid, and forwards keyboard, mouse, wheel, and resize events back as terminal
  input. It is compiled by `npm run build` and embedded in the single-file
  binary as a SEA asset, then extracted under `data/cache/window-host/` with
  executable permissions on first use.
