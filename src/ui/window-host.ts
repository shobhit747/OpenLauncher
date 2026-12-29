import { spawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeHex } from '../core/color.js';
import { LauncherError } from '../core/errors.js';
import { APP_NAME, isSeaRuntime, type AppPaths } from '../core/paths.js';

/** Key of the native GTK helper embedded in the single-file SEA binary. */
export const WINDOW_HELPER_ASSET_KEY = 'openlauncher-window';
const HELPER_NAME = 'openlauncher-window';

export interface ChildCommand {
  command: string;
  args: string[];
}

export interface WindowHostLaunchOptions {
  /** Environment for the helper (defaults to the current process environment). */
  env?: NodeJS.ProcessEnv;
  /** Whether the child TUI should render colours (defaults to true). */
  color?: boolean;
  /** Accent colour to paint in the native window header (#rrggbb or null default). */
  accentColor?: string | null;
  /** How long to wait for the helper's READY handshake. */
  timeoutMs?: number;
  /** Explicit helper executable, primarily for tests and development. */
  helperPath?: string;
}

export type WindowHostLaunchResult =
  | { started: true; helperPath: string }
  | { started: false; reason: string; detail?: string };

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

/** True when DISPLAY or WAYLAND_DISPLAY suggests a graphical session is available. */
export function graphicalSessionAvailable(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.DISPLAY?.trim() || env.WAYLAND_DISPLAY?.trim());
}

/**
 * Build the command that runs the existing inline TUI inside the helper's PTY.
 * SEA binaries re-execute themselves; source/development runs re-use Node and
 * the current entry point (including tsx loaders).
 */
export function windowChildCommand(): ChildCommand {
  if (isSeaRuntime()) {
    return { command: process.execPath, args: ['--tui'] };
  }
  const entry = process.argv[1];
  if (!entry) {
    throw new LauncherError('Cannot locate the OpenLauncher entry point for window mode.', {
      hint: 'Use the built ./openlauncher binary, or run with --tui.',
    });
  }
  return { command: process.execPath, args: [...process.execArgv, entry, '--tui'] };
}

function helperDigest(bytes: Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 20);
}

/**
 * Write the embedded helper into `<root>/data/cache/window-host/<digest>/` and
 * return its executable path. Existing copies are reused; stale versions are
 * pruned so rebuilds do not accumulate old binaries.
 */
export function extractWindowHelper(paths: Pick<AppPaths, 'cacheDir'>, bytes: Uint8Array): string {
  const digest = helperDigest(bytes);
  const cacheRoot = path.join(paths.cacheDir, 'window-host');
  const dir = path.join(cacheRoot, digest);
  const target = path.join(dir, HELPER_NAME);

  try {
    const existing = fs.statSync(target);
    if (existing.isFile() && existing.size === bytes.byteLength && (existing.mode & 0o111) !== 0) {
      pruneHelperCache(cacheRoot, digest);
      return target;
    }
  } catch {
    // Not extracted yet.
  }

  fs.mkdirSync(dir, { recursive: true });
  const temporary = path.join(dir, `.${HELPER_NAME}.${process.pid}.${Date.now()}.tmp`);
  fs.writeFileSync(temporary, bytes, { mode: 0o755 });
  fs.chmodSync(temporary, 0o755);
  fs.renameSync(temporary, target);
  pruneHelperCache(cacheRoot, digest);
  return target;
}

function pruneHelperCache(cacheRoot: string, keep: string): void {
  try {
    for (const entry of fs.readdirSync(cacheRoot)) {
      if (entry === keep) continue;
      fs.rmSync(path.join(cacheRoot, entry), { recursive: true, force: true });
    }
  } catch {
    // Cache pruning is best-effort.
  }
}

/**
 * Locate the native window helper: explicit override, an embedded SEA asset,
 * or the helper produced by `npm run build` during source development.
 */
export function resolveWindowHelper(
  paths: Pick<AppPaths, 'root' | 'cacheDir'>,
  env: NodeJS.ProcessEnv = process.env,
  override?: string,
): string {
  const explicit = override ?? env.OPENLAUNCHER_WINDOW_HELPER?.trim();
  if (explicit) {
    const candidate = path.resolve(explicit);
    if (!fs.existsSync(candidate)) {
      throw new LauncherError(`Window host helper not found at ${candidate}.`, {
        hint: 'Rebuild OpenLauncher with "npm run build", or run with --tui.',
      });
    }
    return candidate;
  }

  if (isSeaRuntime()) {
    const sea = getSeaModule();
    if (!sea) {
      throw new LauncherError('The window host is unavailable in this binary.', {
        hint: 'Run with --tui to use the terminal interface.',
      });
    }
    let asset: ArrayBuffer;
    try {
      asset = sea.getAsset(WINDOW_HELPER_ASSET_KEY);
    } catch {
      throw new LauncherError('The window host is not embedded in this binary.', {
        hint: 'Rebuild the launcher with "npm run build", or run with --tui.',
      });
    }
    return extractWindowHelper(paths, new Uint8Array(asset));
  }

  const candidates = [path.join(paths.root, 'build', HELPER_NAME)];
  if (typeof __dirname !== 'undefined') {
    candidates.push(path.resolve(__dirname, '..', '..', 'build', HELPER_NAME));
  }
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Try the next location.
    }
  }
  throw new LauncherError('The window host helper has not been built.', {
    hint: 'Run "npm run build" (requires GTK 3 development packages), or use --tui.',
  });
}

function firstLine(text: string): string {
  return text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? '';
}

/**
 * Start the detached GTK window host and wait for its READY handshake.
 * Never throws for ordinary launch failures; callers decide whether to fall
 * back to the inline TUI or report an error.
 */
export function launchInWindow(
  paths: Pick<AppPaths, 'root' | 'cacheDir'>,
  options: WindowHostLaunchOptions = {},
): Promise<WindowHostLaunchResult> {
  let helperPath: string;
  let childCommand: ChildCommand;
  try {
    helperPath = resolveWindowHelper(paths, options.env ?? process.env, options.helperPath);
    childCommand = windowChildCommand();
  } catch (error) {
    if (error instanceof LauncherError) {
      return Promise.resolve({ started: false, reason: error.message, detail: error.hint });
    }
    return Promise.resolve({
      started: false,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  const env: NodeJS.ProcessEnv = { ...(options.env ?? process.env) };
  env.OPENLAUNCHER_HOME = paths.root;
  env.OPENLAUNCHER_WINDOW_HOST = '1';
  env.OPENLAUNCHER_ACCENT = normalizeHex(options.accentColor ?? '') ?? '#ffafd7';
  if (options.color === false) env.NO_COLOR = '1';
  else delete env.NO_COLOR;

  const args = ['--title', APP_NAME, '--', childCommand.command, ...childCommand.args];
  let child: ChildProcess;
  try {
    child = spawn(helperPath, args, {
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
  } catch (error) {
    return Promise.resolve({
      started: false,
      reason: error instanceof Error ? error.message : String(error),
    });
  }

  const timeoutMs = options.timeoutMs ?? 15000;
  return new Promise<WindowHostLaunchResult>((resolve) => {
    let settled = false;
    let stdoutText = '';
    let stderrText = '';

    const cleanupListeners = (): void => {
      clearTimeout(timer);
      child.stdout?.off('data', onStdout);
      child.stderr?.off('data', onStderr);
      child.off('error', onError);
      child.off('close', onClose);
    };

    const settle = (result: WindowHostLaunchResult): void => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      if (result.started) {
        child.unref();
        child.stdout?.destroy();
        child.stderr?.destroy();
      } else {
        // Do not keep the caller alive if a timed-out helper is still dying.
        try {
          child.stdout?.destroy();
          child.stderr?.destroy();
          child.unref();
        } catch {
          // Ignore cleanup errors.
        }
      }
      resolve(result);
    };

    const onStdout = (chunk: Buffer | string): void => {
      stdoutText += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stdoutText.length > 4096) stdoutText = stdoutText.slice(-4096);
      if (/(?:^|\n)READY\r?(?:\n|$)/.test(stdoutText)) {
        settle({ started: true, helperPath });
      }
    };

    const onStderr = (chunk: Buffer | string): void => {
      stderrText += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (stderrText.length > 8192) stderrText = stderrText.slice(-8192);
    };

    const onError = (error: Error): void => {
      settle({ started: false, reason: error.message });
    };

    const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      const detail = stderrText.trim();
      const summary = firstLine(stderrText);
      const ending = signal ? `signal ${signal}` : `exit code ${code ?? 'unknown'}`;
      settle({
        started: false,
        reason: summary || `Window host exited before it was ready (${ending}).`,
        detail: detail || undefined,
      });
    };

    const timer = setTimeout(() => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGTERM');
      } catch {
        // Process group may already be gone.
      }
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore.
      }
      settle({
        started: false,
        reason: 'Timed out waiting for the window host to open.',
      });
    }, timeoutMs);

    child.stdout?.on('data', onStdout);
    child.stderr?.on('data', onStderr);
    child.on('error', onError);
    child.on('close', onClose);
  });
}
