import fs from 'node:fs';
import path from 'node:path';
import { normalizeHex } from './color.js';
import { LauncherError } from './errors.js';
import { ensureLayout, type AppPaths } from './paths.js';
import { cleanInputPath, writeJsonAtomic } from './util.js';

export interface Config {
  version: 1;
  /** Absolute path to the folder scanned for standalone games. */
  gamesDir: string;
  /** Installed GE-Proton tag used when a game has no runtime override. */
  defaultProton: string | null;
  /** Custom accent colour (#rrggbb), or null for the built-in blush palette. */
  accentColor: string | null;
}

export function defaultConfig(paths: AppPaths): Config {
  return {
    version: 1,
    gamesDir: paths.defaultGamesDir,
    defaultProton: null,
    accentColor: null,
  };
}

export function loadConfig(paths: AppPaths): Config {
  ensureLayout(paths);
  if (!fs.existsSync(paths.configFile)) {
    const config = defaultConfig(paths);
    saveConfig(paths, config);
    return config;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(paths.configFile, 'utf8'));
  } catch {
    throw new LauncherError(`Config file is not valid JSON: ${paths.configFile}`, {
      hint: 'Fix or remove the file, then run the command again.',
    });
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new LauncherError(`Config file has an unexpected shape: ${paths.configFile}`, {
      hint: 'Remove the file to regenerate defaults, or restore it from a backup.',
    });
  }

  const record = raw as Record<string, unknown>;
  const gamesDirRaw = typeof record.gamesDir === 'string' && record.gamesDir.trim() ? record.gamesDir.trim() : paths.defaultGamesDir;
  const gamesDir = path.resolve(expandConfigPath(gamesDirRaw, paths.root));
  const defaultProton =
    typeof record.defaultProton === 'string' && record.defaultProton.trim() ? record.defaultProton.trim() : null;
  const accentColor =
    typeof record.accentColor === 'string' && record.accentColor.trim()
      ? normalizeHex(record.accentColor)
      : null;

  return { version: 1, gamesDir, defaultProton, accentColor };
}

function expandConfigPath(value: string, root: string): string {
  if (value === '~') return process.env.HOME ?? root;
  if (value.startsWith('~/')) return path.join(process.env.HOME ?? root, value.slice(2));
  return path.isAbsolute(value) ? value : path.resolve(root, value);
}

export function saveConfig(paths: AppPaths, config: Config): void {
  writeJsonAtomic(paths.configFile, {
    version: 1,
    gamesDir: config.gamesDir,
    defaultProton: config.defaultProton,
    accentColor: config.accentColor,
  } satisfies Config);
}

export interface SetGamesDirResult {
  config: Config;
  previous: string;
  changed: boolean;
  created: boolean;
}

/**
 * Point the lookup folder at a new directory. The directory is created if missing;
 * existing library entries and their files are never moved or deleted.
 */
export function setGamesDir(
  paths: AppPaths,
  config: Config,
  input: string,
  cwd: string = process.cwd(),
): SetGamesDirResult {
  const previous = config.gamesDir;
  const target = cleanInputPath(input, cwd);
  if (!target) {
    throw new LauncherError('A folder path is required.');
  }

  let created = false;
  if (fs.existsSync(target)) {
    if (!fs.statSync(target).isDirectory()) {
      throw new LauncherError(`Not a folder: ${target}`, { hint: 'Choose a directory for your games.' });
    }
  } else {
    fs.mkdirSync(target, { recursive: true });
    created = true;
  }

  try {
    fs.accessSync(target, fs.constants.W_OK);
  } catch {
    throw new LauncherError(`The games folder is not writable: ${target}`, {
      hint: 'Check permissions or choose another folder.',
    });
  }

  const next: Config = { ...config, gamesDir: target };
  saveConfig(paths, next);
  return { config: next, previous, changed: previous !== target, created };
}

export function resetGamesDir(paths: AppPaths, config: Config): Config {
  fs.mkdirSync(paths.defaultGamesDir, { recursive: true });
  const next: Config = { ...config, gamesDir: paths.defaultGamesDir };
  saveConfig(paths, next);
  return next;
}

/** Ensure the configured lookup folder still exists without overwriting the setting. */
export function ensureGamesDir(config: Config, paths: AppPaths): string {
  const dir = config.gamesDir || paths.defaultGamesDir;
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export interface SetAccentResult {
  config: Config;
  previous: string | null;
  changed: boolean;
}

/** Set or clear (null) the custom accent colour stored in config.json. */
export function setAccentColorSetting(
  paths: AppPaths,
  config: Config,
  input: string | null,
): SetAccentResult {
  const previous = config.accentColor;
  let target: string | null = null;
  if (input !== null && input.trim() !== '') {
    const normalized = normalizeHex(input);
    if (!normalized) {
      throw new LauncherError(`Invalid accent colour "${input}".`, {
        hint: 'Use a hex colour such as #ff8c42 or #f84 (3 or 6 hex digits).',
      });
    }
    target = normalized;
  }
  const next: Config = { ...config, accentColor: target };
  saveConfig(paths, next);
  return { config: next, previous, changed: previous !== target };
}

export function resetAccentColor(paths: AppPaths, config: Config): Config {
  const next: Config = { ...config, accentColor: null };
  saveConfig(paths, next);
  return next;
}
