import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import { ASCII_MAGIC_VERSION, asciiVenvPython } from './artwork.js';
import { loadConfig } from './config.js';
import { loadLibrary, gameFileExists } from './library.js';
import { ensureLayout, type AppPaths } from './paths.js';
import { isProtonInstalled, installedProtonTags } from './proton.js';
import { formatBytes } from './util.js';

export type CheckStatus = 'ok' | 'warn' | 'fail';

export interface DoctorCheck {
  status: CheckStatus;
  label: string;
  detail: string;
  hint?: string;
}

/**
 * Lightweight, local-only sanity checks. Nothing here downloads or launches games.
 */
export function runDoctor(paths: AppPaths): DoctorCheck[] {
  ensureLayout(paths);
  const checks: DoctorCheck[] = [];

  if (process.platform === 'linux') {
    checks.push({ status: 'ok', label: 'Platform', detail: `Linux ${os.release()} (${process.arch})` });
  } else {
    checks.push({
      status: 'warn',
      label: 'Platform',
      detail: `${process.platform} ${process.arch}`,
      hint: 'Proton-GE games require Linux. Library management still works.',
    });
  }

  if (process.arch === 'x64' || process.arch === 'arm64') {
    checks.push({ status: 'ok', label: 'Architecture', detail: `${process.arch} can run GE-Proton builds` });
  } else {
    checks.push({
      status: 'warn',
      label: 'Architecture',
      detail: `${process.arch} is not a standard Proton architecture`,
      hint: 'Most standalone games need x86_64 Linux.',
    });
  }

  const tarCheck = spawnSync('tar', ['--version'], { encoding: 'utf8' });
  if (tarCheck.status === 0) {
    const version = (tarCheck.stdout ?? '').split('\n')[0]?.trim() || 'tar available';
    checks.push({ status: 'ok', label: 'Archive tool', detail: version });
  } else {
    checks.push({
      status: 'fail',
      label: 'Archive tool',
      detail: 'tar was not found',
      hint: 'Install tar so Proton-GE archives can be unpacked.',
    });
  }

  const duCheck = spawnSync('du', ['--version'], { encoding: 'utf8' });
  if (duCheck.status === 0) {
    checks.push({ status: 'ok', label: 'Disk usage tool', detail: 'du available' });
  } else {
    checks.push({
      status: 'warn',
      label: 'Disk usage tool',
      detail: 'du was not found; a slower fallback will be used',
    });
  }

  if (process.platform === 'linux') {
    const dri = '/dev/dri';
    const renderNodes = fs.existsSync(dri) ? fs.readdirSync(dri).filter((name) => name.startsWith('renderD')) : [];
    if (renderNodes.length > 0) {
      checks.push({ status: 'ok', label: 'GPU render node', detail: renderNodes.map((name) => `/dev/dri/${name}`).join(', ') });
    } else {
      checks.push({
        status: 'warn',
        label: 'GPU render node',
        detail: 'No /dev/dri/renderD* device found',
        hint: 'Vulkan games need a working GPU driver and access to the render node.',
      });
    }
  }

  const config = loadConfig(paths);
  if (fs.existsSync(config.gamesDir) && fs.statSync(config.gamesDir).isDirectory()) {
    let writable = true;
    try {
      fs.accessSync(config.gamesDir, fs.constants.W_OK);
    } catch {
      writable = false;
    }
    checks.push({
      status: writable ? 'ok' : 'warn',
      label: 'Games folder',
      detail: `${config.gamesDir}${config.gamesDir === paths.defaultGamesDir ? ' (default)' : ''}`,
      hint: writable ? undefined : 'The folder is not writable; scanning works but adding files there may fail.',
    });
  } else {
    checks.push({
      status: 'fail',
      label: 'Games folder',
      detail: `${config.gamesDir} does not exist`,
      hint: 'Change it from Settings, or create the directory.',
    });
  }

  const converterPython = asciiVenvPython(paths);
  if (fs.existsSync(converterPython)) {
    checks.push({
      status: 'ok',
      label: 'Artwork converter',
      detail: `ascii-magic ${ASCII_MAGIC_VERSION} in data/tools/ascii-venv`,
    });
  } else {
    const systemPython = process.env.OPENLAUNCHER_PYTHON?.trim() || 'python3';
    const probe = spawnSync(systemPython, ['-c', 'import venv, ensurepip'], {
      encoding: 'utf8',
      timeout: 5000,
    });
    if (probe.status === 0) {
      checks.push({
        status: 'warn',
        label: 'Artwork converter',
        detail: 'Isolated Python environment not created yet',
        hint: 'Created automatically on the first artwork load (needs PyPI access).',
      });
    } else {
      checks.push({
        status: 'warn',
        label: 'Artwork converter',
        detail: `${systemPython} with the venv module was not found`,
        hint: 'Install Python 3 to enable optional banner/poster artwork; games still launch normally.',
      });
    }
  }

  const runtimes = installedProtonTags(paths);
  if (runtimes.length === 0) {
    checks.push({
      status: 'warn',
      label: 'Proton-GE',
      detail: 'No runtime installed yet',
      hint: 'Run "openlauncher proton install latest".',
    });
  } else if (config.defaultProton && !isProtonInstalled(paths, config.defaultProton)) {
    checks.push({
      status: 'fail',
      label: 'Proton-GE',
      detail: `Default runtime "${config.defaultProton}" is missing`,
      hint: 'Pick an installed runtime from the Proton manager.',
    });
  } else if (!config.defaultProton) {
    checks.push({
      status: 'warn',
      label: 'Proton-GE',
      detail: `${runtimes.length} installed, but no default selected`,
      hint: 'Run "openlauncher proton default <version>".',
    });
  } else {
    checks.push({
      status: 'ok',
      label: 'Proton-GE',
      detail: `${config.defaultProton} default · ${runtimes.length} installed`,
    });
  }

  const library = loadLibrary(paths);
  const missing = library.games.filter((game) => !gameFileExists(game));
  if (library.games.length === 0) {
    checks.push({
      status: 'warn',
      label: 'Library',
      detail: 'No games registered yet',
      hint: `Drop standalone games into ${paths.defaultGamesDir} and run "openlauncher games scan".`,
    });
  } else if (missing.length > 0) {
    checks.push({
      status: 'warn',
      label: 'Library',
      detail: `${library.games.length} game${library.games.length === 1 ? '' : 's'}, ${missing.length} missing executable${missing.length === 1 ? '' : 's'}`,
      hint: `Missing: ${missing.map((game) => game.name).join(', ')}`,
    });
  } else {
    checks.push({
      status: 'ok',
      label: 'Library',
      detail: `${library.games.length} game${library.games.length === 1 ? '' : 's'} registered · all executables present`,
    });
  }

  const prefixCount = fs.readdirSync(paths.prefixesDir, { withFileTypes: true }).filter((entry) => entry.isDirectory() && !entry.name.startsWith('.')).length;
  checks.push({
    status: 'ok',
    label: 'Prefixes',
    detail: `${prefixCount} on disk · ${formatBytes(freeDiskBytes(paths.root))} free in root filesystem`,
  });

  return checks;
}

function freeDiskBytes(target: string): number {
  try {
    const stats = fs.statfsSync(target);
    return Number(stats.bavail) * Number(stats.bsize);
  } catch {
    return 0;
  }
}

export function doctorHasFailures(checks: DoctorCheck[]): boolean {
  return checks.some((check) => check.status === 'fail');
}

export function doctorSummary(checks: DoctorCheck[]): string {
  const ok = checks.filter((check) => check.status === 'ok').length;
  const warn = checks.filter((check) => check.status === 'warn').length;
  const fail = checks.filter((check) => check.status === 'fail').length;
  const parts = [`${ok} passed`];
  if (warn) parts.push(`${warn} warning${warn === 1 ? '' : 's'}`);
  if (fail) parts.push(`${fail} failed`);
  return parts.join(' · ');
}
