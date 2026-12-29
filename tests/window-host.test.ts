import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { getPaths } from '../src/core/paths.js';
import {
  extractWindowHelper,
  graphicalSessionAvailable,
  launchInWindow,
  resolveWindowHelper,
} from '../src/ui/window-host.js';

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlauncher-window-host-'));
}

function writeHelper(dir: string, name: string, body: string): string {
  const file = path.join(dir, name);
  fs.writeFileSync(file, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

describe('window host', () => {
  let root: string;

  beforeEach(() => {
    root = makeRoot();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('detects graphical sessions from DISPLAY or WAYLAND_DISPLAY', () => {
    assert.equal(graphicalSessionAvailable({}), false);
    assert.equal(graphicalSessionAvailable({ DISPLAY: '   ' }), false);
    assert.equal(graphicalSessionAvailable({ DISPLAY: ':0' }), true);
    assert.equal(graphicalSessionAvailable({ WAYLAND_DISPLAY: 'wayland-1' }), true);
    assert.equal(graphicalSessionAvailable({ XDG_SESSION_TYPE: 'wayland' }), false);
  });

  it('extracts the helper once per digest and prunes stale copies', () => {
    const paths = getPaths(root);
    const first = Buffer.from('#!/bin/sh\necho first\n');
    const target = extractWindowHelper(paths, first);
    const cacheRoot = path.join(paths.cacheDir, 'window-host');
    assert.equal(path.dirname(path.dirname(target)), cacheRoot);
    assert.ok(fs.existsSync(target));
    assert.deepEqual(fs.readFileSync(target), first);
    assert.notEqual(fs.statSync(target).mode & 0o111, 0);

    const stale = path.join(cacheRoot, 'stale-version');
    fs.mkdirSync(stale, { recursive: true });
    fs.writeFileSync(path.join(stale, 'openlauncher-window'), 'old');
    assert.equal(extractWindowHelper(paths, first), target);
    assert.equal(fs.existsSync(stale), false);

    const second = Buffer.from('#!/bin/sh\necho second\n');
    const next = extractWindowHelper(paths, second);
    assert.notEqual(next, target);
    assert.equal(fs.existsSync(target), false);
    assert.deepEqual(fs.readFileSync(next), second);
  });

  it('resolves an explicit helper and reports missing helpers cleanly', () => {
    const helper = writeHelper(root, 'fake-helper', 'printf READY\\\\n');
    assert.equal(resolveWindowHelper(getPaths(root), { OPENLAUNCHER_WINDOW_HELPER: helper }), helper);
    assert.throws(
      () => resolveWindowHelper(getPaths(root), { OPENLAUNCHER_WINDOW_HELPER: path.join(root, 'missing') }),
      /Window host helper not found/,
    );
    assert.throws(() => resolveWindowHelper(getPaths(root), {}), /has not been built/);
  });

  it('launches a helper, passes the child command, and waits for READY', async () => {
    const paths = getPaths(root);
    const helper = writeHelper(
      root,
      'ready-helper',
      [
        '{',
        '  printf "HOME=%s\\n" "$OPENLAUNCHER_HOME"',
        '  printf "NO_COLOR=%s\\n" "${NO_COLOR-__unset__}"',
        '  printf "ACCENT=%s\\n" "$OPENLAUNCHER_ACCENT"',
        '  printf "HOST=%s\\n" "$OPENLAUNCHER_WINDOW_HOST"',
        '  printf "TITLE=%s\\n" "$2"',
        '  printf "SEP=%s\\n" "$3"',
        '  printf "CHILD=%s\\n" "$4"',
        '  printf "ARGS=%s\\n" "$*"',
        '} > "$OPENLAUNCHER_HOME/helper-capture.txt"',
        'printf "READY\\n"',
      ].join('\n'),
    );

    const result = await launchInWindow(paths, {
      helperPath: helper,
      color: true,
      accentColor: '#FF8844',
      timeoutMs: 5000,
      env: { ...process.env, OPENLAUNCHER_HOME: '/wrong-root', NO_COLOR: '1' },
    });
    assert.equal(result.started, true, JSON.stringify(result));
    if (!result.started) return;
    assert.equal(result.helperPath, helper);

    const capture = fs.readFileSync(path.join(paths.root, 'helper-capture.txt'), 'utf8');
    assert.match(capture, new RegExp(`^HOME=${paths.root.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}$`, 'm'));
    assert.match(capture, /^NO_COLOR=__unset__$/m);
    assert.match(capture, /^ACCENT=#ff8844$/m);
    assert.match(capture, /^HOST=1$/m);
    assert.match(capture, /^TITLE=OpenLauncher$/m);
    assert.match(capture, /^SEP=--$/m);
    assert.match(capture, new RegExp(`^CHILD=${process.execPath.replace(/[.*+?^${}()|[\\]\\\\]/g, '\\\\$&')}$`, 'm'));
    assert.match(capture, /^ARGS=.*--tui/m);
  });

  it('honours --no-color for the child TUI', async () => {
    const paths = getPaths(root);
    const helper = writeHelper(
      root,
      'color-helper',
      'printf "%s" "${NO_COLOR-__unset__}" > "$OPENLAUNCHER_HOME/no-color.txt"\nprintf "READY\\n"',
    );
    const result = await launchInWindow(paths, {
      helperPath: helper,
      color: false,
      timeoutMs: 5000,
      env: { ...process.env },
    });
    assert.equal(result.started, true, JSON.stringify(result));
    assert.equal(fs.readFileSync(path.join(paths.root, 'no-color.txt'), 'utf8'), '1');
  });

  it('returns early-exit and timeout failures instead of hanging', async () => {
    const paths = getPaths(root);
    const failing = writeHelper(root, 'failing-helper', 'printf "gtk display failed\\n" >&2\nexit 3');
    const failed = await launchInWindow(paths, {
      helperPath: failing,
      timeoutMs: 5000,
      env: { ...process.env },
    });
    assert.equal(failed.started, false);
    if (!failed.started) {
      assert.match(failed.reason, /gtk display failed/);
    }

    const slow = writeHelper(root, 'slow-helper', 'sleep 5');
    const startedAt = Date.now();
    const timedOut = await launchInWindow(paths, {
      helperPath: slow,
      timeoutMs: 150,
      env: { ...process.env },
    });
    assert.equal(timedOut.started, false);
    if (!timedOut.started) assert.match(timedOut.reason, /Timed out/);
    assert.ok(Date.now() - startedAt < 2000, 'timeout should settle promptly');
  });
});
