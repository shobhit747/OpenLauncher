import readline from 'node:readline';
import { LauncherError, toLauncherError } from '../core/errors.js';
import { getGame, loadLibrary } from '../core/library.js';
import type { AppPaths } from '../core/paths.js';
import { buildLaunchPlan, launchGame } from '../core/runner.js';
import { makeChrome } from './screen-kit.js';
import { printBanner, printError, printExitSummary } from './static.js';
import type { TerminalSession } from './terminal.js';
import { t } from './theme.js';
import { errorScreen } from './widgets.js';

/** Canonical-mode prompt used only after the TUI has been paused for a game. */
export async function waitForEnter(promptText: string): Promise<void> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = (): void => {
      if (settled) return;
      settled = true;
      rl.close();
      resolve();
    };
    rl.once('SIGINT', finish);
    rl.once('close', finish);
    rl.question(promptText, finish);
  });
}

/**
 * Pause the full-screen UI, print a launch banner, run the game with inherited
 * stdio, report the result, and resume the UI once the user presses Enter.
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

  // Validate everything that can fail before handing the terminal to the game.
  try {
    buildLaunchPlan(paths, game, {});
  } catch (error) {
    await errorScreen(session, chrome, toLauncherError(error));
    return { ok: false };
  }

  session.pause();
  let result;
  try {
    const plan = buildLaunchPlan(paths, game, {});
    printBanner(plan);
    process.stdout.write('\n');
    result = await launchGame(paths, game, {});
  } catch (error) {
    process.stdout.write('\n');
    printError(toLauncherError(error));
    process.stdout.write('\n');
    await waitForEnter(`${t.faint('Press')} ${t.mintSoft('Enter')} ${t.faint('to return to OpenLauncher…')}`);
    session.resume();
    session.clearQueue();
    return { ok: false };
  }

  process.stdout.write('\n');
  printExitSummary(result);
  process.stdout.write('\n');
  await waitForEnter(`${t.faint('Press')} ${t.mintSoft('Enter')} ${t.faint('to return to OpenLauncher…')}`);
  session.resume();
  session.clearQueue();
  return { ok: true, exitCode: result.exitCode };
}
