import fs from 'node:fs';
import path from 'node:path';
import { LauncherError } from './errors.js';
import { detectRoot, getPaths, type AppPaths } from './paths.js';
import { writeJsonAtomic } from './util.js';

export const ROOT_STATE_VERSION = 1;

export interface RootState {
  version: typeof ROOT_STATE_VERSION;
  root: string;
}

export interface RootMigrationResult {
  /** True when the recorded root differed from the current root. */
  moved: boolean;
  from: string | null;
  to: string;
  configChanged: boolean;
  libraryChanged: boolean;
  markerUpdated: boolean;
}

type JsonReadResult =
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'ok'; value: unknown };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readJson(file: string): JsonReadResult {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'missing' };
    return { status: 'invalid' };
  }
  try {
    return { status: 'ok', value: JSON.parse(text) as unknown };
  } catch {
    return { status: 'invalid' };
  }
}

/**
 * Rebase an absolute path that lived under the old launcher root so it points
 * at the equivalent location under the new root. Paths outside the old root
 * and relative paths are returned unchanged.
 */
function isWithin(base: string, candidate: string): boolean {
  const relative = path.relative(base, candidate);
  return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
}

export function rebasePathUnderRoot(candidate: string, oldRoot: string, newRoot: string): string {
  if (!path.isAbsolute(candidate)) return candidate;
  const oldBase = path.resolve(oldRoot);
  const newBase = path.resolve(newRoot);
  if (oldBase === newBase) return candidate;

  const resolvedCandidate = path.resolve(candidate);
  // When the new root sits inside the old one, paths already under the new
  // root are treated as rebased so a retried migration cannot double-prefix them.
  if (isWithin(oldBase, newBase) && isWithin(newBase, resolvedCandidate)) return candidate;
  if (!isWithin(oldBase, resolvedCandidate)) return candidate;

  const relative = path.relative(oldBase, resolvedCandidate);
  return relative === '' ? newBase : path.join(newBase, relative);
}

function readRootMarker(file: string): string | null {
  const parsed = readJson(file);
  if (parsed.status !== 'ok' || !isRecord(parsed.value)) return null;
  if (parsed.value.version !== ROOT_STATE_VERSION) return null;
  if (typeof parsed.value.root !== 'string' || !parsed.value.root.trim()) return null;
  const root = parsed.value.root.trim();
  return path.isAbsolute(root) ? path.resolve(root) : null;
}

function saveRootState(paths: AppPaths, root: string): void {
  try {
    writeJsonAtomic(paths.rootStateFile, {
      version: ROOT_STATE_VERSION,
      root,
    } satisfies RootState);
  } catch (error) {
    throw new LauncherError(`Could not save the launcher root state at ${paths.rootStateFile}.`, {
      hint: error instanceof Error ? error.message : String(error),
    });
  }
}

function writeRelocatedFile(file: string, label: string, value: unknown): void {
  try {
    writeJsonAtomic(file, value);
  } catch (error) {
    throw new LauncherError(`Could not update ${label} after the launcher folder moved.`, {
      hint: `${file}: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

function rebaseConfig(
  raw: unknown,
  oldRoot: string,
  newRoot: string,
): { value: unknown; changed: boolean; valid: boolean } {
  if (!isRecord(raw)) return { value: raw, changed: false, valid: false };
  if (typeof raw.gamesDir !== 'string') return { value: raw, changed: false, valid: true };
  const gamesDir = rebasePathUnderRoot(raw.gamesDir, oldRoot, newRoot);
  if (gamesDir === raw.gamesDir) return { value: raw, changed: false, valid: true };
  return { value: { ...raw, gamesDir }, changed: true, valid: true };
}

function rebaseLibrary(
  raw: unknown,
  oldRoot: string,
  newRoot: string,
): { value: unknown; changed: boolean; valid: boolean } {
  if (!isRecord(raw) || !Array.isArray(raw.games)) return { value: raw, changed: false, valid: false };
  let changed = false;
  const games = raw.games.map((entry) => {
    if (!isRecord(entry) || typeof entry.exe !== 'string') return entry;
    const exe = rebasePathUnderRoot(entry.exe, oldRoot, newRoot);
    if (exe === entry.exe) return entry;
    changed = true;
    return { ...entry, exe };
  });
  return { value: changed ? { ...raw, games } : raw, changed, valid: true };
}

/**
 * Detect a launcher root move and rebase stored absolute paths that travelled
 * with it. The root marker is written last and every rewrite is idempotent, so
 * an interrupted migration can safely retry on the next run.
 */
export function migrateRoot(paths: AppPaths): RootMigrationResult {
  const newRoot = path.resolve(paths.root);
  const marker = readRootMarker(paths.rootStateFile);

  if (marker === null) {
    saveRootState(paths, newRoot);
    return {
      moved: false,
      from: null,
      to: newRoot,
      configChanged: false,
      libraryChanged: false,
      markerUpdated: true,
    };
  }

  if (marker === newRoot) {
    return {
      moved: false,
      from: newRoot,
      to: newRoot,
      configChanged: false,
      libraryChanged: false,
      markerUpdated: false,
    };
  }

  const oldRoot = marker;
  const configRead = readJson(paths.configFile);
  const libraryRead = readJson(paths.libraryFile);
  let canAdvanceMarker = true;
  let configChanged = false;
  let libraryChanged = false;

  // Rebase the library first, then config, and only advance the marker once
  // every existing file has been processed successfully.
  if (libraryRead.status === 'ok') {
    const rebased = rebaseLibrary(libraryRead.value, oldRoot, newRoot);
    if (!rebased.valid) {
      canAdvanceMarker = false;
    } else if (rebased.changed) {
      writeRelocatedFile(paths.libraryFile, 'the game library', rebased.value);
      libraryChanged = true;
    }
  } else if (libraryRead.status === 'invalid') {
    canAdvanceMarker = false;
  }

  if (configRead.status === 'ok') {
    const rebased = rebaseConfig(configRead.value, oldRoot, newRoot);
    if (!rebased.valid) {
      canAdvanceMarker = false;
    } else if (rebased.changed) {
      writeRelocatedFile(paths.configFile, 'the configuration', rebased.value);
      configChanged = true;
    }
  } else if (configRead.status === 'invalid') {
    canAdvanceMarker = false;
  }

  if (canAdvanceMarker) saveRootState(paths, newRoot);

  return {
    moved: true,
    from: oldRoot,
    to: newRoot,
    configChanged,
    libraryChanged,
    markerUpdated: canAdvanceMarker,
  };
}

/** Resolve the launcher root, then apply any pending relocation migration. */
export function resolveAppPaths(
  env: NodeJS.ProcessEnv = process.env,
  argv1: string | undefined = process.argv[1],
): AppPaths {
  const paths = getPaths(detectRoot(env, argv1));
  migrateRoot(paths);
  return paths;
}
