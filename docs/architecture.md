# Oslone architecture

Oslone is a single-folder, standalone launcher for Windows `.exe` games on
Linux. It uses Proton-GE directly and keeps all state under one root directory.

See the [README](../README.md) for the project overview, [usage.md](usage.md)
for the user guide, and [development.md](development.md) for local build,
testing, and release workflows.

## Layout

```
<root>/
├── oslone                       portable single-file executable (built, gitignored)
├── Games/                       default lookup folder for standalone games
├── runtimes/
│   └── proton/
│       └── GE-Proton11-20/      downloaded runtime (contains `proton`)
├── prefixes/
│   └── <name>/                  Windows prefix (STEAM_COMPAT_DATA_PATH)
└── data/
    ├── config.json              games folder, default Proton runtime
    ├── library.json             registered games and their settings
    ├── root.json                last known launcher root for relocation
    ├── cache/
    │   ├── proton-releases.json GitHub release list cache (10 minute TTL)
    │   ├── downloads/           staged archives during install
    │   ├── window-host/<hash>/  extracted copy of the embedded GTK window host
    │   └── artwork/<app_id>/    cached banner.html + poster.html only
    ├── tools/
    │   ├── ascii-venv/          isolated Python venv with pinned ascii-magic
    │   └── render_ascii.py      extracted converter script (SEA asset)
    ├── logs/
    │   ├── launches.jsonl       one JSON line per completed launch
    │   └── proton/              optional Proton debug logs
    ├── locks/                   per-prefix lock files
    └── compat/                  STEAM_COMPAT_CLIENT_INSTALL_PATH target
```

The root is resolved in this order:

1. `OSLONE_HOME` (isolated setups and tests)
2. the directory containing the portable SEA executable
3. the project root when running from source with `tsx`

On every startup that resolves a data root, `resolveAppPaths` compares the
current root with `data/root.json`. If the folder was moved, it rebases absolute
`data/config.json` → `gamesDir` and `data/library.json` → `games[].exe` paths
that lived under the old root to the equivalent path under the new root, leaving
external paths, other fields, and metadata untouched. The library is written
first, then config, and `root.json` is updated last; invalid or unreadable JSON
keeps the old marker so the migration retries after the file is fixed.
Generated files such as `prefixes/*/config_info`, `data/tools/ascii-venv/`, and
historical launch logs are not rewritten.

## Source map

- `src/index.ts` — executable entry point, EPIPE handling, interactive handoff.
- `src/cli.ts` — argument parsing and all subcommands (`play`, `games`, `proton`,
  `prefix`, `settings`, `doctor`, `help`, `version`).
- `src/core/` — storage and logic with no UI dependencies:
  - `paths.ts` — root detection and folder layout.
  - `root-migration.ts` — root marker, relocation detection, and stored-path rebasing.
  - `config.ts` — `data/config.json`, games folder changes.
  - `library.ts` — library entries, `.exe` scan heuristics, add/edit/remove, App ID persistence.
  - `appid.ts` — numeric App ID normalization/validation and read-only `steam_appid.txt` resolution.
  - `artwork.ts` — Steam CDN image URLs, download validation, temporary work
    folders, isolated ascii-magic venv setup, converter script extraction, and
    atomic ASCII HTML cache writes.
  - `prefix-store.ts` — prefix folders, metadata, initialization detection.
  - `prefixes.ts` — create/bind/reset/delete, exclusive launch locks.
  - `proton.ts` — GitHub release feed, downloading, SHA-512 verification, tar
    extraction, runtime install/remove/default selection.
  - `runner.ts` — launch plan, environment, spawning, stats, exit codes.
  - `doctor.ts` — local checks for tools, GPU node, folders, runtimes.
  - `util.ts` — path expansion, argument splitting, formatting, tag comparison.
- `src/ui/` — ANSI/truecolour CLI renderers and a custom alternate-screen TUI:
  - `theme.ts`, `static.ts`, `help.ts` — palette, 24-bit SGR formatting, and
    non-interactive output.
  - `accent-picker.ts` — live in-TUI hex/HSV picker with a hue strip,
    saturation/brightness grid, typeable hex field, clickable regions, and
    low-contrast warning.
  - `terminal.ts`, `widgets.ts`, `screen-kit.ts` — raw-mode event loop, menus,
    prompts, multi-select checklists, scrolling, resize handling, and SGR mouse
    reporting filtered into wheel/click events with invisible hit regions.
  - `home-screen.ts`, `library-screen.ts`, `proton-screen.ts`,
    `prefix-screen.ts`, `settings-screen.ts`, `launch-flow.ts`, `interactive.ts`
    — interactive screens and routing.
  - `ascii-art.ts` — parse ascii-magic HTML into a truecolor cell grid,
    nearest-neighbour aspect-preserving fit, grouped 24-bit SGR rendering, plain
    `NO_COLOR` fallback, and viewport-size render caching.
  - `artwork-ui.ts`, `artwork-actions.ts` — artwork providers/placeholders,
    status lines, App ID flows, and spinner-backed loading for TUI screens.
  - `window-host.ts` — graphical-session detection, helper lookup/extraction,
    detached helper launch with a `READY` handshake, and fallback results.
- `native/window.c` — the GTK 3 + Cairo + Pango window host: a small terminal
  emulator (cell grid, SGR basic/256-colour/truecolour attributes, sync frames,
  mouse modes), renderer, input translator, header accent sync, and PTY child
  lifecycle.
- `scripts/render_ascii.py` — converts a downloaded image to ascii-magic HTML
  (`AsciiArt.from_image(...)` + `to_html_file(..., columns=..., width_ratio=2)`).
- `scripts/build.mjs` — compile the window host → esbuild bundle → Node SEA blob
  with the helper and converter script embedded as assets → `postject` injection
  into a copy of portable Node at `./oslone`.

## Launch model

`buildLaunchPlan` resolves the runtime (`--proton` → game pin → default), ensures
the prefix directory exists, and prepares an isolated environment:

```
cwd = directory of the game .exe
STEAM_COMPAT_CLIENT_INSTALL_PATH = <root>/data/compat
STEAM_COMPAT_DATA_PATH           = <root>/prefixes/<prefix>
STEAM_COMPAT_INSTALL_PATH        = directory of the game .exe
SteamAppId                       = 0
SteamGameId                      = 0
WINEDEBUG                        = -all   (or -all,+debugstr,err+all with --verbose)
PROTON_LOG/PROTON_LOG_DIR        removed unless --proton-log is passed
```

The launch command is:

```
<root>/runtimes/proton/<tag>/proton waitforexitandrun <exe> [saved args...] [extra args...]
```

Arguments after `--` are passed to the game; arguments saved on the library entry
come first. `PROTON_LOG=1` writes Proton logs under `data/logs/proton/`.

While a game runs, Oslone holds an exclusive lock file in `data/locks/` for
the prefix (stale locks from dead processes are cleaned up). On exit it propagates
the game's exit code (128 + signal number when killed by a signal), updates play
count/time in the library, records the launch in `data/logs/launches.jsonl`, and
releases the lock.

CLI launches inherit the terminal so the Proton/game console output stays visible.
Interactive TUI launches keep the alternate screen active instead: `launchGame`
is called with `stdio: 'ignore'` and an `AbortSignal`, the game starts in its own
process group, a live in-TUI running frame shows the full-width banner and
repaints an elapsed clock while the child runs, and an in-TUI result summary
replaces the old terminal handoff and canonical-mode Enter prompt. Pressing `x`
or `Ctrl+C` (or clicking the footer hint) aborts the signal, which sends SIGTERM to the
game's process group and escalates to SIGKILL after a grace period; the summary
then reports that the game was stopped from the launcher. The TUI palette is pure black
(`#000000`) with rose `#fb7185` / `#fda4af` / `#be123c` accents, warm-neutral
greys (`#f4f4f5`, `#a1a1aa`, `#5c5c66`, `#26262b`, `#0c0c0e`), and semantic
success `#34d399`, warning `#fbbf24`, danger `#f87171`, and info `#93c5fd`
colours by default, emitted as 24-bit SGR colours. A custom accent stored in
`data/config.json` (`accentColor`) drives `derivePalette()`: the accent and pale
text family are mixed from the chosen hue while the canvas, neutral grays,
surfaces, borders, and semantic status colours remain fixed. Every full-screen
and static layout keeps a margin around the outer screen edges.
Mouse support uses SGR reporting (`1000` + `1006`) enabled with the alternate
screen and disabled on leave; raw input is filtered before keypress decoding so
keyboard handling is unchanged, while widgets expose invisible hit regions for
menu rows, checklist items, and footer hints.

## Artwork pipeline

Game artwork is optional and entirely non-blocking; no launch path depends on it.

1. **App ID resolution** (`src/core/appid.ts`): a valid numeric `steam_appid.txt`
   beside the `.exe` wins, then the App ID saved in `data/library.json`, then an
   optional interactive prompt. `steam_appid.txt` is only read, never created or
   modified, so read-only game folders work once the ID is saved in the library.
   An invalid file produces a warning and falls back to the saved ID (or marks
   artwork missing). Folder scans never prompt; adding a game by path offers an
   optional prompt only when no valid file exists; the game overview and Manage
   screen offer an App ID action at any time.
2. **Download** (`src/core/artwork.ts`): `header.jpg` (banner) and
   `hero_capsule.jpg` (poster) are fetched from
   `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/<app_id>/`
   with timeout, HTTP status, content-type, content-length, and streamed size
   limits. Images are written only to a temporary `artwork-work-*` folder under
   `data/cache/` and are always deleted, including on failure.
3. **Conversion**: `ensureAsciiVenv` probes `data/tools/ascii-venv/bin/python`
   and, when missing or broken, creates a fresh venv from system `python3` and
   installs pinned `ascii-magic==2.7.5` into it (never system site-packages;
   `OSLONE_PYTHON` can point at an alternate system interpreter).
   `resolveRenderScript` uses the `oslone-render-ascii` SEA asset extracted
   under `data/tools/render_ascii.py` (or `scripts/render_ascii.py` in a source
   checkout). The converter runs the banner at `columns=400` and the poster at
   `columns=200` with `width_ratio=2` and emits HTML matching
   `AsciiArt.from_image(...)`.
4. **Cache** (`data/cache/artwork/<app_id>/banner.html` and `poster.html`): only
   validated ASCII HTML is cached, written via a temporary file and atomic
   rename. Images and metadata are never cached. Existing valid HTML is reused
   until `--refresh`, corruption/missing files, an App ID change, or a cached
   width far below the current column target (stale low-resolution artwork is
   regenerated once).
5. **Rendering** (`src/ui/ascii-art.ts`, `artwork-ui.ts`, `art-overlay.ts`):
   cached HTML is parsed into a cell grid and scaled responsively. `selectMenu`
   shows a poster-left / menu-right layout on wide screens (at least 64 columns
   and 12 body rows), a compact placeholder when art is missing, and degrades to
   the plain menu on small terminals. The in-TUI launch wait screen shows a
   full-width banner above the running status while the game runs, with an
   `x / ctrl+c exit game` hint to stop the game from the launcher. Inline
   terminals use grouped 24-bit SGR with a plain fallback when colour is
   disabled. In the native GTK window with colour enabled, the TUI reserves the
   poster or banner rectangle with spaces, computes the fitted size, and sends
   the full-resolution grid over a private
   `OSC 777;art=<slot>;<col>;<row>;<width>;<height>;<base64>` message (binary
   header `u16 columns, u16 rows`, then `r,g,b,ascii` per cell).
   The helper validates and caches the grid, paints it with a smaller dedicated
   Pango font fitted to the reserved rectangle, and clears a slot when the TUI
   leaves an art screen or sends `OSC 777;art=clear[;<slot>]`. Resizes and
   screen changes re-emit only when the overlay position, size, or grid changes.
   Mouse hit regions and layout remain owned by the TUI. Rendering reads only
   the cached HTML; TUI auto-loading and refresh use the shared spinner with
   non-fatal warnings.

## Native window host

When launched with no command, Oslone chooses its interactive mode:

- `--window` forces the native window and reports an error if opening fails.
- `--tui` (or `OSLONE_TUI=1`) forces the inline terminal interface.
- `OSLONE_WINDOW=1` requests the native window like `--window`.
- Otherwise, a graphical session (`DISPLAY` or `WAYLAND_DISPLAY`) selects the
  window even if stdout is not a TTY; no display selects the inline TUI.
- In automatic mode, a failed window launch falls back to the inline TUI when
  stdin and stdout are terminals; otherwise the failure is reported.

The host (`src/ui/window-host.ts`) locates the helper (`OSLONE_WINDOW_HELPER`,
then the embedded `oslone-window` SEA asset extracted to
`data/cache/window-host/<digest>/`, then `build/oslone-window` in source
checkouts), spawns it detached with `OSLONE_HOME`, `OSLONE_ACCENT` (the
configured accent or the rose default), and the resolved `NO_COLOR` setting,
and waits up to 15 seconds for `READY` on stdout. The child also emits an
`OSC 777;accent=<hex>` sequence when the accent changes, which the helper uses
to repaint its header diamond live while the picker previews colours. The helper
re-executes Oslone with `--tui`: SEA binaries run `process.execPath --tui`,
while source runs reuse the current Node loader arguments and entry point. It
sets `TERM=xterm-256color` and turns off `OPOST` in the PTY child so the TUI's
`\r\n` sequences arrive unchanged.

Inside the helper, `forkpty` runs the TUI as a child process. PTY output is fed
to a compact terminal emulator that understands cursor positioning, erase and
clear, SGR basic/256-colour/24-bit truecolour attributes, UTF-8 (including wide
glyphs), mouse mode toggles, the accent and artwork overlay OSC sequences
(`OSC 777;accent=` / `OSC 777;art=`, buffered up to 2 MiB), and
synchronized-update frames (`?2026h` / `?2026l`), which defer painting until a
complete frame is available. The grid is painted with Cairo and Pango on a
pure-black surface using the same 24-bit colours as the TUI, with a fallback
xterm-256 palette for children that emit indexed colours. Artwork overlays are
decoded to a validated binary grid, cached per slot, and painted after the text
grid with a 6 px Pango font fitted (preserving aspect ratio and centring) inside
the reserved cell rectangle. Leaving the alternate screen, `ESC c`, or slot
clears remove overlays. The GTK window uses a custom pure-black header bar, opens
at roughly 110 × 30 cells, and resizes the PTY (`TIOCSWINSZ`) to match the new
grid.

Keyboard events are translated to the terminal sequences the TUI already reads
(Enter, Escape, Backspace, Tab, arrows, Home/End, Page Up/Down, Insert/Delete,
function keys, Ctrl/Alt combinations, UTF-8 text, Ctrl+V clipboard paste). Mouse
presses, releases, and wheel events become SGR mouse reports when the child has
enabled both `1000` and `1006` tracking, with window pixels mapped back to the
grid origin. The helper prints `READY` once the window is shown and PTY output
has arrived, then redirects stdout to `/dev/null`. Closing the window sends
`SIGHUP` to the child process group, escalates to `SIGKILL` if needed, and the
helper exits with the child's status.

The helper is compiled from `native/window.c` by `npm run build`
(`cc -O2 -std=c11` with `pkg-config` flags for `gtk+-3.0`, `cairo`, and
`pangocairo`, plus `-lutil`). Build verifies `oslone-window --self-test`,
which exercises the parser without a display, then embeds the binary in the SEA
asset table.

## Proton-GE installation

Runtimes come from the GitHub releases API for
`GloriousEggroll/proton-ge-custom`. The feed is cached for 10 minutes; if GitHub
is unreachable, a cached list is used as a stale fallback. Release assets are
chosen for the current architecture (`x86_64` or `aarch64`), preferring an
architecture-specific archive and matching `.sha512sum` asset when provided.

An install downloads to `data/cache/downloads/`, hashes the streamed bytes with
SHA-512 and compares against the published checksum when available, unpacks with
system `tar`, then moves the extracted runtime from a hidden staging folder into
`runtimes/proton/<tag>/`. Failures clean up partial files. The first installed
runtime becomes the default when no usable default exists.

Set `GITHUB_TOKEN` (or `GH_TOKEN`) to authenticate GitHub API requests.

## Build

`scripts/build.mjs` compiles `native/window.c` into `build/oslone-window`
and runs its `--self-test`, bundles `src/index.ts` with esbuild (CommonJS, Node
target), generates a SEA preparation blob with `node --experimental-sea-config`
including the helper as the `oslone-window` asset and
`scripts/render_ascii.py` as the `oslone-render-ascii` asset, copies the
running Node binary to `./oslone`, and injects the blob with `postject`.
The resulting executable runs on Linux without Node or npm installed; the GTK
3/Cairo/Pango runtime libraries are still needed when opening the native window,
and Python 3 with `venv` is needed on first use only for optional artwork. See
[development.md](development.md) for local commands, CI, and release automation.
