import fs from 'node:fs';
import path from 'node:path';
import { expandHome } from './util.js';

export const APP_NAME = 'Oslone';
export const APP_VERSION = '0.1.0';

export interface AppPaths {
  root: string;
  dataDir: string;
  configFile: string;
  libraryFile: string;
  /** Last known launcher root; used to rebase stored paths after a move. */
  rootStateFile: string;
  cacheDir: string;
  downloadsDir: string;
  releasesCacheFile: string;
  logsDir: string;
  launchLogFile: string;
  protonLogsDir: string;
  locksDir: string;
  compatDir: string;
  runtimesDir: string;
  protonDir: string;
  prefixesDir: string;
  /** Built-in default lookup folder: <root>/Games. */
  defaultGamesDir: string;
}

export function getPaths(root: string): AppPaths {
  const resolvedRoot = path.resolve(root);
  const dataDir = path.join(resolvedRoot, 'data');
  const cacheDir = path.join(dataDir, 'cache');
  const logsDir = path.join(dataDir, 'logs');
  const runtimesDir = path.join(resolvedRoot, 'runtimes');

  return {
    root: resolvedRoot,
    dataDir,
    configFile: path.join(dataDir, 'config.json'),
    libraryFile: path.join(dataDir, 'library.json'),
    rootStateFile: path.join(dataDir, 'root.json'),
    cacheDir,
    downloadsDir: path.join(cacheDir, 'downloads'),
    releasesCacheFile: path.join(cacheDir, 'proton-releases.json'),
    logsDir,
    launchLogFile: path.join(logsDir, 'launches.jsonl'),
    protonLogsDir: path.join(logsDir, 'proton'),
    locksDir: path.join(dataDir, 'locks'),
    compatDir: path.join(dataDir, 'compat'),
    runtimesDir,
    protonDir: path.join(runtimesDir, 'proton'),
    prefixesDir: path.join(resolvedRoot, 'prefixes'),
    defaultGamesDir: path.join(resolvedRoot, 'Games'),
  };
}

export function ensureLayout(paths: AppPaths): void {
  const dirs = [
    paths.dataDir,
    paths.cacheDir,
    paths.downloadsDir,
    paths.logsDir,
    paths.protonLogsDir,
    paths.locksDir,
    paths.compatDir,
    paths.runtimesDir,
    paths.protonDir,
    paths.prefixesDir,
    paths.defaultGamesDir,
  ];
  for (const dir of dirs) fs.mkdirSync(dir, { recursive: true });
}

function looksLikeLauncherRoot(candidate: string): boolean {
  const pkgFile = path.join(candidate, 'package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8')) as { name?: string };
    return pkg.name === 'oslone';
  } catch {
    return false;
  }
}

/** True when this code is running from a Node single executable application. */
export function isSeaRuntime(): boolean {
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin !== 'function') return false;
    const sea = getBuiltin('node:sea') as { isSea?: () => boolean } | undefined;
    return Boolean(sea?.isSea?.());
  } catch {
    return false;
  }
}

/**
 * Data root resolution order:
 *   1. OSLONE_HOME (handy for multiple isolated setups and tests)
 *   2. Directory containing the single-file binary (SEA build)
 *   3. Project root when running from source or a plain bundle
 */
export function detectRoot(
  env: NodeJS.ProcessEnv = process.env,
  argv1: string | undefined = process.argv[1],
): string {
  const override = env.OSLONE_HOME?.trim();
  if (override) return path.resolve(expandHome(override));

  if (isSeaRuntime()) {
    try {
      return path.dirname(fs.realpathSync(process.execPath));
    } catch {
      return path.dirname(process.execPath);
    }
  }

  if (argv1 && /(^|[\\/])src[\\/](?:cli|index)\.(ts|js|mts|mjs)$/.test(argv1)) {
    const candidate = path.resolve(path.dirname(argv1), '..');
    if (looksLikeLauncherRoot(candidate)) return candidate;
  }

  // When bundled for Node (non-SEA), __dirname points at the build directory.
  if (typeof __dirname !== 'undefined') {
    const candidate = path.resolve(__dirname, '..');
    if (looksLikeLauncherRoot(candidate)) return candidate;
  }

  return process.cwd();
}
