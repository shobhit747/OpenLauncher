import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LauncherError } from './errors.js';
import { loadLibrary, saveLibrary, type Game, type Library } from './library.js';
import type { AppPaths } from './paths.js';
import {
  directorySizeBytes,
  ensurePrefixDir,
  isPrefixInitialized,
  normalizePrefixName,
  PREFIX_META_FILE,
  prefixDirFor,
  readPrefixMeta,
} from './prefix-store.js';
import { isProcessAlive, nowIso } from './util.js';

export interface PrefixInfo {
  name: string;
  dir: string;
  exists: boolean;
  initialized: boolean;
  sizeBytes: number;
  gameIds: string[];
  createdAt: string | null;
  lastProton: string | null;
  lastLaunchedAt: string | null;
  lockedBy: { gameId: string; pid: number; startedAt: string } | null;
}

export function getPrefixInfo(paths: AppPaths, rawName: string, library: Library, includeSize = true): PrefixInfo {
  const name = normalizePrefixName(rawName);
  const dir = prefixDirFor(paths, name);
  const exists = fs.existsSync(dir) && fs.statSync(dir).isDirectory();
  const meta = exists ? readPrefixMeta(dir, name) : null;
  const lock = readPrefixLock(paths, name);
  return {
    name,
    dir,
    exists,
    initialized: exists && isPrefixInitialized(dir),
    sizeBytes: includeSize && exists ? directorySizeBytes(dir) : 0,
    gameIds: library.games.filter((game) => game.prefix === name).map((game) => game.id),
    createdAt: meta?.createdAt ?? null,
    lastProton: meta?.lastProton ?? null,
    lastLaunchedAt: meta?.lastLaunchedAt ?? null,
    lockedBy: lock ? { gameId: lock.gameId, pid: lock.pid, startedAt: lock.startedAt } : null,
  };
}

export function listPrefixes(paths: AppPaths, library: Library = loadLibrary(paths), includeSizes = true): PrefixInfo[] {
  const names = new Set<string>();
  if (fs.existsSync(paths.prefixesDir)) {
    for (const entry of fs.readdirSync(paths.prefixesDir, { withFileTypes: true })) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) names.add(entry.name);
    }
  }
  for (const game of library.games) names.add(game.prefix);

  return [...names].sort((a, b) => a.localeCompare(b)).map((name) => {
    const info = getPrefixInfo(paths, name, library, includeSizes);
    // Referenced-but-missing prefixes do not have a directory or a timestamp yet.
    return info;
  });
}

export function createPrefix(paths: AppPaths, rawName: string, library: Library = loadLibrary(paths)): PrefixInfo {
  const name = normalizePrefixName(rawName);
  const dir = prefixDirFor(paths, name);
  if (fs.existsSync(dir)) {
    throw new LauncherError(`Prefix "${name}" already exists.`, {
      hint: `Bind a game to it with "openlauncher prefix bind <game> ${name}".`,
    });
  }
  ensurePrefixDir(paths, name);
  return getPrefixInfo(paths, name, library);
}

export interface BindResult {
  prefix: PrefixInfo;
  prefixCreated: boolean;
  game: Game;
}

export function bindGameToPrefix(paths: AppPaths, library: Library, game: Game, rawPrefix: string): BindResult {
  // Accept an explicit "new:<name>" marker from interactive callers that intend a fresh prefix.
  const requested = rawPrefix.startsWith('new:') ? rawPrefix.slice(4) : rawPrefix;
  const ensured = ensurePrefixDir(paths, requested);
  game.prefix = ensured.name;
  saveLibrary(paths, library);
  return { prefix: getPrefixInfo(paths, ensured.name, library), prefixCreated: ensured.created, game };
}

export function resetPrefix(paths: AppPaths, rawName: string): { name: string; removedEntries: number; sizeBytes: number } {
  const name = normalizePrefixName(rawName);
  const dir = prefixDirFor(paths, name);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new LauncherError(`Prefix "${name}" does not exist.`);
  }
  const lock = readPrefixLock(paths, name);
  if (lock) {
    throw new LauncherError(`Prefix "${name}" is currently in use by "${lock.gameId}" (pid ${lock.pid}).`, {
      hint: 'Close the running game, then try again.',
    });
  }
  const sizeBytes = directorySizeBytes(dir);
  let removedEntries = 0;
  for (const entry of fs.readdirSync(dir)) {
    if (entry === PREFIX_META_FILE) continue;
    fs.rmSync(path.join(dir, entry), { recursive: true, force: true });
    removedEntries += 1;
  }
  ensurePrefixDir(paths, name);
  return { name, removedEntries, sizeBytes };
}

export interface DeletePrefixResult {
  name: string;
  dir: string;
  reboundGames: string[];
  sizeBytes: number;
}

export function deletePrefix(paths: AppPaths, rawName: string, options: { force?: boolean } = {}): DeletePrefixResult {
  const name = normalizePrefixName(rawName);
  const dir = prefixDirFor(paths, name);
  const library = loadLibrary(paths);
  const bound = library.games.filter((game) => game.prefix === name);

  if (!fs.existsSync(dir)) {
    const info = getPrefixInfo(paths, name, library, false);
    if (info.gameIds.length === 0) throw new LauncherError(`Prefix "${name}" does not exist.`);
  }

  const lock = readPrefixLock(paths, name);
  if (lock) {
    throw new LauncherError(`Prefix "${name}" is currently in use by "${lock.gameId}" (pid ${lock.pid}).`, {
      hint: 'Close the running game, then try again.',
    });
  }

  if (bound.length > 0 && !options.force) {
    throw new LauncherError(
      `Prefix "${name}" is used by ${bound.length} game${bound.length === 1 ? '' : 's'}: ${bound.map((game) => game.name).join(', ')}.`,
      {
        hint: 'Rebind those games first with "openlauncher prefix bind <game> <prefix>", or re-run with --force to move them to their own prefixes.',
      },
    );
  }

  const sizeBytes = fs.existsSync(dir) ? directorySizeBytes(dir) : 0;
  const reboundGames: string[] = [];
  if (bound.length > 0) {
    for (const game of bound) {
      if (game.prefix !== game.id) {
        game.prefix = game.id;
        reboundGames.push(game.id);
      }
      // Recreate a fresh default prefix elsewhere when the default name differs from the deleted one.
      if (game.prefix !== name) ensurePrefixDir(paths, game.prefix);
    }
    saveLibrary(paths, library);
  }

  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  return { name, dir, reboundGames, sizeBytes };
}

// ---------------------------------------------------------------------------
// Prefix locks — one running game per prefix
// ---------------------------------------------------------------------------

export interface PrefixLockInfo {
  pid: number;
  gameId: string;
  startedAt: string;
  token: string;
  hostname: string;
}

function lockFileFor(paths: AppPaths, name: string): string {
  return path.join(paths.locksDir, `${name}.lock`);
}

/** Returns the active lock for a prefix, cleaning up stale lock files as a side effect. */
export function readPrefixLock(paths: AppPaths, rawName: string): PrefixLockInfo | null {
  const name = normalizePrefixName(rawName);
  const file = lockFileFor(paths, name);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PrefixLockInfo>;
    if (!parsed || typeof parsed.pid !== 'number' || typeof parsed.token !== 'string') {
      fs.rmSync(file, { force: true });
      return null;
    }
    const info: PrefixLockInfo = {
      pid: parsed.pid,
      gameId: typeof parsed.gameId === 'string' ? parsed.gameId : 'unknown',
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : nowIso(),
      token: parsed.token,
      hostname: typeof parsed.hostname === 'string' ? parsed.hostname : os.hostname(),
    };
    const localHost = info.hostname === os.hostname();
    if (localHost && !isProcessAlive(info.pid)) {
      fs.rmSync(file, { force: true });
      return null;
    }
    return info;
  } catch {
    // Corrupt or half-written lock files are stale by definition.
    try {
      fs.rmSync(file, { force: true });
    } catch {
      // Nothing else we can do; acquisition will surface a useful error.
    }
    return null;
  }
}

export function releasePrefixLock(paths: AppPaths, rawName: string, token: string): void {
  const name = normalizePrefixName(rawName);
  const file = lockFileFor(paths, name);
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PrefixLockInfo>;
    if (parsed.token !== token) return;
  } catch {
    return;
  }
  try {
    fs.rmSync(file, { force: true });
  } catch {
    // Stale locks are cleaned on the next launch.
  }
}

/** Acquire an exclusive lock for a prefix. Returns a release function. */
export function acquirePrefixLock(paths: AppPaths, rawName: string, gameId: string): () => void {
  const name = normalizePrefixName(rawName);
  fs.mkdirSync(paths.locksDir, { recursive: true });
  const file = lockFileFor(paths, name);
  const info: PrefixLockInfo = {
    pid: process.pid,
    gameId,
    startedAt: nowIso(),
    token: randomUUID(),
    hostname: os.hostname(),
  };

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      fs.writeFileSync(file, `${JSON.stringify(info, null, 2)}\n`, { flag: 'wx' });
      return () => releasePrefixLock(paths, name, info.token);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new LauncherError(`Could not create lock for prefix "${name}": ${(error as Error).message}`);
      }
      const existing = readPrefixLock(paths, name);
      if (existing) {
        throw new LauncherError(
          `Prefix "${name}" is already in use by "${existing.gameId}" (pid ${existing.pid}).`,
          { hint: 'Wait for that game to exit, or bind this game to a different prefix.' },
        );
      }
      // Stale lock was removed; loop once to claim it.
    }
  }
  throw new LauncherError(`Could not lock prefix "${name}".`, { hint: 'Try again in a moment.' });
}
