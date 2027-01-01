# Changelog

All notable changes to Oslone are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Automatic launcher-folder relocation: `data/root.json` records the last known
  root, and startup rebases stored `gamesDir` and registered game `.exe` paths
  that travelled with a moved root while leaving external paths and metadata
  unchanged. Interrupted or malformed migrations keep the old marker and retry
  safely.
- CI workflow running typechecking and tests on `main` pushes and pull requests.

### Changed

- Refactored the README into a concise project overview with dedicated
  `docs/usage.md` and `docs/development.md` guides, and added the Oslone
  banner and a short demo recording to the README.

## [0.1.0] - 2026-12-31

The first public release of **Oslone** — the standalone launcher for Windows
games on Linux. It is a TypeScript CLI/TUI launcher that runs Windows `.exe`
games through **Proton-GE**.

### Release summary

- Portable single-folder launcher with a scriptable CLI, full-screen inline TUI,
  and native GTK 3 desktop window host.
- Complete game library, Proton-GE runtime manager, prefix manager, launch
  engine, diagnostics, launch history, and process control.
- Optional Steam App ID-based ASCII banner and poster artwork with an isolated
  `ascii-magic` environment and native GTK overlay rendering.
- Pure-black interface with the rose and warm-neutral palette, semantic status
  colours, and a live custom accent picker.
- Self-contained Linux builds for `x86_64` and `arm64`, produced and published
  as draft GitHub Releases with SHA-256 checksums by GitHub Actions.
- 96 automated tests across 23 suites, typechecking, native helper self-test,
  and release workflow validation.

### Added

#### Standalone portable architecture

- Single-folder data model: everything lives under one launcher root, including
  games lookup folder, runtimes, prefixes, configuration, library, caches, logs,
  locks, and compatibility data.
- Root resolution order: `OSLONE_HOME`, then the directory containing the
  portable single executable, then the project root when running from source.
- Default portable directory layout:

  ```text
  <root>/
  ├── oslone                       built single-file executable
  ├── Games/                       default lookup folder
  ├── runtimes/proton/<tag>/       installed GE-Proton runtimes
  ├── prefixes/<name>/             Windows prefixes
  └── data/
      ├── config.json              gamesDir, defaultProton, accentColor
      ├── library.json             games, pins, args, App IDs, statistics
      ├── cache/
      │   ├── proton-releases.json GitHub release feed cache
      │   ├── downloads/           staged runtime archives
      │   ├── window-host/<hash>/  extracted native window helper
      │   └── artwork/<app_id>/    banner.html and poster.html only
      ├── tools/
      │   ├── ascii-venv/          isolated Python venv with ascii-magic 2.7.5
      │   └── render_ascii.py      extracted artwork converter script
      ├── logs/
      │   ├── launches.jsonl       one JSON line per completed launch
      │   └── proton/              optional Proton debug logs
      ├── locks/<prefix>.lock      per-prefix exclusive launch locks
      └── compat/                  STEAM_COMPAT_CLIENT_INSTALL_PATH target
  ```

- No external game-client, library, or platform integration; game files remain
  wherever they are and are never copied or moved by registration.
- Runtime dependencies are bundled into the portable executable; there is no
  Node.js or npm requirement for running a built binary.

#### Game library

- `data/library.json` versioned schema storing game id, display name, absolute
  executable path, prefix name, optional pinned Proton tag, saved arguments,
  optional App ID, added timestamp, last played timestamp, play count, total
  play seconds, and last exit code.
- Atomic JSON writes with schema checks and safe defaults for missing or older
  fields.
- Register standalone Windows `.exe` files from any location with
  `games add <exe>`.
- Path normalization for relative paths, `~`, quoted and drag-and-dropped paths,
  and `file://` URLs.
- Validation that paths exist, are regular files, have an `.exe` extension, and
  are not already registered by canonical path.
- Display-name suggestions derived from the game folder or prettified executable
  filename, including handling of generic names such as `game.exe`,
  `start.exe`, or `launcher.exe`.
- Unique game ids generated as slugs, with numeric suffixes when names collide;
  duplicate display names are rejected unless an explicit unique name is used.
- `games scan [folder]` recursive discovery up to six directory levels with a
  30,000-entry safety budget and symlink skipping.
- Scanner heuristics that down-rank and filter installers, uninstallers,
  redistributables, crash handlers, anti-cheat helpers, and common support
  directories, and score likely entry points by folder match, path depth,
  `binaries`/`win64`/`x64` locations, size, and generic-name penalties.
- Scan results identify recommended and already-registered candidates; the
  interactive checklist pre-selects recommendations, locks registered entries,
  shows relative path and size, and supports keyboard or mouse toggling.
- `games scan --add` registers recommended games without prompting;
  `games scan --json` exposes candidates as JSON.
- `games edit` updates display name, pinned runtime (`default` clears the pin),
  shared prefix binding, saved launch arguments with shell-like quoting, and
  optional App ID (`--app-id ""` clears it).
- Saved arguments are passed on every launch before ad-hoc arguments after `--`.
- `games remove` unregisters an entry without deleting executable files, saves,
  or prefix contents; confirmation prompts protect destructive actions, with
  `--force` for non-interactive use.
- Game resolution by exact id, exact case-insensitive name, then unique
  id/name prefix, with actionable ambiguity errors.
- `games list` and `games list --json` output including runtime, prefix, last
  played status, playtime, and metadata.
- Interactive Library flow with game overview, Manage screen, launch action,
  rename, runtime selection, prefix binding, saved arguments, App ID editing,
  artwork refresh, and library removal.

#### Game scanning and support-file filtering

- Default lookup folder `<root>/Games`, changeable through Settings or
  `settings games-dir`.
- Hidden directories and common support directories are skipped, including
  `$RECYCLE.BIN`, `System Volume Information`, `_CommonRedist`, `DirectX`,
  `DotNet`, `support`, `steamapps`, `node_modules`, and installer/redistributable
  directories.
- Known support executables are skipped, including uninstallers, `vcredist`/
  `vc_redist`, `dxsetup`, `dxwebsetup`, `dotnet`, `oalinst`, `xnafx`,
  Unreal prerequisites, Unity crash handlers, crash reporters, Easy Anti-Cheat
  launchers, Steam reporters, Steamless, `7z`, setup/install helpers, cleanup
  tools, notification helpers, crash dumps, NVIDIA/PhysX helpers, and installer
  entry points.
- Remaining executables are still offered to the user even when not
  recommended; recommendations are grouped per top-level game folder.

#### Proton-GE runtime management

- Browse releases from the official
  `GloriousEggroll/proton-ge-custom` GitHub feed, marked with latest and
  installed state.
- Releases feed cached for 10 minutes in `data/cache/proton-releases.json`;
  `proton available --refresh` bypasses the cache.
- Stale-cache fallback when GitHub is unreachable, plus clear GitHub rate-limit
  guidance.
- `GITHUB_TOKEN` and `GH_TOKEN` support for authenticated GitHub API requests.
- Architecture-aware release parsing for `x86_64` and `aarch64`/`arm64` assets,
  preferring matching architecture archives and `.sha512sum` checksum assets.
- Numeric GE-Proton tag ordering and installed runtime listing in newest-first
  order.
- Release resolution by `latest`, exact tag, or unique suffix such as `11-20`,
  with errors for ambiguous or unavailable versions.
- `proton install [version]` download, verify, unpack, and register pipeline.
- Download streaming to `data/cache/downloads/` with partial `.part` files.
- SHA-512 checksum verification against published `.sha512sum` files when
  available; installs without a published checksum are allowed and reported as
  unverified.
- Strict checksum-file parsing, HTTP/status/content validation, archive
  extraction with system `tar`, hidden staging directories, and atomic move
  into `runtimes/proton/<tag>/`.
- Cleanup of partial downloads, failed staging directories, and malformed
  installs on every failure path.
- First installed runtime automatically becomes the default when no usable
  default exists.
- `proton default <version>` selects the runtime used by games without a pin.
- Per-game runtime pins resolved before the launcher default, with per-launch
  `play --proton` overrides taking highest precedence.
- `proton remove <version>` deletes runtimes; confirmation or `--force` is
  required when games are pinned to them, pinned games fall back to the default,
  and removing the default selects another installed runtime when possible.
- Runtime metadata including installed version, size, default marker, and pinned
  game references, with `proton list --json` and `proton available --json`
  output.

#### Prefix management and locking

- Per-game default prefixes named from the game id, plus shared prefix bindings.
- Prefix name normalization to lowercase directory-safe slugs: accents removed,
  spaces and underscores converted to hyphens, invalid characters stripped,
  duplicate hyphens collapsed, maximum 40 characters, and empty/invalid names
  rejected.
- `prefix list` with initialization state, disk usage, bound games, last Proton
  runtime, and last launch time; `--json` output available.
- `prefix create <name>` creates an empty prefix directory and metadata file.
- `prefix bind <game> <prefix>` points a game at an existing prefix or creates
  a new one.
- Prefix metadata stored in `<prefix>/.oslone.json` with name, creation
  timestamp, last Proton runtime, and last launch timestamp; corrupt metadata is
  repaired safely.
- Prefix initialization detection based on the Wine `pfx` directory.
- Disk usage computed with `du -sk` when available, with a portable JavaScript
  directory walker fallback.
- `prefix reset <name>` deletes Windows drive contents, registry, and logs while
  preserving the prefix directory, metadata, and all game bindings.
- Confirmation guardrails for reset and delete, with `--force` for automation;
  resets and removals are refused while the prefix is locked.
- `prefix remove <name>` deletes a prefix directory; with `--force`, bound games
  are moved to their own per-game prefixes and those replacement prefix folders
  are created.
- Exclusive per-prefix launch locks stored in `data/locks/<prefix>.lock`,
  containing pid, game id, start time, random token, and hostname.
- Automatic stale-lock cleanup for dead local processes, corrupt or
  half-written lock files, and token-checked lock release so a process cannot
  release another launch's lock.
- Launcher lock cleanup on normal exit, launch failure, signal termination, and
  launcher-stopped game shutdown.
- Missing prefix directories are omitted entirely from prefix lists, counts,
  detail screens, and JSON output; deleted prefixes disappear rather than
  showing a placeholder `"not created"` state.

#### Game launching and process lifecycle

- Launch plan resolution: per-launch runtime override, game runtime pin, then
  launcher default runtime; missing runtimes, incomplete runtime scripts, and
  missing executables produce actionable errors.
- Game process launched as:

  ```text
  <runtime>/proton waitforexitandrun <exe> [saved args...] [ad-hoc args...]
  ```

- Working directory set to the game executable's folder.
- Isolated standalone launch environment:

  ```text
  STEAM_COMPAT_CLIENT_INSTALL_PATH = <root>/data/compat
  STEAM_COMPAT_DATA_PATH           = <root>/prefixes/<prefix>
  STEAM_COMPAT_INSTALL_PATH        = <exe folder>
  SteamAppId                       = 0
  SteamGameId                      = 0
  WINEDEBUG                        = -all
  ```

- Inherited `PROTON_LOG` and `PROTON_LOG_DIR` variables are removed unless
  logging is explicitly requested.
- `play --verbose` enables `WINEDEBUG=-all,+debugstr,err+all`.
- `play --proton-log` sets `PROTON_LOG=1` and `PROTON_LOG_DIR` to
  `data/logs/proton/`.
- `play --prefix` overrides the prefix for one launch and creates it if missing.
- `play --dry-run` prints the resolved launch plan without creating locks or
  writing play statistics and logs.
- CLI launches inherit stdin/stdout/stderr so Proton and game console output
  remains visible.
- Interactive launches use detached game stdio so Proton cannot corrupt the
  alternate-screen TUI.
- Exit-code propagation for normal exits and `128 + signal` mapping for signal
  termination.
- Launcher ignores terminal `SIGINT` while a CLI game runs so it can wait for
  Proton to exit, record stats, and clean up locks.
- Launch start updates prefix metadata (`lastProton`, `lastLaunchedAt`) and
  library play count/last-played time.
- Launch completion updates total playtime and last exit code, and appends a
  JSON line to `data/logs/launches.jsonl` with timestamp, game id/name,
  executable, arguments, Proton runtime, prefix, exit code, and duration.
- Telemetry and metadata writes are defensive: logging or stats failures never
  hide game exit or prevent cleanup.

#### Stopping a running game

- `AbortSignal` support in the launch engine and dedicated process groups for
  interactive launches.
- Running-game stop controls: `x`, `q`, `Esc`, `Ctrl+C`, and a clickable
  `x / ctrl+c exit game` footer hint.
- Stopping sends `SIGTERM` to the entire game process group and escalates to
  `SIGKILL` after a 1.5-second grace period when the process does not exit.
- Stopped launches still record playtime and launch log entries, release prefix
  locks, and clean up process handlers.
- In-TUI result summary explicitly reports games stopped from the launcher,
  clean exits, non-zero exit codes, and signal termination, then returns to the
  previous screen with Enter.

#### Interactive terminal interface

- Full-screen alternate-screen TUI with raw keyboard input, full-frame
  rendering, resize redraws, and terminal restoration on normal exit, Ctrl+C,
  and errors.
- Generous margins on all four screen edges with pure-black background painted
  across the terminal width.
- Dashboard with time-aware greeting, accent swatches, runtime/library/prefix
  summary, compact bottom SYSTEM status bar with wrapped inline status pairs,
  and routes for Play, Library, Proton, Prefixes, Settings, and Quit.
- Play picker with poster preview for the highlighted game, missing-artwork
  placeholders, and launch action.
- Library screens for adding games by path, scanning with a checklist, game
  overview, game management, App ID editing, artwork refresh, and removal.
- Proton screens for installing latest or a specific version, choosing a
  default runtime, removing runtimes, and showing download/verification/
  extraction/registration progress.
- Prefix screens for listing, creating, binding, resetting, and deleting
  prefixes, including lock and initialization details.
- Settings screens for changing or resetting the games folder, launching the
  live accent picker, running the system check, and viewing the about screen.
- Shared widgets for selectable menus, text input prompts, confirmations,
  multi-select checklists, scrolling lists, spinner-backed progress, notices,
  error screens, and result/message screens.
- Keyboard controls: arrows and `j`/`k` for movement, Enter to select, Esc to go
  back or cancel, `q` to quit, `y` for confirmations, space to toggle checklist
  items, and typed text in input fields.
- Mouse support using SGR reporting (`1000` + `1006`): click menu rows, toggle
  checklist rows, activate footer hints, click message/result screens to
  continue, and scroll lists with the wheel.
- Invisible hit regions mapped from composed frame geometry so keyboard and
  mouse interaction stay aligned across resizes and layouts.
- Keyboard filtering before key decoding so mouse reports do not interfere with
  ordinary key handling.
- `Ctrl+V` clipboard paste support through the native window host.
- Mouse mode, cursor visibility, and alternate screen are always restored on
  teardown.

#### Native GTK desktop window

- Native GTK 3 + Cairo + Pango window host that runs the same TUI in a PTY so
  the desktop window is independent of the user's terminal emulator.
- Automatic mode chooses the native window when `DISPLAY` or `WAYLAND_DISPLAY`
  is present, even when stdout is not attached to a terminal; headless sessions
  use the inline TUI.
- Mode controls:
  - `--window` forces the native window and reports an error if opening fails.
  - `--tui` forces the inline terminal interface.
  - `OSLONE_WINDOW=1` requests window mode by default.
  - `OSLONE_TUI=1` requests inline TUI mode by default.
  - Automatic window failure falls back to the inline TUI when interactive;
    `--window` and non-interactive runs report the failure.
- Native helper lookup order: explicit helper path / `OSLONE_WINDOW_HELPER`,
  embedded `oslone-window` SEA asset extracted under
  `data/cache/window-host/<sha256-prefix>/`, or `build/oslone-window` in
  source checkouts.
- Helper cache reuse and stale-version pruning; executable permissions applied
  on extraction with atomic rename.
- Detached helper process with `OSLONE_HOME`, `OSLONE_ACCENT`, and
  resolved colour settings passed through the environment.
- 15-second `READY` handshake on stdout; the shell returns once the window is
  shown.
- Child runs the TUI with `--tui` (`process.execPath --tui` for SEA binaries and
  Node loader arguments for source runs) and a PTY with `TERM=xterm-256color`.
- Compact terminal emulator supporting cursor positioning, erase/clear, UTF-8
  and wide glyphs, basic/256-colour/24-bit SGR attributes, mouse mode toggles,
  synchronized-update frames (`?2026h`/`?2026l`), and private launcher OSC
  sequences.
- Pure-black GTK window with custom header bar, Oslone brand label,
  minimised/maximised/closed controls, compact 24px title buttons, and
  theme-independent hover/active styling.
- Window opens at roughly 110×30 character cells and resizes the PTY
  (`TIOCSWINSZ`) live when resized.
- Full keyboard translation including Enter, Escape, Backspace, Tab, arrows,
  Home/End, Page Up/Down, Insert/Delete, function keys, Ctrl/Alt combinations,
  UTF-8 text, and Ctrl+V clipboard paste.
- Mouse press/release/wheel translation to SGR mouse reports when the child
  enables mouse tracking, with pixel-to-cell coordinate mapping.
- Header diamond accent synchronization at startup and live updates through
  `OSC 777;accent=<hex>` while previewing accent colours.
- Native artwork overlays via `OSC 777;art=<slot>;<col>;<row>;<width>;<height>;<base64>`
  with bounded payload limits (2 MiB OSC buffer, 1024 columns/rows, 200,000
  cells), validated binary grids, cached slots, and clear messages
  `OSC 777;art=clear[;<slot>]`.
- Overlay artwork painted in a dedicated 6 px Pango font preserving aspect
  ratio and centring inside the TUI-reserved rectangle; overlays cleared on
  alternate-screen exit, terminal reset, or slot clear.
- Window close sends SIGHUP to the child process group, escalates to SIGKILL if
  needed, and propagates the child exit status.
- Standalone `oslone-window --self-test` parser check requiring no display,
  run during builds.

#### Theme, colour system, and custom accents

- Final 0.1.0 default palette:
  - Canvas: `#000000`
  - Surface/highlight: `#0c0c0e`
  - Border: `#26262b`
  - Text: `#f4f4f5`
  - Soft text: `#a1a1aa`
  - Muted/faint text: `#5c5c66`
  - Accent mint/rose family: `#fb7185`, `#fda4af`, `#be123c`
  - Success: `#34d399`
  - Warning: `#fbbf24`
  - Danger: `#f87171`
  - Info: `#93c5fd`
- Internal 24-bit SGR colour renderer replacing the external `cli-color`
  dependency, with 24-bit foreground/background helpers, grouped truecolour
  output, and plain-text fallback.
- Colour utilities for hex normalization/validation, RGB/HSV conversion,
  lightness adjustment, colour mixing, luminance, contrast ratio, readable swatch
  text, ANSI stripping, and ANSI-aware visible-length/truncation.
- `settings accent <hex>` accepts 3- or 6-digit hex colours with or without `#`,
  stores normalized `#rrggbb` in `config.json` as `accentColor`, and updates the
  accent and pale text family.
- Custom accents derive only the accent and text family; the pure-black canvas,
  neutral borders/surfaces, and semantic status colours remain fixed.
- `settings reset-accent` clears `accentColor` back to the built-in rose
  palette.
- Live in-TUI accent picker with hue strip, saturation/brightness grid, hex
  field, arrow-key shade navigation, `h`/`l` hue movement, `r` reset, Enter
  save, Esc cancel, full mouse support, live preview, and low-contrast warning
  without blocking selection.
- Native GTK header accent synced with configured/default accent; default
  fallback `#fb7185`.
- `--color` forces ANSI colour and `--no-color` disables it; global colour flags
  are recognized before `--` so game arguments are untouched.
- Default colour behaviour: off when stdout is not a TTY or `NO_COLOR` is set;
  in native window mode colour defaults on unless `NO_COLOR` is set; explicit
  flags override the environment.
- Compact visual accent swatches on the dashboard, painted as contiguous
  background cells without printing raw hex codes.

#### Game artwork and App ID handling

- Optional Steam App ID resolution from a valid `steam_appid.txt` beside the
  game `.exe` first, then the App ID saved in `data/library.json`.
- Read-only handling of `steam_appid.txt`: Oslone never creates, writes,
  or modifies it, and works with read-only game folders when the App ID is saved
  in the library.
- BOM-tolerant file parsing, leading-zero normalization, positive numeric App ID
  validation up to 12 digits, and actionable warnings for empty or invalid
  files.
- Invalid file warning falls back to the saved library App ID when present;
  missing artwork never blocks launching.
- Interactive optional App ID prompt when adding a game by path without a valid
  file; folder scans never prompt; game overview and Manage screens allow
  setting, changing, or clearing the saved ID.
- `games artwork <game>` and `games artwork --refresh`, with `--json` output of
  result and cache paths.
- Steam CDN downloads for `header.jpg` banners and `hero_capsule.jpg` posters
  from the shared Steam store asset endpoint.
- Download validation with request timeout, HTTP status checks, content-type
  and content-length checks, streamed size limits (15 MiB image cap), and
  temporary `artwork-work-*` folders under `data/cache/`.
- Guaranteed temporary image and working-directory cleanup on success and
  failure; original Steam images are never cached.
- Isolated Python environment at `data/tools/ascii-venv/` with pinned
  `ascii-magic==2.7.5`; probes existing environment, recreates broken/missing
  environments from system `python3`, never touches system Python packages, and
  supports `OSLONE_PYTHON` for alternate interpreters.
- Bundled/extracted `scripts/render_ascii.py` converter using
  `AsciiArt.from_image(...)` and `to_html_file(..., width_ratio=2)`, generated at
  400 columns for banners and 200 columns for posters.
- `OSLONE_RENDER_SCRIPT` override for development/custom converter paths.
- Cache stores only validated ASCII HTML at
  `data/cache/artwork/<app_id>/banner.html` and `poster.html`, written through
  temporary files with atomic rename and a 16 MiB per-file cap.
- Cache reuse until explicit `--refresh`, missing/corrupt files, App ID changes,
  or stale low-resolution HTML (below 90% of the current column target), which
  is regenerated once.
- TUI artwork provider with cache status, placeholders, detail/status lines,
  spinner-backed loading, non-fatal warnings, and refresh actions.
- Poster rendering in Play, Library, game overview, and Manage screens; wide
  screens use a poster-left/menu-right layout, while narrow/short terminals fall
  back to compact placeholders or plain menus.
- ASCII grid parser for ascii-magic HTML with HTML entity decoding, RGB cells,
  nearest-neighbour aspect-preserving scaling, viewport caching, and responsive
  fitting.
- Inline terminal rendering with grouped 24-bit SGR rows and plain-text
  `NO_COLOR` fallback.
- Full-width launch wait-screen banner above runtime, prefix, executable, and
  elapsed-time lines while the game runs; removed automatically when the game
  exits.
- Native GTK overlay rendering of the same full-resolution grids with a smaller
  dedicated font, while keeping mouse hit regions and layout owned by the TUI.
- Artwork failures or missing Python degrade to placeholders and never block
  game registration, launch, or other library operations.

#### CLI and automation surface

- Commands and subcommands:
  - `oslone` — interactive launcher in native window or inline TUI.
  - `oslone play [game] [--proton <v>] [--prefix <p>] [--verbose] [--proton-log] [--dry-run] [-- args...]`.
  - `oslone games [list|add|scan|edit|remove|artwork]`.
  - `oslone proton [list|available|install|default|remove]`.
  - `oslone prefix [list|create|bind|reset|remove]`.
  - `oslone settings [show|games-dir|reset-games-dir|accent|reset-accent]`.
  - `oslone doctor [--json]`.
  - `oslone version [--json]`.
  - `oslone help [command]`.
- Command aliases: `run` → `play`, `library` → `games`, `runtime`/`runtimes` →
  `proton`, `prefixes`/`prefixs` → `prefix`, `config` → `settings`.
- Subcommand aliases: `ls` → `list`, `rm`/`delete` → `remove`, `new` → `create`.
- Interactive manager launch from `play` with no game, or `games`/`proton`/
  `prefix`/`settings` with no subcommand in a terminal; non-interactive shells
  default to list/show output where appropriate.
- `--help` on every command/subcommand and `oslone help <topic>` with
  styled terminal help pages.
- Global options `--window`, `--tui`, `--color`, `--no-color`, `-h`/`--help`,
  with `--` passthrough preserving game arguments.
- `--json` output support for library, game artwork, Proton lists/releases,
  prefix metadata, settings, doctor, and version.
- Legacy `--version`/`-V` support.
- Graceful `EPIPE` handling for piped output such as `| head`, exiting quietly.
- Friendly error formatting with hints for common fixes and non-zero exit codes
  for failed operations and doctor failures.
- Debug fallback diagnostics when `OSLONE_DEBUG` is set and automatic
  window mode falls back to the terminal.

#### Settings, configuration, and diagnostics

- `data/config.json` versioned configuration storing `gamesDir`,
  `defaultProton`, and optional `accentColor`.
- `settings show [--json]` printing root, lookup folder, default Proton,
  accent, and library summary.
- `settings games-dir <path>` creates missing folders, validates directory and
  write access, expands `~`, and saves the new lookup folder without moving or
  breaking existing registered games.
- `settings reset-games-dir` restores `<root>/Games`.
- `settings accent <hex>` and `settings reset-accent` manage the accent colour
  setting.
- Interactive Settings screen with current root/folder/runtime/accent/library/
  prefix/config summary and actions for games folder, accent picker, system
  check, and about.
- `doctor` local, read-only checks with `ok`/`warn`/`fail` statuses, summary
  counts, and optional hints covering:
  - Linux platform and CPU architecture support.
  - `tar` availability (failure if missing).
  - `du` availability with fallback warning.
  - GPU `/dev/dri/renderD*` render-node detection.
  - Games folder existence and writability.
  - Artwork converter venv readiness or system Python `venv`/`ensurepip`
    availability.
  - Installed Proton runtimes, missing default, and no-default warnings.
  - Library empty state, missing executable detection, and game counts.
  - Prefix count on disk and free space on the root filesystem.
- Doctor `--json` output with `ok`, `summary`, and `checks`.
- Supported user environment variables:
  - `OSLONE_HOME` — isolated launcher root.
  - `OSLONE_TUI=1` — prefer inline TUI.
  - `OSLONE_WINDOW=1` — request native window.
  - `OSLONE_PYTHON` — alternate Python interpreter for the artwork venv.
  - `OSLONE_RENDER_SCRIPT` — alternate artwork converter script.
  - `OSLONE_WINDOW_HELPER` — explicit native window helper binary.
  - `OSLONE_DEBUG` — print window-host fallback diagnostics.
  - `OSLONE_ACCENT` / `OSLONE_WINDOW_HOST` — internal window-host
    accent and overlay-host coordination.
  - `GITHUB_TOKEN` / `GH_TOKEN` — authenticated GitHub API requests.
  - `NO_COLOR` — disable ANSI/TUI colour.
  - `DISPLAY` / `WAYLAND_DISPLAY` — graphical session detection.

#### Diagnostics, logs, and metadata files

- Launch history in `data/logs/launches.jsonl` with one completed launch per
  line.
- Optional Proton logs in `data/logs/proton/` when `--proton-log` is used.
- Prefix metadata in `prefixes/<name>/.oslone.json`.
- Proton feed cache in `data/cache/proton-releases.json`.
- Runtime downloads staged under `data/cache/downloads/`.
- Embedded window helper cached under `data/cache/window-host/<digest>/`.
- Artwork HTML cache under `data/cache/artwork/<app_id>/`.
- Atomic writes for config, library, prefix metadata, and artwork cache files.
- Defensive handling of corrupt lock files, corrupt prefix metadata, missing
  library executables, missing runtimes, and failed optional telemetry writes.

#### Packaging, build pipeline, and release automation

- `npm run build` pipeline:
  1. Compiles the GTK 3/Cairo/Pango window host from `native/window.c` with
     `cc -O2 -std=c11` and runs `oslone-window --self-test`.
  2. Bundles `src/index.ts` with esbuild as CommonJS targeting Node 22.
  3. Creates a Node Single Executable Application blob with the native helper
     embedded as `oslone-window` and the Python converter embedded as
     `oslone-render-ascii`.
  4. Copies the running Node binary to a temporary output and injects the SEA
     blob with `postject`.
  5. Atomically renames the finished executable to `./oslone` so a running
     launcher does not block rebuilds with `ETXTBSY`.
- Single-file portable executable runs without Node or npm; GTK 3 runtime
  libraries are needed only for the native window, and Python 3 only for
  optional artwork on first use.
- Development scripts for `npm run dev`, `npm run typecheck`, `npm test`,
  `npm run check`, and `npm run build`.
- Node.js 22+ build requirement (developed and tested on Node 24).
- GitHub Actions release workflow triggered by `v*` tags and manual
  `workflow_dispatch` with optional tag input defaulting to
  `v<package.json version>`.
- Matrix release builds on GitHub-hosted Ubuntu 24.04 x86_64 and Ubuntu 24.04
  ARM64 runners with matching Node.js architectures.
- Each release job installs GTK/Cairo/Pango build dependencies, runs `npm ci`,
  runs typecheck and tests, builds the portable executable, verifies
  `./oslone version`, and uploads architecture-named artifacts.
- Release artifacts:
  - `oslone-linux-x86_64` and `oslone-linux-x86_64.sha256`
  - `oslone-linux-arm64` and `oslone-linux-arm64.sha256`
- Release job downloads both artifact sets, creates a **draft** GitHub Release
  using notes from `docs/release-notes/<tag>.md`, uploads assets, and prints
  release details.
- Re-running the workflow for an existing draft updates its assets and notes;
  the workflow refuses to overwrite an already published release.
- Release tag validation requiring the `v` prefix followed by a version number.
- Documentation including `README.md`, `docs/architecture.md`, `agent.md`, and
  in-CLI help topics covering usage, folder layout, launch environment,
  artwork pipeline, native host architecture, build/release flow, and tests.

#### Tests and verification

- Node.js built-in test runner via `tsx`, with 96 tests across 23 suites.
- Coverage areas:
  - App ID normalization, read-only `steam_appid.txt` parsing, precedence, and
    library persistence.
  - Artwork URL templates, cache paths, download validation, temp cleanup,
    failure cleanup, stale-cache detection, isolated venv creation/repair, and
    converter script resolution.
  - ASCII HTML parsing, entity decoding, scaling, viewport fitting, grouped SGR
    rendering, plain fallback, and corrupt/missing cache handling.
  - Interactive App ID prompts and repository/library persistence.
  - Artwork layout in menus, placeholders, small terminal degradation, and
    native overlay frame generation.
  - Native GTK artwork grid encoding, OSC sequence bounds, and overlay geometry.
  - Launch wait screen banner inline/native rendering and stopping a held game
    process with cleanup and stopped summary.
  - End-to-end CLI flows for help/version, games folder changes, accent changes,
    library add/scan/edit/list/remove, App IDs and artwork status, Proton
    management, prefixes and destructive confirmations, game launching and exit
    codes, doctor output, `--` passthrough, and window/TUI mode routing.
  - Hex colour helpers, contrast, ANSI stripping/truncation.
  - Config persistence and validation, accent reset, games folder changes.
  - Library registration, duplicate detection, name suggestions, scan
    heuristics, runtime pins, saved args, edits, App ID persistence.
  - Prefix naming, creation, inspection, deletion/rebinding, missing-prefix
    hiding, exclusive locks, stale lock cleanup, and metadata updates.
  - Proton payload parsing, architecture/checksum asset selection, release
    queries, strict checksum parsing, feed caching/stale fallback, install/
    verify/extract/register lifecycle, checksum mismatch and malformed archive
    cleanup, and runtime removal/rebinding.
  - Launch plan environment, cwd, args, exit propagation, signal handling, process
    group stop and force-kill escalation, dry-run no-side-effects, per-launch
    overrides, prefix-lock refusal, and missing runtime/executable errors.
  - Theme palette and semantic colours, derived accents, swatch painting,
    screen margins, static block indentation, mouse region geometry, and
    mouse/wheel/key classification.
  - Argument parsing, shell-like argument splitting, path cleanup, formatting,
    and GE-Proton tag ordering.
  - Native window host graphical-session detection, helper extraction/cache
    pruning, override/missing helper errors, launch handshake, colour forwarding,
    early-exit/timeout failures, and `NO_COLOR` handling.

### Changed

- Final default UI palette is the rose accent with warm-neutral greys; earlier
  experimental neon, cool-blue, and xterm-256 palettes plus the experimental
  ASCII wordmark/emblem were removed before release and are not part of 0.1.0.
- The UI colour layer now uses internal 24-bit SGR output instead of the
  external `cli-color` dependency.
- Custom accent colours change only the accent and pale text family; pure-black
  canvas, neutral borders/surfaces, and semantic status colours stay fixed.
- The home screen’s SYSTEM information moved into a compact full-width bottom
  bar with wrapped inline status pairs.
- Launcher-owned compatibility data and environment now use `data/compat`
  instead of `data/fakesteam`; user-facing UI copy, help, and docs no longer
  reference Steam except for optional App ID/artwork compatibility.
- Prefix listings and details hide missing/deleted prefix directories instead
  of showing a `"not created"` state or counting them in prefix totals.
- `npm run build` writes through a temporary file and renames atomically to
  avoid `ETXTBSY` when rebuilding while Oslone is running.
- Running-game screen hint explicitly lists `x / ctrl+c exit game` so Ctrl+C is
  documented alongside the `x` key and clickable hint.
- Launch wait screen tests reset colour state per test so they do not depend on
  ambient `NO_COLOR` or inherited terminal colour configuration.
- Native window title buttons use a private compact style so desktop themes
  cannot replace hover/active states with oversized theme imagery.

### Fixed

- Missing prefix directories are no longer shown in prefix lists, counts, JSON
  output, or detail screens, and open prefix detail views close safely if the
  prefix disappears.
- Running-game hint now lists Ctrl+C as an exit-game control.
- Launch wait screen test failure under CI environments where `NO_COLOR` is
  unset and TUI output contains ANSI styling.
- Native window close-button hover/focus styling no longer expands or changes
  size under desktop themes such as Breeze.
- Stale lock files from dead processes or corrupted lock contents are cleaned
  automatically instead of blocking future launches.
- Broken or missing ascii-magic virtual environments are recreated
  automatically and do not affect normal game launching.
- Partial runtime downloads, failed checksum verification, malformed archive
  extraction, and failed artwork conversion clean up temporary files instead of
  leaving cache or staging debris.
- Library and metadata writes are resilient: malformed older entries are
  filtered/defaulted, missing library executables are reported without crashing
  other commands, and optional logging/statistics failures never interfere with
  launches or lock cleanup.

### Removed

- Removed the external `cli-color` runtime dependency in favour of the internal
  colour/SGR implementation.
- Removed experimental ASCII wordmark/emblem and superseded palette variants
  from the shipped interface.
- Removed `"Steam"` wording from user-facing UI, help text, and documentation
  outside optional Steam App ID/artwork compatibility.
- Removed placeholder display of non-existent prefixes.

### Release artifacts and requirements

- Portable Linux binaries:
  - `oslone-linux-x86_64`
  - `oslone-linux-arm64`
- SHA-256 checksum files accompany each binary.
- Linux `x86_64` or `aarch64`/`arm64` release builds; GE-Proton compatibility
  depends on the corresponding runtime archive published by the Proton-GE
  project.
- Runtime tools: `tar` for extracting Proton archives; `du`/`df` for disk
  reporting (with `du` fallback when missing).
- Native window: GTK 3, Cairo, and Pango runtime libraries. The inline TUI works
  with `--tui` where no graphical session or GTK runtime is available.
- Optional artwork: Python 3 with the `venv` module and network access to PyPI
  on first conversion, plus access to the Steam image CDN. Missing Python or
  network access only hides artwork.
- Build from source: Node.js 22+ (tested on Node 24), npm, C compiler,
  `pkg-config`, and GTK 3/Cairo/Pango development headers.

[0.1.0]: https://github.com/shobhit747/Oslone/releases/tag/v0.1.0
