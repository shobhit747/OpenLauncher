import { resolveAppId } from '../core/appid.js';
import {
  artworkCacheStatus,
  describeArtworkFailure,
  generateArtwork,
  type GenerateArtworkResult,
} from '../core/artwork.js';
import { toLauncherError } from '../core/errors.js';
import type { Game } from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import type { Chrome, TerminalSession } from './terminal.js';
import { runWithSpinner } from './widgets.js';

export interface LoadArtworkOptions {
  /** Re-download and regenerate even when valid cache files exist. */
  refresh?: boolean;
  /**
   * Background preparation (opening a screen). Missing App IDs stay silent so
   * the placeholder can explain them, and successful runs show no notice.
   */
  auto?: boolean;
}

/**
 * Prepare cached ASCII artwork for one game. Network, conversion, and venv
 * failures are returned as a non-fatal warning notice so launching is never blocked.
 */
export async function loadGameArtwork(
  session: TerminalSession,
  paths: AppPaths,
  chrome: Chrome,
  game: Game,
  options: LoadArtworkOptions = {},
): Promise<{ kind: 'success' | 'error' | 'info' | 'warn'; text: string } | null> {
  const resolution = resolveAppId(game);
  if (!resolution.appId) {
    if (options.auto) return null;
    return {
      kind: 'warn',
      text:
        resolution.warning ??
        'No App ID set. Add a numeric steam_appid.txt beside the .exe or save an App ID for this game first.',
    };
  }

  const appId = resolution.appId;
  if (!options.refresh && artworkCacheStatus(paths, appId, { validate: true }).ready) {
    if (options.auto) return null;
    if (resolution.warning) return { kind: 'warn', text: `Artwork is already cached. ${resolution.warning}` };
    return { kind: 'success', text: `Artwork for App ID ${appId} is already cached.` };
  }

  let progress = 'Downloading banner and poster from the store CDN…';
  let result: GenerateArtworkResult;
  try {
    result = await runWithSpinner(
      session,
      chrome,
      `Loading artwork for ${game.name}`,
      () => progress,
      () =>
        generateArtwork(paths, appId, {
          refresh: options.refresh,
          onProgress: (message) => {
            progress = message;
          },
        }),
    );
  } catch (error) {
    const err = toLauncherError(error);
    return {
      kind: 'warn',
      text: `Artwork unavailable: ${err.message}${err.hint ? ` ${err.hint}` : ''}`,
    };
  }

  if (!result.ok) {
    const detail = describeArtworkFailure(result) || 'The store images could not be converted.';
    return { kind: 'warn', text: `Artwork unavailable for App ID ${appId}: ${detail}` };
  }

  if (options.auto) return null;
  const generated = [result.banner, result.poster].filter((entry) => entry.status === 'generated').length;
  const summary =
    generated > 0
      ? `Artwork ready for App ID ${appId}.`
      : `Artwork for App ID ${appId} is already cached.`;
  if (resolution.warning) return { kind: 'warn', text: `${summary} ${resolution.warning}` };
  return { kind: 'success', text: summary };
}
