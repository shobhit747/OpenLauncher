# Oslone usage

[README](../README.md) · [Development](development.md) · [Architecture](architecture.md)

This guide covers the interactive interface, CLI commands, configuration,
portable folder layout, and launch behavior.

## Interactive interface

Running `oslone` with no arguments opens the interactive interface:

- **Native window (default)** — when `DISPLAY` or `WAYLAND_DISPLAY` is set,
  Oslone opens its own pure-black desktop window (GTK 3 with a custom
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
- `OSLONE_TUI=1` — prefer the inline terminal interface by default.
- `OSLONE_WINDOW=1` — request the native window by default.
- If automatic window launch fails in an interactive terminal, Oslone
  falls back to the inline TUI; `--window` turns the failure into an error.

Both modes share the same controls:

- `↑`/`↓` (or `k`/`j`) move; `Enter` selects; `Esc` goes back; `q` quits.
- Mouse: click a menu row to activate it, click a checklist row to toggle it,
  scroll with the wheel, click footer hints (such as `esc back`, `y confirm` or
  `⏎ save`), and click anywhere on a message or result screen to continue.
  In the native window, the wheel and mouse clicks are translated from the
  window grid into the same SGR mouse events as the terminal.
- Screens: **Play** (with live poster preview for the highlighted game),
  **Library** (add by path, scan checklist, game overview, manage a game),
  **Proton** (install latest/specific release, set default, remove),
  **Prefixes** (create, bind, reset, delete), and **Settings** (games folder,
  system check, about). Wide screens show a poster-left, menu-right layout;
  narrow or short terminals fall back to the plain menu with a compact
  placeholder.
- Starting a game keeps the TUI active on the alternate screen: a live running
  view shows a full-width banner above the runtime, prefix, executable and
  elapsed time while Proton's stdio stays detached from the terminal. Press `x`
  or `Ctrl+C` (or click the `exit game` footer hint) to stop the game from the
  launcher; the
  launcher sends SIGTERM to the game's process group and force-kills it after a
  short grace period if needed. When the game exits an in-TUI result summary
  appears and Enter returns to the screen you launched from.
- Confirmation prompts like deleting a prefix or removing a runtime require `y`.
- The TUI has generous margins on all four screen edges, redraws cleanly on
  terminal or window resize, and restores the cursor, mouse reporting and
  primary screen on exit, Ctrl+C, or errors.
- Closing the native window cleanly ends the TUI and any child it started; the
  helper exits with the TUI's status.

The same screens are available directly from the CLI:

```sh
oslone play                 # pick a game interactively
oslone games                # interactive library
oslone proton               # interactive Proton manager
oslone prefix               # interactive prefix manager
oslone settings             # interactive settings
```

## CLI reference

Every command supports `--help`; `oslone help <command>` also works.

### Launching games

```sh
oslone play <game> [options] [-- game args...]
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
oslone games list [--json]
oslone games add <exe> [--name <name>] [--prefix <name>]
                            [--proton <version>] [--args <string>]...
                            [--app-id <id>]
oslone games scan [folder] [--add] [--json]
oslone games edit <game> [--name <n>] [--proton <v|default>]
                               [--prefix <p>] [--args <string>]...
                               [--app-id <id>]
oslone games remove <game> [--force]
oslone games artwork <game> [--refresh] [--json]
```

- `add` registers a standalone `.exe` wherever it lives (relative paths, `~`,
  quoted/dragged paths and `file://` URLs are normalized). It never copies or moves
  game files. New games get their own prefix named from the game id.
- `scan` looks in the configured games folder (default `<root>/Games`, or a folder
  passed on the command line). Installers, uninstallers, crash handlers and
  redistributables are scored down; recommended entry points are pre-selected in
  the interactive checklist. `--add` adds recommendations without prompting.
- `edit` updates display name, pinned runtime (`default` clears the pin so it
  follows the launcher default), shared prefix binding, saved launch arguments
  (`--args` accepts repeated values and shell-like quoting), or the saved numeric
  App ID (`--app-id ""` clears it).
- `remove` only unregisters the entry; files, saves and the prefix stay on disk.
  Non-TTY shells require `--force` for confirmation-guarded operations.
- `artwork` downloads the poster for a game and caches it as ASCII HTML. `--refresh` re-downloads even when valid cache files exist. Progress and
  failures never block launching.

**Artwork and App IDs**

- A numeric Steam App ID enables artwork. Resolution order: a valid
  `steam_appid.txt` beside the game `.exe` first, then the App ID saved in
  `data/library.json`, then an optional prompt. `steam_appid.txt` is only ever
  read — Oslone never creates or modifies it, so read-only game folders
  work when you enter the App ID interactively and it is saved to the library.
- An invalid `steam_appid.txt` shows a warning, falls back to the saved library
  ID, and otherwise leaves artwork missing. Folder scans never prompt for IDs;
  adding by path prompts only when no valid `steam_appid.txt` exists.
- Images are downloaded from the Steam store image CDN to temporary files and
  converted with Python `ascii-magic` (pinned to `2.7.5`) in an isolated venv at
  `data/tools/ascii-venv/`; system Python packages are never touched. The venv is
  created on first artwork use. Only the generated `banner.html` and
  `poster.html` are cached under `data/cache/artwork/<app_id>/`; downloaded
  images and temporary files are always deleted.
- Artwork is generated at 400 columns for banners and 200 for posters. Cached
  HTML below the current high-resolution target is treated as stale and is
  regenerated once on next use. In the native GTK window the TUI reserves the
  artwork rectangles and sends the full grid to the helper, which renders the
  glyphs at a smaller dedicated font size; inline `--tui` renders the same grid
  as terminal cells with 24-bit colour. When colour is disabled, the plain
  cell-based fallback is used everywhere.
- Missing App IDs, missing artwork, network failures, or a missing Python
  installation only affect the artwork placeholder. Games still launch normally.

### Proton-GE runtimes (`proton`)

```sh
oslone proton list [--json]
oslone proton available [--refresh] [--json]
oslone proton install [latest|<tag>|<suffix>]
oslone proton default <version>
oslone proton remove <version> [--force]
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
oslone prefix list [--json]
oslone prefix create <name>
oslone prefix bind <game> <prefix>
oslone prefix reset <name> [--force]
oslone prefix remove <name> [--force]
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
oslone settings [show] [--json]
oslone settings games-dir <path>
oslone settings reset-games-dir
oslone settings accent <#rrggbb>
oslone settings reset-accent
oslone doctor [--json]
oslone version
```

- `settings games-dir` changes the lookup folder used by scans (created if
  missing); `reset-games-dir` returns to `<root>/Games`. Registered games keep
  their absolute paths, so changing the lookup folder never moves or breaks them.
- `settings accent` stores a custom accent colour (`#rgb` or `#rrggbb`, with or
  without `#`) in `data/config.json`. The accent and pale text family follow the
  chosen hue while the pure-black canvas, neutral borders and surfaces, and
  semantic status colours stay fixed. `reset-accent` restores the built-in rose
  palette.
- In the interactive Settings screen, **Change accent colour…** opens a live
  in-TUI picker: type a hex code or use the hue strip, saturation/brightness
  grid, arrow keys (`↑↓←→` shade, `h`/`l` hue), `r` to reset, `Enter` to save,
  and `Esc` to cancel. Every interaction is also clickable with the mouse, and
  low-contrast colours are allowed with a visible contrast warning.
- `doctor` checks platform, architecture, `tar`, `du`, GPU render node, games
  folder writability, Proton runtime state, library executables, prefixes, and
  whether the optional artwork converter environment is ready.
- Global colour flags: `--color` forces ANSI colour, `--no-color` disables it.
  Colour is off by default when stdout is not a TTY or when `NO_COLOR` is set.
  In window mode, colour defaults to on unless `NO_COLOR` is set; an explicit
  `--color` or `--no-color` overrides the environment for the windowed TUI.
  Global flags are recognized before `--`; flags after `--` belong to the game.

## Folder layout and configuration

```
<root>/
├── oslone                    portable executable (built)
├── Games/                    default game lookup folder
├── runtimes/proton/<tag>/    installed GE-Proton runtimes
├── prefixes/<name>/          Windows prefixes
└── data/
    ├── config.json           gamesDir + defaultProton + optional accent
    ├── library.json          registered games, pins, args, App IDs, stats
    ├── root.json             last known launcher root for relocation
    ├── cache/                release cache, downloads, window host, artwork
    │   └── artwork/<app_id>/ banner.html + poster.html only
    ├── tools/
    │   └── ascii-venv/       isolated Python venv with pinned ascii-magic
    ├── logs/                 launches.jsonl + proton logs
    ├── locks/                per-prefix launch locks
    └── compat/               standalone compatibility stub path
```

Root resolution: `OSLONE_HOME` if set, otherwise the directory containing the
portable executable, otherwise the project root when run from source. Set
`OSLONE_HOME=/path/to/dir` to keep multiple isolated setups (useful for
testing or separate game collections).

Oslone records the current root in `data/root.json` on startup. If the whole
folder is moved, the next run detects the previous root and automatically
rebases stored `gamesDir` and registered game `.exe` paths that were inside it
to the new root. Games or lookup folders outside the launcher root are left
unchanged. The marker is updated only after successful rewrites, so an
interrupted migration retries safely on the next run.

See [architecture.md](architecture.md) for the launch environment,
installation pipeline, and source map.

## Standalone launch behavior

Oslone intentionally mirrors proven standalone Proton launch conventions:

- Runs `<runtime>/proton waitforexitandrun <exe> [args...]` with the working
  directory set to the game's `.exe` folder.
- Sets `STEAM_COMPAT_CLIENT_INSTALL_PATH` to `<root>/data/compat`,
  `STEAM_COMPAT_DATA_PATH` to the selected prefix, `STEAM_COMPAT_INSTALL_PATH` to
  the game folder, and `SteamAppId` / `SteamGameId` to `0`.
- Defaults `WINEDEBUG=-all` and removes inherited `PROTON_LOG*` variables unless
  requested.
- Propagates the game process exit code and records launch statistics and logs.

Proton-GE itself still provides the Windows compatibility layer; Oslone
does not patch or redistribute Proton.

## Requirements

- Linux (x86_64 or aarch64 for GE-Proton builds; `doctor` warns otherwise)
- `tar` for unpacking Proton archives and `du`/`df` for disk usage reporting
- Working Vulkan/GPU drivers and access to `/dev/dri/renderD*` for GPU-accelerated
  games (depends on the game and Proton)
- GTK 3 runtime libraries (GTK 3, Cairo, Pango) for the native window; the
  portable binary can still run inline with `--tui` where only a terminal exists
- Optional: Python 3 with the `venv` module for artwork conversion. Oslone
  creates its own venv under `data/tools/ascii-venv/` and installs `ascii-magic`
  from PyPI on first use; without Python, artwork stays hidden but games launch
  normally
- Node.js 22+ and npm only if building from source (not needed to run the portable
  binary); building also needs a C compiler, `pkg-config`, and GTK 3/Cairo/Pango
  development headers
