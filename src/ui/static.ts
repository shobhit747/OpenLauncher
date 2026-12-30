import fs from 'node:fs';
import { APP_VERSION } from '../core/paths.js';
import type { Config } from '../core/config.js';
import type { DoctorCheck } from '../core/doctor.js';
import { doctorSummary } from '../core/doctor.js';
import type { Library, ScanCandidate } from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import type { PrefixInfo } from '../core/prefixes.js';
import type { InstallProgress, InstalledProton, ProtonRelease, ReleasesResult } from '../core/proton.js';
import type { LaunchPlan, LaunchResult } from '../core/runner.js';
import {
  formatBytes,
  formatDate,
  formatElapsed,
  relativeTime,
} from '../core/util.js';
import {
  box,
  brand,
  DEFAULT_ACCENT,
  brandRight,
  CLI_MARGIN_X,
  contentColumns,
  fit,
  hints,
  middlePath,
  sectionHeading,
  shortPath,
  t,
  truncate,
  visibleLength,
  withScreenMargin,
} from './theme.js';

export function contentWidth(max = 104): number {
  return contentColumns(max);
}

/** Compact top matter used by static command output and the TUI header. */
export function headerLines(width: number, subtitle?: string): string[] {
  const left = `${brand()} ${t.faint(`v${APP_VERSION}`)}`;
  const right = brandRight('');
  const gap = Math.max(2, width - visibleLength(left) - visibleLength(right));
  const lines = [`${left}${' '.repeat(gap)}${right}`];
  if (subtitle) lines.push(t.muted(subtitle));
  lines.push(t.border('─'.repeat(width)));
  return lines;
}

export function renderHeader(subtitle?: string): string {
  return headerLines(contentWidth(), subtitle).join('\n');
}

export function renderHeadingWithMeta(title: string, meta: string, width: number): string {
  return sectionHeading(title, meta, width);
}

// ---------------------------------------------------------------------------
// Games
// ---------------------------------------------------------------------------

export function renderGamesList(paths: AppPaths, config: Config, library: Library, width = contentWidth()): string {
  const lines: string[] = [];
  const missing = library.games.filter((game) => !existsQuiet(game.exe)).length;
  const meta = `${library.games.length} game${library.games.length === 1 ? '' : 's'}${missing ? ` · ${missing} missing` : ''}`;
  lines.push(renderHeadingWithMeta('Library', meta, width));
  lines.push('');

  if (library.games.length === 0) {
    const boxWidth = Math.min(width, 76);
    lines.push(
      ...box({
        width: boxWidth,
        title: 'EMPTY LIBRARY',
        lines: [
          t.soft('No standalone games registered yet.'),
          '',
          `${t.muted('Drop game folders into')} ${t.mintSoft(shortPath(config.gamesDir, boxWidth - 30))}`,
          `${t.muted('Then scan:')} ${t.mint('openlauncher games scan')}`,
          `${t.muted('Or add one:')} ${t.mint('openlauncher games add <exe>')}`,
        ],
      }),
    );
    return lines.join('\n');
  }

  const indexWidth = Math.max(2, String(library.games.length).length);
  const gameNames = library.games.map((game) => game.name);
  const protonLabels = library.games.map((game) => {
    const runtime = game.proton ?? config.defaultProton ?? 'none';
    return game.proton || !config.defaultProton ? runtime : `${runtime} def`;
  });
  const prefixLabels = library.games.map((game) => game.prefix);

  const protonWidth = Math.min(24, Math.max(16, ...protonLabels.map((label) => label.length + 2)));
  const prefixWidth = Math.min(18, Math.max(10, ...prefixLabels.map((label) => label.length)));
  const lastWidth = 12;
  const gaps = 8; // four gaps of two columns between five columns
  const reserved = indexWidth + protonWidth + prefixWidth + lastWidth + gaps;
  const desiredName = Math.max(18, ...gameNames.map((name) => name.length));
  const nameWidth = Math.max(12, Math.min(desiredName, width - reserved));

  const header = [
    fit(t.faint('#'), indexWidth),
    fit(t.faint('GAME'), nameWidth),
    fit(t.faint('PROTON'), protonWidth),
    fit(t.faint('PREFIX'), prefixWidth),
    fit(t.faint('LAST PLAYED'), lastWidth),
  ].join('  ');
  lines.push(`  ${truncate(header, width - 2)}`);
  lines.push(`  ${t.border('─'.repeat(Math.max(10, Math.min(width - 2, visibleLength(header)) - 2)))}`);

  library.games.forEach((game, index) => {
    const exists = existsQuiet(game.exe);
    const nameLabel = exists ? t.boldSoft(game.name) : t.bold(t.red(game.name));
    const nameCell = fit(nameLabel, nameWidth);
    const runtime = game.proton ?? config.defaultProton;
    let protonCell: string;
    if (!runtime) protonCell = fit(t.red('none'), protonWidth);
    else if (game.proton) protonCell = fit(t.soft(game.proton), protonWidth);
    else protonCell = fit(`${t.mintSoft(runtime)}${t.faint(' def')}`, protonWidth);
    const prefixCell = fit(t.soft(game.prefix), prefixWidth);
    const lastCell = fit(
      game.lastPlayedAt ? t.soft(relativeTime(game.lastPlayedAt)) : t.faint('never'),
      lastWidth,
    );
    const row = [
      fit(t.muted(String(index + 1)), indexWidth),
      nameCell,
      protonCell,
      prefixCell,
      lastCell,
    ].join('  ');
    lines.push(t.muted(`  ${truncate(row, width - 2)}`));
    const pathLine = `    ${t.faint(middlePath(game.exe, Math.max(20, width - 4)))}${exists ? '' : t.red('  ✕ missing')}`;
    lines.push(pathLine);
  });

  lines.push('');
  lines.push(
    `  ${t.muted('Launch:')} ${t.mint('openlauncher play <game>')}  ${t.faint('·')}  ${t.muted('Details:')} ${t.mint('openlauncher games --help')}`,
  );
  return lines.join('\n');
}

function existsQuiet(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------------------
// Proton
// ---------------------------------------------------------------------------

export function renderProtonList(
  paths: AppPaths,
  runtimes: InstalledProton[],
  width = contentWidth(),
): string {
  const lines: string[] = [];
  const def = runtimes.find((runtime) => runtime.isDefault)?.tag;
  const meta = `${runtimes.length} installed${def ? ` · default ${def}` : ''}`;
  lines.push(renderHeadingWithMeta('Proton runtimes', meta, width));
  lines.push('');

  if (runtimes.length === 0) {
    lines.push(
      ...box({
        width: Math.min(width, 76),
        title: 'NO RUNTIMES',
        lines: [
          t.soft('No GE-Proton runtimes installed yet.'),
          '',
          `${t.mint('openlauncher proton install latest')}  ${t.muted('download the newest release')}`,
          `${t.mint('openlauncher proton available')}         ${t.muted('browse builds on GitHub')}`,
        ],
      }),
    );
    return lines.join('\n');
  }

  const tagWidth = Math.min(26, Math.max(18, ...runtimes.map((runtime) => runtime.tag.length)));
  const sizeWidth = 10;
  const statusWidth = 14;
  const gaps = 6;
  const pathWidth = Math.max(10, width - 2 - tagWidth - sizeWidth - statusWidth - gaps);
  const header = [
    fit(t.faint('VERSION'), tagWidth),
    fit(t.faint('SIZE'), sizeWidth),
    fit(t.faint('STATUS'), statusWidth),
    fit(t.faint('LOCATION'), pathWidth),
  ].join('  ');
  lines.push(`  ${truncate(header, width - 2)}`);
  lines.push(`  ${t.border('─'.repeat(Math.max(10, Math.min(width - 2, visibleLength(header)) - 2)))}`);

  for (const runtime of runtimes) {
    let status = '';
    if (runtime.isDefault) status = t.mint('● default');
    else if (runtime.gameIds.length > 0) status = t.skySoft(`${runtime.gameIds.length} game${runtime.gameIds.length === 1 ? '' : 's'}`);
    else status = t.faint('—');
    const row = [
      fit(t.boldSoft(runtime.tag), tagWidth),
      fit(t.soft(formatBytes(runtime.sizeBytes)), sizeWidth),
      fit(status, statusWidth),
      fit(t.faint(middlePath(runtime.dir, pathWidth)), pathWidth),
    ].join('  ');
    lines.push(`  ${truncate(row, width - 2)}`);
  }

  lines.push('');
  lines.push(
    `  ${t.muted('Install:')} ${t.mint('openlauncher proton install <version>')}  ${t.faint('·')}  ${t.muted('Remove:')} ${t.mint('openlauncher proton remove <version>')}`,
  );
  return lines.join('\n');
}

export function renderAvailableReleases(
  result: ReleasesResult,
  installedTags: string[],
  width = contentWidth(),
): string {
  const lines: string[] = [];
  const installed = new Set(installedTags);
  const source = result.stale
    ? `cached ${relativeTime(result.fetchedAt)} · GitHub unreachable`
    : `fetched ${relativeTime(result.fetchedAt)}`;
  lines.push(renderHeadingWithMeta('Available Proton-GE', `${result.releases.length} releases · ${source}`, width));
  lines.push('');
  if (result.stale) {
    lines.push(`  ${t.yellow('!')} ${t.muted('GitHub could not be reached; showing the cached release list.')}`);
    lines.push('');
  }

  const tagWidth = Math.min(26, Math.max(18, ...result.releases.map((release) => release.tag.length)));
  const dateWidth = 12;
  const sizeWidth = 10;
  const statusWidth = 12;
  const header = [
    fit(t.faint('VERSION'), tagWidth),
    fit(t.faint('PUBLISHED'), dateWidth),
    fit(t.faint('SIZE'), sizeWidth),
    fit(t.faint('STATUS'), statusWidth),
  ].join('  ');
  lines.push(`  ${header}`);
  lines.push(`  ${t.border('─'.repeat(Math.min(width - 2, visibleLength(header))))}`);

  const latest = result.releases.find((release) => !release.prerelease && release.asset);
  for (const release of result.releases) {
    let status = '';
    if (installed.has(release.tag)) status = t.green('✓ installed');
    if (release === latest) status = installed.has(release.tag) ? `${t.green('✓ installed')} ${t.mint('latest')}` : t.mint('● latest');
    if (release.prerelease) status = t.peach('prerelease');
    const sizeLabel = release.asset ? formatBytes(release.asset.size) : '—';
    const row = [
      fit(installed.has(release.tag) ? t.soft(release.tag) : t.boldSoft(release.tag), tagWidth),
      fit(t.soft(formatDate(release.publishedAt)), dateWidth),
      fit(t.soft(sizeLabel), sizeWidth),
      fit(status, statusWidth),
      release.asset ? '' : t.faint('no build for this architecture'),
    ].join('  ');
    lines.push(t.muted(`  ${truncate(row, width - 2)}`));
  }

  lines.push('');
  lines.push(`  ${t.muted('Install a version:')} ${t.mint('openlauncher proton install <version>')}`);
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Prefixes
// ---------------------------------------------------------------------------

export function renderPrefixList(allPrefixes: PrefixInfo[], width = contentWidth()): string {
  const prefixes = allPrefixes.filter((prefix) => prefix.exists);
  const lines: string[] = [];
  const initialized = prefixes.filter((prefix) => prefix.initialized).length;
  lines.push(
    renderHeadingWithMeta(
      'Prefixes',
      `${prefixes.length} total · ${initialized} initialized`,
      width,
    ),
  );
  lines.push('');

  if (prefixes.length === 0) {
    lines.push(
      ...box({
        width: Math.min(width, 76),
        title: 'NO PREFIXES',
        lines: [
          t.soft('Prefixes hold each game’s virtual Windows C: drive.'),
          `${t.muted('They are created automatically when you add a game.')}`,
          '',
          `${t.mint('openlauncher prefix create <name>')}  ${t.muted('make one now')}`,
        ],
      }),
    );
    return lines.join('\n');
  }

  const nameWidth = Math.min(24, Math.max(12, ...prefixes.map((prefix) => prefix.name.length)));
  const stateWidth = 15;
  const sizeWidth = 10;
  const gamesWidth = 8;
  const gaps = 8;
  const protonWidth = Math.max(10, width - 2 - nameWidth - stateWidth - sizeWidth - gamesWidth - gaps);
  const header = [
    fit(t.faint('NAME'), nameWidth),
    fit(t.faint('STATE'), stateWidth),
    fit(t.faint('SIZE'), sizeWidth),
    fit(t.faint('GAMES'), gamesWidth, 'right'),
    fit(t.faint('LAST PROTON'), protonWidth),
  ].join('  ');
  lines.push(`  ${truncate(header, width - 2)}`);
  lines.push(`  ${t.border('─'.repeat(Math.max(10, Math.min(width - 2, visibleLength(header)) - 2)))}`);

  for (const prefix of prefixes) {
    let state = '';
    if (prefix.lockedBy) state = t.peach('● in use');
    else if (prefix.initialized) state = t.green('● initialized');
    else if (prefix.exists) state = t.muted('○ empty');
    const gamesCell = prefix.gameIds.length === 0 ? t.faint('0') : t.soft(String(prefix.gameIds.length));
    const row = [
      fit(t.boldSoft(prefix.name), nameWidth),
      fit(state, stateWidth),
      fit(prefix.exists ? t.soft(formatBytes(prefix.sizeBytes)) : t.faint('—'), sizeWidth),
      fit(gamesCell, gamesWidth, 'right'),
      fit(prefix.lastProton ? t.soft(prefix.lastProton) : t.faint('—'), protonWidth),
    ].join('  ');
    lines.push(`  ${truncate(row, width - 2)}`);
  }

  lines.push('');
  lines.push(
    `  ${t.muted('Bind:')} ${t.mint('openlauncher prefix bind <game> <prefix>')}  ${t.faint('·')}  ${t.muted('Remove:')} ${t.mint('openlauncher prefix remove <name>')}`,
  );
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Settings & doctor
// ---------------------------------------------------------------------------

export function renderSettings(
  paths: AppPaths,
  config: Config,
  library: Library,
  prefixes: PrefixInfo[],
  width = contentWidth(),
): string {
  const lines: string[] = [];
  lines.push(renderHeadingWithMeta('Settings', shortPath(paths.root), width));
  lines.push('');
  const boxWidth = Math.min(width, 90);
  const labelWidth = 15;
  const isDefault = config.gamesDir === paths.defaultGamesDir;
  const missing = library.games.filter((game) => !existsQuiet(game.exe)).length;
  const initialized = prefixes.filter((prefix) => prefix.initialized).length;
  const row = (label: string, value: string): string => `${t.muted(fit(label, labelWidth))}${value}`;
  const boxLines = [
    row('Root', t.soft(shortPath(paths.root))),
    row(
      'Games folder',
      `${t.mintSoft(shortPath(config.gamesDir))}${isDefault ? t.faint('  (default)') : ''}`,
    ),
    row(
      'Default Proton',
      config.defaultProton ? t.soft(config.defaultProton) : t.yellow('not selected'),
    ),
    row(
      'Accent colour',
      config.accentColor
        ? `${t.mint('■')} ${t.soft(config.accentColor)}`
        : `${t.mint('■')} ${t.soft(DEFAULT_ACCENT)}${t.faint('  (default)')}`,
    ),
    row(
      'Library',
      `${t.soft(String(library.games.length))} game${library.games.length === 1 ? '' : 's'}${missing ? t.red(` · ${missing} missing`) : ''}`,
    ),
    row(
      'Prefixes',
      `${t.soft(String(prefixes.length))} total · ${t.soft(String(initialized))} initialized`,
    ),
    row('Config', t.faint(shortPath(paths.configFile))),
  ];
  lines.push(...box({ width: boxWidth, title: 'OPENLAUNCHER', lines: boxLines }));
  lines.push('');
  lines.push(`  ${t.muted('Change folder:')} ${t.mint('openlauncher settings games-dir <path>')}`);
  lines.push(`  ${t.muted('Reset folder:')}  ${t.mint('openlauncher settings reset-games-dir')}`);
  lines.push(`  ${t.muted('Change accent:')} ${t.mint('openlauncher settings accent <#rrggbb>')}`);
  lines.push(`  ${t.muted('Reset accent:')}  ${t.mint('openlauncher settings reset-accent')}`);
  return lines.join('\n');
}

export function renderDoctor(checks: DoctorCheck[], width = contentWidth()): string[] {
  const lines: string[] = [];
  lines.push(renderHeadingWithMeta('System check', doctorSummary(checks), width));
  lines.push('');
  const labelWidth = Math.min(20, Math.max(12, ...checks.map((check) => check.label.length)));
  for (const check of checks) {
    const icon =
      check.status === 'ok' ? t.green('✓') : check.status === 'warn' ? t.yellow('!') : t.red('✕');
    lines.push(`  ${icon}  ${fit(t.soft(check.label), labelWidth)}  ${t.muted(check.detail)}`);
    if (check.hint) lines.push(`     ${' '.repeat(labelWidth)}  ${t.faint(check.hint)}`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Scan output
// ---------------------------------------------------------------------------

export function renderScanCandidates(
  gamesDir: string,
  candidates: ScanCandidate[],
  width = contentWidth(),
): string {
  const lines: string[] = [];
  lines.push(renderHeadingWithMeta('Scan results', `${candidates.length} executable${candidates.length === 1 ? '' : 's'} · ${shortPath(gamesDir)}`, width));
  lines.push('');
  const pathWidth = Math.max(24, width - 28);
  for (const candidate of candidates) {
    const mark = candidate.recommended ? t.mint('◆') : t.faint('◇');
    const registered = candidate.registered ? t.green('✓ registered') : candidate.recommended ? t.mintSoft('recommended') : t.faint('');
    lines.push(
      `  ${mark}  ${fit(t.soft(candidate.relativePath), pathWidth)}  ${fit(t.muted(formatBytes(candidate.sizeBytes)), 9, 'right')}  ${registered}`,
    );
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Launch output
// ---------------------------------------------------------------------------

export function bannerLines(plan: LaunchPlan, width = contentWidth()): string[] {
  const lines: string[] = [];
  const label = plan.dryRun ? t.sky('DRY RUN') : t.mint('▶  LAUNCHING');
  lines.push('');
  lines.push(`  ${label}  ${t.boldText(plan.game.name)}`);
  lines.push(`  ${t.border('─'.repeat(Math.min(width - 2, 72)))}`);
  const row = (key: string, value: string): void => {
    lines.push(`  ${t.muted(fit(key, 9))}${value}`);
  };
  row('proton', `${t.soft(plan.protonTag)}${plan.prefixFromOverride ? '' : ''}`);
  row(
    'prefix',
    `${t.soft(plan.prefixName)}  ${t.faint('·')}  ${t.faint(middlePath(plan.prefixDir, Math.max(16, width - 24)))}`,
  );
  row('exe', t.soft(middlePath(plan.exe, Math.max(20, width - 12))));
  if (plan.args.length > 0) row('args', t.soft(plan.args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')));
  if (plan.protonLogDir) row('proton log', t.faint(shortPath(plan.protonLogDir)));
  if (plan.dryRun) lines.push(`  ${t.muted('Nothing was launched. Remove --dry-run to play.')}`);
  return lines;
}

export function printBanner(plan: LaunchPlan): void {
  const width = contentWidth();
  process.stdout.write(`${withScreenMargin(bannerLines(plan, width).join('\n'))}\n`);
}

export function exitSummaryLines(result: LaunchResult, width = contentWidth()): string[] {
  const name = result.plan.game.name;
  if (result.dryRun) return [];
  const elapsed = formatElapsed(result.durationMs);
  if (result.stoppedByLauncher) {
    return [`  ${t.peach('■')}  ${t.soft(`${name} stopped from launcher`)} ${t.muted(`· ${elapsed}`)}`];
  }
  if (result.signal) {
    return [`  ${t.peach('■')}  ${t.soft(`${name} stopped by ${result.signal}`)} ${t.muted(`· ${elapsed}`)}`];
  }
  if (result.exitCode === 0) {
    return [`  ${t.green('✓')}  ${t.soft(`${name} closed cleanly`)} ${t.muted(`· ${elapsed}`)}`];
  }
  return [
    `  ${t.red('✕')}  ${t.soft(`${name} exited with code ${result.exitCode}`)} ${t.muted(`· ${elapsed}`)}`,
  ];
}

export function printExitSummary(result: LaunchResult): void {
  if (result.dryRun) return;
  process.stdout.write(`${withScreenMargin(exitSummaryLines(result, contentWidth()).join('\n'))}\n`);
}

// ---------------------------------------------------------------------------
// Errors, notices and static install progress
// ---------------------------------------------------------------------------

export function renderError(error: { message: string; hint?: string }): string {
  const lines = [`${t.red('✕')} ${t.boldText(error.message)}`];
  if (error.hint) lines.push(`  ${t.muted(error.hint)}`);
  return lines.join('\n');
}

export function printError(error: { message: string; hint?: string }): void {
  process.stderr.write(`${withScreenMargin(renderError(error))}\n`);
}

export function printSuccess(title: string, lines: string[] = []): void {
  const width = contentWidth();
  const out: string[] = ['', `  ${t.green('✓')}  ${t.boldText(title)}`];
  for (const line of lines) out.push(`     ${line}`);
  out.push(`  ${t.border('─'.repeat(Math.min(width - 2, 64)))}`);
  process.stdout.write(`${withScreenMargin(out.join('\n'))}\n`);
}

export function spinnerFrame(index: number): string {
  const frames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  return frames[index % frames.length]!;
}

/** A single-line progress bar for the static (non-fullscreen) installer. */
export function progressBarLines(options: {
  received: number;
  total: number;
  speedBps: number;
  width: number;
}): string {
  const total = options.total > 0 ? options.total : 0;
  const ratio = total > 0 ? Math.min(1, options.received / total) : 0;
  const barWidth = Math.max(12, Math.min(36, options.width - 52));
  const filled = Math.round(barWidth * ratio);
  const bar = `${t.mint('█'.repeat(filled))}${t.faint('░'.repeat(barWidth - filled))}`;
  const percent = fit(`${Math.round(ratio * 100)}%`, 4, 'right');
  const amount = total > 0 ? `${formatBytes(options.received)} / ${formatBytes(total)}` : formatBytes(options.received);
  const speed = options.speedBps > 0 ? `${formatBytes(options.speedBps)}/s` : '—';
  return `${bar} ${t.mintSoft(percent)}  ${t.soft(amount)}  ${t.muted(speed)}`;
}

/**
 * Renders download progress, a checksum confirmation, and an extraction spinner
 * on a normal terminal. In non-TTY mode it stays quiet; the final summary is printed
 * by the command itself.
 */
export class ConsoleInstallerReporter {
  private readonly tty: boolean;
  private readonly width: number;
  private readonly assetName: string;
  private spinner: NodeJS.Timeout | null = null;
  private spinnerIndex = 0;
  private hadLine = false;
  private verifiedPrinted = false;
  private lastPercent = -1;

  constructor(assetName: string, width = contentWidth()) {
    this.tty = Boolean(process.stdout.isTTY);
    this.width = width;
    this.assetName = assetName;
  }

  readonly onProgress = (progress: InstallProgress): void => {
    if (progress.stage === 'download') {
      if (!this.tty) return;
      const percent = progress.total > 0 ? Math.floor((progress.received / progress.total) * 100) : 0;
      // Repaint at least on every percent change; throttle sub-percent updates.
      if (percent === this.lastPercent && progress.received < progress.total) return;
      this.lastPercent = percent;
      this.writeLine(progressBarLines({ ...progress, width: this.width }));
      this.hadLine = true;
      return;
    }
    if (progress.stage === 'verify') {
      if (!this.tty) return;
      if (progress.verified) {
        this.clearLine();
        this.writeLine(`${t.green('✓')} ${t.soft('Downloaded and verified SHA-512 checksum')}`);
        this.verifiedPrinted = true;
        this.hadLine = false;
      }
      return;
    }
    if (progress.stage === 'extract') {
      if (!this.tty) return;
      this.clearLine();
      if (!this.verifiedPrinted) {
        this.writeLine(`${t.green('✓')} ${t.soft('Downloaded')} ${t.muted('(no checksum published for this build)')}\n`);
        this.verifiedPrinted = true;
      }
      this.startSpinner(`Extracting ${this.assetName}…`);
      this.hadLine = false;
      return;
    }
    if (progress.stage === 'register') {
      this.stopSpinner();
      if (this.tty) this.clearLine();
    }
  };

  finish(): void {
    this.stopSpinner();
    if (this.tty && (this.hadLine || this.verifiedPrinted || this.lastPercent >= 0)) this.clearLine();
  }

  private writeLine(text: string): void {
    process.stdout.write(`\r\x1b[2K${' '.repeat(CLI_MARGIN_X + 2)}${text}`);
  }

  private clearLine(): void {
    if (this.tty) process.stdout.write('\r\x1b[2K');
  }

  private startSpinner(label: string): void {
    this.stopSpinner();
    this.spinnerIndex = 0;
    const paint = (): void => {
      const frame = spinnerFrame(this.spinnerIndex++);
      this.writeLine(`${t.mint(frame)} ${t.muted(label)}`);
    };
    paint();
    this.spinner = setInterval(paint, 85);
    this.spinner.unref?.();
  }

  private stopSpinner(): void {
    if (this.spinner) {
      clearInterval(this.spinner);
      this.spinner = null;
    }
  }
}
