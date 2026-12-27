import { toLauncherError } from '../core/errors.js';
import type { AppPaths } from '../core/paths.js';
import { homeScreen, playPickerScreen } from './home-screen.js';
import { runLibraryScreen } from './library-screen.js';
import { runPrefixScreen } from './prefix-screen.js';
import { runProtonScreen } from './proton-screen.js';
import { makeChrome, type RootRoute } from './screen-kit.js';
import { runSettingsScreen } from './settings-screen.js';
import { QuitRequested, TerminalSession } from './terminal.js';
import { errorScreen } from './widgets.js';

export interface InteractiveOptions {
  startRoute?: RootRoute;
}

function titleForRoute(route: RootRoute): string {
  if (route === 'play') return 'Play';
  if (route === 'library') return 'Library';
  if (route === 'proton') return 'Proton';
  if (route === 'prefix') return 'Prefixes';
  if (route === 'settings') return 'Settings';
  return 'Home';
}

/**
 * Run the full-screen dark interface. Resolves with the process exit code.
 * The alternate screen is always left cleanly, including on Ctrl+C.
 */
export async function runInteractive(paths: AppPaths, options: InteractiveOptions = {}): Promise<number> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('runInteractive requires a TTY');
  }
  const startRoute: RootRoute = options.startRoute ?? 'home';
  const session = new TerminalSession();
  let homeVisited = false;
  let route: RootRoute = startRoute;
  let exitCode = 0;

  session.enter();
  try {
    for (;;) {
      if (route === 'home') {
        homeVisited = true;
        const outcome = await homeScreen(session, paths);
        if (outcome.type === 'quit') break;
        route = outcome.route;
        continue;
      }

      const current: RootRoute = route;
      try {
        if (current === 'play') {
          await playPickerScreen(session, paths);
        } else if (current === 'library') {
          await runLibraryScreen(session, paths);
        } else if (current === 'proton') {
          await runProtonScreen(session, paths);
        } else if (current === 'prefix') {
          await runPrefixScreen(session, paths);
        } else if (current === 'settings') {
          await runSettingsScreen(session, paths);
        }
      } catch (error) {
        if (error instanceof QuitRequested) throw error;
        const err = toLauncherError(error);
        await errorScreen(session, makeChrome(paths, { crumb: [titleForRoute(current)] }), err);
      }

      // Back from a top-level section returns to the dashboard when there is one;
      // when launched straight into a section, Esc/q ends the program.
      if (homeVisited || startRoute === 'home') {
        route = 'home';
      } else {
        break;
      }
    }
  } catch (error) {
    if (error instanceof QuitRequested) {
      exitCode = 130;
    } else {
      throw error;
    }
  } finally {
    session.close();
  }

  return exitCode;
}
