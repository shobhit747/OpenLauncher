import { LauncherError, toLauncherError } from '../core/errors.js';
import { getGame, loadLibrary } from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import { buildLaunchPlan, launchGame, type LaunchPlan, type LaunchResult } from '../core/runner.js';
import { formatElapsed } from '../core/util.js';
import { makeChrome } from './screen-kit.js';
import { makeCanvas, type Chrome, type TerminalSession } from './terminal.js';
import { box, fit, middlePath, t } from './theme.js';
import { errorScreen, messageScreen } from './widgets.js';

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

/** Paint the live "game running" frame without ever leaving the alternate screen. */
function launchFrame(
  session: TerminalSession,
  chrome: Chrome,
  plan: LaunchPlan,
  startedAt: number,
  tick: number,
): string {
  const canvas = makeCanvas(session);
  const spinner = SPINNER[tick % SPINNER.length] ?? '⠋';
  const elapsed = formatElapsed(Date.now() - startedAt);
  const boxWidth = Math.min(canvas.width, 92);
  const pathWidth = Math.max(20, boxWidth - 18);
  const row = (label: string, value: string): string => `${t.muted(fit(label, 9))}${value}`;
  const details: string[] = [
    row('runtime', t.soft(plan.protonTag)),
    row(
      'prefix',
      `${t.soft(plan.prefixName)}  ${t.faint('·')}  ${t.faint(middlePath(plan.prefixDir, Math.max(16, pathWidth - plan.prefixName.length - 3)))}`,
    ),
    row('exe', t.faint(middlePath(plan.exe, pathWidth))),
  ];
  if (plan.args.length > 0) {
    details.push(
      row('args', t.soft(plan.args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' '))),
    );
  }

  const body: string[] = [
    `${t.mint(spinner)} ${t.boldText(`Running ${plan.game.name}`)}`,
    t.muted('The game runs in its own window while the launcher stays active here.'),
    '',
    ...box({
      width: boxWidth,
      title: 'GAME PROCESS',
      surface: true,
      lines: details,
    }),
    '',
    `  ${t.mint('●')} ${t.soft('Elapsed')} ${t.mintSoft(elapsed)}  ${t.faint('·')}  ${t.muted('TUI active')}  ${t.faint('·')}  ${t.muted('waiting for the game to exit')}`,
    `  ${t.faint('Proton output is detached from this terminal so the interface stays intact.')}`,
  ];

  return canvas.compose(chrome, body, [{ key: '…', label: 'game running · the launcher returns when it exits' }]);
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
  const startedAt = Date.now();
  let tick = 0;
  const paint = (): void => {
    session.writeFrame(launchFrame(session, runChrome, plan, startedAt, tick));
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
