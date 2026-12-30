import fs from 'node:fs';
import path from 'node:path';

/** Name of the per-game App ID hint file read (never written) from the game folder. */
export const STEAM_APP_ID_FILE = 'steam_appid.txt';

/** Practical upper bound for a Steam store App ID (keeps file/cache names safe). */
const MAX_APP_ID_DIGITS = 12;

/**
 * Normalize a user/file supplied App ID to canonical digits. Returns null for
 * anything that is not a positive numeric App ID. Leading zeros are stripped.
 */
export function normalizeAppId(input: string | null | undefined): string | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw || !/^\d+$/.test(raw)) return null;
  const trimmed = raw.replace(/^0+/, '');
  if (!trimmed || trimmed.length > MAX_APP_ID_DIGITS) return null;
  return trimmed;
}

/** Human-readable validation message, or null when the value is acceptable. */
export function appIdValidationError(input: string, options: { allowEmpty?: boolean } = {}): string | null {
  const raw = input.trim();
  if (!raw) {
    return options.allowEmpty ? null : 'Enter a numeric Steam App ID (for example 242920).';
  }
  if (!/^\d+$/.test(raw)) {
    return 'Use digits only for the Steam App ID (for example 242920).';
  }
  if (!normalizeAppId(raw)) {
    return 'App ID must be a positive number of at most 12 digits.';
  }
  return null;
}

export interface SteamAppIdFileCheck {
  status: 'valid' | 'missing' | 'invalid';
  /** Absolute path to steam_appid.txt beside the executable. */
  file: string;
  appId: string | null;
  /** Trimmed file content when it could be read. */
  raw?: string;
  error?: string;
}

/** Read steam_appid.txt from the executable's folder. The file is never modified. */
export function readSteamAppIdFile(exePath: string): SteamAppIdFileCheck {
  const file = path.join(path.dirname(exePath), STEAM_APP_ID_FILE);
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return { status: 'missing', file, appId: null };
    }
    return {
      status: 'invalid',
      file,
      appId: null,
      error: `Could not read ${STEAM_APP_ID_FILE}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }

  const raw = content.replace(/^\uFEFF/, '').trim();
  const appId = normalizeAppId(raw);
  if (!raw) {
    return { status: 'invalid', file, appId: null, raw, error: `${STEAM_APP_ID_FILE} is empty.` };
  }
  if (!appId) {
    const preview = raw.length > 32 ? `${raw.slice(0, 29)}…` : raw;
    return {
      status: 'invalid',
      file,
      appId: null,
      raw,
      error: `${STEAM_APP_ID_FILE} does not contain a numeric App ID ("${preview}").`,
    };
  }
  return { status: 'valid', file, appId, raw };
}

export type AppIdSource = 'steam_appid.txt' | 'library' | null;

export interface AppIdResolution {
  appId: string | null;
  source: AppIdSource;
  file: SteamAppIdFileCheck;
  /** Non-fatal warning when steam_appid.txt exists but is unusable. */
  warning?: string;
}

/**
 * Resolve the App ID used for artwork. A valid steam_appid.txt beside the game
 * executable wins; otherwise the saved library value is used. Invalid files are
 * reported but never overwritten.
 */
export function resolveAppId(game: { exe: string; appId?: string | null }): AppIdResolution {
  const file = readSteamAppIdFile(game.exe);
  const saved = normalizeAppId(game.appId);
  if (file.status === 'valid' && file.appId) {
    return { appId: file.appId, source: 'steam_appid.txt', file };
  }
  if (saved) {
    return {
      appId: saved,
      source: 'library',
      file,
      warning: file.status === 'invalid' ? `${file.error ?? 'steam_appid.txt is invalid'} Using the saved App ID ${saved}.` : undefined,
    };
  }
  return {
    appId: null,
    source: null,
    file,
    warning: file.status === 'invalid' ? file.error : undefined,
  };
}
