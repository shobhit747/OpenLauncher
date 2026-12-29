import {
  loadConfig,
  resetAccentColor,
  resetGamesDir,
  setAccentColorSetting,
  setGamesDir,
} from '../core/config.js';
import { doctorHasFailures, doctorSummary, runDoctor, type DoctorCheck } from '../core/doctor.js';
import { toLauncherError } from '../core/errors.js';
import { gameFileExists, loadLibrary } from '../core/library.js';
import { APP_VERSION, type AppPaths } from '../core/paths.js';
import { listPrefixes } from '../core/prefixes.js';
import { pickAccentColor } from './accent-picker.js';
import { makeChrome } from './screen-kit.js';
import { makeCanvas, type TerminalSession } from './terminal.js';
import { DEFAULT_ACCENT, fit, setAccentColor, shortPath, t, truncate } from './theme.js';
import {
  confirmPrompt,
  inputPrompt,
  messageScreen,
  selectMenu,
  type MenuItem,
  type Notice,
  wrapPlain,
} from './widgets.js';

function doctorIcon(check: DoctorCheck): string {
  if (check.status === 'ok') return t.mint('✓');
  if (check.status === 'warn') return t.yellow('!');
  return t.red('✕');
}

function doctorLines(checks: DoctorCheck[], width: number): string[] {
  const labelWidth = Math.min(20, Math.max(12, ...checks.map((check) => check.label.length)));
  const inner = Math.max(40, Math.min(width - 6, 98));
  const lines: string[] = [t.soft(doctorSummary(checks)), ''];
  for (const check of checks) {
    const detailWidth = Math.max(12, inner - labelWidth - 5);
    lines.push(
      `${doctorIcon(check)}  ${t.soft(fit(check.label, labelWidth))}  ${t.muted(truncate(check.detail, detailWidth))}`,
    );
    if (check.hint) {
      const wrapped = wrapPlain(check.hint, Math.max(20, inner - labelWidth - 6));
      for (const part of wrapped) lines.push(`${' '.repeat(labelWidth + 5)}${t.faint(part)}`);
    }
  }
  return lines;
}

export async function runSettingsScreen(session: TerminalSession, paths: AppPaths): Promise<void> {
  let notice: Notice | null = null;

  for (;;) {
    const config = loadConfig(paths);
    setAccentColor(config.accentColor);
    const library = loadLibrary(paths);
    const prefixes = listPrefixes(paths, library, false);
    const initialized = prefixes.filter((prefix) => prefix.initialized).length;
    const missing = library.games.filter((game) => !gameFileExists(game)).length;
    const isDefaultDir = config.gamesDir === paths.defaultGamesDir;
    const labelWidth = 15;
    const row = (label: string, value: string): string => `${t.muted(fit(label, labelWidth))}${value}`;

    const detailLines = [
      row('Root', t.soft(shortPath(paths.root))),
      row(
        'Games folder',
        `${t.mintSoft(shortPath(config.gamesDir))}${isDefaultDir ? t.faint('  (default)') : t.faint('  (custom)')}`,
      ),
      row('Default Proton', config.defaultProton ? t.soft(config.defaultProton) : t.yellow('not selected')),
      row(
        'Accent colour',
        config.accentColor
          ? `${t.mint('■')} ${t.soft(config.accentColor)}`
          : `${t.mint('■')} ${t.soft(DEFAULT_ACCENT)}${t.faint('  (default)')}`,
      ),
      row(
        'Library',
        `${t.soft(`${library.games.length} game${library.games.length === 1 ? '' : 's'}`)}${missing > 0 ? t.red(`  ·  ${missing} missing .exe`) : ''}`,
      ),
      row('Prefixes', `${t.soft(String(prefixes.length))} total  ${t.faint('·')}  ${t.soft(String(initialized))} initialized`),
      row('Config file', t.faint(shortPath(paths.configFile))),
    ];

    const items: MenuItem[] = [
      {
        value: 'games-dir',
        label: 'Change games folder…',
        hint: isDefaultDir ? 'Currently the built-in Games/ folder inside OpenLauncher' : 'Point scans at a different folder',
      },
      {
        value: 'reset-dir',
        label: 'Reset games folder',
        hint: `Back to ${shortPath(paths.defaultGamesDir)}`,
        disabled: isDefaultDir,
      },
      { value: 'sep', label: '', separator: true },
      {
        value: 'accent',
        label: 'Change accent colour…',
        hint: config.accentColor ? `Currently ${config.accentColor}` : 'Blush default; opens the live colour picker',
      },
      {
        value: 'reset-accent',
        label: 'Reset accent colour',
        hint: `Back to the built-in blush palette (${DEFAULT_ACCENT})`,
        disabled: config.accentColor === null,
      },
      { value: 'sep2', label: '', separator: true },
      { value: 'doctor', label: 'System check', hint: 'Verify tools, folders, GPU access, and runtimes' },
      { value: 'about', label: 'About OpenLauncher', hint: `Version ${APP_VERSION}` },
      { value: 'back', label: 'Back', hint: 'Return to the home screen' },
    ];

    const chrome = makeChrome(paths, { crumb: ['Settings'] });
    const outcome = await selectMenu(session, {
      chrome,
      title: 'Settings',
      subtitle: 'Portable configuration stored inside data/config.json',
      detailLines,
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

    if (outcome.value === 'games-dir') {
      const input = await inputPrompt(session, {
        chrome: makeChrome(paths, { crumb: ['Settings', 'Games folder'] }),
        title: 'Change games folder',
        subtitle: 'The folder scanned for standalone .exe files. Registered games keep their current paths.',
        label: 'Folder path',
        initialValue: config.gamesDir,
        placeholder: '~/Games',
        hint: 'The folder is created if missing. ~ is expanded to your home directory.',
        validate: (value) => (value.trim() ? null : 'Enter a folder path.'),
      });
      if (input.type === 'back') continue;
      try {
        const result = setGamesDir(paths, config, input.value);
        if (!result.changed) {
          notice = { kind: 'info', text: `Games folder is already ${result.config.gamesDir}.` };
        } else {
          notice = {
            kind: 'success',
            text: `Games folder set to ${result.config.gamesDir}${result.created ? ' (created)' : ''}.`,
          };
        }
      } catch (error) {
        notice = { kind: 'error', text: toLauncherError(error).message };
      }
      continue;
    }

    if (outcome.value === 'reset-dir') {
      const confirm = await confirmPrompt(session, {
        chrome,
        tone: 'default',
        title: 'Reset games folder?',
        message: `Scans will look in ${paths.defaultGamesDir} again. Games already in your library keep their current executable paths.`,
      });
      if (confirm.type === 'back') continue;
      try {
        const next = resetGamesDir(paths, config);
        notice = { kind: 'success', text: `Games folder reset to ${next.gamesDir}.` };
      } catch (error) {
        notice = { kind: 'error', text: toLauncherError(error).message };
      }
      continue;
    }

    if (outcome.value === 'accent') {
      setAccentColor(config.accentColor);
      const picked = await pickAccentColor(session, {
        chrome: makeChrome(paths, { crumb: ['Settings', 'Accent colour'] }),
        initialColor: config.accentColor ?? DEFAULT_ACCENT,
        originalAccent: config.accentColor,
      });
      if (picked.type === 'back') {
        setAccentColor(config.accentColor);
        continue;
      }
      try {
        const result = setAccentColorSetting(paths, config, picked.color);
        setAccentColor(result.config.accentColor);
        if (!result.changed) {
          notice = {
            kind: 'info',
            text: result.config.accentColor
              ? `Accent colour is already ${result.config.accentColor}.`
              : 'Accent colour is already the built-in default.',
          };
        } else {
          notice = {
            kind: 'success',
            text: result.config.accentColor
              ? `Accent colour set to ${result.config.accentColor}.`
              : 'Accent colour reset to the built-in default.',
          };
        }
      } catch (error) {
        setAccentColor(config.accentColor);
        notice = { kind: 'error', text: toLauncherError(error).message };
      }
      continue;
    }

    if (outcome.value === 'reset-accent') {
      try {
        const next = resetAccentColor(paths, config);
        setAccentColor(next.accentColor);
        notice = { kind: 'success', text: 'Accent colour reset to the built-in default.' };
      } catch (error) {
        notice = { kind: 'error', text: toLauncherError(error).message };
      }
      continue;
    }

    if (outcome.value === 'doctor') {
      const checks = runDoctor(paths);
      const width = makeCanvas(session).width;
      await messageScreen(session, {
        chrome,
        tone: doctorHasFailures(checks) ? 'error' : 'success',
        title: 'System check',
        lines: doctorLines(checks, width),
      });
      continue;
    }

    if (outcome.value === 'about') {
      await messageScreen(session, {
        chrome,
        tone: 'info',
        title: `OpenLauncher ${APP_VERSION}`,
        lines: [
          'A standalone, portable launcher for Windows games on Linux.',
          'It downloads GE-Proton runtimes from GitHub, keeps one isolated prefix per game (or shared',
          'prefixes when you choose), and launches games directly without Steam.',
          '',
          `${t.muted('Lookup folder:')} ${shortPath(paths.defaultGamesDir)} (default)`,
          `${t.muted('Runtimes:')} runtimes/proton/<version>`,
          `${t.muted('Prefixes:')} prefixes/<name>`,
          `${t.muted('Data:')} data/ (settings, library, logs, cache)`,
          `${t.muted('Proton-GE builds:')} github.com/GloriousEggroll/proton-ge-custom`,
        ],
      });
      continue;
    }
  }
}
