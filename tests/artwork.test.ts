import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig, saveConfig } from '../src/core/config.js';
import {
  appIdValidationError,
  normalizeAppId,
  readSteamAppIdFile,
  resolveAppId,
} from '../src/core/appid.js';
import {
  ARTWORK_COLUMNS,
  ASCII_MAGIC_VERSION,
  artworkCacheStatus,
  artworkDir,
  artworkFile,
  artworkHtmlMaxColumns,
  artworkImageUrl,
  asciiVenvDir,
  asciiVenvPython,
  convertImageToHtml,
  downloadArtworkImage,
  ensureAsciiVenv,
  generateArtwork,
  hasCachedArtwork,
  looksLikeArtworkHtml,
  resolveRenderScript,
} from '../src/core/artwork.js';
import {
  buildArtOverlayClearSequence,
  buildArtOverlaySequence,
  encodeArtworkGridPayload,
  makeArtOverlayFrame,
  type ArtOverlayFrame,
} from '../src/ui/art-overlay.js';
import { LauncherError } from '../src/core/errors.js';
import {
  addGame,
  editGame,
  loadLibrary,
  saveLibrary,
  type Game,
} from '../src/core/library.js';
import { ensureLayout, getPaths, type AppPaths } from '../src/core/paths.js';
import type { LaunchPlan } from '../src/core/runner.js';
import {
  clearArtworkCaches,
  fitArtworkGrid,
  parseAsciiArtHtml,
  renderArtworkFile,
  renderArtworkGrid,
  scaleArtworkGrid,
} from '../src/ui/ascii-art.js';
import {
  artworkDetailLines,
  createGameArtworkProvider,
  describeGameArtwork,
} from '../src/ui/artwork-ui.js';
import { buildLaunchFrame, launchInteractive } from '../src/ui/launch-flow.js';
import { runLibraryScreen } from '../src/ui/library-screen.js';
import type { Chrome, TermEvent, TerminalSession } from '../src/ui/terminal.js';
import { configureColor } from '../src/ui/theme.js';
import { selectMenu } from '../src/ui/widgets.js';

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlauncher-artwork-'));
}

function writeExe(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'MZ');
}

const SAMPLE_HTML =
  '<pre style="color:white"><span><span style="color:#f00">A</span><span style="color:#00ff00">B</span><span style="color:#00ff00">&amp;</span></span><br />' +
  '<span><span style="color:#0000ff">C</span><span style="color:#0000ff">D</span></span><br /></pre>';

/** Build valid high-resolution ascii-magic-style HTML for cache fixtures. */
function wideHtml(columns: number, rows = 1): string {
  const row = `<span><span style="color:#ff0000">${'x'.repeat(columns)}</span></span><br />`;
  return `<pre style="color:white">${row.repeat(rows)}</pre>`;
}

function withColor<T>(enabled: boolean, fn: () => T): T {
  const saved = process.env.NO_COLOR;
  configureColor(enabled);
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = saved;
  }
}

class FakeSession {
  frames: string[] = [];
  overlays: ArtOverlayFrame[][] = [];
  cleared = 0;
  readonly rows: number;
  readonly columns: number;
  private readonly events: TermEvent[];
  private readonly listeners = new Set<(event: TermEvent) => void>();

  constructor(columns: number, rows: number, events: TermEvent[]) {
    this.columns = columns;
    this.rows = rows;
    this.events = events;
  }

  writeFrame(frame: string, overlays: readonly ArtOverlayFrame[] = []): void {
    this.frames.push(frame);
    this.overlays.push([...overlays]);
  }

  clearQueue(): void {
    this.cleared += 1;
  }

  onEvent(listener: (event: TermEvent) => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  emit(event: TermEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }

  async nextEvent(): Promise<TermEvent> {
    const event = this.events.shift();
    if (!event) throw new Error('FakeSession ran out of events');
    return event;
  }
}

function keyEvent(name: string): TermEvent {
  return {
    type: 'key',
    key: { name, ctrl: false, meta: false, shift: false, sequence: '', text: '' },
  };
}

function textEvent(text: string): TermEvent {
  return {
    type: 'key',
    key: { name: '', ctrl: false, meta: false, shift: false, sequence: text, text },
  };
}

const TEST_CHROME = {
  paths: { root: '/tmp/openlauncher-test' },
  crumb: ['Library'],
  runtimeReady: true,
} as unknown as Chrome;

describe('App ID resolution', () => {
  let root: string;
  let paths: AppPaths;

  beforeEach(() => {
    root = makeRoot();
    paths = getPaths(root);
    ensureLayout(paths);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('normalizes and validates numeric App IDs', () => {
    assert.equal(normalizeAppId(' 242920 '), '242920');
    assert.equal(normalizeAppId('000504230'), '504230');
    assert.equal(normalizeAppId('0'), null);
    assert.equal(normalizeAppId(''), null);
    assert.equal(normalizeAppId('abc'), null);
    assert.equal(normalizeAppId('12 34'), null);
    assert.equal(normalizeAppId('1234567890123'), null);
    assert.equal(appIdValidationError('', { allowEmpty: true }), null);
    assert.match(appIdValidationError('', {}) ?? '', /Enter a numeric/);
    assert.match(appIdValidationError('abc') ?? '', /digits only/);
    assert.match(appIdValidationError('0') ?? '', /positive number/);
    assert.equal(appIdValidationError('504230'), null);
  });

  it('reads steam_appid.txt read-only and reports missing or invalid files', () => {
    const exe = path.join(root, 'Game', 'game.exe');
    writeExe(exe);
    const missing = readSteamAppIdFile(exe);
    assert.equal(missing.status, 'missing');
    assert.equal(missing.appId, null);

    const file = path.join(root, 'Game', 'steam_appid.txt');
    fs.writeFileSync(file, '\uFEFF 504230 \n');
    const valid = readSteamAppIdFile(exe);
    assert.equal(valid.status, 'valid');
    assert.equal(valid.appId, '504230');
    assert.equal(fs.readFileSync(file, 'utf8'), '\uFEFF 504230 \n');

    fs.writeFileSync(file, 'not-a-number\n');
    const invalid = readSteamAppIdFile(exe);
    assert.equal(invalid.status, 'invalid');
    assert.match(invalid.error ?? '', /does not contain a numeric App ID/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'not-a-number\n');
  });

  it('prefers a valid steam_appid.txt, falls back to saved IDs, and warns on invalid files', () => {
    const exe = path.join(root, 'Game', 'game.exe');
    writeExe(exe);
    const file = path.join(root, 'Game', 'steam_appid.txt');

    // Valid file wins over the saved App ID.
    fs.writeFileSync(file, '111\n');
    const fromFile = resolveAppId({ exe, appId: '222' });
    assert.equal(fromFile.appId, '111');
    assert.equal(fromFile.source, 'steam_appid.txt');
    assert.equal(fromFile.warning, undefined);

    // Invalid file falls back to the saved App ID with a warning.
    fs.writeFileSync(file, 'oops\n');
    const fallback = resolveAppId({ exe, appId: '222' });
    assert.equal(fallback.appId, '222');
    assert.equal(fallback.source, 'library');
    assert.match(fallback.warning ?? '', /does not contain a numeric App ID/);
    assert.match(fallback.warning ?? '', /Using the saved App ID 222/);
    assert.equal(fs.readFileSync(file, 'utf8'), 'oops\n', 'steam_appid.txt must never be rewritten');

    // Invalid file with no saved ID marks artwork missing.
    const missing = resolveAppId({ exe, appId: null });
    assert.equal(missing.appId, null);
    assert.equal(missing.source, null);
    assert.match(missing.warning ?? '', /does not contain a numeric App ID/);

    // Missing file uses the saved ID (or null).
    fs.rmSync(file);
    assert.equal(resolveAppId({ exe, appId: '333' }).appId, '333');
    assert.equal(resolveAppId({ exe, appId: '333' }).source, 'library');
    const none = resolveAppId({ exe, appId: null });
    assert.equal(none.appId, null);
    assert.equal(none.warning, undefined);
  });

  it('persists App IDs in library.json without writing steam_appid.txt', () => {
    const gameDir = path.join(root, 'Games', 'Celeste');
    const exe = path.join(gameDir, 'Celeste.exe');
    writeExe(exe);
    fs.writeFileSync(path.join(gameDir, 'steam_appid.txt'), '504230\n');
    const library = loadLibrary(paths);
    const fromFile = addGame(paths, library, exe, {}, root, paths.defaultGamesDir);
    assert.equal(fromFile.game.appId, '504230');

    const secondExe = path.join(root, 'Games', 'Second', 'game.exe');
    writeExe(secondExe);
    const explicit = addGame(paths, library, secondExe, { appId: ' 000242920 ' }, root, paths.defaultGamesDir);
    assert.equal(explicit.game.appId, '242920');
    assert.equal(fs.existsSync(path.join(root, 'Games', 'Second', 'steam_appid.txt')), false);
    const thirdExe = path.join(root, 'Games', 'Third', 'game.exe');
    writeExe(thirdExe);
    assert.throws(() => addGame(paths, library, thirdExe, { appId: 'abc' }), /Invalid Steam App ID/);

    editGame(library, explicit.game, { appId: '504230' });
    assert.equal(explicit.game.appId, '504230');
    saveLibrary(paths, library);
    const reloaded = loadLibrary(paths);
    assert.equal(reloaded.games.find((game) => game.id === 'second')!.appId, '504230');
    editGame(reloaded, reloaded.games.find((game) => game.id === 'second')!, { appId: null });
    assert.equal(reloaded.games.find((game) => game.id === 'second')!.appId, null);
    // The game's own steam_appid.txt was only read.
    assert.equal(fs.readFileSync(path.join(gameDir, 'steam_appid.txt'), 'utf8'), '504230\n');
  });
});

describe('artwork generation pipeline', () => {
  let root: string;
  let paths: AppPaths;

  beforeEach(() => {
    root = makeRoot();
    paths = getPaths(root);
    ensureLayout(paths);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('uses the Steam store image URL templates and cache paths', () => {
    assert.equal(
      artworkImageUrl('242920', 'banner'),
      'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/242920/header.jpg',
    );
    assert.equal(
      artworkImageUrl('504230', 'poster'),
      'https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/504230/hero_capsule.jpg',
    );
    assert.equal(artworkDir(paths, '504230'), path.join(root, 'data', 'cache', 'artwork', '504230'));
    assert.equal(artworkFile(paths, '504230', 'banner'), path.join(root, 'data', 'cache', 'artwork', '504230', 'banner.html'));
    assert.equal(artworkFile(paths, '504230', 'poster'), path.join(root, 'data', 'cache', 'artwork', '504230', 'poster.html'));
    assert.equal(looksLikeArtworkHtml(SAMPLE_HTML), true);
    assert.equal(looksLikeArtworkHtml('<html></html>'), false);
  });

  it('downloads temp images, converts with injected tools, caches only HTML, and cleans up', async () => {
    const counter = { fetch: 0, convert: 0 };
    const seenImages: string[] = [];
    const conversions: Array<{ columns: number; widthRatio: number; image: string; python: string; script: string }> = [];
    const fakeFetch: typeof fetch = async () => {
      counter.fetch += 1;
      return new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg', 'content-length': '4' },
      });
    };

    const runConverter = async (options: {
      python: string;
      script: string;
      image: string;
      output: string;
      columns: number;
      widthRatio: number;
    }): Promise<void> => {
      counter.convert += 1;
      seenImages.push(options.image);
      conversions.push({
        columns: options.columns,
        widthRatio: options.widthRatio,
        image: options.image,
        python: options.python,
        script: options.script,
      });
      assert.equal(fs.existsSync(options.image), true, 'temp image must exist while converting');
      fs.writeFileSync(
        options.output,
        `<pre><span><span style="color:#ff0000">${'B'.repeat(options.columns)}</span></span></pre>`,
      );
    };

    const result = await generateArtwork(paths, '504230', {
      fetchImpl: fakeFetch,
      renderScript: '/fake/render_ascii.py',
      ensureVenv: async () => ({ python: '/fake/venv/bin/python', created: true }),
      runConverter,
    });

    assert.equal(result.ok, true);
    assert.equal(result.banner.status, 'generated');
    assert.equal(result.poster.status, 'generated');
    assert.equal(counter.fetch, 2);
    assert.equal(counter.convert, 2);
    assert.deepEqual(
      conversions.map((entry) => [entry.columns, entry.widthRatio, entry.python, entry.script]).sort(),
      [
        [200, 2, '/fake/venv/bin/python', '/fake/render_ascii.py'],
        [400, 2, '/fake/venv/bin/python', '/fake/render_ascii.py'],
      ].sort(),
    );
    const cacheDir = artworkDir(paths, '504230');
    assert.deepEqual(fs.readdirSync(cacheDir).sort(), ['banner.html', 'poster.html']);
    assert.deepEqual(fs.readdirSync(paths.cacheDir).filter((name) => name.startsWith('artwork-work-')), []);
    assert.equal(seenImages.every((image) => !fs.existsSync(image)), true, 'temp images must be deleted');
    assert.equal(artworkCacheStatus(paths, '504230', { validate: true }).ready, true);
    assert.equal(hasCachedArtwork(paths, '504230', 'banner', { validate: true }), true);
    assert.equal(hasCachedArtwork(paths, '504230', 'poster', { validate: true }), true);
    assert.equal(fs.existsSync(path.join(cacheDir, 'header.jpg')), false);
    assert.equal(fs.existsSync(path.join(cacheDir, 'hero_capsule.jpg')), false);
    assert.equal(fs.existsSync(path.join(cacheDir, 'metadata.json')), false);

    // A second run reuses the cached HTML without downloads or conversion.
    const cached = await generateArtwork(paths, '504230', {
      fetchImpl: fakeFetch,
      renderScript: '/fake/render_ascii.py',
      ensureVenv: async () => ({ python: '/fake/venv/bin/python', created: true }),
      runConverter,
    });
    assert.equal(cached.ok, true);
    assert.equal(cached.banner.status, 'cached');
    assert.equal(cached.poster.status, 'cached');
    assert.equal(counter.fetch, 2);
    assert.equal(counter.convert, 2);

    // --refresh re-downloads and overwrites atomically.
    const refreshed = await generateArtwork(paths, '504230', {
      refresh: true,
      fetchImpl: fakeFetch,
      renderScript: '/fake/render_ascii.py',
      ensureVenv: async () => ({ python: '/fake/venv/bin/python', created: true }),
      runConverter,
    });
    assert.equal(refreshed.ok, true);
    assert.equal(refreshed.banner.status, 'generated');
    assert.equal(refreshed.poster.status, 'generated');
    assert.equal(counter.fetch, 4);
    assert.equal(counter.convert, 4);
    assert.deepEqual(fs.readdirSync(cacheDir).sort(), ['banner.html', 'poster.html']);
  });

  it('treats low-resolution cache files as stale and regenerates them once', async () => {
    assert.deepEqual(ARTWORK_COLUMNS, { banner: 400, poster: 200 });
    const dir = artworkDir(paths, '504230');
    fs.mkdirSync(dir, { recursive: true });
    const oldBanner = wideHtml(200);
    const oldPoster = wideHtml(100);
    fs.writeFileSync(path.join(dir, 'banner.html'), oldBanner);
    fs.writeFileSync(path.join(dir, 'poster.html'), oldPoster);
    assert.equal(artworkHtmlMaxColumns(oldBanner), 200);
    assert.equal(artworkHtmlMaxColumns(oldPoster), 100);
    assert.equal(hasCachedArtwork(paths, '504230', 'banner', { validate: true }), false);
    assert.equal(hasCachedArtwork(paths, '504230', 'poster', { validate: true }), false);
    assert.equal(artworkCacheStatus(paths, '504230', { validate: true }).ready, false);

    const fakeFetch: typeof fetch = async () =>
      new Response(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), {
        status: 200,
        headers: { 'content-type': 'image/jpeg', 'content-length': '4' },
      });
    const regenerated = await generateArtwork(paths, '504230', {
      fetchImpl: fakeFetch,
      renderScript: '/fake/render_ascii.py',
      ensureVenv: async () => ({ python: '/fake/venv/bin/python', created: true }),
      runConverter: async (options) => {
        fs.writeFileSync(
          options.output,
          `<pre><span><span style="color:#ff0000">${'R'.repeat(options.columns)}</span></span></pre>`,
        );
      },
    });
    assert.equal(regenerated.ok, true);
    assert.equal(regenerated.banner.status, 'generated');
    assert.equal(regenerated.poster.status, 'generated');
    assert.equal(hasCachedArtwork(paths, '504230', 'banner', { validate: true }), true);
    assert.equal(hasCachedArtwork(paths, '504230', 'poster', { validate: true }), true);
    assert.equal(artworkCacheStatus(paths, '504230', { validate: true }).ready, true);
  });

  it('cleans temp files on download or conversion failures and leaves no partial cache', async () => {
    const downloadFail = await generateArtwork(paths, '999', {
      fetchImpl: async () => new Response('missing', { status: 404 }),
      renderScript: '/fake/render_ascii.py',
      ensureVenv: async () => ({ python: '/fake/venv/bin/python', created: true }),
    });
    assert.equal(downloadFail.ok, false);
    assert.equal(downloadFail.banner.status, 'failed');
    assert.match(downloadFail.banner.error ?? '', /HTTP 404/);
    assert.equal(downloadFail.poster.status, 'failed');
    assert.match(downloadFail.poster.error ?? '', /HTTP 404/);
    assert.equal(fs.existsSync(artworkDir(paths, '999')), false);
    assert.deepEqual(fs.readdirSync(paths.cacheDir).filter((name) => name.startsWith('artwork-work-')), []);

    const tempImages: string[] = [];
    const convertFail = await generateArtwork(paths, '998', {
      fetchImpl: async () =>
        new Response(new Uint8Array([1, 2, 3]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg' },
        }),
      renderScript: '/fake/render_ascii.py',
      ensureVenv: async () => ({ python: '/fake/venv/bin/python', created: true }),
      runConverter: async (options) => {
        tempImages.push(options.image);
        assert.equal(fs.existsSync(options.image), true);
        throw new LauncherError('Could not convert artwork to ASCII.', { hint: 'synthetic converter failure' });
      },
    });
    assert.equal(convertFail.ok, false);
    assert.equal(convertFail.banner.status, 'failed');
    assert.match(convertFail.banner.hint ?? '', /synthetic converter failure/);
    assert.equal(convertFail.poster.status, 'failed');
    assert.match(convertFail.poster.hint ?? '', /synthetic converter failure/);
    assert.equal(tempImages.length, 2);
    assert.equal(fs.existsSync(artworkDir(paths, '998')), false);
    assert.equal(tempImages.every((image) => !fs.existsSync(image)), true);
    assert.deepEqual(fs.readdirSync(paths.cacheDir).filter((name) => name.startsWith('artwork-work-')), []);
  });

  it('validates downloads and deletes rejected temp files', async () => {
    const destination = path.join(root, 'temp-image.jpg');
    await assert.rejects(
      downloadArtworkImage('https://example.invalid/image', destination, {
        fetchImpl: async () => new Response('oops', { status: 500 }),
      }),
      /HTTP 500/,
    );
    assert.equal(fs.existsSync(destination), false);

    await assert.rejects(
      downloadArtworkImage('https://example.invalid/image', destination, {
        fetchImpl: async () =>
          new Response('<html>not an image</html>', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          }),
      }),
      /unexpected artwork response/,
    );
    assert.equal(fs.existsSync(destination), false);

    await assert.rejects(
      downloadArtworkImage('https://example.invalid/image', destination, {
        maxBytes: 2,
        fetchImpl: async () =>
          new Response(new Uint8Array([1, 2, 3, 4]), {
            status: 200,
            headers: { 'content-type': 'image/jpeg' },
          }),
      }),
      /too large/,
    );
    assert.equal(fs.existsSync(destination), false);

    // Success writes the file and keeps it for the converter.
    await downloadArtworkImage('https://example.invalid/image', destination, {
      fetchImpl: async () =>
        new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { 'content-type': 'image/jpeg', 'content-length': '4' },
        }),
    });
    assert.deepEqual([...fs.readFileSync(destination)], [1, 2, 3, 4]);
  });

  it('creates and reuses an isolated ascii-magic venv without touching system Python', async () => {
    const argsLog = path.join(root, 'pip-args.log');
    const fakePython = path.join(root, 'fake-python3');
    const script = `#!/usr/bin/env bash
if [ "$1" = "-m" ] && [ "$2" = "venv" ]; then
  mkdir -p "$3/bin"
  cat > "$3/bin/python" <<'PYEOF'
#!/usr/bin/env bash
if [ "$1" = "-c" ]; then exit 0; fi
if [ "$1" = "-m" ] && [ "$2" = "pip" ]; then printf '%s\\n' "$*" >> ${JSON.stringify(argsLog)}; exit 0; fi
exit 1
PYEOF
  chmod +x "$3/bin/python"
  exit 0
fi
exit 1
`;
    fs.writeFileSync(fakePython, script, { mode: 0o755 });
    fs.chmodSync(fakePython, 0o755);

    assert.equal(asciiVenvDir(paths), path.join(root, 'data', 'tools', 'ascii-venv'));
    assert.equal(asciiVenvPython(paths), path.join(root, 'data', 'tools', 'ascii-venv', 'bin', 'python'));

    const first = await ensureAsciiVenv(paths, { python: fakePython });
    assert.equal(first.created, true);
    assert.equal(first.python, asciiVenvPython(paths));
    assert.equal(fs.existsSync(first.python), true);
    const log = fs.readFileSync(argsLog, 'utf8');
    assert.match(log, /install --disable-pip-version-check --no-input --quiet ascii-magic==2\.7\.5/);
    assert.ok(log.includes(`ascii-magic==${ASCII_MAGIC_VERSION}`));

    const linesAfterFirst = log.trim().split('\n').length;
    const second = await ensureAsciiVenv(paths, { python: fakePython });
    assert.equal(second.created, false);
    assert.equal(fs.readFileSync(argsLog, 'utf8').trim().split('\n').length, linesAfterFirst);
  });

  it('removes a broken venv when Python cannot create one', async () => {
    const fakePython = path.join(root, 'broken-python3');
    fs.writeFileSync(fakePython, '#!/usr/bin/env bash\necho "no venv module" >&2\nexit 1\n', { mode: 0o755 });
    fs.chmodSync(fakePython, 0o755);
    await assert.rejects(ensureAsciiVenv(paths, { python: fakePython }), /Could not create the isolated artwork converter environment/);
    assert.equal(fs.existsSync(asciiVenvDir(paths)), false);
  });

  it('locates the converter script and honours the explicit override', () => {
    const scriptPath = path.join(PROJECT_ROOT, 'scripts', 'render_ascii.py');
    assert.equal(
      resolveRenderScript(paths, { OPENLAUNCHER_RENDER_SCRIPT: scriptPath }),
      scriptPath,
    );
    assert.throws(
      () => resolveRenderScript(paths, { OPENLAUNCHER_RENDER_SCRIPT: path.join(root, 'missing.py') }),
      /ASCII converter script not found/,
    );
    assert.equal(convertImageToHtml instanceof Function, true);
  });
});

describe('ASCII art parsing and rendering', () => {
  afterEach(() => {
    clearArtworkCaches();
  });

  it('parses ascii-magic HTML into colored cells and decodes entities', () => {
    const grid = parseAsciiArtHtml(SAMPLE_HTML);
    assert.ok(grid);
    assert.equal(grid.columns, 3);
    assert.equal(grid.rows, 2);
    assert.deepEqual(
      grid.cells[0]!.map((cell) => [cell.char, cell.color]),
      [
        ['A', '#ff0000'],
        ['B', '#00ff00'],
        ['&', '#00ff00'],
      ],
    );
    assert.equal(grid.cells[1]![0]!.char, 'C');
    assert.equal(grid.cells[1]![0]!.color, '#0000ff');
    assert.equal(grid.cells[1]![2]!.char, ' ');
    assert.equal(parseAsciiArtHtml('<div>not art</div>'), null);
  });

  it('scales with nearest-neighbour sampling and fits while preserving aspect ratio', () => {
    const grid = parseAsciiArtHtml(SAMPLE_HTML)!;
    const double = scaleArtworkGrid(grid, 6, 4);
    assert.equal(double.columns, 6);
    assert.equal(double.rows, 4);
    assert.deepEqual(double.cells[0]!.map((cell) => cell.char), ['A', 'A', 'B', 'B', '&', '&']);
    assert.deepEqual(double.cells[1]!.map((cell) => cell.char), ['A', 'A', 'B', 'B', '&', '&']);
    assert.equal(double.cells[2]![0]!.char, 'C');

    const wide = fitArtworkGrid(grid, 12, 3);
    assert.ok(wide);
    assert.ok(wide.columns <= 12);
    assert.ok(wide.rows <= 3);
    const narrow = fitArtworkGrid(grid, 100, 1);
    assert.ok(narrow);
    assert.equal(narrow.rows, 1);
    assert.equal(narrow.columns, 2);
    assert.equal(fitArtworkGrid(grid, 0, 10), null);
  });

  it('renders grouped 24-bit foreground SGR and a plain fallback', () => {
    const grid = parseAsciiArtHtml(SAMPLE_HTML)!;
    const colored = renderArtworkGrid(grid, { color: true });
    assert.equal(colored.length, 2);
    assert.equal(colored[0], '\x1b[38;2;255;0;0mA\x1b[39m\x1b[38;2;0;255;0mB&\x1b[39m');
    assert.equal(colored[1], '\x1b[38;2;0;0;255mCD\x1b[39m ');
    assert.doesNotMatch(colored[0]!, /;2;0;0;255m/);

    const plain = renderArtworkGrid(grid, { color: false });
    assert.deepEqual(plain, ['AB&', 'CD ']);
    assert.doesNotMatch(plain.join(''), /\x1b\[/);
  });

  it('reads cached HTML files, responds to file changes, and returns null when missing or corrupt', () => {
    const root = makeRoot();
    try {
      const file = path.join(root, 'poster.html');
      assert.equal(renderArtworkFile(file, 10, 5), null);
      fs.writeFileSync(file, SAMPLE_HTML);
      const first = withColor(false, () => renderArtworkFile(file, 3, 2));
      assert.deepEqual(first, ['AB&', 'CD ']);

      const rewritten = '<pre><span><span style="color:#00ff00">X</span></span></pre>';
      fs.writeFileSync(file, rewritten);
      const second = withColor(true, () => renderArtworkFile(file, 1, 1));
      assert.deepEqual(second, ['\x1b[38;2;0;255;0mX\x1b[39m']);

      fs.writeFileSync(file, '<p>broken</p>');
      assert.equal(renderArtworkFile(file, 3, 2), null);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('builds game artwork providers and status lines from cached files', () => {
    const root = makeRoot();
    try {
      const paths = getPaths(root);
      ensureLayout(paths);
      const exe = path.join(root, 'Games', 'Game', 'game.exe');
      writeExe(exe);
      const game: Game = {
        id: 'game',
        name: 'Game',
        exe,
        prefix: 'game',
        proton: null,
        args: [],
        appId: '504230',
        addedAt: new Date().toISOString(),
        lastPlayedAt: null,
        playCount: 0,
        totalPlaySeconds: 0,
        lastExitCode: null,
      };
      const before = describeGameArtwork(paths, game);
      assert.equal(before.appId, '504230');
      assert.equal(before.ready, false);
      const emptyProvider = createGameArtworkProvider(paths, game);
      assert.equal(emptyProvider.render('poster', 20, 10), null);
      assert.equal(emptyProvider.render('banner', 40, 10), null);
      assert.ok(emptyProvider.placeholder('poster').some((line) => line.includes('No poster art')));
      assert.ok(emptyProvider.placeholder('banner').some((line) => line.includes('No banner art')));
      const noId = createGameArtworkProvider(paths, { ...game, appId: null });
      assert.deepEqual(noId.placeholder('poster'), [
        'steam_appid.txt not found, set App Id in library to see the artwork',
      ]);
      assert.ok(artworkDetailLines(paths, game).join(' ').includes('not downloaded yet'));

      const dir = artworkDir(paths, '504230');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(artworkFile(paths, '504230', 'poster'), wideHtml(200));
      assert.equal(describeGameArtwork(paths, game).ready, false, 'banner is still missing');
      fs.writeFileSync(artworkFile(paths, '504230', 'banner'), wideHtml(400));
      const after = describeGameArtwork(paths, game);
      assert.equal(after.ready, true);
      const provider = createGameArtworkProvider(paths, game);
      const poster = withColor(false, () => provider.render('poster', 3, 2));
      assert.deepEqual(poster, ['xxx']);
      const banner = withColor(false, () => provider.render('banner', 3, 2));
      assert.deepEqual(banner, ['xxx']);
      assert.ok(provider.grid?.('poster'));
      assert.equal(provider.grid?.('poster')?.columns, 200);
      assert.ok(provider.grid?.('banner'));
      assert.equal(provider.grid?.('banner')?.columns, 400);
      assert.ok(artworkDetailLines(paths, game).join(' ').includes('banner + poster cached'));
      assert.equal(artworkCacheStatus(paths, '504230').ready, true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('interactive App ID prompts', () => {
  it('prompts optionally when adding by path without steam_appid.txt and saves the ID', async () => {
    const root = makeRoot();
    try {
      const paths = getPaths(root);
      ensureLayout(paths);
      const exe = path.join(root, 'Games', 'Prompted', 'Prompted.exe');
      writeExe(exe);
      const session = new FakeSession(110, 30, [
        keyEvent('return'), // Library → Add game by path
        textEvent(exe),
        keyEvent('return'),
        textEvent('504230'),
        keyEvent('return'),
        keyEvent('escape'), // leave the library after the success notice
      ]);
      await runLibraryScreen(session as unknown as TerminalSession, paths);
      const library = loadLibrary(paths);
      assert.equal(library.games.length, 1);
      assert.equal(library.games[0]!.appId, '504230');
      assert.equal(fs.existsSync(path.join(root, 'Games', 'Prompted', 'steam_appid.txt')), false);
      assert.ok(session.frames.some((frame) => /Steam App ID \(optional\)/.test(frame)));
      assert.ok(session.frames.some((frame) => /Added "Prompted"/.test(frame)));
      assert.ok(session.frames.some((frame) => /Artwork App ID 504230/.test(frame)));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('lets the App ID prompt be skipped and skips prompting when steam_appid.txt is valid', async () => {
    const root = makeRoot();
    try {
      const paths = getPaths(root);
      ensureLayout(paths);
      const skippedExe = path.join(root, 'Games', 'Skipped', 'Skipped.exe');
      writeExe(skippedExe);
      const skipSession = new FakeSession(110, 30, [
        keyEvent('return'),
        textEvent(skippedExe),
        keyEvent('return'),
        keyEvent('escape'), // skip the optional App ID prompt
        keyEvent('escape'), // leave the library
      ]);
      await runLibraryScreen(skipSession as unknown as TerminalSession, paths);
      const afterSkip = loadLibrary(paths);
      const skipped = afterSkip.games.find((game) => game.name === 'Skipped')!;
      assert.equal(skipped.appId, null);
      assert.ok(skipSession.frames.some((frame) => /Steam App ID \(optional\)/.test(frame)));

      // A second game with a valid steam_appid.txt is added without the prompt.
      const fromFileExe = path.join(root, 'Games', 'With File', 'With File.exe');
      writeExe(fromFileExe);
      fs.writeFileSync(path.join(root, 'Games', 'With File', 'steam_appid.txt'), '242920\n');
      const fileSession = new FakeSession(110, 30, [
        keyEvent('return'),
        textEvent(fromFileExe),
        keyEvent('return'),
        keyEvent('escape'),
      ]);
      await runLibraryScreen(fileSession as unknown as TerminalSession, paths);
      const afterFile = loadLibrary(paths);
      assert.equal(afterFile.games.find((game) => game.name === 'With File')!.appId, '242920');
      assert.equal(
        fileSession.frames.some((frame) => /Steam App ID \(optional\)/.test(frame)),
        false,
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('artwork layout in select menus', () => {
  it('shows poster and menu on wide terminals and triggers selection hooks', async () => {
    const session = new FakeSession(110, 30, [keyEvent('down'), keyEvent('return')]);
    const provider = {
      render(kind: 'poster', columns: number, rows: number): string[] | null {
        return Array.from({ length: Math.min(rows, 5) }, () => 'P'.repeat(Math.min(columns, 8)));
      },
      placeholder: () => ['No art'],
    };
    const seenSelection: string[] = [];
    const outcome = await selectMenu(session as unknown as TerminalSession, {
      chrome: TEST_CHROME,
      title: 'Pick a game',
      items: [
        { value: 'one', label: 'Game One', hint: 'first' },
        { value: 'two', label: 'Game Two', hint: 'second' },
      ],
      artwork: {
        providerFor: () => provider,
        onSelectionChange: (value) => {
          seenSelection.push(value);
        },
      },
    });
    assert.equal(outcome.type, 'select');
    assert.equal(outcome.type === 'select' ? outcome.value : '', 'two');
    assert.deepEqual(seenSelection, ['one', 'two']);
    assert.ok(session.frames.length >= 2);
    const firstFrame = session.frames[0]!;
    assert.match(firstFrame, /PPPP/);
    assert.doesNotMatch(firstFrame, /No banner art/);
    assert.match(firstFrame, /Game One/);
    assert.match(firstFrame, /Game Two/);
  });

  it('renders placeholders when artwork is missing and degrades on small terminals', async () => {
    const missingSession = new FakeSession(110, 30, [keyEvent('escape')]);
    const missingProvider = {
      render: () => null,
      placeholder: () => ['No poster art', 'No App ID set'],
    };
    const missingOutcome = await selectMenu(missingSession as unknown as TerminalSession, {
      chrome: TEST_CHROME,
      title: 'Overview',
      items: [{ value: 'launch', label: 'Launch' }],
      artwork: { providerFor: () => missingProvider },
    });
    assert.equal(missingOutcome.type, 'back');
    const missingFrame = missingSession.frames.at(-1)!;
    assert.match(missingFrame, /No poster art/);
    assert.match(missingFrame, /Launch/);
    // The placeholder panel uses the same 30-column slot width as real poster art.
    assert.ok(missingFrame.includes(`╭${'─'.repeat(28)}╮`));

    const smallSession = new FakeSession(40, 12, [keyEvent('escape')]);
    const smallProvider = {
      render: () => ['SHOULD_NOT_APPEAR'],
      placeholder: () => ['No art'],
    };
    const smallOutcome = await selectMenu(smallSession as unknown as TerminalSession, {
      chrome: TEST_CHROME,
      title: 'Small screen',
      subtitle: 'Compact layout',
      items: [{ value: 'launch', label: 'Launch' }],
      artwork: { providerFor: () => smallProvider },
    });
    assert.equal(smallOutcome.type, 'back');
    const smallFrame = smallSession.frames.at(-1)!;
    assert.match(smallFrame, /Small screen/);
    assert.match(smallFrame, /Launch/);
    assert.doesNotMatch(smallFrame, /SHOULD_NOT_APPEAR/);
  });
});


describe('native GTK artwork overlays', () => {
  const savedEnvironment = {
    host: process.env.OPENLAUNCHER_WINDOW_HOST,
    noColor: process.env.NO_COLOR,
  };

  afterEach(() => {
    if (savedEnvironment.host === undefined) delete process.env.OPENLAUNCHER_WINDOW_HOST;
    else process.env.OPENLAUNCHER_WINDOW_HOST = savedEnvironment.host;
    if (savedEnvironment.noColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = savedEnvironment.noColor;
  });

  it('encodes binary grids and OSC sequences for the window helper', () => {
    const grid = parseAsciiArtHtml(SAMPLE_HTML)!;
    const payload = encodeArtworkGridPayload(grid);
    assert.ok(payload);
    const bytes = Buffer.from(payload, 'base64');
    assert.equal(bytes.readUInt16BE(0), 3);
    assert.equal(bytes.readUInt16BE(2), 2);
    assert.deepEqual([...bytes.subarray(4, 8)], [255, 0, 0, 0x41]);
    assert.deepEqual([...bytes.subarray(8, 12)], [0, 255, 0, 0x42]);
    assert.deepEqual([...bytes.subarray(bytes.length - 4)], [255, 255, 255, 0x20]);

    const frame = makeArtOverlayFrame('poster', 3, 6, 30, 20, grid)!;
    assert.equal(frame.slot, 'poster');
    const sequence = buildArtOverlaySequence(frame);
    assert.ok(sequence.startsWith('\x1b]777;art=poster;3;6;30;20;'));
    assert.ok(sequence.endsWith('\x07'));
    assert.ok(sequence.includes(payload));
    assert.equal(buildArtOverlayClearSequence('poster'), '\x1b]777;art=clear;poster\x07');
    assert.equal(buildArtOverlayClearSequence(), '\x1b]777;art=clear\x07');
    assert.equal(makeArtOverlayFrame('poster', -1, 0, 10, 4, grid), null);
  });

  it('reserves artwork areas and passes overlay frames when hosted in the native window', async () => {
    process.env.OPENLAUNCHER_WINDOW_HOST = '1';
    delete process.env.NO_COLOR;
    configureColor(true);
    const grid = parseAsciiArtHtml(SAMPLE_HTML)!;
    const provider = {
      render: () => ['SHOULD_NOT_RENDER'],
      placeholder: () => ['No art'],
      grid: () => grid,
    };
    const session = new FakeSession(110, 30, [keyEvent('escape')]);
    const outcome = await selectMenu(session as unknown as TerminalSession, {
      chrome: TEST_CHROME,
      title: 'Overview',
      items: [{ value: 'launch', label: 'Launch' }],
      artwork: { providerFor: () => provider },
    });
    assert.equal(outcome.type, 'back');
    const firstOverlays = session.overlays[0]!;
    assert.deepEqual(
      firstOverlays.map((frame) => frame.slot),
      ['poster'],
    );
    const [poster] = firstOverlays;
    // Canvas at 110 cols has width 104, left margin 3, body starts at row 6.
    // The 3x2 test grid fits the 30x20 poster box at 30x20 cells.
    assert.deepEqual(
      { x: poster!.x, y: poster!.y, width: poster!.width, height: poster!.height },
      { x: 3, y: 6, width: 30, height: 20 },
    );
    assert.equal(session.frames[0]!.includes('SHOULD_NOT_RENDER'), false);
    assert.ok(session.frames[0]!.includes('Launch'));

    // Small terminals and NO_COLOR keep the inline (non-overlay) rendering path.
    const small = new FakeSession(60, 14, [keyEvent('escape')]);
    await selectMenu(small as unknown as TerminalSession, {
      chrome: TEST_CHROME,
      title: 'Overview',
      items: [{ value: 'launch', label: 'Launch' }],
      artwork: { providerFor: () => provider },
    });
    assert.deepEqual(small.overlays.at(-1), []);

    process.env.NO_COLOR = '1';
    configureColor(false);
    const plain = new FakeSession(110, 30, [keyEvent('escape')]);
    await selectMenu(plain as unknown as TerminalSession, {
      chrome: TEST_CHROME,
      title: 'Overview',
      items: [{ value: 'launch', label: 'Launch' }],
      artwork: { providerFor: () => provider },
    });
    assert.deepEqual(plain.overlays.at(-1), []);
    assert.ok(plain.frames.some((frame) => frame.includes('SHOULD_NOT_RENDER')));
  });
});

describe('launch wait screen banner', () => {
  const savedEnvironment = {
    host: process.env.OPENLAUNCHER_WINDOW_HOST,
    noColor: process.env.NO_COLOR,
  };

  beforeEach(() => {
    process.env.NO_COLOR = '1';
    configureColor(false);
  });

  afterEach(() => {
    if (savedEnvironment.host === undefined) delete process.env.OPENLAUNCHER_WINDOW_HOST;
    else process.env.OPENLAUNCHER_WINDOW_HOST = savedEnvironment.host;
    if (savedEnvironment.noColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = savedEnvironment.noColor;
  });

  it('shows a full-width banner inline and as a native overlay while the game runs', () => {
    const root = makeRoot();
    try {
      const paths = getPaths(root);
      ensureLayout(paths);
      const exe = path.join(root, 'Games', 'Demo', 'Demo.exe');
      writeExe(exe);
      const game: Game = {
        id: 'demo',
        name: 'Demo',
        exe,
        prefix: 'demo',
        proton: null,
        args: [],
        appId: '504230',
        addedAt: new Date().toISOString(),
        lastPlayedAt: null,
        playCount: 0,
        totalPlaySeconds: 0,
        lastExitCode: null,
      };
      const banner = artworkFile(paths, '504230', 'banner');
      fs.mkdirSync(artworkDir(paths, '504230'), { recursive: true });
      fs.writeFileSync(banner, wideHtml(400, 40));
      const provider = createGameArtworkProvider(paths, game);
      const plan = {
        game,
        protonTag: 'GE-Proton11-20',
        prefixName: 'demo',
        prefixDir: path.join(root, 'prefixes', 'demo'),
        exe,
        args: [],
      } as unknown as LaunchPlan;

      delete process.env.OPENLAUNCHER_WINDOW_HOST;
      const inline = withColor(false, () =>
        buildLaunchFrame(new FakeSession(110, 30, []), TEST_CHROME, plan, Date.now(), 0, provider),
      );
      assert.deepEqual(inline.overlays, []);
      assert.ok(inline.frame.includes('x'.repeat(104)), 'banner should span the content width');
      assert.match(inline.frame, /Running Demo/);
      assert.match(inline.frame, /press x or Ctrl\+C to exit the game/);
      assert.match(inline.frame, /x \/ ctrl\+c exit game/);

      const stopping = withColor(false, () =>
        buildLaunchFrame(new FakeSession(110, 30, []), TEST_CHROME, plan, Date.now(), 0, provider, true),
      );
      assert.match(stopping.frame, /Stopping Demo/);
      assert.match(stopping.frame, /closing the game process/);
      assert.match(stopping.frame, /stopping game/);

      process.env.OPENLAUNCHER_WINDOW_HOST = '1';
      delete process.env.NO_COLOR;
      configureColor(true);
      const native = buildLaunchFrame(
        new FakeSession(110, 30, []),
        TEST_CHROME,
        plan,
        Date.now(),
        0,
        provider,
      );
      assert.deepEqual(
        native.overlays.map((frame) => frame.slot),
        ['banner'],
      );
      const [overlay] = native.overlays;
      assert.deepEqual(
        { x: overlay!.x, y: overlay!.y, width: overlay!.width, height: overlay!.height },
        { x: 3, y: 6, width: 104, height: 10 },
      );
      assert.equal(native.frame.includes('x'.repeat(104)), false);
      assert.match(native.frame, /Running Demo/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('stops the running game from the TUI with x and returns a stopped summary', async () => {
    const root = makeRoot();
    try {
      const paths = getPaths(root);
      ensureLayout(paths);
      const exe = path.join(root, 'Games', 'Hold Game', 'HoldGame.exe');
      writeExe(exe);
      const library = loadLibrary(paths);
      const { game } = addGame(paths, library, exe, { name: 'Hold Game' }, root, paths.defaultGamesDir);
      saveLibrary(paths, library);

      const protonDir = path.join(paths.protonDir, 'GE-Proton99-01');
      fs.mkdirSync(protonDir, { recursive: true });
      const childPidFile = path.join(root, 'hold-child.pid');
      const proton = path.join(protonDir, 'proton');
      fs.writeFileSync(
        proton,
        `#!/usr/bin/env bash\nsleep 30 &\nchild=$!\nprintf '%s\\n' "$child" > "${childPidFile}"\nwait "$child"\n`,
      );
      fs.chmodSync(proton, 0o755);
      const config = loadConfig(paths);
      config.defaultProton = 'GE-Proton99-01';
      saveConfig(paths, config);

      const session = new FakeSession(110, 30, [keyEvent('return')]);
      const pending = launchInteractive(
        session as unknown as TerminalSession,
        paths,
        game.id,
        ['Library', 'Hold Game'],
      );
      const deadline = Date.now() + 3000;
      while (!fs.existsSync(childPidFile)) {
        if (Date.now() > deadline) throw new Error('Timed out waiting for the held game process');
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      const childPid = Number(fs.readFileSync(childPidFile, 'utf8').trim());
      assert.ok(childPid > 0);
      assert.ok(session.frames.some((frame) => /Running Hold Game/.test(frame)));
      assert.ok(session.frames.some((frame) => /x \/ ctrl\+c exit game/.test(frame)));

      session.emit(keyEvent('x'));
      const outcome = await pending;
      assert.equal(outcome.ok, true);
      assert.equal(outcome.exitCode, 143);
      assert.ok(session.frames.some((frame) => /Stopping Hold Game/.test(frame)));
      assert.ok(session.frames.some((frame) => /Hold Game stopped from launcher/.test(frame)));
      assert.ok(session.frames.some((frame) => /The launcher stopped the game at your request/.test(frame)));
      assert.equal(fs.existsSync(childPidFile), true);
      try {
        process.kill(childPid, 0);
        assert.fail('held game process should have been stopped');
      } catch (error) {
        assert.equal((error as NodeJS.ErrnoException).code, 'ESRCH');
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
