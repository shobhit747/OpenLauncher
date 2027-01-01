# Agent Guide for Oslone

## Project overview

Oslone is a standalone TypeScript CLI/TUI launcher for Windows `.exe`
games on Linux using **Proton-GE**. It deliberately has **no external game
client, library, or platform integration**. Everything lives in one portable folder:
games lookup folder, Proton runtimes, Windows prefixes, config, caches, and logs.

The interactive UI is a pure-black terminal interface with mouse support, plus an
optional native GTK 3 desktop window that hosts the same TUI in a PTY. The build
produces a self-contained `./oslone` executable via Node's SEA format.

## Commands

Use Node 22+.

```sh
npm run dev -- <args>      # run from source with tsx
npm run typecheck          # tsc --noEmit
npm test                   # node --test via tsx
npm run check              # typecheck + tests
npm run build              # build GTK helper + SEA ./oslone
```

Build prerequisites: C compiler, `pkg-config`, GTK 3 / Cairo / Pango development
headers. The window helper can also be tested directly:

```sh
build/oslone-window --self-test
```

## Important source layout

- `src/index.ts`, `src/cli.ts` — entry point, argument parsing, command dispatch.
- `src/core/` — config, library, App IDs/artwork, prefixes/locks, Proton
  installs, runner, doctor, path helpers, root relocation migration, and `color.ts`
  (hex/HSV/contrast/ANSI-aware text utilities). `appid.ts` resolves the
  read-only `steam_appid.txt` + saved library ID; `artwork.ts` downloads Steam
  store images to temp files, manages the isolated ascii-magic venv under
  `data/tools/ascii-venv/`, and caches only ASCII HTML under
  `data/cache/artwork/<app_id>/`.
- `src/ui/theme.ts` — active palette and 24-bit SGR helpers. The built-in
  palette is pure black (`#000000`) with rose accents, warm-neutral greys, and
  semantic status colours. Custom accent colours derive the accent and pale text
  family through `setAccentColor()`.
- `src/ui/terminal.ts`, `widgets.ts`, `screen-kit.ts` — alternate-screen TUI,
  raw key decoding, SGR mouse filtering, hit regions, menus, prompts, framing.
- `src/ui/*-screen.ts`, `accent-picker.ts`, `interactive.ts` — interactive routes.
- `src/ui/ascii-art.ts`, `artwork-ui.ts`, `artwork-actions.ts` — parse cached
  ascii-magic HTML into truecolor cells, fit/scale responsively, render grouped
  24-bit SGR rows, and provide placeholders/load actions in menus.
- `src/ui/art-overlay.ts` — encodes high-resolution artwork grids as bounded
  binary+base64 `OSC 777;art=` overlays for the native GTK window helper.
- `src/ui/static.ts`, `help.ts` — non-interactive CLI output and help topics.
- `src/ui/window-host.ts` — launches/extracts the native GTK helper.
- `native/window.c` — GTK/Cairo/Pango terminal emulator and window host.
- `scripts/render_ascii.py` — bundled converter using ascii-magic 2.7.5.
- `scripts/build.mjs` — compiles helper, bundles TS, embeds helper +
  converter assets, creates SEA executable.
- `tests/*.test.ts` — Node test runner suites for core, CLI, UI, window host.
- `README.md`, `docs/usage.md`, `docs/development.md`, `docs/architecture.md` —
  project overview, user guide, contributor workflow, and architecture documentation.

## Product/design constraints

- No external game-client/library integration. Do not add dependencies on
  external game platforms or hard-coded user paths.
- Keep the pure-black canvas and neutral chrome; user accent colours should
  change the accent/text family only, with semantic status colours staying fixed.
- Preserve generous screen margins, keyboard + mouse behavior, and graceful
  small-terminal rendering.
- The native GTK window must stay independent of external terminal emulators.
  The TUI child runs with `--tui`; the helper owns the window and PTY.
- Color output must respect `NO_COLOR`, `--color`, and `--no-color`.
- Interactive changes to the accent update `data/config.json` and should sync
  the GTK header accent live via `OSLONE_ACCENT` / `OSC 777;accent=`.
- Swatch/colour UI should avoid printing raw hex codes where the design asks for
  visual-only swatches.
- Artwork is optional and must never block launching. Only read
  `steam_appid.txt` (never create/modify it) from the `.exe` folder; save user
  entered IDs in `data/library.json`. Cache only `banner.html`/`poster.html`
  under `data/cache/artwork/<app_id>/` — never images or metadata. Use the
  self-contained venv at `data/tools/ascii-venv/` with pinned `ascii-magic`
  2.7.5, never system Python packages. Missing/broken artwork must degrade to
  placeholders and remain non-fatal. Converter output is 400 columns (banner) /
  200 (poster); narrower cached HTML is stale and regenerated. Menus use the
  poster; the launch wait screen shows the full-width banner and lets the user
  stop the game from the launcher with `x` or `Ctrl+C` (SIGTERM then SIGKILL on
  its process group).
- Native-window artwork fidelity relies on `OSC 777;art=` overlays painted with a
  smaller Pango font in `native/window.c`; inline `--tui`, `NO_COLOR`, missing
  grids, and small terminals keep the cell-based SGR/placeholder path. Keep the
  OSC parser bounded (payload size, columns/rows/cells) and self-tested.

## Testing and verification

- Run `npm run check` after TypeScript changes. Add or update focused tests for
  behavior changes, especially config persistence, CLI output, palette/SGR,
  and window-host environment handling.
- Native helper parser changes need `cc ... native/window.c` and
  `build/oslone-window --self-test`; update the self-test for new escapes.
- For TUI flows, PTY-driven tests are useful (keyboard, mouse SGR reports,
  resize, alternate-screen output). Verify both `--tui` and `--color` behavior.
- `oslone --window` needs a working graphical session and GTK libraries.

## Gotchas

- The terminal color layer emits 24-bit SGR (`38;2;r;g;b` / `48;2;r;g;b`) and
  keeps ANSI-aware visible-length/truncation helpers in `theme.ts` + `color.ts`.
  Do not reintroduce `cli-color`.
- `scripts/build.mjs` builds into a temporary sibling file and renames it into
  place so rebuilding while an Oslone window is open does not fail with
  `ETXTBSY`.
- Root relocation lives in `src/core/root-migration.ts` and runs through
  `resolveAppPaths()` before commands read config or library. Keep
  `data/root.json` as the last file written in a migration so interrupted moves
  stay retryable; only rebase paths that resolve inside the old root, and leave
  external paths, metadata, and generated files untouched.
- Never include runtime/local state (`data/`, `runtimes/`, `prefixes/`, `build/`,
  `oslone`) or unrelated user deletions in commits. Check `git status`
  before staging and keep commits scoped to the requested change.
- Do not commit unless the user explicitly asks to commit.
