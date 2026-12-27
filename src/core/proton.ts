import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { loadConfig, saveConfig, type Config } from './config.js';
import { LauncherError } from './errors.js';
import { loadLibrary, saveLibrary, type Library } from './library.js';
import { APP_VERSION, type AppPaths } from './paths.js';
import { directorySizeBytes, isExecutableFile } from './prefix-store.js';
import { compareProtonTags, nowIso } from './util.js';

export const PROTON_REPO = 'GloriousEggroll/proton-ge-custom';
export const PROTON_RELEASES_URL = `https://api.github.com/repos/${PROTON_REPO}/releases?per_page=30`;
export const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;

export interface ProtonAsset {
  name: string;
  url: string;
  size: number;
}

export interface ProtonRelease {
  tag: string;
  name: string;
  publishedAt: string;
  prerelease: boolean;
  htmlUrl: string | null;
  asset: ProtonAsset | null;
  checksumUrl: string | null;
  checksumName: string | null;
}

export interface ReleasesResult {
  releases: ProtonRelease[];
  fetchedAt: string;
  /** True when GitHub could not be reached and a previous cache was used instead. */
  stale: boolean;
  warning?: string;
}

export interface InstalledProton {
  tag: string;
  dir: string;
  protonPath: string;
  version: string | null;
  sizeBytes: number;
  installedAt: string;
  isDefault: boolean;
  gameIds: string[];
}

export type InstallProgress =
  | { stage: 'download'; received: number; total: number; speedBps: number; assetName: string }
  | { stage: 'verify'; verified: boolean }
  | { stage: 'extract'; assetName: string }
  | { stage: 'register' };

export interface InstallResult {
  tag: string;
  dir: string;
  defaultChanged: boolean;
  checksumVerified: boolean;
  sizeBytes: number;
}

export interface RemoveProtonResult {
  tag: string;
  reboundGames: string[];
  newDefault: string | null;
  removedBytes: number;
}

function archNames(arch: string): string[] {
  if (arch === 'x64') return ['x86_64', 'amd64', 'x64'];
  if (arch === 'arm64') return ['aarch64', 'arm64'];
  return [arch];
}

function otherArchSuffixPattern(arch: string): RegExp {
  const own = new Set(archNames(arch).map((name) => name.toLowerCase()));
  const known = ['x86_64', 'amd64', 'aarch64', 'arm64'].filter((name) => !own.has(name.toLowerCase()));
  return new RegExp(`[-_](${known.join('|')})\\.tar\\.gz$`, 'i');
}

function ownedArchPattern(arch: string): RegExp {
  return new RegExp(`[-_](${archNames(arch).join('|')})\\.tar\\.gz$`, 'i');
}

function findChecksumAsset(assets: Array<{ name: string; url: string }>, assetName: string, arch: string): { name: string; url: string } | null {
  const direct = assets.find((asset) => asset.name === assetName.replace(/\.tar\.gz$/i, '.sha512sum'));
  if (direct) return direct;
  const checksums = assets.filter((asset) => /sha512/i.test(asset.name));
  const archPattern = ownedArchPattern(arch);
  const archSpecific = checksums.find((asset) => archPattern.test(asset.name.replace(/sha512sum/i, 'tar.gz')));
  if (archSpecific) return archSpecific;
  const othersPattern = otherArchSuffixPattern(arch);
  return checksums.find((asset) => !othersPattern.test(asset.name.replace(/sha512sum/i, 'tar.gz'))) ?? null;
}

function chooseAsset(
  assets: Array<{ name: string; url: string; size?: number }>,
  arch: string,
): { asset: ProtonAsset; checksum: { name: string; url: string } | null } | null {
  const tarballs = assets.filter((asset) => /\.tar\.gz$/i.test(asset.name));
  if (tarballs.length === 0) return null;

  const owned = ownedArchPattern(arch);
  const others = otherArchSuffixPattern(arch);
  const chosen =
    tarballs.find((asset) => owned.test(asset.name)) ??
    // Older GE-Proton releases shipped one architecture-neutral archive.
    tarballs.find((asset) => !others.test(asset.name));

  if (!chosen) return null;
  return {
    asset: { name: chosen.name, url: chosen.url, size: typeof chosen.size === 'number' ? chosen.size : 0 },
    checksum: findChecksumAsset(assets, chosen.name, arch),
  };
}

/** Convert a GitHub releases payload into the compact shape OpenLauncher uses. */
export function parseReleasesPayload(payload: unknown, arch: string = process.arch): ProtonRelease[] {
  if (!Array.isArray(payload)) return [];
  const releases: ProtonRelease[] = [];
  const seen = new Set<string>();

  for (const item of payload) {
    if (!item || typeof item !== 'object') continue;
    const raw = item as Record<string, unknown>;
    if (raw.draft === true) continue;
    const tag = typeof raw.tag_name === 'string' ? raw.tag_name.trim() : '';
    if (!tag || !/^GE-Proton/i.test(tag) || seen.has(tag)) continue;

    const rawAssets = Array.isArray(raw.assets) ? raw.assets : [];
    const assets: Array<{ name: string; url: string; size?: number }> = [];
    for (const entry of rawAssets) {
      if (!entry || typeof entry !== 'object') continue;
      const a = entry as Record<string, unknown>;
      if (typeof a.name !== 'string' || typeof a.browser_download_url !== 'string') continue;
      assets.push({
        name: a.name,
        url: a.browser_download_url,
        size: typeof a.size === 'number' ? a.size : undefined,
      });
    }

    const chosen = chooseAsset(assets, arch);
    releases.push({
      tag,
      name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : tag,
      publishedAt: typeof raw.published_at === 'string' ? raw.published_at : '',
      prerelease: raw.prerelease === true,
      htmlUrl: typeof raw.html_url === 'string' ? raw.html_url : null,
      asset: chosen?.asset ?? null,
      checksumUrl: chosen?.checksum?.url ?? null,
      checksumName: chosen?.checksum?.name ?? null,
    });
    seen.add(tag);
  }

  return releases.sort((a, b) => {
    const diff = new Date(b.publishedAt).getTime() - new Date(a.publishedAt).getTime();
    return Number.isFinite(diff) && diff !== 0 ? diff : compareProtonTags(a.tag, b.tag);
  });
}

interface ReleaseCacheFile {
  version: 1;
  fetchedAt: string;
  releases: ProtonRelease[];
}

function readReleaseCache(paths: AppPaths): ReleaseCacheFile | null {
  if (!fs.existsSync(paths.releasesCacheFile)) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(paths.releasesCacheFile, 'utf8')) as Partial<ReleaseCacheFile>;
    if (!raw || !Array.isArray(raw.releases) || typeof raw.fetchedAt !== 'string') return null;
    return { version: 1, fetchedAt: raw.fetchedAt, releases: raw.releases as ProtonRelease[] };
  } catch {
    return null;
  }
}

function writeReleaseCache(paths: AppPaths, releases: ProtonRelease[], fetchedAt: string): void {
  try {
    fs.mkdirSync(path.dirname(paths.releasesCacheFile), { recursive: true });
    const data: ReleaseCacheFile = { version: 1, fetchedAt, releases };
    fs.writeFileSync(paths.releasesCacheFile, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  } catch {
    // Caching is best-effort and must never break a successful fetch.
  }
}

function githubHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `OpenLauncher/${APP_VERSION}`,
    'X-GitHub-Api-Version': '2022-11-28',
  };
  const auth = token ?? process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (auth) headers.Authorization = `Bearer ${auth}`;
  return headers;
}

function describeGithubFailure(status: number, headers?: Headers): LauncherError {
  if (status === 403 || status === 429) {
    const remaining = headers?.get('x-ratelimit-remaining');
    const reset = Number(headers?.get('x-ratelimit-reset') ?? '');
    if (remaining === '0' && Number.isFinite(reset) && reset > 0) {
      const when = new Date(reset * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
      return new LauncherError('GitHub API rate limit reached.', {
        hint: `Try again after ${when}, or set GITHUB_TOKEN in your environment for a higher limit.`,
      });
    }
    return new LauncherError('GitHub refused the request (HTTP 403).', {
      hint: 'Set GITHUB_TOKEN if you are hitting the anonymous rate limit, then try again.',
    });
  }
  if (status === 404) {
    return new LauncherError('The Proton-GE releases feed was not found on GitHub (HTTP 404).');
  }
  return new LauncherError(`Could not fetch Proton-GE releases from GitHub (HTTP ${status}).`, {
    hint: 'Check your internet connection and try again.',
  });
}

export interface FetchReleasesOptions {
  refresh?: boolean;
  fetchImpl?: typeof fetch;
  cacheTtlMs?: number;
  allowStale?: boolean;
}

/**
 * Fetch the GE-Proton release feed with a short-lived on-disk cache. If GitHub is
 * unreachable and a cached list exists, the cached list is returned with stale=true.
 */
export async function getProtonReleases(paths: AppPaths, options: FetchReleasesOptions = {}): Promise<ReleasesResult> {
  fs.mkdirSync(path.dirname(paths.releasesCacheFile), { recursive: true });
  const cached = readReleaseCache(paths);
  const ttl = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  const cacheAge = cached ? Date.now() - new Date(cached.fetchedAt).getTime() : Number.POSITIVE_INFINITY;

  if (cached && !options.refresh && cacheAge >= 0 && cacheAge < ttl) {
    return { releases: cached.releases, fetchedAt: cached.fetchedAt, stale: false };
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  try {
    const response = await fetchImpl(PROTON_RELEASES_URL, {
      headers: githubHeaders(),
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw describeGithubFailure(response.status, response.headers);
    const payload = (await response.json()) as unknown;
    const releases = parseReleasesPayload(payload);
    if (releases.length === 0) {
      throw new LauncherError('GitHub returned no GE-Proton releases.', {
        hint: 'The release feed may have changed; try again later.',
      });
    }
    const fetchedAt = nowIso();
    writeReleaseCache(paths, releases, fetchedAt);
    return { releases, fetchedAt, stale: false };
  } catch (error) {
    if (cached && (options.allowStale ?? true)) {
      return {
        releases: cached.releases,
        fetchedAt: cached.fetchedAt,
        stale: true,
        warning: error instanceof Error ? error.message : String(error),
      };
    }
    if (error instanceof LauncherError) throw error;
    throw new LauncherError('Could not reach GitHub to list Proton-GE releases.', {
      hint: 'Check your internet connection, then try again.',
    });
  }
}

export function latestRelease(releases: ProtonRelease[]): ProtonRelease | undefined {
  return releases.find((release) => !release.prerelease && release.asset) ?? releases.find((release) => release.asset);
}

/** Resolve "latest", an exact tag, or a unique suffix such as "11-20". */
export function resolveRelease(releases: ProtonRelease[], query?: string): ProtonRelease {
  const q = (query ?? 'latest').trim();
  if (!q || /^latest$/i.test(q)) {
    const latest = latestRelease(releases);
    if (!latest) {
      throw new LauncherError('No installable GE-Proton release was found.', {
        hint: 'Try refreshing with "openlauncher proton available --refresh".',
      });
    }
    return latest;
  }

  const lower = q.toLowerCase();
  const exact = releases.find((release) => release.tag.toLowerCase() === lower);
  if (exact) return exact;

  const withPrefix = releases.find((release) => release.tag.toLowerCase() === `ge-proton${lower}`);
  if (withPrefix) return withPrefix;

  const suffixMatches = releases.filter((release) => {
    const tag = release.tag.toLowerCase();
    return tag.endsWith(`-${lower}`) || tag.endsWith(lower);
  });
  if (suffixMatches.length === 1) return suffixMatches[0]!;
  if (suffixMatches.length > 1) {
    throw new LauncherError(`"${q}" matches more than one Proton-GE release.`, {
      hint: `Try a full tag: ${suffixMatches.map((release) => release.tag).join(', ')}`,
    });
  }
  throw new LauncherError(`No Proton-GE release matches "${q}".`, {
    hint: 'Run "openlauncher proton available" to see downloadable versions.',
  });
}

// ---------------------------------------------------------------------------
// Installed runtimes
// ---------------------------------------------------------------------------

function assertSafeTag(tag: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(tag) || tag.includes('..')) {
    throw new LauncherError(`Invalid Proton runtime name: ${tag}`);
  }
}

export function installedProtonTags(paths: AppPaths): string[] {
  if (!fs.existsSync(paths.protonDir)) return [];
  const tags: string[] = [];
  for (const entry of fs.readdirSync(paths.protonDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    if (isExecutableFile(path.join(paths.protonDir, entry.name, 'proton'))) tags.push(entry.name);
  }
  return tags.sort(compareProtonTags);
}

export function isProtonInstalled(paths: AppPaths, tag: string): boolean {
  try {
    assertSafeTag(tag);
  } catch {
    return false;
  }
  return isExecutableFile(path.join(paths.protonDir, tag, 'proton'));
}

export function resolveInstalledTag(paths: AppPaths, query: string): string {
  const q = query.trim();
  if (!q) {
    throw new LauncherError('No Proton runtime specified.', {
      hint: 'Run "openlauncher proton list" to see installed runtimes.',
    });
  }
  const tags = installedProtonTags(paths);
  const lower = q.toLowerCase();
  const exact = tags.find((tag) => tag.toLowerCase() === lower);
  if (exact) return exact;
  const prefixed = tags.find((tag) => tag.toLowerCase() === `ge-proton${lower}`);
  if (prefixed) return prefixed;

  const matches = tags.filter((tag) => tag.toLowerCase().endsWith(`-${lower}`) || tag.toLowerCase().includes(lower));
  if (matches.length === 1) return matches[0]!;
  if (matches.length > 1) {
    throw new LauncherError(`"${q}" matches more than one installed runtime.`, {
      hint: `Use the full tag: ${matches.join(', ')}`,
    });
  }

  throw new LauncherError(`Proton runtime "${q}" is not installed.`, {
    hint: tags.length
      ? `Installed runtimes: ${tags.join(', ')}`
      : 'Install one with "openlauncher proton install latest".',
  });
}

export function readInstalledVersion(dir: string): string | null {
  try {
    const raw = fs.readFileSync(path.join(dir, 'version'), 'utf8').trim().split('\n')[0] ?? '';
    return raw || null;
  } catch {
    return null;
  }
}

export function listInstalledProtons(
  paths: AppPaths,
  config: Config,
  library: Library,
  includeSizes = true,
): InstalledProton[] {
  return installedProtonTags(paths).map((tag) => {
    const dir = path.join(paths.protonDir, tag);
    let installedAt = nowIso();
    try {
      const stat = fs.statSync(dir);
      installedAt = new Date(stat.birthtimeMs > 0 ? stat.birthtimeMs : stat.mtimeMs).toISOString();
    } catch {
      // Keep fallback timestamp.
    }
    return {
      tag,
      dir,
      protonPath: path.join(dir, 'proton'),
      version: readInstalledVersion(dir),
      sizeBytes: includeSizes ? directorySizeBytes(dir) : 0,
      installedAt,
      isDefault: config.defaultProton === tag,
      gameIds: library.games.filter((game) => game.proton === tag).map((game) => game.id),
    };
  });
}

/** The runtime tag a game will actually use, or null when none is configured/installed. */
export function effectiveProtonTag(config: Config, game: { proton: string | null }): string | null {
  const tag = game.proton ?? config.defaultProton;
  if (!tag) return null;
  return tag;
}

export function setDefaultProton(paths: AppPaths, query: string): { tag: string; changed: boolean; config: Config } {
  const tag = resolveInstalledTag(paths, query);
  const config = loadConfig(paths);
  const changed = config.defaultProton !== tag;
  if (changed) {
    config.defaultProton = tag;
    saveConfig(paths, config);
  }
  return { tag, changed, config };
}

export function removeProton(
  paths: AppPaths,
  query: string,
  options: { force?: boolean } = {},
): RemoveProtonResult {
  const tag = resolveInstalledTag(paths, query);
  const dir = path.join(paths.protonDir, tag);
  const config = loadConfig(paths);
  const library = loadLibrary(paths);
  const bound = library.games.filter((game) => game.proton === tag);

  if (bound.length > 0 && !options.force) {
    throw new LauncherError(
      `Proton runtime "${tag}" is selected by ${bound.length} game${bound.length === 1 ? '' : 's'}: ${bound.map((game) => game.name).join(', ')}.`,
      {
        hint: 'Set those games to another runtime first, or re-run with --force to switch them back to the default.',
      },
    );
  }

  const removedBytes = directorySizeBytes(dir);
  const reboundGames: string[] = [];
  if (bound.length > 0) {
    for (const game of bound) {
      game.proton = null;
      reboundGames.push(game.id);
    }
    saveLibrary(paths, library);
  }

  fs.rmSync(dir, { recursive: true, force: true });

  let newDefault = config.defaultProton;
  if (config.defaultProton === tag) {
    const remaining = installedProtonTags(paths);
    newDefault = remaining[0] ?? null;
    config.defaultProton = newDefault;
    saveConfig(paths, config);
  }

  return { tag, reboundGames, newDefault, removedBytes };
}

// ---------------------------------------------------------------------------
// Installation
// ---------------------------------------------------------------------------

/** Parse the first SHA-512 digest from a .sha512sum file, optionally preferring a filename match. */
export function parseSha512(text: string, preferredName?: string): string | null {
  const entries: Array<{ hash: string; name: string }> = [];
  for (const line of text.split(/\r?\n/)) {
    const match = line.trim().match(/^([a-fA-F0-9]{128})\s+\*?(.+)$/);
    if (match) entries.push({ hash: match[1]!.toLowerCase(), name: match[2]!.trim() });
  }
  if (entries.length === 0) return null;
  if (preferredName) {
    const exact = entries.find((entry) => entry.name === preferredName || path.basename(entry.name) === preferredName);
    if (exact) return exact.hash;
  }
  return entries[0]!.hash;
}

function findProtonPayload(extractDir: string): string | null {
  const hasProton = (dir: string): boolean => {
    try {
      return fs.statSync(path.join(dir, 'proton')).isFile();
    } catch {
      return false;
    }
  };
  if (hasProton(extractDir)) return extractDir;

  let children: fs.Dirent[] = [];
  try {
    children = fs.readdirSync(extractDir, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return null;
  }
  for (const child of children) {
    const childDir = path.join(extractDir, child.name);
    if (hasProton(childDir)) return childDir;
    try {
      for (const nested of fs.readdirSync(childDir, { withFileTypes: true })) {
        if (!nested.isDirectory()) continue;
        const nestedDir = path.join(childDir, nested.name);
        if (hasProton(nestedDir)) return nestedDir;
      }
    } catch {
      // Skip unreadable entries.
    }
  }
  return null;
}

function runTarExtract(archive: string, destination: string): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-xzf', archive, '-C', destination], {
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < 8000) stderr += chunk.toString('utf8');
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        reject(new LauncherError('The "tar" command is required to unpack Proton-GE.', {
          hint: 'Install tar with your system package manager and try again.',
        }));
      } else {
        reject(new LauncherError(`Could not start tar: ${error.message}`));
      }
    });
    child.once('close', (code) => {
      if (code === 0) resolve();
      else {
        reject(
          new LauncherError(`Could not extract the Proton-GE archive (tar exited with code ${code ?? 'unknown'}).`, {
            hint: stderr.trim().split('\n').slice(-1)[0] || undefined,
          }),
        );
      }
    });
  });
}

async function fetchChecksum(
  url: string,
  assetName: string,
  fetchImpl: typeof fetch,
): Promise<string> {
  let response: Response;
  try {
    response = await fetchImpl(url, {
      headers: { 'User-Agent': `OpenLauncher/${APP_VERSION}` },
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    throw new LauncherError('Could not download the checksum file for this Proton-GE release.', {
      hint: 'Check your internet connection and try again.',
    });
  }
  if (!response.ok) {
    throw new LauncherError(`Could not download the checksum file (HTTP ${response.status}).`);
  }
  const digest = parseSha512(await response.text(), assetName);
  if (!digest) throw new LauncherError('The Proton-GE checksum file was empty or malformed.');
  return digest;
}

export interface InstallOptions {
  onProgress?: (progress: InstallProgress) => void;
  fetchImpl?: typeof fetch;
}

/**
 * Download, verify, unpack, and register a GE-Proton release. The archive is staged
 * beside its final location and only appears under its tag after every step succeeds.
 */
export async function installProton(
  paths: AppPaths,
  release: ProtonRelease,
  options: InstallOptions = {},
): Promise<InstallResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const emit = (progress: InstallProgress): void => {
    try {
      options.onProgress?.(progress);
    } catch {
      // UI callbacks must never abort an installation.
    }
  };

  assertSafeTag(release.tag);
  if (!release.asset) {
    throw new LauncherError(`No compatible download was found for ${release.tag} on this architecture.`);
  }
  const assetName = path.basename(release.asset.name);
  const target = path.join(paths.protonDir, release.tag);
  if (fs.existsSync(target)) {
    throw new LauncherError(`Proton runtime "${release.tag}" is already installed.`, {
      hint: 'Remove it first if you want to reinstall a fresh copy.',
    });
  }

  fs.mkdirSync(paths.protonDir, { recursive: true });
  fs.mkdirSync(paths.downloadsDir, { recursive: true });
  const stamp = `${Date.now()}-${process.pid}`;
  const archivePath = path.join(paths.downloadsDir, assetName);
  const partPath = `${archivePath}.part`;
  const tmpDir = path.join(paths.protonDir, `.extract-${release.tag}-${stamp}`);
  const stageDir = path.join(paths.protonDir, `.stage-${release.tag}-${stamp}`);

  let checksumVerified = false;
  let hash = '';

  try {
    // Verify against the published checksum whenever the release provides one.
    let expected: string | null = null;
    if (release.checksumUrl) {
      expected = await fetchChecksum(release.checksumUrl, assetName, fetchImpl);
    }

    emit({ stage: 'download', received: 0, total: release.asset.size, speedBps: 0, assetName });

    let response: Response;
    try {
      response = await fetchImpl(release.asset.url, {
        headers: { 'User-Agent': `OpenLauncher/${APP_VERSION}` },
        redirect: 'follow',
        signal: AbortSignal.timeout(30 * 60 * 1000),
      });
    } catch {
      throw new LauncherError(`Could not reach GitHub to download ${assetName}.`, {
        hint: 'Check your internet connection and try again.',
      });
    }
    if (!response.ok) {
      throw new LauncherError(`Download failed for ${assetName} (HTTP ${response.status}).`, {
        hint: response.status === 404 ? 'The release asset may have been removed from GitHub.' : undefined,
      });
    }
    if (!response.body) throw new LauncherError('GitHub returned an empty download response.');

    const contentLength = Number(response.headers.get('content-length') ?? '');
    const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : release.asset.size;
    const digest = createHash('sha512');
    let received = 0;
    let lastEmit = 0;
    const startedAt = Date.now();

    const meter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        digest.update(chunk);
        received += chunk.length;
        const now = Date.now();
        if (now - lastEmit >= 90) {
          lastEmit = now;
          const elapsed = Math.max(0.05, (now - startedAt) / 1000);
          emit({
            stage: 'download',
            received,
            total,
            speedBps: received / elapsed,
            assetName,
          });
        }
        callback(null, chunk);
      },
    });

    try {
      await pipeline(
        Readable.fromWeb(response.body as import('node:stream/web').ReadableStream<Uint8Array>),
        meter,
        fs.createWriteStream(partPath),
      );
    } catch (error) {
      throw new LauncherError(`Download of ${assetName} was interrupted.`, {
        hint: error instanceof Error ? error.message : undefined,
      });
    }
    hash = digest.digest('hex');
    emit({
      stage: 'download',
      received,
      total: received || total,
      speedBps: received / Math.max(0.05, (Date.now() - startedAt) / 1000),
      assetName,
    });

    if (expected) {
      if (hash !== expected) {
        emit({ stage: 'verify', verified: false });
        throw new LauncherError(`Checksum verification failed for ${assetName}.`, {
          hint: 'The download is corrupt or was tampered with. It has been discarded; please try again.',
        });
      }
      checksumVerified = true;
      emit({ stage: 'verify', verified: true });
    }

    emit({ stage: 'extract', assetName });
    fs.mkdirSync(tmpDir, { recursive: true });
    await runTarExtract(partPath, tmpDir);

    const payload = findProtonPayload(tmpDir);
    if (!payload) {
      throw new LauncherError(`The ${release.tag} archive did not contain a Proton runtime.`, {
        hint: 'The release asset may be malformed. Try another version or try again later.',
      });
    }

    fs.renameSync(payload, stageDir);
    emit({ stage: 'register' });
    if (fs.existsSync(target)) {
      throw new LauncherError(`Proton runtime "${release.tag}" appeared while installing.`, {
        hint: 'Remove the other copy and try again.',
      });
    }
    fs.renameSync(stageDir, target);

    // Make one of the downloaded runtimes the default when none is usable.
    const config = loadConfig(paths);
    let defaultChanged = false;
    if (!config.defaultProton || !isProtonInstalled(paths, config.defaultProton)) {
      config.defaultProton = release.tag;
      saveConfig(paths, config);
      defaultChanged = true;
    }

    let sizeBytes = 0;
    try {
      sizeBytes = directorySizeBytes(target);
    } catch {
      // Size is informational only.
    }
    return { tag: release.tag, dir: target, defaultChanged, checksumVerified, sizeBytes };
  } finally {
    fs.rmSync(partPath, { force: true });
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (fs.existsSync(stageDir)) fs.rmSync(stageDir, { recursive: true, force: true });
    // A fully installed runtime must never leave a stray .part file behind.
    if (fs.existsSync(archivePath)) fs.rmSync(archivePath, { force: true });
  }
}
