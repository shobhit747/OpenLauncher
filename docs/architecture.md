# OpenLauncher architecture

OpenLauncher is a single-folder, standalone launcher for Windows `.exe` games on
Linux. It uses Proton-GE directly, never talks to Steam, and keeps all state under
one root directory.

## Layout

```
<root>/
├── openlauncher                 portable single-file executable (built, gitignored)
├── Games/                       default lookup folder for standalone games
├── runtimes/
│   └── proton/
│       └── GE-Proton11-20/      downloaded runtime (contains `proton`)
├── prefixes/
│   └── <name>/                  Windows prefix (STEAM_COMPAT_DATA_PATH)
└── data/
    ├── config.json              games folder, default Proton runtime
    ├── library.json             registered games and their settings
    ├── cache/
    │   ├── proton-releases.json GitHub release list cache (10 minute TTL)
    │   └── downloads/           staged archives during install
    ├── logs/
    │   ├── launches.jsonl       one JSON line per completed launch
    │   └── proton/              optional Proton debug logs
    ├── locks/                   per-prefix lock files
    └── fakesteam/               STEAM_COMPAT_CLIENT_INSTALL_PATH target
```

The root is resolved in this order:

1. `OPENLAUNCHER_HOME` (isolated setups and tests)
2. the directory containing the portable SEA executable
3. the project root when running from source with `tsx`

## Source map

- `src/index.ts` — executable entry point, EPIPE handling, interactive handoff.
- `src/cli.ts` — argument parsing and all subcommands (`play`, `games`, `proton`,
  `prefix`, `settings`, `doctor`, `help`, `version`).
- `src/core/` — storage and logic with no UI dependencies:
  - `paths.ts` — root detection and folder layout.
  - `config.ts` — `data/config.json`, games folder changes.
  - `library.ts` — library entries, `.exe` scan heuristics, add/edit/remove.
  - `prefix-store.ts` — prefix folders, metadata, initialization detection.
  - `prefixes.ts` — create/bind/reset/delete, exclusive launch locks.
  - `proton.ts` — GitHub release feed, downloading, SHA-512 verification, tar
    extraction, runtime install/remove/default selection.
  - `runner.ts` — launch plan, environment, spawning, stats, exit codes.
  - `doctor.ts` — local checks for tools, GPU node, folders, runtimes.
  - `util.ts` — path expansion, argument splitting, formatting, tag comparison.
- `src/ui/` — `cli-color` CLI renderers and a custom alternate-screen TUI:
  - `theme.ts`, `static.ts`, `help.ts` — palette and non-interactive output.
  - `terminal.ts`, `widgets.ts`, `screen-kit.ts` — raw-mode event loop, menus,
    prompts, multi-select checklists, scrolling, resize handling, and SGR mouse
    reporting filtered into wheel/click events with invisible hit regions.
  - `home-screen.ts`, `library-screen.ts`, `proton-screen.ts`,
    `prefix-screen.ts`, `settings-screen.ts`, `launch-flow.ts`, `interactive.ts`
    — interactive screens and routing.
- `scripts/build.mjs` — esbuild bundle → Node SEA blob → `postject` injection into
  a copy of portable Node at `./openlauncher`.

## Launch model

`buildLaunchPlan` resolves the runtime (`--proton` → game pin → default), ensures
the prefix directory exists, and prepares an isolated environment:

```
cwd = directory of the game .exe
STEAM_COMPAT_CLIENT_INSTALL_PATH = <root>/data/fakesteam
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

While a game runs, OpenLauncher holds an exclusive lock file in `data/locks/` for
the prefix (stale locks from dead processes are cleaned up). On exit it propagates
the game's exit code (128 + signal number when killed by a signal), updates play
count/time in the library, records the launch in `data/logs/launches.jsonl`, and
releases the lock.

CLI launches inherit the terminal so the Proton/game console output stays visible.
Interactive TUI launches keep the alternate screen active instead: `launchGame`
is called with `stdio: 'ignore'`, a live in-TUI running frame repaints an elapsed
clock until the child exits, and an in-TUI result summary replaces the old
terminal handoff and canonical-mode Enter prompt. The TUI palette is pure black
(xterm `16`) with blush `218`, rose `224`, and cream `230` accents, and every
full-screen and static layout keeps a margin around the outer screen edges.
Mouse support uses SGR reporting (`1000` + `1006`) enabled with the alternate
screen and disabled on leave; raw input is filtered before keypress decoding so
keyboard handling is unchanged, while widgets expose invisible hit regions for
menu rows, checklist items, and footer hints.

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

`scripts/build.mjs` bundles `src/index.ts` with esbuild (CommonJS, Node target),
generates a SEA preparation blob with `node --experimental-sea-config`, copies the
running Node binary to `./openlauncher`, and injects the blob with `postject`.
The resulting executable runs on Linux without Node or npm installed.
