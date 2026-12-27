import { loadConfig } from '../core/config.js';
import { toLauncherError } from '../core/errors.js';
import { loadLibrary } from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import {
  getProtonReleases,
  installProton,
  installedProtonTags,
  isProtonInstalled,
  latestRelease,
  listInstalledProtons,
  removeProton,
  resolveRelease,
  setDefaultProton,
  type InstallProgress,
  type InstalledProton,
  type ProtonRelease,
  type ReleasesResult,
} from '../core/proton.js';
import { formatBytes, formatDate, relativeTime } from '../core/util.js';
import { makeChrome } from './screen-kit.js';
import { type Canvas, type Chrome, makeCanvas, type TerminalSession } from './terminal.js';
import { fit, t, truncate } from './theme.js';
import {
  confirmPrompt,
  type MenuItem,
  messageScreen,
  type Notice,
  runWithSpinner,
  selectMenu,
} from './widgets.js';

function runtimeLines(runtimes: InstalledProton[]): string[] {
  if (runtimes.length === 0) {
    return [t.muted('No GE-Proton runtimes installed yet. Pick "Install latest runtime" to download one from GitHub.')];
  }
  const lines: string[] = [];
  const shown = runtimes.slice(0, 6);
  for (const runtime of shown) {
    const dot = runtime.isDefault ? t.mint('●') : t.faint('○');
    const def = runtime.isDefault ? `  ${t.mintSoft('default')}` : '';
    const pinned = runtime.gameIds.length > 0 ? `  ${t.faint('·')}  ${t.skySoft(`${runtime.gameIds.length} pinned`)}` : '';
    const version = runtime.version ? `  ${t.faint('·')}  ${t.muted(runtime.version)}` : '';
    lines.push(
      `${dot} ${runtime.isDefault ? t.boldSoft(runtime.tag) : t.soft(runtime.tag)}${def}  ${t.faint('·')}  ${t.muted(formatBytes(runtime.sizeBytes))}${pinned}${version}`,
    );
  }
  if (runtimes.length > shown.length) {
    lines.push(t.faint(`  …and ${runtimes.length - shown.length} more installed runtime${runtimes.length - shown.length === 1 ? '' : 's'}`));
  }
  return lines;
}

function stageLabel(stage: InstallProgress['stage'] | 'preparing'): string {
  if (stage === 'preparing') return 'Connecting to GitHub';
  if (stage === 'download') return 'Downloading archive';
  if (stage === 'verify') return 'Verifying SHA-512 checksum';
  if (stage === 'extract') return 'Extracting runtime';
  return 'Registering runtime';
}

interface PanelState {
  progress: InstallProgress | null;
}

function installPanel(
  session: TerminalSession,
  chrome: Chrome,
  tag: string,
  assetName: string,
  state: PanelState,
  tick: number,
): void {
  const canvas: Canvas = makeCanvas(session);
  const progress = state.progress;
  const stage = progress?.stage ?? 'preparing';
  const spinnerFrames = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
  const spinner = spinnerFrames[tick % spinnerFrames.length] ?? '⠋';

  const body: string[] = [
    t.boldText('Installing GE-Proton'),
    t.muted(truncate(`${tag}  ·  ${assetName}`, canvas.width)),
    '',
  ];

  const stepNames: Array<[InstallProgress['stage'], string]> = [
    ['download', 'Download'],
    ['verify', 'Verify'],
    ['extract', 'Extract'],
    ['register', 'Register'],
  ];
  const order = stepNames.map(([key]) => key);
  const activeIndex = order.indexOf(stage as InstallProgress['stage']);
  const steps = stepNames
    .map(([key, label], index) => {
      if (activeIndex > -1 && index < activeIndex) return t.mintSoft(`✓ ${label}`);
      if (index === activeIndex) return t.bold(t.mint(`● ${label}`));
      return t.faint(`○ ${label}`);
    })
    .join(t.faint('  →  '));
  body.push(`  ${truncate(steps, canvas.width - 2)}`);
  body.push('');

  const barWidth = Math.max(14, Math.min(48, canvas.width - 24));
  const ratio =
    progress?.stage === 'download'
      ? progress.total > 0
        ? Math.min(1, progress.received / progress.total)
        : progress.received > 0
          ? 0.999
          : 0
      : stage === 'download'
        ? 0
        : 1;
  const filled = Math.max(0, Math.min(barWidth, Math.round(barWidth * ratio)));
  const bar = `${t.mint('█'.repeat(filled))}${t.faint('░'.repeat(barWidth - filled))}`;
  const percent = `${Math.floor(ratio * 100)}%`;

  if (progress?.stage === 'download') {
    body.push(`  ${bar}  ${t.mintSoft(fit(percent, 5, 'right'))}`);
    body.push(
      `  ${t.soft(formatBytes(progress.received))} ${t.faint('/')} ${t.soft(formatBytes(progress.total))}  ${t.faint('·')}  ${t.soft(`${formatBytes(progress.speedBps)}/s`)}`,
    );
  } else if (progress?.stage === 'verify') {
    body.push(`  ${mintBar(barWidth)}  ${t.mintSoft(fit(percent, 5, 'right'))}`);
    body.push(`  ${progress.verified ? t.mint('✓ Checksum verified') : t.muted('Checking the archive against its SHA-512 digest')}`);
  } else if (progress?.stage === 'extract') {
    body.push(`  ${mintBar(barWidth)}  ${t.mintSoft(fit('100%', 5, 'right'))}`);
    body.push(`  ${t.mint(spinner)} ${t.soft('Unpacking the archive — this can take a minute on a slow disk')}`);
  } else if (progress?.stage === 'register') {
    body.push(`  ${mintBar(barWidth)}  ${t.mintSoft(fit('100%', 5, 'right'))}`);
    body.push(`  ${t.mint(spinner)} ${t.soft('Finishing up and selecting a default runtime')}`);
  } else {
    body.push(`  ${bar}  ${t.faint(fit('—', 5, 'right'))}`);
    body.push(`  ${t.mint(spinner)} ${t.muted(stageLabel(stage))}`);
  }

  body.push('');
  body.push(`  ${t.muted('Status')}  ${t.soft(stageLabel(stage))}`);
  body.push('');
  body.push(`  ${t.faint('Archives are verified before unpacking and staged before going live.')}`);
  body.push(`  ${t.faint('You can keep this window open; the download resumes from scratch if interrupted.')}`);

  session.writeFrame(
    canvas.compose(chrome, body, [{ key: '…', label: 'installing, please wait' }]),
  );
}

function mintBar(width: number): string {
  return t.mint('█'.repeat(width));
}

async function installFlow(
  session: TerminalSession,
  paths: AppPaths,
  query: string | undefined,
  chrome: Chrome,
): Promise<Notice> {
  let result: ReleasesResult;
  try {
    result = await runWithSpinner(
      session,
      chrome,
      'Checking GitHub',
      'Fetching the latest GE-Proton releases…',
      () => getProtonReleases(paths),
    );
  } catch (error) {
    return { kind: 'error', text: toLauncherError(error).message };
  }

  let release: ProtonRelease;
  try {
    release = resolveRelease(result.releases, query);
  } catch (error) {
    return { kind: 'error', text: toLauncherError(error).message };
  }
  if (!release.asset) {
    return { kind: 'error', text: `${release.tag} has no build for this architecture.` };
  }
  if (isProtonInstalled(paths, release.tag)) {
    return { kind: 'warn', text: `${release.tag} is already installed.` };
  }

  const assetName = release.asset.name;
  const state: PanelState = { progress: null };
  let tick = 0;
  const paint = (): void => installPanel(session, chrome, release.tag, assetName, state, tick);
  paint();
  const timer = setInterval(() => {
    tick += 1;
    paint();
  }, 100);
  timer.unref?.();

  try {
    const installed = await installProton(paths, release, {
      onProgress: (progress) => {
        state.progress = progress;
        paint();
      },
    });
    const extras: string[] = [];
    if (installed.checksumVerified) extras.push('SHA-512 verified');
    if (installed.defaultChanged) extras.push('now the default runtime');
    extras.push(formatBytes(installed.sizeBytes));
    return { kind: 'success', text: `Installed ${installed.tag}  ·  ${extras.join('  ·  ')}` };
  } catch (error) {
    return { kind: 'error', text: toLauncherError(error).message };
  } finally {
    clearInterval(timer);
    session.clearQueue();
  }
}

async function chooseReleaseToInstall(
  session: TerminalSession,
  paths: AppPaths,
  chrome: Chrome,
): Promise<ProtonRelease | null> {
  let result: ReleasesResult;
  try {
    result = await runWithSpinner(
      session,
      chrome,
      'Checking GitHub',
      'Fetching the latest GE-Proton releases…',
      () => getProtonReleases(paths),
    );
  } catch (error) {
    await showInfo(session, chrome, 'error', 'Could not load releases', [toLauncherError(error).message]);
    return null;
  }

  const installed = new Set(installedProtonTags(paths));
  const latest = latestRelease(result.releases);
  const usable = result.releases.filter((release) => release.asset);
  if (usable.length === 0) {
    await showInfo(session, chrome, 'warn', 'No downloadable builds', [
      `GitHub did not list a GE-Proton build for this architecture (${process.arch}).`,
    ]);
    return null;
  }

  const detailLines: string[] = [];
  if (result.stale) {
    detailLines.push(
      `${t.yellow('!')} ${t.muted(`GitHub unreachable — showing cached list from ${relativeTime(result.fetchedAt)}`)}`,
    );
  }
  const items: MenuItem[] = usable.map((release) => {
    const isInstalled = installed.has(release.tag);
    const badges: string[] = [];
    if (isInstalled) badges.push(t.green('✓ installed'));
    else if (release === latest) badges.push(t.mint('● latest'));
    if (release.prerelease) badges.push(t.peach('prerelease'));
    return {
      value: release.tag,
      label: release.tag,
      hint: `${formatDate(release.publishedAt)}  ·  ${formatBytes(release.asset?.size ?? 0)}`,
      badge: badges.join(' ') || undefined,
      disabled: isInstalled,
    };
  });

  const outcome = await selectMenu(session, {
    chrome,
    title: 'Install a GE-Proton version',
    subtitle: `${usable.length} release${usable.length === 1 ? '' : 's'} · ${result.stale ? 'cached' : `fetched ${relativeTime(result.fetchedAt)}`} · already installed builds are locked`,
    detailLines,
    items,
    hints: [
      { key: '↑↓', label: 'move' },
      { key: '⏎', label: 'install' },
      { key: 'esc', label: 'back' },
    ],
  });
  if (outcome.type !== 'select') return null;
  return usable.find((release) => release.tag === outcome.value) ?? null;
}

async function showInfo(
  session: TerminalSession,
  chrome: Chrome,
  kind: Notice['kind'],
  title: string,
  lines: string[],
): Promise<void> {
  const tone = kind === 'success' ? 'success' : kind === 'error' ? 'error' : kind === 'warn' ? 'warn' : 'info';
  await messageScreen(session, { chrome, tone, title, lines });
}

export async function runProtonScreen(session: TerminalSession, paths: AppPaths): Promise<void> {
  let notice: Notice | null = null;
  const chromeFor = (): Chrome => makeChrome(paths, { crumb: ['Proton'] });

  const refreshRuntimes = (): InstalledProton[] => {
    return listInstalledProtons(paths, loadConfig(paths), loadLibrary(paths), true);
  };

  for (;;) {
    const runtimes = refreshRuntimes();
    const config = loadConfig(paths);
    const items: MenuItem[] = [
      {
        value: 'latest',
        label: 'Install latest runtime',
        hint: config.defaultProton ? 'Download the newest GE-Proton build from GitHub' : 'Download the newest GE-Proton build · becomes the default',
      },
      {
        value: 'pick',
        label: 'Install a specific version…',
        hint: 'Browse available GE-Proton releases on GitHub',
      },
      { value: 'sep1', label: '', separator: true },
      {
        value: 'default',
        label: 'Set default runtime',
        hint: runtimes.length > 0 ? 'Used by games without a pinned runtime' : 'No runtimes installed yet',
        disabled: runtimes.length === 0,
      },
      {
        value: 'remove',
        label: 'Remove a runtime',
        hint: runtimes.length > 0 ? 'Delete a downloaded GE-Proton runtime' : 'No runtimes installed yet',
        disabled: runtimes.length === 0,
        tone: 'danger',
      },
      { value: 'sep2', label: '', separator: true },
      { value: 'back', label: 'Back', hint: 'Return to the home screen' },
    ];

    const outcome = await selectMenu(session, {
      chrome: chromeFor(),
      title: 'Proton-GE runtimes',
      subtitle: 'Download, verify, and manage the engines that run your standalone games',
      detailLines: runtimeLines(runtimes),
      notice,
      items,
      hints: [
        { key: '↑↓', label: 'move' },
        { key: '⏎', label: 'select' },
        { key: 'esc', label: 'back' },
      ],
    });
    if (outcome.type !== 'select' || outcome.value === 'back') return;
    notice = null;

    if (outcome.value === 'latest') {
      notice = await installFlow(session, paths, 'latest', chromeFor());
      continue;
    }

    if (outcome.value === 'pick') {
      const release = await chooseReleaseToInstall(session, paths, chromeFor());
      if (!release) continue;
      notice = await installFlow(session, paths, release.tag, chromeFor());
      continue;
    }

    if (outcome.value === 'default') {
      const current = refreshRuntimes();
      const pick = await selectMenu(session, {
        chrome: chromeFor(),
        title: 'Set default runtime',
        subtitle: 'Games without a pinned runtime launch with this Proton-GE build',
        items: current.map((runtime) => ({
          value: runtime.tag,
          label: runtime.tag,
          hint: `${formatBytes(runtime.sizeBytes)}${runtime.gameIds.length ? `  ·  ${runtime.gameIds.length} pinned game${runtime.gameIds.length === 1 ? '' : 's'}` : ''}`,
          badge: runtime.isDefault ? t.mint('● default') : undefined,
        })),
        initialValue: current.find((runtime) => runtime.isDefault)?.tag,
        hints: [
          { key: '↑↓', label: 'move' },
          { key: '⏎', label: 'make default' },
          { key: 'esc', label: 'back' },
        ],
      });
      if (pick.type === 'select') {
        try {
          const result = setDefaultProton(paths, pick.value);
          notice = {
            kind: 'success',
            text: result.changed ? `${result.tag} is now the default Proton runtime.` : `${result.tag} is already the default runtime.`,
          };
        } catch (error) {
          notice = { kind: 'error', text: toLauncherError(error).message };
        }
      }
      continue;
    }

    if (outcome.value === 'remove') {
      const current = refreshRuntimes();
      const pick = await selectMenu(session, {
        chrome: chromeFor(),
        title: 'Remove a runtime',
        subtitle: 'Removal frees the disk space used by the runtime and its prefix stays intact',
        items: current.map((runtime) => ({
          value: runtime.tag,
          label: runtime.tag,
          hint: `${formatBytes(runtime.sizeBytes)}${runtime.gameIds.length ? `  ·  ${runtime.gameIds.length} game${runtime.gameIds.length === 1 ? '' : 's'} pinned` : ''}`,
          badge: runtime.isDefault ? t.mint('● default') : undefined,
          tone: 'danger',
        })),
        hints: [
          { key: '↑↓', label: 'move' },
          { key: '⏎', label: 'choose' },
          { key: 'esc', label: 'back' },
        ],
      });
      if (pick.type !== 'select') continue;
      const runtime = current.find((entry) => entry.tag === pick.value);
      if (!runtime) continue;
      const extra: string[] = [];
      if (runtime.isDefault) extra.push(t.yellow('It is the current default runtime; another installed runtime will take over.'));
      if (runtime.gameIds.length > 0) {
        extra.push(
          t.yellow(
            `${runtime.gameIds.length} game${runtime.gameIds.length === 1 ? '' : 's'} pinned to it will follow the default runtime: ${runtime.gameIds.join(', ')}.`,
          ),
        );
      }
      extra.push(t.muted('Prefixes and game files are not touched.'));
      const confirm = await confirmPrompt(session, {
        chrome: chromeFor(),
        tone: 'danger',
        title: `Remove ${runtime.tag}?`,
        message: `This deletes ${formatBytes(runtime.sizeBytes)} from runtimes/proton. You can download it again later.`,
        lines: extra,
      });
      if (confirm.type === 'back') continue;
      try {
        const removed = removeProton(paths, runtime.tag, { force: true });
        const parts = [`Removed ${removed.tag}  ·  freed ${formatBytes(removed.removedBytes)}`];
        if (removed.reboundGames.length > 0) parts.push(`${removed.reboundGames.length} game${removed.reboundGames.length === 1 ? '' : 's'} moved to the default`);
        parts.push(removed.newDefault ? `default is now ${removed.newDefault}` : 'no default runtime selected');
        notice = { kind: 'success', text: parts.join('  ·  ') };
      } catch (error) {
        notice = { kind: 'error', text: toLauncherError(error).message };
      }
      continue;
    }
  }
}
