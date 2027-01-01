# Oslone

![Oslone — The standalone launcher for Windows games on Linux](docs/assets/oslone-banner.svg)

[![Latest release](https://img.shields.io/github/v/release/shobhit747/Oslone?label=release)](https://github.com/shobhit747/Oslone/releases/latest)
[![Tests](https://img.shields.io/github/actions/workflow/status/shobhit747/Oslone/ci.yml?branch=main&label=tests)](https://github.com/shobhit747/Oslone/actions/workflows/ci.yml)

Oslone is a portable CLI and full-screen terminal launcher for running Windows
`.exe` games through **Proton-GE**. Game files stay wherever they are; Oslone
tracks paths, manages Proton runtimes and isolated Windows prefixes, and
launches games directly.

- **Portable single-folder layout** — games, runtimes, prefixes, settings, logs,
  and caches live under one root directory.
- **Interactive TUI + native window + scriptable CLI** — a pure-black terminal
  interface with rose accents, an optional desktop window, and commands for
  scripts and non-TTY shells.
- **Proton-GE manager** — browse, download, SHA-512 verify, install, pin, and
  remove GE-Proton builds.
- **Prefix management** — per-game or shared prefixes with exclusive launch locks
  and safe cleanup.
- **Bring your own games** — register an `.exe` directly or scan the built-in
  `Games/` lookup folder.
- **Optional artwork** — ASCII posters and launch banners from Steam App IDs,
  rendered inline or at high resolution in the native window.
- **Self-contained executable** — `./oslone` embeds Node; no Node.js or npm is
  needed to run the portable binary.

![Oslone native window demo: browsing the main menu](docs/assets/oslone-demo.gif)

## Quick start

Download the latest published Linux binary and its checksum from
[Releases](https://github.com/shobhit747/Oslone/releases/latest):

- `oslone-linux-x86_64` and `oslone-linux-x86_64.sha256`
- `oslone-linux-arm64` and `oslone-linux-arm64.sha256`

Verify and run (use the `arm64` files on ARM systems):

```sh
sha256sum -c oslone-linux-x86_64.sha256
chmod +x oslone-linux-x86_64
./oslone-linux-x86_64
```

Typical first run:

1. Open **PROTON → Install latest runtime**.
2. Put games under `Games/`, or use **LIBRARY → Add game by path** or
   **Scan games folder**.
3. Open **PLAY**, choose a game, and press Enter.
4. Press `q` or close the window to quit. Run `doctor` if something looks wrong.

The examples below assume the binary is named `oslone`.

## Basic usage

```sh
oslone                 # interactive TUI or native window
oslone play <game>     # launch a game; use -- <args...> to pass game arguments
oslone games list      # list registered games
oslone games scan      # find recommended .exe files in the games folder
oslone proton install latest
oslone prefix list
oslone settings show
oslone doctor          # check tooling, GPU, folders, runtimes, and artwork support
```

Every command supports `--help`; see the [usage guide](docs/usage.md) for the
full CLI reference, controls, artwork behavior, and portable folder layout.

## Build from source

Requires Node.js 22+ and GTK 3/Cairo/Pango development files. See the
[development guide](docs/development.md) for prerequisites, testing, and release
automation.

```sh
npm install
npm run build
./oslone
```

## Requirements

- Linux `x86_64` or `arm64`; `tar` and `du`/`df` for Proton archives and disk
  reporting.
- Working Vulkan/GPU drivers for GPU-accelerated games.
- GTK 3, Cairo, and Pango for the native window; inline `--tui` works in a plain
  terminal without GTK.
- Optional Python 3 with `venv` for artwork conversion; missing artwork never
  prevents launching.
- No Node.js or npm needed for the portable binary.

## Documentation

| Document | Contents |
| --- | --- |
| [Usage guide](docs/usage.md) | Interactive controls, CLI reference, artwork, settings, folder layout, launch behavior |
| [Development guide](docs/development.md) | Running from source, tests, build pipeline, release workflow |
| [Architecture](docs/architecture.md) | Launch model, native window host, artwork pipeline, source map |
| [Changelog](CHANGELOG.md) | Full release history |
| [Releases](https://github.com/shobhit747/Oslone/releases) | Downloads, checksums, and release notes |
