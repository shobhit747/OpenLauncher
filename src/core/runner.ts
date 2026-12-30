import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig } from './config.js';
import { LauncherError } from './errors.js';
import { getGame, loadLibrary, saveLibrary, type Game } from './library.js';
import type { AppPaths } from './paths.js';
import { ensurePrefixDir, updatePrefixMeta } from './prefix-store.js';
import { acquirePrefixLock } from './prefixes.js';
import { resolveInstalledTag } from './proton.js';
import { formatPlaytime, nowIso } from './util.js';

export interface LaunchOptions {
  /** Override the runtime for this launch only. */
  proton?: string;
  /** Override the prefix for this launch only. */
  prefix?: string;
  /** Extra arguments appended after the game's saved arguments. */
  extraArgs?: string[];
  verbose?: boolean;
  protonLog?: boolean;
  dryRun?: boolean;
  /**
   * How to wire the child's stdin/stdout/stderr. CLI launches inherit the
   * terminal; the interactive TUI ignores them so Proton can never scribble
   * over the alternate-screen interface.
   */
  stdio?: 'inherit' | 'ignore';
  /**
   * Abort to stop the launched game from the launcher. The game is started in
   * its own process group so Proton and the game can be terminated together.
   */
  signal?: AbortSignal;
}

export interface LaunchPlan {
  game: Game;
  exe: string;
  exeDir: string;
  args: string[];
  protonTag: string;
  protonPath: string;
  protonDir: string;
  prefixName: string;
  prefixDir: string;
  prefixFromOverride: boolean;
  cwd: string;
  env: NodeJS.ProcessEnv;
  launchLogFile: string;
  protonLogDir: string | null;
  dryRun: boolean;
}

export interface LaunchResult {
  plan: LaunchPlan;
  exitCode: number;
  signal: NodeJS.Signals | null;
  durationMs: number;
  dryRun: boolean;
  launchedAt: string;
  /** True when the launcher stopped the game at the user's request. */
  stoppedByLauncher?: boolean;
}

/** Time to let the game close before the launcher force-kills its process group. */
const STOP_GRACE_MS = 1500;

export function buildLaunchPlan(paths: AppPaths, game: Game, options: LaunchOptions = {}): LaunchPlan {
  const config = loadConfig(paths);

  if (!fs.existsSync(game.exe) || !fs.statSync(game.exe).isFile()) {
    throw new LauncherError(`Game executable not found: ${game.exe}`, {
      hint: `Remove "${game.name}" from the library and register the new .exe path.`,
    });
  }

  const runtimeQuery = options.proton ?? game.proton ?? config.defaultProton;
  if (!runtimeQuery) {
    throw new LauncherError('No Proton-GE runtime is selected.', {
      hint: 'Install one with "openlauncher proton install latest", or open Proton in the interactive menu.',
    });
  }
  const protonTag = resolveInstalledTag(paths, runtimeQuery);
  const protonDir = path.join(paths.protonDir, protonTag);
  const protonPath = path.join(protonDir, 'proton');
  if (!fs.existsSync(protonPath)) {
    throw new LauncherError(`Proton runtime "${protonTag}" is missing its launcher script.`, {
      hint: 'Remove and reinstall it from the Proton manager.',
    });
  }

  const prefixFromOverride = Boolean(options.prefix);
  const prefix = ensurePrefixDir(paths, options.prefix ?? game.prefix);
  fs.mkdirSync(paths.compatDir, { recursive: true });

  const args = [...(game.args ?? []), ...(options.extraArgs ?? [])];
  const exeDir = path.dirname(game.exe);
  const cwd = exeDir;

  // Start from the caller's environment, then pin every compatibility path so a
  // parent client session can never leak in. This is a standalone launcher.
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.PROTON_LOG;
  delete env.PROTON_LOG_DIR;
  env.STEAM_COMPAT_CLIENT_INSTALL_PATH = paths.compatDir;
  env.STEAM_COMPAT_DATA_PATH = prefix.dir;
  env.STEAM_COMPAT_INSTALL_PATH = exeDir;
  env.SteamAppId = '0';
  env.SteamGameId = '0';
  env.WINEDEBUG = options.verbose ? '-all,+debugstr,err+all' : '-all';

  let protonLogDir: string | null = null;
  if (options.protonLog) {
    fs.mkdirSync(paths.protonLogsDir, { recursive: true });
    env.PROTON_LOG = '1';
    env.PROTON_LOG_DIR = paths.protonLogsDir;
    protonLogDir = paths.protonLogsDir;
  }

  return {
    game,
    exe: game.exe,
    exeDir,
    args,
    protonTag,
    protonPath,
    protonDir,
    prefixName: prefix.name,
    prefixDir: prefix.dir,
    prefixFromOverride,
    cwd,
    env,
    launchLogFile: paths.launchLogFile,
    protonLogDir,
    dryRun: Boolean(options.dryRun),
  };
}

function appendLaunchLog(plan: LaunchPlan, record: Record<string, unknown>): void {
  try {
    fs.mkdirSync(path.dirname(plan.launchLogFile), { recursive: true });
    fs.appendFileSync(plan.launchLogFile, `${JSON.stringify(record)}\n`, 'utf8');
  } catch {
    // Telemetry is local and optional; a logging failure must not hide a game exit.
  }
}

function recordLaunchStart(paths: AppPaths, plan: LaunchPlan, launchedAt: string): void {
  try {
    updatePrefixMeta(plan.prefixDir, plan.prefixName, {
      lastProton: plan.protonTag,
      lastLaunchedAt: launchedAt,
    });
  } catch {
    // Prefix metadata is informational; keep launching.
  }
  try {
    const library = loadLibrary(paths);
    const game = getGame(library, plan.game.id);
    if (game) {
      game.lastPlayedAt = launchedAt;
      game.playCount += 1;
      saveLibrary(paths, library);
    }
  } catch {
    // Library stats must never prevent a launch.
  }
}

function recordLaunchEnd(paths: AppPaths, plan: LaunchPlan, exitCode: number, durationMs: number): void {
  try {
    const library = loadLibrary(paths);
    const game = getGame(library, plan.game.id);
    if (game) {
      game.totalPlaySeconds = (game.totalPlaySeconds ?? 0) + durationMs / 1000;
      game.lastExitCode = exitCode;
      saveLibrary(paths, library);
    }
  } catch {
    // Ignore stats failures.
  }
  appendLaunchLog(plan, {
    at: nowIso(),
    gameId: plan.game.id,
    game: plan.game.name,
    exe: plan.exe,
    args: plan.args,
    proton: plan.protonTag,
    prefix: plan.prefixName,
    exitCode,
    durationMs,
  });
}

export async function launchGame(paths: AppPaths, game: Game, options: LaunchOptions = {}): Promise<LaunchResult> {
  const plan = buildLaunchPlan(paths, game, options);
  const launchedAt = nowIso();

  if (plan.dryRun) {
    return {
      plan,
      exitCode: 0,
      signal: null,
      durationMs: 0,
      dryRun: true,
      launchedAt,
      stoppedByLauncher: false,
    };
  }

  const releaseLock = acquirePrefixLock(paths, plan.prefixName, game.id);
  process.once('exit', releaseLock);

  const startedAt = Date.now();
  let exitCode = 1;
  let signal: NodeJS.Signals | null = null;
  let started = false;
  let stopRequested = false;
  let stoppedByLauncher = false;
  let forceKillTimer: NodeJS.Timeout | null = null;
  let onAbort: (() => void) | null = null;
  // Ctrl+C in a terminal is delivered to the whole foreground process group. Keep
  // the launcher alive so it can wait for Proton to exit, record stats, and clean
  // up the prefix lock; the child still receives SIGINT with its default action.
  const whileGameRuns = (): void => {};
  process.on('SIGINT', whileGameRuns);

  try {
    const detached = Boolean(options.signal);
    const child = spawn(plan.protonPath, ['waitforexitandrun', plan.exe, ...plan.args], {
      cwd: plan.cwd,
      env: plan.env,
      stdio: options.stdio === 'ignore' ? 'ignore' : 'inherit',
      detached,
    });

    const signalGame = (sig: NodeJS.Signals): void => {
      if (child.pid === undefined) return;
      if (detached) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Fall back to signalling just Proton if the process group is gone.
        }
      }
      try {
        child.kill(sig);
      } catch {
        // The child may have exited between the check and the signal.
      }
    };

    const sendStopSignals = (): void => {
      signalGame('SIGTERM');
      if (forceKillTimer) clearTimeout(forceKillTimer);
      forceKillTimer = setTimeout(() => {
        signalGame('SIGKILL');
      }, STOP_GRACE_MS);
      forceKillTimer.unref?.();
    };

    const requestStop = (): void => {
      if (stopRequested) return;
      stopRequested = true;
      stoppedByLauncher = true;
      if (started) sendStopSignals();
    };

    if (options.signal) {
      onAbort = requestStop;
      if (options.signal.aborted) requestStop();
      else options.signal.addEventListener('abort', onAbort, { once: true });
    }

    type Outcome = { code: number | null; signal: NodeJS.Signals | null; error?: Error };
    const outcome = await new Promise<Outcome>((resolve) => {
      let settled = false;
      child.once('spawn', () => {
        started = true;
        recordLaunchStart(paths, plan, launchedAt);
        if (stopRequested) sendStopSignals();
      });
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        resolve({ code: null, signal: null, error: err });
      });
      child.once('exit', (code, sig) => {
        if (settled) return;
        settled = true;
        resolve({ code, signal: sig });
      });
    });

    if (outcome.error) {
      const err = outcome.error as NodeJS.ErrnoException;
      throw new LauncherError(`Failed to start Proton: ${err.message}`, {
        hint:
          err.code === 'ENOENT'
            ? 'The selected Proton runtime is incomplete. Reinstall it from the Proton manager.'
            : 'Check that the runtime is executable and try again.',
      });
    }

    signal = outcome.signal;
    if (signal) {
      const signalNumber = os.constants.signals[signal as keyof typeof os.constants.signals] ?? 0;
      exitCode = 128 + signalNumber;
    } else {
      exitCode = outcome.code ?? 0;
    }
    return {
      plan,
      exitCode,
      signal,
      durationMs: Date.now() - startedAt,
      dryRun: false,
      launchedAt,
      stoppedByLauncher,
    };
  } finally {
    if (forceKillTimer) clearTimeout(forceKillTimer);
    if (onAbort) options.signal?.removeEventListener('abort', onAbort);
    process.off('SIGINT', whileGameRuns);
    const durationMs = Date.now() - startedAt;
    if (started) recordLaunchEnd(paths, plan, exitCode, durationMs);
    process.off('exit', releaseLock);
    releaseLock();
  }
}

export function describeLaunchResult(result: LaunchResult): string {
  if (result.dryRun) return 'Dry run — nothing was launched.';
  if (result.stoppedByLauncher) return `Stopped from launcher after ${formatPlaytime(result.durationMs / 1000)}.`;
  if (result.signal) return `Stopped by ${result.signal} after ${formatPlaytime(result.durationMs / 1000)}.`;
  if (result.exitCode === 0) return `Closed cleanly after ${formatPlaytime(result.durationMs / 1000)}.`;
  return `Exited with code ${result.exitCode} after ${formatPlaytime(result.durationMs / 1000)}.`;
}
