import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { LauncherError } from './errors.js';
import type { AppPaths } from './paths.js';
import { isFile, nowIso, writeJsonAtomic } from './util.js';

export const PREFIX_META_FILE = '.openlauncher.json';

export interface PrefixMeta {
  name: string;
  createdAt: string;
  lastProton: string | null;
  lastLaunchedAt: string | null;
}

/** Normalise a human-entered prefix name into a safe directory-safe slug. */
export function normalizePrefixName(input: string): string {
  let name = input
    .trim()
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[\s_]+/g, '-')
    .replace(/[^a-z0-9-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (name.length > 40) name = name.slice(0, 40).replace(/-+$/g, '');
  if (!name) {
    throw new LauncherError('Invalid prefix name.', {
      hint: 'Use letters and numbers, for example "hollow-knight" or "shared-prefix".',
    });
  }
  return name;
}

export function prefixDirFor(paths: AppPaths, name: string): string {
  return path.join(paths.prefixesDir, name);
}

export function readPrefixMeta(dir: string, name: string): PrefixMeta {
  const file = path.join(dir, PREFIX_META_FILE);
  if (fs.existsSync(file)) {
    try {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PrefixMeta>;
      if (raw && typeof raw === 'object') {
        return {
          name: typeof raw.name === 'string' && raw.name ? raw.name : name,
          createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : nowIso(),
          lastProton: typeof raw.lastProton === 'string' ? raw.lastProton : null,
          lastLaunchedAt: typeof raw.lastLaunchedAt === 'string' ? raw.lastLaunchedAt : null,
        };
      }
    } catch {
      // A corrupt metadata file must never make a prefix unusable. Recreate it below.
    }
  }
  const fallback: PrefixMeta = { name, createdAt: nowIso(), lastProton: null, lastLaunchedAt: null };
  try {
    writeJsonAtomic(file, fallback);
  } catch {
    // Read-only inspections should still work even if metadata cannot be written.
  }
  return fallback;
}

export function writePrefixMeta(dir: string, meta: PrefixMeta): void {
  writeJsonAtomic(path.join(dir, PREFIX_META_FILE), meta);
}

export function updatePrefixMeta(dir: string, name: string, patch: Partial<PrefixMeta>): PrefixMeta {
  const next: PrefixMeta = { ...readPrefixMeta(dir, name), ...patch };
  writePrefixMeta(dir, next);
  return next;
}

export function isPrefixInitialized(dir: string): boolean {
  return fs.existsSync(path.join(dir, 'pfx'));
}

export interface EnsurePrefixResult {
  name: string;
  dir: string;
  meta: PrefixMeta;
  created: boolean;
}

/** Create the prefix directory and its metadata if they do not exist yet. */
export function ensurePrefixDir(paths: AppPaths, rawName: string): EnsurePrefixResult {
  const name = normalizePrefixName(rawName);
  const dir = prefixDirFor(paths, name);
  if (fs.existsSync(dir) && !fs.statSync(dir).isDirectory()) {
    throw new LauncherError(`Prefix path exists but is not a directory: ${dir}`);
  }
  const existed = fs.existsSync(dir);
  fs.mkdirSync(dir, { recursive: true });
  const metaFile = path.join(dir, PREFIX_META_FILE);
  const meta = readPrefixMeta(dir, name);
  if (!fs.existsSync(metaFile)) writePrefixMeta(dir, meta);
  return { name, dir, meta, created: !existed };
}

/**
 * Size on disk. Uses coreutils `du` for speed on huge prefixes, with a portable
 * JavaScript fallback when it is unavailable.
 */
export function directorySizeBytes(dir: string): number {
  if (!fs.existsSync(dir)) return 0;
  try {
    const result = spawnSync('du', ['-sk', '--', dir], { encoding: 'utf8', maxBuffer: 1024 * 1024 });
    if (result.status === 0) {
      const kb = Number.parseInt((result.stdout ?? '').trim().split(/\s+/)[0] ?? '', 10);
      if (Number.isFinite(kb) && kb >= 0) return kb * 1024;
    }
  } catch {
    // Fall through to the JS walker.
  }
  return walkSize(dir);
}

function walkSize(dir: string): number {
  let total = 0;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    try {
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) total += walkSize(full);
      else if (entry.isFile()) total += fs.lstatSync(full).size;
    } catch {
      // Skip entries that vanish or are unreadable.
    }
  }
  return total;
}

export function isExecutableFile(file: string): boolean {
  if (!isFile(file)) return false;
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
