import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { APP_VERSION, isSeaRuntime, type AppPaths } from './paths.js';
import { LauncherError, toLauncherError } from './errors.js';
import { normalizeAppId } from './appid.js';

export const ARTWORK_KINDS = ['banner', 'poster'] as const;
export type ArtworkKind = (typeof ARTWORK_KINDS)[number];

/** Pinned converter version, matching the reference ascii-magic output. */
export const ASCII_MAGIC_VERSION = '2.7.5';
export const RENDER_SCRIPT_ASSET_KEY = 'openlauncher-render-ascii';
const RENDER_SCRIPT_NAME = 'render_ascii.py';

const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MAX_HTML_BYTES = 16 * 1024 * 1024;

/** High-resolution character grid sizes generated from the store images. */
export const ARTWORK_COLUMNS: Record<ArtworkKind, number> = {
  banner: 400,
  poster: 200,
};
export const ARTWORK_WIDTH_RATIO = 2;
/** Cached HTML narrower than this fraction of the target columns is regenerated. */
const ARTWORK_MIN_COLUMNS_RATIO = 0.9;

/** Store CDN image URLs. Only the generated ASCII HTML is cached locally. */
export function artworkImageUrl(appId: string, kind: ArtworkKind): string {
  const file = kind === 'banner' ? 'header.jpg' : 'hero_capsule.jpg';
  return `https://shared.fastly.steamstatic.com/store_item_assets/steam/apps/${appId}/${file}`;
}

export function artworkDir(paths: Pick<AppPaths, 'cacheDir'>, appId: string): string {
  return path.join(paths.cacheDir, 'artwork', appId);
}

export function artworkFile(paths: Pick<AppPaths, 'cacheDir'>, appId: string, kind: ArtworkKind): string {
  return path.join(artworkDir(paths, appId), `${kind}.html`);
}

/** True when a cached HTML file looks like ascii-magic output. */
export function looksLikeArtworkHtml(html: string): boolean {
  if (html.length < 32 || html.length > MAX_HTML_BYTES) return false;
  return /<pre[\s>]/i.test(html) && /<\/pre>/i.test(html) && /<span[\s>]/i.test(html);
}

/** Widest rendered row (in characters) found in an ascii-magic HTML document. */
export function artworkHtmlMaxColumns(html: string): number {
  const preMatch = /<pre\b[^>]*>([\s\S]*?)<\/pre\s*>/i.exec(html);
  if (!preMatch) return 0;
  let widest = 0;
  for (const rawRow of preMatch[1]!.split(/<br\s*\/?>/i)) {
    // Entities such as &amp; represent one character; ascii-magic output is ASCII.
    const text = rawRow.replace(/<[^>]*>/g, '').replace(/&[^;\s]+;/g, 'x');
    if (text.length > widest) widest = text.length;
  }
  return widest;
}

/** Minimum number of columns expected from a current-resolution cache file. */
export function minArtworkColumns(kind: ArtworkKind): number {
  return Math.floor(ARTWORK_COLUMNS[kind] * ARTWORK_MIN_COLUMNS_RATIO);
}

/** True when HTML was generated with the current high-resolution column target. */
export function hasCurrentArtworkResolution(kind: ArtworkKind, html: string): boolean {
  return artworkHtmlMaxColumns(html) >= minArtworkColumns(kind);
}

/** Check whether generated ASCII HTML is cached for a kind. */
export function hasCachedArtwork(
  paths: Pick<AppPaths, 'cacheDir'>,
  appId: string,
  kind: ArtworkKind,
  options: { validate?: boolean } = {},
): boolean {
  const file = artworkFile(paths, appId, kind);
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_HTML_BYTES) return false;
    if (!options.validate) return true;
    const html = fs.readFileSync(file, 'utf8');
    return looksLikeArtworkHtml(html) && hasCurrentArtworkResolution(kind, html);
  } catch {
    return false;
  }
}

export interface ArtworkCacheStatus {
  banner: boolean;
  poster: boolean;
  ready: boolean;
}

export function artworkCacheStatus(
  paths: Pick<AppPaths, 'cacheDir'>,
  appId: string,
  options: { validate?: boolean } = {},
): ArtworkCacheStatus {
  const banner = hasCachedArtwork(paths, appId, 'banner', options);
  const poster = hasCachedArtwork(paths, appId, 'poster', options);
  return { banner, poster, ready: banner && poster };
}

// ---------------------------------------------------------------------------
// Self-contained ascii-magic virtual environment
// ---------------------------------------------------------------------------

export function asciiVenvDir(paths: Pick<AppPaths, 'dataDir'>): string {
  return path.join(paths.dataDir, 'tools', 'ascii-venv');
}

export function asciiVenvPython(paths: Pick<AppPaths, 'dataDir'>): string {
  return path.join(asciiVenvDir(paths), 'bin', 'python');
}

interface ProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

interface RunProcessOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

const MAX_CAPTURED_OUTPUT = 64 * 1024;

function appendCapped(current: string, chunk: string): string {
  if (current.length >= MAX_CAPTURED_OUTPUT) return current;
  return `${current}${chunk}`.slice(0, MAX_CAPTURED_OUTPUT);
}

function runProcess(command: string, args: string[], options: RunProcessOptions = {}): Promise<ProcessResult> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;

    const finish = (result: ProcessResult): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(result);
    };

    const killTree = (child: ReturnType<typeof spawn>): void => {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
      } catch {
        // Process group may already be gone.
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore.
      }
    };

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env ?? process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: process.platform !== 'win32',
      });
    } catch (error) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: error instanceof Error ? error.message : String(error),
        timedOut: false,
      });
      return;
    }

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout = appendCapped(stdout, typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = appendCapped(stderr, typeof chunk === 'string' ? chunk : chunk.toString('utf8'));
    });
    child.on('error', (error) => {
      finish({ code: null, signal: null, stdout, stderr: `${stderr}${error.message}`, timedOut });
    });
    child.on('close', (code, signal) => {
      finish({ code, signal, stdout, stderr, timedOut });
    });

    if (options.timeoutMs && options.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, options.timeoutMs);
      timer.unref?.();
    }
  });
}

function processErrorDetail(result: ProcessResult, fallback = 'The command failed.'): string {
  const text = `${result.stderr}\n${result.stdout}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
    .slice(-3)
    .join(' · ');
  if (result.timedOut) return 'Timed out waiting for the converter.';
  return text ? text.slice(0, 320) : fallback;
}

export interface EnsureAsciiVenvOptions {
  /** System Python used only to create the venv (defaults to python3). */
  python?: string;
  timeoutMs?: number;
  installTimeoutMs?: number;
  onProgress?: (message: string) => void;
}

export interface AsciiVenv {
  python: string;
  created: boolean;
}

async function probeAsciiMagic(python: string, timeoutMs = 5000): Promise<boolean> {
  const result = await runProcess(python, ['-c', 'import ascii_magic'], { timeoutMs });
  return result.code === 0;
}

async function installAsciiMagic(
  python: string,
  options: EnsureAsciiVenvOptions,
): Promise<{ ok: boolean; detail: string }> {
  const result = await runProcess(
    python,
    [
      '-m',
      'pip',
      'install',
      '--disable-pip-version-check',
      '--no-input',
      '--quiet',
      `ascii-magic==${ASCII_MAGIC_VERSION}`,
    ],
    {
      timeoutMs: options.installTimeoutMs ?? 180000,
      env: {
        ...process.env,
        PIP_DISABLE_PIP_VERSION_CHECK: '1',
        PIP_NO_INPUT: '1',
      },
    },
  );
  if (result.code === 0) return { ok: true, detail: '' };
  return { ok: false, detail: processErrorDetail(result, 'pip install failed.') };
}

const venvTasks = new Map<string, Promise<AsciiVenv>>();

/**
 * Ensure OpenLauncher's own Python virtual environment contains ascii-magic.
 * System Python is only used to create the venv; packages are never installed
 * into the system interpreter. Failed setups are cleaned up and retried later.
 */
export function ensureAsciiVenv(paths: Pick<AppPaths, 'dataDir'>, options: EnsureAsciiVenvOptions = {}): Promise<AsciiVenv> {
  const dir = asciiVenvDir(paths);
  const key = path.resolve(dir);
  const inFlight = venvTasks.get(key);
  if (inFlight) return inFlight;

  const task = (async (): Promise<AsciiVenv> => {
    const python = asciiVenvPython(paths);
    if (fs.existsSync(python)) {
      if (await probeAsciiMagic(python)) return { python, created: false };
      options.onProgress?.('Repairing the isolated converter environment…');
      if (fs.existsSync(python)) {
        const repaired = await installAsciiMagic(python, options);
        if (repaired.ok && (await probeAsciiMagic(python))) return { python, created: false };
      }
      fs.rmSync(dir, { recursive: true, force: true });
    }

    options.onProgress?.('Creating isolated converter environment…');
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
    const systemPython = options.python?.trim() || process.env.OPENLAUNCHER_PYTHON?.trim() || 'python3';
    const venvResult = await runProcess(systemPython, ['-m', 'venv', dir], {
      timeoutMs: options.timeoutMs ?? 60000,
      env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: '1' },
    });
    if (venvResult.code !== 0) {
      fs.rmSync(dir, { recursive: true, force: true });
      const detail = processErrorDetail(venvResult, `Could not run ${systemPython} -m venv.`);
      throw new LauncherError('Could not create the isolated artwork converter environment.', {
        hint: `Python 3 with the venv module is required (set OPENLAUNCHER_PYTHON if python3 is installed elsewhere). ${detail}`,
      });
    }

    options.onProgress?.('Installing ascii-magic into the isolated environment…');
    const installed = await installAsciiMagic(python, options);
    if (!installed.ok || !(await probeAsciiMagic(python))) {
      fs.rmSync(dir, { recursive: true, force: true });
      throw new LauncherError('Could not install the ascii-magic artwork converter.', {
        hint: `The first artwork load needs network access to PyPI. ${installed.detail}`.trim(),
      });
    }
    return { python, created: true };
  })();

  venvTasks.set(key, task);
  task.finally(() => {
    if (venvTasks.get(key) === task) venvTasks.delete(key);
  }).catch(() => {
    // The caller awaits the original promise; avoid an unhandled rejection here.
  });
  return task;
}

// ---------------------------------------------------------------------------
// Bundled converter script
// ---------------------------------------------------------------------------

interface SeaModule {
  isSea(): boolean;
  getAsset(key: string): ArrayBuffer;
}

function getSeaModule(): SeaModule | null {
  try {
    const getter = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getter !== 'function') return null;
    const sea = getter('node:sea') as Partial<SeaModule> | undefined;
    if (!sea || typeof sea.isSea !== 'function' || typeof sea.getAsset !== 'function') return null;
    return sea as SeaModule;
  } catch {
    return null;
  }
}

function extractRenderScript(paths: Pick<AppPaths, 'dataDir'>, bytes: Uint8Array): string {
  const toolsDir = path.join(paths.dataDir, 'tools');
  const target = path.join(toolsDir, RENDER_SCRIPT_NAME);
  try {
    if (fs.readFileSync(target).equals(bytes)) return target;
  } catch {
    // Not extracted yet, or outdated.
  }
  fs.mkdirSync(toolsDir, { recursive: true });
  const tmp = path.join(toolsDir, `.${RENDER_SCRIPT_NAME}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(tmp, bytes);
  fs.renameSync(tmp, target);
  return target;
}

/** Locate the Python converter script (SEA asset, explicit override, or project). */
export function resolveRenderScript(
  paths: Pick<AppPaths, 'root' | 'dataDir'>,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.OPENLAUNCHER_RENDER_SCRIPT?.trim();
  if (explicit) {
    const candidate = path.resolve(explicit);
    if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    throw new LauncherError(`ASCII converter script not found at ${candidate}.`, {
      hint: 'Point OPENLAUNCHER_RENDER_SCRIPT at scripts/render_ascii.py or rebuild OpenLauncher.',
    });
  }

  if (isSeaRuntime()) {
    const sea = getSeaModule();
    if (!sea) {
      throw new LauncherError('The ASCII artwork converter is unavailable in this binary.', {
        hint: 'Rebuild OpenLauncher with "npm run build".',
      });
    }
    let asset: ArrayBuffer;
    try {
      asset = sea.getAsset(RENDER_SCRIPT_ASSET_KEY);
    } catch {
      throw new LauncherError('The ASCII artwork converter is not embedded in this binary.', {
        hint: 'Rebuild OpenLauncher with "npm run build".',
      });
    }
    return extractRenderScript(paths, new Uint8Array(asset));
  }

  const candidates = [path.join(paths.root, 'scripts', RENDER_SCRIPT_NAME)];
  const argv1 = process.argv[1];
  if (argv1 && /(^|[\\/])src[\\/](?:cli|index)\.(ts|js|mts|mjs)$/.test(argv1)) {
    candidates.push(path.resolve(path.dirname(argv1), '..', 'scripts', RENDER_SCRIPT_NAME));
  }
  if (typeof __dirname !== 'undefined') {
    candidates.push(path.resolve(__dirname, '..', '..', 'scripts', RENDER_SCRIPT_NAME));
  }
  candidates.push(path.join(process.cwd(), 'scripts', RENDER_SCRIPT_NAME));

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next location.
    }
  }
  throw new LauncherError('The ASCII artwork converter script is missing.', {
    hint: 'Rebuild OpenLauncher with "npm run build", or run from the project root.',
  });
}

// ---------------------------------------------------------------------------
// Download and conversion
// ---------------------------------------------------------------------------

export interface DownloadArtworkOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  maxBytes?: number;
}

async function writeAll(handle: fs.promises.FileHandle, buffer: Buffer): Promise<void> {
  let offset = 0;
  while (offset < buffer.length) {
    const { bytesWritten } = await handle.write(buffer, offset, buffer.length - offset);
    if (bytesWritten <= 0) throw new LauncherError('Could not write downloaded artwork to disk.');
    offset += bytesWritten;
  }
}

/** Download one image to a temporary path, validating status, type, and size. */
export async function downloadArtworkImage(
  url: string,
  destination: string,
  options: DownloadArtworkOptions = {},
): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 30000;
  const maxBytes = options.maxBytes ?? MAX_IMAGE_BYTES;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  let handle: fs.promises.FileHandle | null = null;
  try {
    let response: Response;
    try {
      response = await fetchImpl(url, {
        signal: controller.signal,
        headers: { 'User-Agent': `OpenLauncher/${APP_VERSION}` },
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new LauncherError('Timed out downloading artwork from the store CDN.', {
          hint: `No response from ${url} within ${Math.round(timeoutMs / 1000)} seconds.`,
        });
      }
      throw new LauncherError('Could not download artwork from the store CDN.', {
        hint: toLauncherError(error).message,
      });
    }

    if (!response.ok) {
      throw new LauncherError(`Artwork download failed (HTTP ${response.status}).`, {
        hint: `The store did not return an image for ${url}. Check the App ID and your network connection.`,
      });
    }
    const contentType = (response.headers.get('content-type') ?? '').split(';')[0]?.trim().toLowerCase() ?? '';
    if (!contentType.startsWith('image/')) {
      throw new LauncherError('The store returned an unexpected artwork response.', {
        hint: `Expected an image but received ${contentType || 'an unknown content type'}.`,
      });
    }
    const declaredLength = Number.parseInt(response.headers.get('content-length') ?? '', 10);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new LauncherError('Artwork image is too large to download.', {
        hint: `The image exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
      });
    }

    handle = await fs.promises.open(destination, 'w');
    let received = 0;
    if (response.body) {
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        received += value.byteLength;
        if (received > maxBytes) {
          try {
            await reader.cancel();
          } catch {
            // Ignore cancellation errors; the size error is what matters.
          }
          throw new LauncherError('Artwork image is too large to download.', {
            hint: `The image exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
          });
        }
        await writeAll(handle, Buffer.from(value));
      }
    } else {
      const buffer = Buffer.from(await response.arrayBuffer());
      received = buffer.byteLength;
      if (received > maxBytes) {
        throw new LauncherError('Artwork image is too large to download.', {
          hint: `The image exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`,
        });
      }
      await writeAll(handle, buffer);
    }
    if (received === 0) {
      throw new LauncherError('The downloaded artwork image was empty.', {
        hint: `No image data was returned for ${url}.`,
      });
    }
  } catch (error) {
    await handle?.close().catch(() => undefined);
    handle = null;
    try {
      fs.rmSync(destination, { force: true });
    } catch {
      // Ignore cleanup failures.
    }
    if (controller.signal.aborted && !(error instanceof LauncherError)) {
      throw new LauncherError('Timed out downloading artwork from the store CDN.', {
        hint: `No response from ${url} within ${Math.round(timeoutMs / 1000)} seconds.`,
      });
    }
    throw error instanceof LauncherError ? error : toLauncherError(error);
  } finally {
    clearTimeout(timer);
  }
  await handle?.close();
}

export interface ConverterRunOptions {
  python: string;
  script: string;
  image: string;
  output: string;
  columns: number;
  widthRatio: number;
  timeoutMs?: number;
}

export async function convertImageToHtml(options: ConverterRunOptions): Promise<void> {
  const result = await runProcess(
    options.python,
    [
      options.script,
      options.image,
      options.output,
      '--columns',
      String(options.columns),
      '--width-ratio',
      String(options.widthRatio),
    ],
    { timeoutMs: options.timeoutMs ?? 120000 },
  );
  if (result.code !== 0) {
    throw new LauncherError('Could not convert artwork to ASCII.', {
      hint: processErrorDetail(result),
    });
  }
}

export interface ArtworkKindResult {
  kind: ArtworkKind;
  status: 'cached' | 'generated' | 'failed';
  path: string;
  error?: string;
  hint?: string;
}

export interface GenerateArtworkResult {
  appId: string;
  dir: string;
  banner: ArtworkKindResult;
  poster: ArtworkKindResult;
  ok: boolean;
}

export interface GenerateArtworkOptions {
  refresh?: boolean;
  fetchImpl?: typeof fetch;
  /** Override image URLs (used by tests). */
  urls?: Partial<Record<ArtworkKind, string>>;
  onProgress?: (message: string) => void;
  /** System Python used only to create the local converter venv. */
  python?: string;
  renderScript?: string;
  fetchTimeoutMs?: number;
  venvTimeoutMs?: number;
  installTimeoutMs?: number;
  converterTimeoutMs?: number;
  maxImageBytes?: number;
  ensureVenv?: (paths: AppPaths, options: EnsureAsciiVenvOptions) => Promise<AsciiVenv>;
  runConverter?: (options: ConverterRunOptions) => Promise<void>;
}

function failureResult(kind: ArtworkKind, target: string, error: unknown): ArtworkKindResult {
  if (error instanceof LauncherError) {
    return { kind, status: 'failed', path: target, error: error.message, hint: error.hint };
  }
  return { kind, status: 'failed', path: target, error: toLauncherError(error).message };
}

/**
 * Download header/hero_capsule images to a temporary folder, convert them with
 * the isolated ascii-magic venv, and atomically cache only the generated HTML.
 * Temporary images and work files are always removed.
 */
export async function generateArtwork(
  paths: AppPaths,
  appIdInput: string,
  options: GenerateArtworkOptions = {},
): Promise<GenerateArtworkResult> {
  const appId = normalizeAppId(appIdInput);
  if (!appId) {
    throw new LauncherError(`Invalid Steam App ID "${appIdInput}".`, {
      hint: 'Use digits only, for example 242920.',
    });
  }
  const dir = artworkDir(paths, appId);
  const results = new Map<ArtworkKind, ArtworkKindResult>();
  const pending: ArtworkKind[] = [];

  for (const kind of ARTWORK_KINDS) {
    const target = artworkFile(paths, appId, kind);
    if (!options.refresh && hasCachedArtwork(paths, appId, kind, { validate: true })) {
      results.set(kind, { kind, status: 'cached', path: target });
    } else {
      pending.push(kind);
      results.set(kind, { kind, status: 'failed', path: target });
    }
  }

  if (pending.length > 0) {
    fs.mkdirSync(paths.cacheDir, { recursive: true });
    const workDir = fs.mkdtempSync(path.join(paths.cacheDir, 'artwork-work-'));
    try {
      options.onProgress?.('Downloading artwork from the store CDN…');
      const downloads = await Promise.all(
        pending.map(async (kind): Promise<{ kind: ArtworkKind; image: string; error?: unknown }> => {
          const url = options.urls?.[kind] ?? artworkImageUrl(appId, kind);
          const image = path.join(workDir, `${kind}.jpg`);
          try {
            await downloadArtworkImage(url, image, {
              fetchImpl: options.fetchImpl,
              timeoutMs: options.fetchTimeoutMs,
              maxBytes: options.maxImageBytes,
            });
            return { kind, image };
          } catch (error) {
            results.set(kind, failureResult(kind, artworkFile(paths, appId, kind), error));
            return { kind, image, error };
          }
        }),
      );
      const ready = downloads.filter((entry) => !entry.error);

      if (ready.length > 0) {
        let script = '';
        let venv: AsciiVenv | null = null;
        let setupError: unknown = null;
        try {
          script = options.renderScript ?? resolveRenderScript(paths);
          options.onProgress?.('Preparing the isolated ASCII converter…');
          venv = await (options.ensureVenv ?? ensureAsciiVenv)(paths, {
            python: options.python,
            timeoutMs: options.venvTimeoutMs,
            installTimeoutMs: options.installTimeoutMs,
            onProgress: options.onProgress,
          });
        } catch (error) {
          setupError = error;
        }

        if (setupError || !venv) {
          for (const entry of ready) {
            results.set(entry.kind, failureResult(entry.kind, artworkFile(paths, appId, entry.kind), setupError));
          }
        } else {
          const converter = options.runConverter ?? convertImageToHtml;
          for (const entry of ready) {
            const target = artworkFile(paths, appId, entry.kind);
            const tmpHtml = path.join(workDir, `${entry.kind}.html`);
            try {
              options.onProgress?.(`Converting the ${entry.kind} to ASCII…`);
              await converter({
                python: venv.python,
                script,
                image: entry.image,
                output: tmpHtml,
                columns: ARTWORK_COLUMNS[entry.kind],
                widthRatio: ARTWORK_WIDTH_RATIO,
                timeoutMs: options.converterTimeoutMs,
              });
              const stat = fs.statSync(tmpHtml);
              if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_HTML_BYTES) {
                throw new LauncherError('The ASCII converter produced an empty or oversized file.');
              }
              const html = fs.readFileSync(tmpHtml, 'utf8');
              if (!looksLikeArtworkHtml(html)) {
                throw new LauncherError('The ASCII converter produced an unexpected HTML file.', {
                  hint: 'The generated HTML did not contain the expected ASCII art markup.',
                });
              }
              if (!hasCurrentArtworkResolution(entry.kind, html)) {
                throw new LauncherError('The ASCII converter produced artwork at an unexpected resolution.', {
                  hint: `Expected about ${ARTWORK_COLUMNS[entry.kind]} columns of ASCII art.`,
                });
              }
              fs.mkdirSync(dir, { recursive: true });
              const tmpTarget = `${target}.${process.pid}.${Date.now()}.tmp`;
              try {
                fs.writeFileSync(tmpTarget, html, 'utf8');
                fs.renameSync(tmpTarget, target);
              } catch (error) {
                fs.rmSync(tmpTarget, { force: true });
                throw error;
              }
              results.set(entry.kind, { kind: entry.kind, status: 'generated', path: target });
            } catch (error) {
              results.set(entry.kind, failureResult(entry.kind, target, error));
            }
          }
        }
      }
    } finally {
      fs.rmSync(workDir, { recursive: true, force: true });
    }
  }

  const banner = results.get('banner')!;
  const poster = results.get('poster')!;
  return {
    appId,
    dir,
    banner,
    poster,
    ok: banner.status !== 'failed' && poster.status !== 'failed',
  };
}

/** Combine an artwork result failure into one readable line for notices. */
export function describeArtworkFailure(result: GenerateArtworkResult): string {
  const failed = [result.banner, result.poster].filter((entry) => entry.status === 'failed');
  if (failed.length === 0) return '';
  const first = failed[0]!;
  const message = first.error ?? 'Artwork generation failed.';
  return first.hint ? `${message} ${first.hint}` : message;
}
