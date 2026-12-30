import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig, saveConfig } from '../src/core/config.js';
import { LauncherError } from '../src/core/errors.js';
import { addGame, loadLibrary, saveLibrary, type Game } from '../src/core/library.js';
import { ensureLayout, getPaths, type AppPaths } from '../src/core/paths.js';
import { acquirePrefixLock, readPrefixLock } from '../src/core/prefixes.js';
import { buildLaunchPlan, describeLaunchResult, launchGame } from '../src/core/runner.js';

const FAKE_PROTON = `#!/usr/bin/env bash
set -u
{
  printf 'ARG:%s\\n' "$@"
  printf 'PWD:%s\\n' "$PWD"
  printf 'STEAM_COMPAT_CLIENT_INSTALL_PATH:%s\\n' "\${STEAM_COMPAT_CLIENT_INSTALL_PATH:-}"
  printf 'STEAM_COMPAT_DATA_PATH:%s\\n' "\${STEAM_COMPAT_DATA_PATH:-}"
  printf 'STEAM_COMPAT_INSTALL_PATH:%s\\n' "\${STEAM_COMPAT_INSTALL_PATH:-}"
  printf 'SteamAppId:%s\\n' "\${SteamAppId:-}"
  printf 'SteamGameId:%s\\n' "\${SteamGameId:-}"
  printf 'WINEDEBUG:%s\\n' "\${WINEDEBUG:-}"
  printf 'PROTON_LOG:%s\\n' "\${PROTON_LOG:-unset}"
  printf 'PROTON_LOG_DIR:%s\\n' "\${PROTON_LOG_DIR:-unset}"
} > "$OL_TEST_CAPTURE"
if [ -n "\${OL_TEST_IGNORE_TERM:-}" ]; then
  trap '' TERM
fi
if [ -n "\${OL_TEST_HOLD:-}" ]; then
  sleep 30 &
  child=$!
  printf '%s\n' "$child" > "$OL_TEST_CHILD_PID_FILE"
  wait "$child"
fi
if [ -n "\${OL_TEST_SIGNAL:-}" ]; then
  kill -s "\${OL_TEST_SIGNAL}" $$
  sleep 1
fi
exit "\${OL_TEST_EXIT:-0}"
`;

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlauncher-runner-'));
}

function writeExe(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'MZ');
}

function capture(file: string): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
    const index = line.indexOf(':');
    if (index < 0) continue;
    const key = line.slice(0, index);
    const value = line.slice(index + 1);
    const list = map.get(key) ?? [];
    list.push(value);
    map.set(key, list);
  }
  return map;
}

function first(map: Map<string, string[]>, key: string): string {
  return map.get(key)?.[0] ?? '';
}

async function waitForFile(file: string, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!fs.existsSync(file)) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${file}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

async function waitForProcessExit(pid: number, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (isProcessAlive(pid)) {
    if (Date.now() > deadline) throw new Error(`Process ${pid} is still alive`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe('launching games through Proton', () => {
  let root: string;
  let paths: AppPaths;
  let runtimeDir: string;
  let game: Game;
  let gameLibrary: ReturnType<typeof loadLibrary>;
  let captureFile: string;
  const savedEnv: Record<string, string | undefined> = {};

  function rememberEnv(name: string): void {
    if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  }

  function setEnv(values: Record<string, string | undefined>): void {
    for (const [name, value] of Object.entries(values)) {
      rememberEnv(name);
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }

  beforeEach(() => {
    root = makeRoot();
    paths = getPaths(root);
    ensureLayout(paths);
    captureFile = path.join(root, 'capture.txt');

    runtimeDir = path.join(paths.protonDir, 'GE-Proton99-01');
    fs.mkdirSync(runtimeDir, { recursive: true });
    const proton = path.join(runtimeDir, 'proton');
    fs.writeFileSync(proton, FAKE_PROTON);
    fs.chmodSync(proton, 0o755);

    const exe = path.join(root, 'Games', 'My Game', 'game.exe');
    writeExe(exe);
    gameLibrary = loadLibrary(paths);
    game = addGame(
      paths,
      gameLibrary,
      exe,
      { name: 'My Game', args: ['--saved', '--with space'], proton: 'GE-Proton99-01' },
      root,
      paths.defaultGamesDir,
    ).game;
    saveLibrary(paths, gameLibrary);

    const config = loadConfig(paths);
    config.defaultProton = 'GE-Proton99-01';
    saveConfig(paths, config);

    setEnv({
      OL_TEST_CAPTURE: captureFile,
      OL_TEST_EXIT: '0',
      OL_TEST_SIGNAL: undefined,
      OL_TEST_HOLD: undefined,
      OL_TEST_IGNORE_TERM: undefined,
      OL_TEST_CHILD_PID_FILE: undefined,
    });
  });

  afterEach(() => {
    for (const [name, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    for (const key of Object.keys(savedEnv)) delete savedEnv[key];
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('builds a plan with the reference environment and default arguments', () => {
    const plan = buildLaunchPlan(paths, game);
    assert.equal(plan.protonTag, 'GE-Proton99-01');
    assert.equal(plan.prefixName, 'my-game');
    assert.equal(plan.exe, game.exe);
    assert.equal(plan.cwd, path.dirname(game.exe));
    assert.deepEqual(plan.args, ['--saved', '--with space']);
    assert.equal(plan.env.STEAM_COMPAT_CLIENT_INSTALL_PATH, paths.compatDir);
    assert.equal(plan.env.STEAM_COMPAT_DATA_PATH, plan.prefixDir);
    assert.equal(plan.env.STEAM_COMPAT_INSTALL_PATH, path.dirname(game.exe));
    assert.equal(plan.env.SteamAppId, '0');
    assert.equal(plan.env.SteamGameId, '0');
    assert.equal(plan.env.WINEDEBUG, '-all');
    assert.equal(plan.env.PROTON_LOG, undefined);
    assert.equal(fs.existsSync(paths.compatDir), true);
    assert.equal(plan.dryRun, false);
  });

  it('runs proton waitforexitandrun in the exe folder and propagates a zero exit', async () => {
    const result = await launchGame(paths, game, { extraArgs: ['--extra', '--third'] });
    assert.equal(result.dryRun, false);
    assert.equal(result.exitCode, 0);
    assert.equal(result.signal, null);
    assert.match(result.launchedAt, /^\d{4}-\d{2}-\d{2}T/);
    assert.ok(result.durationMs >= 0);

    const seen = capture(captureFile);
    assert.deepEqual(seen.get('ARG'), [
      'waitforexitandrun',
      game.exe,
      '--saved',
      '--with space',
      '--extra',
      '--third',
    ]);
    assert.equal(first(seen, 'PWD'), path.dirname(game.exe));
    assert.equal(first(seen, 'STEAM_COMPAT_CLIENT_INSTALL_PATH'), paths.compatDir);
    assert.equal(first(seen, 'STEAM_COMPAT_DATA_PATH'), path.join(paths.prefixesDir, 'my-game'));
    assert.equal(first(seen, 'STEAM_COMPAT_INSTALL_PATH'), path.dirname(game.exe));
    assert.equal(first(seen, 'SteamAppId'), '0');
    assert.equal(first(seen, 'SteamGameId'), '0');
    assert.equal(first(seen, 'WINEDEBUG'), '-all');
    assert.equal(first(seen, 'PROTON_LOG'), 'unset');

    assert.equal(readPrefixLock(paths, 'my-game'), null);
    const reloaded = loadLibrary(paths).games[0]!;
    assert.equal(reloaded.playCount, 1);
    assert.equal(reloaded.lastExitCode, 0);
    assert.equal(reloaded.lastPlayedAt, result.launchedAt);
    assert.ok(reloaded.totalPlaySeconds >= 0);
    const lines = fs.readFileSync(paths.launchLogFile, 'utf8').trim().split('\n');
    const entry = JSON.parse(lines.at(-1)!) as Record<string, unknown>;
    assert.equal(entry.gameId, 'my-game');
    assert.equal(entry.exitCode, 0);
    assert.equal(entry.proton, 'GE-Proton99-01');
    assert.deepEqual(entry.args, ['--saved', '--with space', '--extra', '--third']);
  });

  it('propagates non-zero exit codes and reports them', async () => {
    setEnv({ OL_TEST_EXIT: '7' });
    const result = await launchGame(paths, game);
    assert.equal(result.exitCode, 7);
    assert.equal(loadLibrary(paths).games[0]!.lastExitCode, 7);
    assert.match(describeLaunchResult(result), /Exited with code 7/);
    assert.equal(fs.existsSync(paths.launchLogFile), true);
    assert.equal(readPrefixLock(paths, 'my-game'), null);
  });

  it('reports signal termination as 128 + signal number', async () => {
    setEnv({ OL_TEST_SIGNAL: 'TERM' });
    const result = await launchGame(paths, game);
    assert.equal(result.signal, 'SIGTERM');
    assert.equal(result.exitCode, 143);
    assert.equal(result.stoppedByLauncher, false);
    assert.match(describeLaunchResult(result), /SIGTERM/);
  });

  it('stops the whole game process group when the launch signal is aborted', async () => {
    const pidFile = path.join(root, 'child.pid');
    setEnv({
      OL_TEST_HOLD: '1',
      OL_TEST_CHILD_PID_FILE: pidFile,
      OL_TEST_CAPTURE: captureFile,
    });
    const controller = new AbortController();
    const pending = launchGame(paths, game, { signal: controller.signal, stdio: 'ignore' });
    await waitForFile(pidFile);
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(childPid > 0);
    assert.equal(isProcessAlive(childPid), true);

    controller.abort();
    const result = await pending;
    assert.equal(result.stoppedByLauncher, true);
    assert.equal(result.signal, 'SIGTERM');
    assert.equal(result.exitCode, 143);
    assert.match(describeLaunchResult(result), /Stopped from launcher/);
    await waitForProcessExit(childPid);
    assert.equal(readPrefixLock(paths, 'my-game'), null);
    assert.equal(loadLibrary(paths).games[0]!.lastExitCode, 143);
    assert.equal(fs.existsSync(paths.launchLogFile), true);
  });

  it('force-kills the game process group when it ignores the stop request', async () => {
    const pidFile = path.join(root, 'child-ignore-term.pid');
    setEnv({
      OL_TEST_HOLD: '1',
      OL_TEST_IGNORE_TERM: '1',
      OL_TEST_CHILD_PID_FILE: pidFile,
      OL_TEST_CAPTURE: captureFile,
    });
    const controller = new AbortController();
    const pending = launchGame(paths, game, { signal: controller.signal, stdio: 'ignore' });
    await waitForFile(pidFile);
    const childPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(childPid > 0);

    const stoppedAt = Date.now();
    controller.abort();
    const result = await pending;
    assert.equal(result.stoppedByLauncher, true);
    assert.equal(result.signal, 'SIGKILL');
    assert.equal(result.exitCode, 137);
    assert.ok(Date.now() - stoppedAt >= 1000, 'should wait for the grace period before SIGKILL');
    await waitForProcessExit(childPid);
    assert.equal(readPrefixLock(paths, 'my-game'), null);
  });

  it('does not touch locks, stats, or logs on a dry run', async () => {
    const result = await launchGame(paths, game, { dryRun: true });
    assert.equal(result.dryRun, true);
    assert.equal(result.exitCode, 0);
    assert.equal(result.stoppedByLauncher, false);
    assert.equal(fs.existsSync(captureFile), false);
    assert.equal(readPrefixLock(paths, 'my-game'), null);
    assert.equal(loadLibrary(paths).games[0]!.playCount, 0);
    assert.equal(fs.existsSync(paths.launchLogFile), false);
    assert.equal(describeLaunchResult(result), 'Dry run — nothing was launched.');
  });

  it('supports per-launch runtime, prefix, verbose, proton log, and env isolation', async () => {
    const otherRuntime = path.join(paths.protonDir, 'GE-Proton99-02');
    fs.mkdirSync(otherRuntime, { recursive: true });
    fs.writeFileSync(path.join(otherRuntime, 'proton'), FAKE_PROTON);
    fs.chmodSync(path.join(otherRuntime, 'proton'), 0o755);
    setEnv({ PROTON_LOG: '1', PROTON_LOG_DIR: '/should/not/leak' });

    const options = {
      proton: 'GE-Proton99-02',
      prefix: 'Shared_Prefix',
      verbose: true,
      protonLog: true,
    };
    const plan = buildLaunchPlan(paths, game, options);
    assert.equal(plan.protonTag, 'GE-Proton99-02');
    assert.equal(plan.prefixName, 'shared-prefix');
    assert.equal(plan.prefixDir, path.join(paths.prefixesDir, 'shared-prefix'));
    assert.equal(plan.prefixFromOverride, true);
    assert.equal(plan.env.WINEDEBUG, '-all,+debugstr,err+all');
    assert.equal(plan.env.PROTON_LOG, '1');
    assert.equal(plan.env.PROTON_LOG_DIR, paths.protonLogsDir);
    assert.equal(plan.protonLogDir, paths.protonLogsDir);

    const result = await launchGame(paths, game, options);
    assert.equal(result.exitCode, 0);
    const seen = capture(captureFile);
    assert.equal(first(seen, 'WINEDEBUG'), '-all,+debugstr,err+all');
    assert.equal(first(seen, 'PROTON_LOG'), '1');
    assert.equal(first(seen, 'PROTON_LOG_DIR'), paths.protonLogsDir);
    assert.equal(first(seen, 'STEAM_COMPAT_DATA_PATH'), path.join(paths.prefixesDir, 'shared-prefix'));
    // The game's pinned prefix is untouched when overridden for one launch.
    assert.equal(fs.existsSync(path.join(paths.prefixesDir, 'my-game')), true);
    assert.equal(fs.existsSync(path.join(paths.prefixesDir, 'shared-prefix')), true);
  });

  it('refuses to launch when the prefix is locked by another game', async () => {
    const release = acquirePrefixLock(paths, 'my-game', 'other-game');
    try {
      await assert.rejects(() => launchGame(paths, game), LauncherError);
      await assert.rejects(() => launchGame(paths, game), /already in use by "other-game"/);
      assert.equal(fs.existsSync(captureFile), false);
      assert.equal(readPrefixLock(paths, 'my-game')?.gameId, 'other-game');
    } finally {
      release();
    }
  });

  it('explains missing runtimes, missing executables, and missing default choice', () => {
    const config = loadConfig(paths);
    config.defaultProton = null;
    saveConfig(paths, config);
    const unpinned: Game = { ...game, proton: null };
    assert.throws(() => buildLaunchPlan(paths, unpinned), /No Proton-GE runtime is selected/);

    config.defaultProton = 'GE-Proton99-01';
    saveConfig(paths, config);
    assert.throws(() => buildLaunchPlan(paths, { ...game, exe: path.join(root, 'nope.exe') }), /executable not found/);
    assert.throws(() => buildLaunchPlan(paths, game, { proton: 'GE-Proton0-0' }), /not installed/);

    const proton = path.join(runtimeDir, 'proton');
    fs.chmodSync(proton, 0o644);
    // A non-executable `proton` is no longer an installed runtime.
    assert.throws(() => buildLaunchPlan(paths, game), /not installed/);
    fs.chmodSync(proton, 0o755);
    fs.rmSync(proton);
    fs.mkdirSync(proton, { recursive: true });
    // If runtime resolution somehow succeeds, a missing launcher script is reported.
    fs.rmdirSync(proton);
    fs.writeFileSync(proton, '#!/bin/sh\n');
    fs.chmodSync(proton, 0o755);
    assert.equal(buildLaunchPlan(paths, game).protonTag, 'GE-Proton99-01');
  });
});
