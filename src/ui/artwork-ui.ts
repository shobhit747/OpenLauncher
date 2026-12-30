import { resolveAppId } from '../core/appid.js';
import {
  artworkCacheStatus,
  artworkFile,
  type ArtworkKind,
} from '../core/artwork.js';
import type { Game } from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import { loadArtworkGrid, renderArtworkFile, type ArtworkGrid } from './ascii-art.js';
import { t } from './theme.js';

export type ArtworkProviderKind = ArtworkKind;

export interface ArtworkProvider {
  /** Render cached art fitted to the box, or null when unavailable. */
  render(kind: ArtworkProviderKind, maxColumns: number, maxRows: number): string[] | null;
  /** Short plain-text lines explaining the placeholder state. */
  placeholder(kind: ArtworkProviderKind): string[];
  /**
   * Parsed high-resolution grid for the native GTK overlay renderer, or null
   * when unavailable. Optional so lightweight test providers stay simple.
   */
  grid?(kind: ArtworkProviderKind): ArtworkGrid | null;
}

export interface GameArtworkInfo {
  appId: string | null;
  source: 'steam_appid.txt' | 'library' | null;
  warning?: string;
  bannerCached: boolean;
  posterCached: boolean;
  ready: boolean;
}

/** Resolve the App ID and cache state shown in detail screens. */
export function describeGameArtwork(paths: Pick<AppPaths, 'cacheDir'>, game: Game): GameArtworkInfo {
  const resolution = resolveAppId(game);
  if (!resolution.appId) {
    return {
      appId: null,
      source: null,
      warning: resolution.warning,
      bannerCached: false,
      posterCached: false,
      ready: false,
    };
  }
  const status = artworkCacheStatus(paths, resolution.appId, { validate: true });
  return {
    appId: resolution.appId,
    source: resolution.source,
    warning: resolution.warning,
    bannerCached: status.banner,
    posterCached: status.poster,
    ready: status.ready,
  };
}

/** Styled detail lines describing App ID and artwork availability. */
export function artworkDetailLines(paths: Pick<AppPaths, 'cacheDir'>, game: Game): string[] {
  const info = describeGameArtwork(paths, game);
  const lines: string[] = [];
  if (info.appId) {
    const source = info.source === 'steam_appid.txt' ? 'steam_appid.txt' : 'saved';
    const state = info.ready
      ? t.green('banner + poster cached')
      : info.bannerCached || info.posterCached
        ? t.yellow('partially cached')
        : t.faint('not downloaded yet');
    lines.push(`${t.muted('artwork')} ${t.soft(`App ID ${info.appId}`)} ${t.faint(`(${source})`)} ${t.faint('·')} ${state}`);
  } else {
    lines.push(`${t.muted('artwork')} ${t.yellow('no App ID')} ${t.faint('· banner and poster missing')}`);
  }
  if (info.warning) lines.push(`${t.yellow('!')} ${t.soft(info.warning)}`);
  return lines;
}

/** One-line artwork summary for compact screens. */
export function artworkStatusLabel(info: GameArtworkInfo): string {
  if (!info.appId) return 'no App ID';
  if (info.ready) return `App ID ${info.appId} · cached`;
  if (info.bannerCached || info.posterCached) return `App ID ${info.appId} · partial`;
  return `App ID ${info.appId} · not downloaded`;
}

export interface GameArtworkProviderOptions {
  /** Error text from a failed load attempt, shown in placeholders. */
  error?: string;
  /** Extra note shown in placeholders (for example a read-only-file warning). */
  note?: string;
}

/**
 * Build an artwork provider for one game. It reads the App ID fresh each time
 * (so an edited library entry or steam_appid.txt is picked up immediately) and
 * only ever reads cached ASCII HTML — network/conversion happens elsewhere.
 */
export function createGameArtworkProvider(
  paths: Pick<AppPaths, 'cacheDir'>,
  game: Game,
  options: GameArtworkProviderOptions = {},
): ArtworkProvider {
  const placeholder = (kind: ArtworkProviderKind): string[] => {
    const resolution = resolveAppId(game);
    const lines: string[] = [];
    if (!resolution.appId) {
      lines.push(
        resolution.warning
          ? 'steam_appid.txt is invalid, set App Id in library to see the artwork'
          : 'steam_appid.txt not found, set App Id in library to see the artwork',
      );
      return lines;
    }
    const status = artworkCacheStatus(paths, resolution.appId, { validate: true });
    const cached = kind === 'banner' ? status.banner : status.poster;
    if (cached) {
      // The file exists and looks valid, but parsing failed; treat as unavailable.
      lines.push('Artwork unavailable', `App ID ${resolution.appId}`);
    } else {
      lines.push(kind === 'banner' ? 'No banner art' : 'No poster art', `App ID ${resolution.appId}`);
    }
    if (options.error) lines.push(options.error);
    else if (options.note) lines.push(options.note);
    else if (resolution.warning) lines.push('steam_appid.txt is invalid');
    return lines;
  };

  return {
    render(kind, maxColumns, maxRows) {
      const resolution = resolveAppId(game);
      if (!resolution.appId) return null;
      return renderArtworkFile(artworkFile(paths, resolution.appId, kind), maxColumns, maxRows);
    },
    grid(kind) {
      const resolution = resolveAppId(game);
      if (!resolution.appId) return null;
      return loadArtworkGrid(artworkFile(paths, resolution.appId, kind));
    },
    placeholder,
  };
}

/** Placeholder key/value line used when an App ID action is offered. */
export function artworkActionHint(game: Game, info: GameArtworkInfo): string {
  if (!info.appId) return game.exe ? 'Set an App ID to fetch banner and poster art' : 'No App ID saved';
  if (info.ready) return `App ID ${info.appId} · refresh cached art`;
  return `App ID ${info.appId} · download banner and poster`;
}
