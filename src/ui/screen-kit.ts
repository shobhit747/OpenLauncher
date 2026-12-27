import { loadConfig } from '../core/config.js';
import type { AppPaths } from '../core/paths.js';
import { isProtonInstalled } from '../core/proton.js';
import type { Chrome } from './terminal.js';
import type { Hint } from './theme.js';

export type RootRoute = 'home' | 'play' | 'library' | 'proton' | 'prefix' | 'settings';

export interface ChromeOptions {
  crumb: string[];
  tagline?: string;
}

/** Build shared header chrome, refreshing runtime readiness from disk each time. */
export function makeChrome(paths: AppPaths, options: ChromeOptions): Chrome {
  let runtimeReady = false;
  try {
    const config = loadConfig(paths);
    runtimeReady = Boolean(config.defaultProton && isProtonInstalled(paths, config.defaultProton));
  } catch {
    runtimeReady = false;
  }
  return {
    paths,
    crumb: options.crumb,
    tagline: options.tagline,
    runtimeReady,
  };
}

export const HINT_MOVE: Hint = { key: '↑↓', label: 'move' };
export const HINT_SELECT: Hint = { key: '⏎', label: 'select' };
export const HINT_BACK: Hint = { key: 'esc', label: 'back' };

export function standardHints(extra: Hint[] = [], options: { back?: boolean } = {}): Hint[] {
  const list: Hint[] = [...extra];
  if (options.back !== false) list.push(HINT_BACK);
  return list;
}

export function defaultMenuHints(qQuits = false): Hint[] {
  const list: Hint[] = [HINT_MOVE, HINT_SELECT, HINT_BACK];
  if (qQuits) list.push({ key: 'q', label: 'quit' });
  return list;
}

export function gameCountLabel(count: number): string {
  return `${count} game${count === 1 ? '' : 's'}`;
}

export function prefixCountLabel(count: number): string {
  return `${count} prefix${count === 1 ? '' : 'es'}`;
}

export function runtimeCountLabel(count: number): string {
  return `${count} runtime${count === 1 ? '' : 's'}`;
}
