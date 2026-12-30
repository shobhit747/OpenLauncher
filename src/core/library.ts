import fs from 'node:fs';
import path from 'node:path';
import { normalizeAppId, readSteamAppIdFile } from './appid.js';
import { LauncherError } from './errors.js';
import { ensureLayout, type AppPaths } from './paths.js';
import { ensurePrefixDir, normalizePrefixName } from './prefix-store.js';
import {
  cleanInputPath,
  formatBytes,
  isFile,
  nowIso,
  prettifyName,
  readJsonFile,
  slugify,
  writeJsonAtomic,
} from './util.js';

export interface Game {
  id: string;
  name: string;
  /** Absolute path to the game's .exe. */
  exe: string;
  /** Prefix name under <root>/prefixes. Defaults to the game id. */
  prefix: string;
  /** Explicit Proton tag, or null to follow the launcher default. */
  proton: string | null;
  /** Arguments always passed to the game before ad-hoc arguments. */
  args: string[];
  /** Optional numeric App ID used to fetch poster/banner artwork. */
  appId: string | null;
  addedAt: string;
  lastPlayedAt: string | null;
  playCount: number;
  totalPlaySeconds: number;
  lastExitCode: number | null;
}

export interface Library {
  version: 1;
  games: Game[];
}

export function emptyLibrary(): Library {
  return { version: 1, games: [] };
}

function sanitizeGame(raw: unknown): Game | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== 'string' || typeof record.name !== 'string' || typeof record.exe !== 'string') return null;
  if (!record.id.trim() || !record.name.trim() || !record.exe.trim()) return null;
  return {
    id: record.id,
    name: record.name,
    exe: record.exe,
    prefix: typeof record.prefix === 'string' && record.prefix ? record.prefix : record.id,
    proton: typeof record.proton === 'string' && record.proton.trim() ? record.proton.trim() : null,
    args: Array.isArray(record.args) ? record.args.filter((arg): arg is string => typeof arg === 'string') : [],
    appId: normalizeAppId(typeof record.appId === 'string' ? record.appId : null),
    addedAt: typeof record.addedAt === 'string' ? record.addedAt : nowIso(),
    lastPlayedAt: typeof record.lastPlayedAt === 'string' ? record.lastPlayedAt : null,
    playCount: typeof record.playCount === 'number' && Number.isFinite(record.playCount) ? record.playCount : 0,
    totalPlaySeconds:
      typeof record.totalPlaySeconds === 'number' && Number.isFinite(record.totalPlaySeconds)
        ? record.totalPlaySeconds
        : 0,
    lastExitCode: typeof record.lastExitCode === 'number' ? record.lastExitCode : null,
  };
}

export function loadLibrary(paths: AppPaths): Library {
  ensureLayout(paths);
  if (!fs.existsSync(paths.libraryFile)) {
    const library = emptyLibrary();
    saveLibrary(paths, library);
    return library;
  }
  const raw = readJsonFile<{ games?: unknown }>(paths.libraryFile, 'Game library');
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.games)) {
    throw new LauncherError(`Game library has an unexpected shape: ${paths.libraryFile}`, {
      hint: 'Fix or remove the file, then run the command again.',
    });
  }
  const games: Game[] = [];
  const seenIds = new Set<string>();
  for (const entry of raw.games) {
    const game = sanitizeGame(entry);
    if (game && !seenIds.has(game.id)) {
      seenIds.add(game.id);
      games.push(game);
    }
  }
  return { version: 1, games };
}

export function saveLibrary(paths: AppPaths, library: Library): void {
  writeJsonAtomic(paths.libraryFile, { version: 1, games: library.games } satisfies Library);
}

export function getGame(library: Library, id: string): Game | undefined {
  return library.games.find((game) => game.id === id);
}

/**
 * Resolve a user-supplied identifier: exact id, exact (case-insensitive) name,
 * then a unique id/name prefix. Ambiguous queries list the matching ids.
 */
export function resolveGame(library: Library, query: string): Game {
  const q = query.trim();
  if (!q) {
    throw new LauncherError('No game specified.', { hint: 'Run "openlauncher games list" to see your library.' });
  }
  const lower = q.toLowerCase();

  const exactId = library.games.find((game) => game.id.toLowerCase() === lower);
  if (exactId) return exactId;

  const exactName = library.games.filter((game) => game.name.toLowerCase() === lower);
  if (exactName.length === 1) return exactName[0]!;
  if (exactName.length > 1) {
    throw new LauncherError(`More than one game is named "${q}".`, {
      hint: `Use the game id instead: ${exactName.map((game) => game.id).join(', ')}`,
    });
  }

  const partial = library.games.filter(
    (game) => game.id.toLowerCase().startsWith(lower) || game.name.toLowerCase().startsWith(lower),
  );
  if (partial.length === 1) return partial[0]!;
  if (partial.length > 1) {
    throw new LauncherError(`"${q}" matches more than one game.`, {
      hint: `Try one of: ${partial.map((game) => `${game.name} (${game.id})`).join(', ')}`,
    });
  }

  throw new LauncherError(`No game matches "${q}".`, {
    hint: library.games.length
      ? 'Run "openlauncher games list" to see registered games.'
      : 'Add one with "openlauncher games add <path-to-exe>".',
  });
}

export function uniqueGameId(library: Library, base: string): string {
  const root = slugify(base);
  const taken = new Set(library.games.map((game) => game.id));
  if (!taken.has(root)) return root;
  let suffix = 2;
  while (taken.has(`${root}-${suffix}`)) suffix += 1;
  return `${root}-${suffix}`;
}

function uniqueName(library: Library, desired: string): string {
  const taken = new Set(library.games.map((game) => game.name.toLowerCase()));
  if (!taken.has(desired.toLowerCase())) return desired;
  let suffix = 2;
  while (taken.has(`${desired} (${suffix})`.toLowerCase())) suffix += 1;
  return `${desired} (${suffix})`;
}

function assertNameAvailable(library: Library, name: string, exceptId?: string): void {
  const lower = name.toLowerCase();
  if (library.games.some((game) => game.id !== exceptId && game.name.toLowerCase() === lower)) {
    throw new LauncherError(`A game named "${name}" is already registered.`, {
      hint: 'Choose another name with --name, or rename the existing game first.',
    });
  }
}

/** Suggested display name for a manually added exe. */
export function suggestGameName(exePath: string, gamesDir?: string): string {
  const stem = path.basename(exePath, path.extname(exePath));
  const generic = /^(game|start|play|launcher|client|main|run)$/i.test(stem);
  const parent = path.basename(path.dirname(exePath));
  let raw = stem;

  if (gamesDir) {
    const relative = path.relative(gamesDir, exePath);
    if (relative && !relative.startsWith('..') && !path.isAbsolute(relative)) {
      const parts = relative.split(path.sep);
      if (parts.length > 1 && parts[0]) raw = parts[0]!;
      else if (generic && parent) raw = parent;
    } else if (generic && parent) {
      raw = parent;
    }
  } else if (generic && parent) {
    raw = parent;
  }
  return prettifyName(raw);
}

export interface AddGameOptions {
  name?: string;
  prefix?: string;
  proton?: string | null;
  args?: string[];
  appId?: string | null;
}

export interface AddGameResult {
  game: Game;
  prefixCreated: boolean;
}

/**
 * Register a standalone .exe. Files are never copied or modified; the library stores
 * an absolute path and creates the game's initial prefix directory.
 */
export function addGame(
  paths: AppPaths,
  library: Library,
  inputPath: string,
  options: AddGameOptions = {},
  cwd: string = process.cwd(),
  gamesDir?: string,
): AddGameResult {
  const absolute = cleanInputPath(inputPath, cwd);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absolute);
  } catch {
    throw new LauncherError(`Game executable not found: ${absolute}`, {
      hint: 'Check the path, or drop the .exe onto the terminal to paste it.',
    });
  }
  if (!stat.isFile()) {
    throw new LauncherError(`Not a file: ${absolute}`, { hint: 'Choose the game’s .exe file, not its folder.' });
  }
  if (path.extname(absolute).toLowerCase() !== '.exe') {
    throw new LauncherError('Only Windows .exe files can be registered.', {
      hint: 'OpenLauncher is for standalone games with a .exe entry point.',
    });
  }

  let canonical = absolute;
  try {
    canonical = fs.realpathSync(absolute);
  } catch {
    // Use the resolved path if realpath is unavailable.
  }
  const existing = library.games.find((game) => {
    try {
      return fs.realpathSync(game.exe) === canonical || path.resolve(game.exe) === absolute;
    } catch {
      return path.resolve(game.exe) === absolute;
    }
  });
  if (existing) {
    throw new LauncherError(`That executable is already registered as "${existing.name}".`, {
      hint: `Launch it with "openlauncher play ${existing.id}".`,
    });
  }

  const explicitName = options.name?.trim();
  if (explicitName) assertNameAvailable(library, explicitName);
  const baseName = explicitName || suggestGameName(absolute, gamesDir);
  const name = explicitName || uniqueName(library, baseName);
  const id = uniqueGameId(library, name);

  let appId: string | null;
  if (options.appId !== undefined) {
    if (options.appId === null || !options.appId.trim()) {
      appId = null;
    } else {
      appId = normalizeAppId(options.appId);
      if (!appId) {
        throw new LauncherError(`Invalid Steam App ID "${options.appId.trim()}".`, {
          hint: 'Use digits only, for example 242920.',
        });
      }
    }
  } else {
    // Read-only lookup of steam_appid.txt beside the executable; files are never written.
    const fileCheck = readSteamAppIdFile(absolute);
    appId = fileCheck.status === 'valid' ? fileCheck.appId : null;
  }

  // Allow sharing an existing prefix by name, or create a fresh prefix named after the game.
  const prefix = options.prefix?.trim() ? normalizePrefixName(options.prefix) : id;
  const prefixResult = ensurePrefixDir(paths, prefix);

  const game: Game = {
    id,
    name,
    exe: absolute,
    prefix: prefixResult.name,
    proton: options.proton?.trim() ? options.proton.trim() : null,
    args: options.args ? [...options.args] : [],
    appId,
    addedAt: nowIso(),
    lastPlayedAt: null,
    playCount: 0,
    totalPlaySeconds: 0,
    lastExitCode: null,
  };
  library.games.push(game);
  return { game, prefixCreated: prefixResult.created };
}

export interface EditGamePatch {
  name?: string;
  proton?: string | null;
  args?: string[];
  appId?: string | null;
}

export function editGame(library: Library, game: Game, patch: EditGamePatch): Game {
  if (patch.appId !== undefined) {
    if (patch.appId === null || !patch.appId.trim()) {
      game.appId = null;
    } else {
      const appId = normalizeAppId(patch.appId);
      if (!appId) {
        throw new LauncherError(`Invalid Steam App ID "${patch.appId.trim()}".`, {
          hint: 'Use digits only, for example 242920.',
        });
      }
      game.appId = appId;
    }
  }
  if (patch.name !== undefined) {
    const name = patch.name.trim();
    if (!name) throw new LauncherError('Game name cannot be empty.');
    if (name.length > 80) throw new LauncherError('Game name is too long (maximum 80 characters).');
    if (name.toLowerCase() !== game.name.toLowerCase()) assertNameAvailable(library, name, game.id);
    game.name = name;
  }
  if (patch.proton !== undefined) {
    game.proton = patch.proton === null || patch.proton === '' ? null : patch.proton.trim();
  }
  if (patch.args !== undefined) game.args = [...patch.args];
  return game;
}

export function removeGame(library: Library, query: string): Game {
  const game = resolveGame(library, query);
  library.games = library.games.filter((entry) => entry.id !== game.id);
  return game;
}

export function gameFileExists(game: Game): boolean {
  return isFile(game.exe);
}

// ---------------------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------------------

export interface ScanCandidate {
  exe: string;
  relativePath: string;
  name: string;
  recommended: boolean;
  registered: boolean;
  sizeBytes: number;
  score: number;
}

const SKIPPED_DIRECTORIES = new Set(
  [
    '$recycle.bin',
    'system volume information',
    '__macosx',
    '_commonredist',
    'commonredist',
    'redist',
    'redistributables',
    '_redist',
    'directx',
    'dotnet',
    'support',
    'steamapps',
    'node_modules',
    'installers',
    'installer',
  ].map((name) => name.toLowerCase()),
);

const SKIPPED_EXE_PATTERNS = [
  /^unins/i,
  /^uninstall/i,
  /^vcredist/i,
  /^vc_redist/i,
  /^dxsetup/i,
  /^dxwebsetup/i,
  /^dotnet/i,
  /^oalinst/i,
  /^xnafx/i,
  /^ue[45]?prereq/i,
  /^unitycrashhandler/i,
  /^crashhandler/i,
  /^crashreport/i,
  /^easyanticheat/i,
  /^eac_launcher/i,
  /^steam(error)?reporter/i,
  /^steamless/i,
  /^7z/i,
  /^setup/i,
  /^install/i,
  /^touchup/i,
  /^cleanup/i,
  /^notification_helper/i,
  /^createdump/i,
  /^nvidia/i,
  /^physx/i,
];

const GENERIC_STEMS = new Set(['game', 'start', 'play', 'client', 'main', 'run', 'launcher']);

function looksLikeSupportExe(fileName: string): boolean {
  const stem = path.basename(fileName, path.extname(fileName));
  return SKIPPED_EXE_PATTERNS.some((pattern) => pattern.test(stem));
}

function normalizeComparable(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function scoreCandidate(exe: string, gamesDir: string, groupFolder: string | null): number {
  const stem = path.basename(exe, path.extname(exe));
  const stemLower = stem.toLowerCase();
  const relative = path.relative(gamesDir, exe);
  const depth = relative.split(path.sep).length - 1;

  let score = 0;
  const folder = normalizeComparable(groupFolder ?? '');
  const normStem = normalizeComparable(stem);
  if (folder && normStem) {
    if (normStem === folder) score += 60;
    else if (normStem.startsWith(folder) || folder.startsWith(normStem)) score += 45;
  }
  if (depth === 0) score += 18;
  else if (depth === 1) score += 12;
  else if (depth === 2) score += 6;

  const lowerPath = relative.toLowerCase();
  if (/(^|[\\/])(binaries|win64|x64|bin)([\\/]|$)/.test(lowerPath)) score += 8;
  if (stemLower.includes('shipping')) score += 6;
  if (GENERIC_STEMS.has(stemLower)) score -= 12;
  if (/launcher|config|settings|editor|server|benchmark|demo|tool/i.test(stemLower)) score -= 20;
  return score;
}

/**
 * Find plausible standalone game executables below a folder. Installers, redistributables,
 * crash handlers, and distribution-client leftovers are ignored. Heuristics only decide which
 * candidates are pre-selected; every remaining .exe is still offered to the user.
 */
export function scanGameDir(gamesDir: string, library: Library, maxDepth = 6): ScanCandidate[] {
  const dir = path.resolve(gamesDir);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new LauncherError(`Games folder not found: ${dir}`, {
      hint: 'Change it from Settings or create the folder and try again.',
    });
  }

  const registered = new Set<string>();
  for (const game of library.games) {
    registered.add(path.resolve(game.exe));
    try {
      registered.add(fs.realpathSync(game.exe));
    } catch {
      // Missing files stay in the library but cannot match a fresh scan.
    }
  }

  interface RawCandidate {
    exe: string;
    relativePath: string;
    sizeBytes: number;
    groupKey: string;
    folderName: string | null;
    score: number;
  }

  const raw: RawCandidate[] = [];
  let visited = 0;
  const MAX_VISITED = 30000;

  const walk = (current: string, depth: number, topFolder: string | null): void => {
    if (visited > MAX_VISITED) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }

    for (const entry of entries) {
      if (visited > MAX_VISITED) return;
      const full = path.join(current, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) {
        if (depth >= maxDepth) continue;
        if (entry.name.startsWith('.') || SKIPPED_DIRECTORIES.has(entry.name.toLowerCase())) continue;
        const nextTop = topFolder ?? entry.name;
        walk(full, depth + 1, nextTop);
      } else if (entry.isFile() && path.extname(entry.name).toLowerCase() === '.exe') {
        visited += 1;
        if (looksLikeSupportExe(entry.name)) continue;
        const relativePath = path.relative(dir, full);
        const parts = relativePath.split(path.sep);
        const groupKey = parts.length > 1 ? `folder:${parts[0]}` : `file:${relativePath}`;
        const folderName = parts.length > 1 ? (parts[0] ?? null) : null;
        let sizeBytes = 0;
        try {
          sizeBytes = fs.statSync(full).size;
        } catch {
          // Keep zero; the file may vanish mid-scan.
        }
        raw.push({
          exe: full,
          relativePath,
          sizeBytes,
          groupKey,
          folderName,
          score: scoreCandidate(full, dir, folderName),
        });
      }
    }
  };
  walk(dir, 0, null);

  // Decide which candidates are strong enough to be pre-selected.
  const groups = new Map<string, RawCandidate[]>();
  for (const candidate of raw) {
    const list = groups.get(candidate.groupKey) ?? [];
    list.push(candidate);
    groups.set(candidate.groupKey, list);
  }
  const recommendedExes = new Set<string>();
  for (const group of groups.values()) {
    group.sort((a, b) => b.score - a.score || b.sizeBytes - a.sizeBytes || a.relativePath.localeCompare(b.relativePath));
    const best = group[0]!;
    const second = group[1];
    if (!second || best.score >= 45 || best.score >= second.score + 25) {
      recommendedExes.add(best.exe);
    }
  }

  const candidates: ScanCandidate[] = raw.map((entry) => {
    let canonical = entry.exe;
    try {
      canonical = fs.realpathSync(entry.exe);
    } catch {
      // Keep resolved path.
    }
    const suggested = entry.folderName
      ? prettifyName(entry.folderName)
      : prettifyName(path.basename(entry.exe, path.extname(entry.exe)));
    return {
      exe: entry.exe,
      relativePath: entry.relativePath,
      name: suggested,
      recommended: recommendedExes.has(entry.exe),
      registered: registered.has(entry.exe) || registered.has(canonical),
      sizeBytes: entry.sizeBytes,
      score: entry.score,
    };
  });

  candidates.sort((a, b) => {
    if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
    if (a.registered !== b.registered) return a.registered ? 1 : -1;
    return a.relativePath.localeCompare(b.relativePath);
  });
  return candidates;
}

/** Compact one-line hint for a scan candidate used in text output. */
export function describeScanCandidate(candidate: ScanCandidate): string {
  return `${candidate.relativePath} · ${formatBytes(candidate.sizeBytes)}`;
}
