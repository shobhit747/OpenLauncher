import { LauncherError, toLauncherError } from '../core/errors.js';
import { getGame, loadLibrary } from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import { buildLaunchPlan, launchGame, type LaunchPlan, type LaunchResult } from '../core/runner.js';
import { formatElapsed } from '../core/util.js';
import {
  type ArtOverlayFrame,
  makeArtOverlayFrame,
  nativeArtOverlaysEnabled,
} from './art-overlay.js';
import { type ArtworkProvider, createGameArtworkProvider } from './artwork-ui.js';
import { fitArtworkGrid } from './ascii-art.js';
import { makeChrome } from './screen-kit.js';
import { makeCanvas, type Chrome, type TerminalSession } from './terminal.js';
import { middlePath, t, truncate, visibleLength } from './theme.js';
import { bodyRow, errorScreen, messageScreen } from './widgets.js';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

function centerStyled(line: string, width: number): string {
  const length = visibleLength(line);
  if (length >= width) return truncate(line, width);
  const left = Math.floor((width - length) / 2);
  return `${' '.repeat(left)}${line}${' '.repeat(width - length - left)}`;
}

/** Build the live "game running" frame (and banner overlay) for the launch wait screen. */
export function buildLaunchFrame(
  session: Pick<TerminalSession, 'columns' | 'rows'>,
  chrome: Chrome,
  plan: LaunchPlan,
  startedAt: number,
  tick: number,
  provider: ArtworkProvider | null = null,
): { frame: string; overlays: ArtOverlayFrame[] } {
  const canvas = makeCanvas(session as TerminalSession);
  const spinner = SPINNER[tick % SPINNER.length] ?? '⠋';
  const elapsed = formatElapsed(Date.now() - startedAt);
  const pathWidth = Math.max(16, canvas.width - 52);
  const infoLines: string[] = [
    `${t.mint(spinner)} ${t.boldText(`Running ${plan.game.name}`)}  ${t.faint('·')}  ${t.soft('Elapsed')} ${t.mintSoft(elapsed)}  ${t.faint('·')}  ${t.muted('waiting for the game to exit')}`,
    `${t.muted('runtime')} ${t.soft(plan.protonTag)}  ${t.faint('·')}  ${t.muted('prefix')} ${t.soft(plan.prefixName)}  ${t.faint('·')}  ${t.muted('exe')} ${t.faint(middlePath(plan.exe, pathWidth))}`,
  ];
  if (plan.args.length > 0) {
    infoLines.push(
      `${t.muted('args')} ${t.soft(plan.args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' '))}`,
    );
  }

  const bannerBudget = canvas.bodyHeight - infoLines.length - 1;
  const showBanner = Boolean(provider) && bannerBudget >= 2;
  const nativeOverlays = nativeArtOverlaysEnabled() && Boolean(provider?.grid);
  let bannerLines: string[] | null = null;
  let bannerOverlay: ArtOverlayFrame | null = null;

  if (showBanner && provider) {
    if (nativeOverlays && provider.grid) {
      const grid = provider.grid('banner');
      if (grid) {
        const fitted = fitArtworkGrid(grid, canvas.width, bannerBudget);
        if (fitted) {
          const frame = makeArtOverlayFrame(
            'banner',
            canvas.left,
            bodyRow(canvas, 0),
            canvas.width,
            fitted.rows,
            grid,
          );
          if (frame) {
            bannerOverlay = frame;
            // Blank cells reserve the full-width banner area; the native helper paints it.
            bannerLines = Array.from({ length: fitted.rows }, () => '');
          }
        }
      }
    }
    if (!bannerLines) {
      const rendered = provider.render('banner', canvas.width, bannerBudget);
      if (rendered && rendered.length > 0) {
        bannerLines = rendered.map((line) => centerStyled(line, canvas.width));
      } else {
        bannerLines = [
          centerStyled(
            `${t.faint('—')} ${t.faint(provider.placeholder('banner')[0] ?? 'No banner art')} ${t.faint('—')}`,
            canvas.width,
          ),
        ];
      }
    }
  }

  const body: string[] = [];
  if (bannerLines && bannerLines.length > 0) body.push(...bannerLines, '');
  body.push(...infoLines);
  return {
    frame: canvas.compose(chrome, body, [{ key: '…', label: 'game running · the launcher returns when it exits' }]),
    overlays: bannerOverlay ? [bannerOverlay] : [],
  };
}

/** In-TUI result summary shown after the child process exits. */
async function launchResultScreen(
  session: TerminalSession,
  chrome: Chrome,
  result: LaunchResult,
): Promise<void> {
  const { plan } = result;
  const clean = !result.signal && result.exitCode === 0;
  const title = clean
    ? `${plan.game.name} closed cleanly`
    : result.signal
      ? `${plan.game.name} stopped by ${result.signal}`
      : `${plan.game.name} exited with code ${result.exitCode}`;
  const exitValue = result.signal ? t.soft(result.signal) : clean ? t.soft('0') : t.red(String(result.exitCode));
  const lines: string[] = [
    'The launcher stayed active on the TUI while the game ran.',
    '',
    `${t.muted('Runtime')} ${t.soft(plan.protonTag)}  ${t.faint('·')}  ${t.muted('Prefix')} ${t.soft(plan.prefixName)}`,
    `${t.muted('Playtime')} ${t.soft(formatElapsed(result.durationMs))}  ${t.faint('·')}  ${t.muted('Exit')} ${exitValue}`,
  ];
  if (plan.args.length > 0) {
    const args = plan.args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ');
    lines.push(`${t.muted('Args')} ${t.soft(args)}`);
  }

  await messageScreen(session, {
    chrome,
    tone: clean ? 'success' : 'warn',
    title,
    lines,
    hints: [{ key: '⏎', label: 'back to launcher' }],
  });
}

/**
 * Launch a game while the full-screen TUI stays active. Validation and launch
 * errors are shown in-TUI, the running screen repaints a live elapsed clock,
 * and the game's stdio is detached so Proton cannot corrupt the alternate screen.
 */
export async function launchInteractive(
  session: TerminalSession,
  paths: AppPaths,
  gameId: string,
  crumb: string[],
): Promise<{ ok: boolean; exitCode?: number }> {
  const chrome = makeChrome(paths, { crumb });
  let library;
  try {
    library = loadLibrary(paths);
  } catch (error) {
    await errorScreen(session, chrome, toLauncherError(error));
    return { ok: false };
  }
  const game = getGame(library, gameId);
  if (!game) {
    await errorScreen(session, chrome, new LauncherError('That game is no longer in the library.'));
    return { ok: false };
  }

  // Validate everything that can fail before starting the launch screen.
  let plan: LaunchPlan;
  try {
    plan = buildLaunchPlan(paths, game, {});
  } catch (error) {
    await errorScreen(session, chrome, toLauncherError(error));
    return { ok: false };
  }

  const runChrome = makeChrome(paths, { crumb: [...crumb, 'running'] });
  const provider = createGameArtworkProvider(paths, game);
  const startedAt = Date.now();
  let tick = 0;
  const paint = (): void => {
    const { frame, overlays } = buildLaunchFrame(session, runChrome, plan, startedAt, tick, provider);
    session.writeFrame(frame, overlays);
    tick += 1;
  };

  session.clearQueue();
  paint();
  const timer = setInterval(paint, 160);
  timer.unref?.();

  let result: LaunchResult;
  try {
    result = await launchGame(paths, game, { stdio: 'ignore' });
  } catch (error) {
    clearInterval(timer);
    session.clearQueue();
    await errorScreen(session, chrome, toLauncherError(error));
    return { ok: false };
  } finally {
    clearInterval(timer);
  }

  session.clearQueue();
  await launchResultScreen(session, chrome, result);
  return { ok: true, exitCode: result.exitCode };
}
