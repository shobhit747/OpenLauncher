import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { loadConfig, saveConfig } from '../src/core/config.js';
import { LauncherError } from '../src/core/errors.js';
import { addGame, loadLibrary, saveLibrary } from '../src/core/library.js';
import { ensureLayout, getPaths, type AppPaths } from '../src/core/paths.js';
import {
  getProtonReleases,
  installProton,
  installedProtonTags,
  listInstalledProtons,
  parseReleasesPayload,
  parseSha512,
  removeProton,
  resolveInstalledTag,
  resolveRelease,
  setDefaultProton,
  type ProtonRelease,
} from '../src/core/proton.js';

const sha512 = (data: Buffer | string): string => createHash('sha512').update(data).digest('hex');

function makeRoot(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'openlauncher-proton-'));
}

function writeExe(file: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, 'MZ');
}

function fakeInstalledRuntime(paths: AppPaths, tag: string, version = ''): string {
  const dir = path.join(paths.protonDir, tag);
  fs.mkdirSync(dir, { recursive: true });
  const proton = path.join(dir, 'proton');
  fs.writeFileSync(proton, `#!/usr/bin/env bash\necho ${tag}\n`);
  fs.chmodSync(proton, 0o755);
  if (version) fs.writeFileSync(path.join(dir, 'version'), `${version}\n`);
  return dir;
}

/** Build a tiny GE-Proton-shaped .tar.gz using the system tar. */
function buildArchive(workDir: string, dirName: string): Buffer {
  const staging = path.join(workDir, `staging-${dirName}`);
  const root = path.join(staging, dirName);
  fs.mkdirSync(path.join(root, 'files'), { recursive: true });
  fs.writeFileSync(path.join(root, 'proton'), '#!/usr/bin/env bash\necho fake-proton "$@"\n');
  fs.chmodSync(path.join(root, 'proton'), 0o755);
  fs.writeFileSync(path.join(root, 'version'), 'GE-Proton99-01\n');
  fs.writeFileSync(path.join(root, 'files', 'payload.txt'), 'hello');
  const archive = path.join(workDir, `${dirName}.tar.gz`);
  const result = spawnSync('tar', ['-czf', archive, '-C', staging, dirName]);
  assert.equal(result.status, 0, result.stderr?.toString());
  return fs.readFileSync(archive);
}

interface FixtureServer {
  url: string;
  requests: string[];
  close: () => Promise<void>;
}

async function startServer(routes: Record<string, { body: Buffer; status?: number }>): Promise<FixtureServer> {
  const requests: string[] = [];
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
    requests.push(pathname);
    const route = routes[pathname];
    if (!route) {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    res.statusCode = route.status ?? 200;
    res.setHeader('content-type', 'application/octet-stream');
    res.setHeader('content-length', String(route.body.length));
    res.end(route.body);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  return {
    url: `http://127.0.0.1:${address.port}`,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

describe('Proton release payloads', () => {
  const payload = [
    {
      tag_name: 'GE-Proton11-20',
      name: 'GE-Proton11-20',
      published_at: '2026-12-26T00:00:00Z',
      prerelease: false,
      draft: false,
      html_url: 'https://example.test/11-20',
      assets: [
        { name: 'GE-Proton11-20-aarch64.tar.gz', browser_download_url: 'https://x/aarch64.tar.gz', size: 100 },
        { name: 'GE-Proton11-20-x86_64.tar.gz', browser_download_url: 'https://x/x86_64.tar.gz', size: 200 },
        { name: 'GE-Proton11-20-x86_64.sha512sum', browser_download_url: 'https://x/x86_64.sha512sum', size: 10 },
        { name: 'GE-Proton11-20-aarch64.sha512sum', browser_download_url: 'https://x/aarch64.sha512sum', size: 10 },
      ],
    },
    {
      tag_name: 'GE-Proton11-19',
      name: 'GE-Proton11-19',
      published_at: '2026-12-01T00:00:00Z',
      prerelease: true,
      draft: false,
      assets: [
        { name: 'GE-Proton11-19-x86_64.tar.gz', browser_download_url: 'https://x/11-19.tar.gz', size: 190 },
        { name: 'GE-Proton11-19-x86_64.sha512sum', browser_download_url: 'https://x/11-19.sha512sum', size: 10 },
      ],
    },
    {
      tag_name: 'GE-Proton10-1',
      name: 'GE-Proton10-1',
      published_at: '2026-01-01T00:00:00Z',
      prerelease: false,
      draft: false,
      assets: [
        { name: 'GE-Proton10-1.tar.gz', browser_download_url: 'https://x/old.tar.gz', size: 50 },
        { name: 'GE-Proton10-1.sha512sum', browser_download_url: 'https://x/old.sha512sum', size: 5 },
      ],
    },
    { tag_name: 'GE-Proton-Draft', draft: true, assets: [] },
    { tag_name: 'OtherTool-1.0', draft: false, assets: [] },
  ];

  it('selects architecture-specific assets and matching checksum files', () => {
    const x64 = parseReleasesPayload(payload, 'x64');
    assert.deepEqual(x64.map((release) => release.tag), ['GE-Proton11-20', 'GE-Proton11-19', 'GE-Proton10-1']);
    assert.equal(x64[0]!.asset?.name, 'GE-Proton11-20-x86_64.tar.gz');
    assert.equal(x64[0]!.asset?.size, 200);
    assert.equal(x64[0]!.checksumName, 'GE-Proton11-20-x86_64.sha512sum');
    assert.equal(x64[1]!.prerelease, true);
    // Older releases shipped a single architecture-neutral archive.
    assert.equal(x64[2]!.asset?.name, 'GE-Proton10-1.tar.gz');
    assert.equal(x64[2]!.checksumName, 'GE-Proton10-1.sha512sum');

    const arm = parseReleasesPayload(payload, 'arm64');
    assert.equal(arm[0]!.asset?.name, 'GE-Proton11-20-aarch64.tar.gz');
    assert.equal(arm[0]!.checksumName, 'GE-Proton11-20-aarch64.sha512sum');
    assert.equal(arm[1]!.asset, null, 'x86_64-only builds are not offered on arm64');
    assert.equal(arm[2]!.asset?.name, 'GE-Proton10-1.tar.gz');
  });

  it('resolves latest, exact, prefix, and suffix queries', () => {
    const releases = parseReleasesPayload(payload, 'x64');
    assert.equal(resolveRelease(releases).tag, 'GE-Proton11-20');
    assert.equal(resolveRelease(releases, 'latest').tag, 'GE-Proton11-20');
    assert.equal(resolveRelease(releases, '11-19').tag, 'GE-Proton11-19');
    assert.equal(resolveRelease(releases, 'GE-PROTON11-20').tag, 'GE-Proton11-20');
    assert.equal(resolveRelease(releases, 'ge-proton10-1').tag, 'GE-Proton10-1');
    assert.throws(() => resolveRelease(releases, 'nope'), /No Proton-GE release matches/);
    // A version that exists only for another architecture is resolved so callers can explain why it cannot be installed.
    const armOnly = resolveRelease(parseReleasesPayload(payload, 'arm64'), '11-19');
    assert.equal(armOnly.tag, 'GE-Proton11-19');
    assert.equal(armOnly.asset, null);
    assert.equal(resolveRelease(parseReleasesPayload(payload, 'arm64')).tag, 'GE-Proton11-20');
  });

  it('parses SHA-512 checksum files strictly', () => {
    const a = 'a'.repeat(128);
    const b = 'b'.repeat(128);
    assert.equal(parseSha512(`${a}  file-one.tar.gz\n${b} *file-two.tar.gz\n`, 'file-two.tar.gz'), b);
    assert.equal(parseSha512(`${a}  file-one.tar.gz\n${b}  file-two.tar.gz\n`, 'unknown'), a);
    assert.equal(parseSha512('not a checksum file'), null);
    assert.equal(parseSha512(`${'c'.repeat(127)}  short`), null);
  });
});

describe('release feed cache', () => {
  let root: string;
  let paths: AppPaths;

  beforeEach(() => {
    root = makeRoot();
    paths = getPaths(root);
    ensureLayout(paths);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  const feed = [
    {
      tag_name: 'GE-Proton11-20',
      published_at: '2026-12-26T00:00:00Z',
      assets: [{ name: 'GE-Proton11-20-x86_64.tar.gz', browser_download_url: 'https://x/a.tar.gz', size: 1 }],
    },
  ];

  function fetchStub(handler: () => Promise<Response> | Response): { impl: typeof fetch; calls: () => number } {
    let calls = 0;
    const impl = (async () => {
      calls += 1;
      return handler();
    }) as unknown as typeof fetch;
    return { impl, calls: () => calls };
  }

  it('caches the release list for the TTL and refreshes when asked', async () => {
    const stub = fetchStub(() => Response.json(feed));
    const first = await getProtonReleases(paths, { fetchImpl: stub.impl });
    assert.equal(first.stale, false);
    assert.equal(first.releases.length, 1);

    const cached = await getProtonReleases(paths, { fetchImpl: stub.impl });
    assert.equal(cached.stale, false);
    assert.equal(stub.calls(), 1);
    assert.equal(fs.existsSync(paths.releasesCacheFile), true);

    const refreshed = await getProtonReleases(paths, { fetchImpl: stub.impl, refresh: true });
    assert.equal(refreshed.stale, false);
    assert.equal(stub.calls(), 2);

    const expired = await getProtonReleases(paths, { fetchImpl: stub.impl, cacheTtlMs: 0 });
    assert.equal(expired.stale, false);
    assert.equal(stub.calls(), 3);
  });

  it('falls back to a stale cache when GitHub is unreachable and fails cleanly without one', async () => {
    const failing = fetchStub(() => {
      throw new TypeError('network down');
    });
    await assert.rejects(() => getProtonReleases(paths, { fetchImpl: failing.impl }), LauncherError);

    const ok = fetchStub(() => Response.json(feed));
    await getProtonReleases(paths, { fetchImpl: ok.impl });
    const stale = await getProtonReleases(paths, { fetchImpl: failing.impl, refresh: true });
    assert.equal(stale.stale, true);
    assert.equal(stale.releases[0]!.tag, 'GE-Proton11-20');
    assert.match(stale.warning ?? '', /network down/);

    const limited = fetchStub(() => new Response('rate limited', { status: 403, headers: { 'x-ratelimit-remaining': '0' } }));
    const rateStale = await getProtonReleases(paths, { fetchImpl: limited.impl, refresh: true });
    assert.equal(rateStale.stale, true);
  });

  it('explains GitHub rate limits and empty feeds', async () => {
    const limited = fetchStub(() =>
      new Response('rate limited', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) },
      }),
    );
    await assert.rejects(() => getProtonReleases(paths, { fetchImpl: limited.impl }), /rate limit reached/);

    const empty = fetchStub(() => Response.json([]));
    await assert.rejects(() => getProtonReleases(paths, { fetchImpl: empty.impl }), /no GE-Proton releases/);
  });
});

describe('installing and removing Proton runtimes', () => {
  let root: string;
  let work: string;
  let paths: AppPaths;
  let server: FixtureServer | null = null;

  beforeEach(() => {
    root = makeRoot();
    work = makeRoot();
    paths = getPaths(root);
    ensureLayout(paths);
  });

  afterEach(async () => {
    if (server) await server.close();
    server = null;
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
  });

  function releaseFor(tag: string, base: string, withChecksum = true, archiveName = `${tag}-x86_64.tar.gz`): ProtonRelease {
    return {
      tag,
      name: tag,
      publishedAt: '2026-12-26T00:00:00Z',
      prerelease: false,
      htmlUrl: null,
      asset: { name: archiveName, url: `${base}/${archiveName}`, size: 0 },
      checksumUrl: withChecksum ? `${base}/${archiveName.replace(/\.tar\.gz$/, '.sha512sum')}` : null,
      checksumName: withChecksum ? archiveName.replace(/\.tar\.gz$/, '.sha512sum') : null,
    };
  }

  async function serveArchive(tag: string, options: { checksum?: 'valid' | 'wrong' | 'missing'; archive?: Buffer } = {}) {
    const dirName = tag;
    const archive = options.archive ?? buildArchive(work, dirName);
    const archiveName = `${tag}-x86_64.tar.gz`;
    const routes: Record<string, { body: Buffer; status?: number }> = {
      [`/${archiveName}`]: { body: archive },
    };
    if (options.checksum !== 'missing') {
      const digest = options.checksum === 'wrong' ? sha512(Buffer.from('tampered')) : sha512(archive);
      routes[`/${archiveName.replace(/\.tar\.gz$/, '.sha512sum')}`] = {
        body: Buffer.from(`${digest}  ${archiveName}\n`),
      };
    }
    server = await startServer(routes);
    return server;
  }

  function assertCleanDownloads(): void {
    const downloads = fs.readdirSync(paths.downloadsDir);
    assert.deepEqual(downloads, [], `downloads dir should be clean, found: ${downloads.join(', ')}`);
    const leftover = fs.readdirSync(paths.protonDir).filter((name) => name.startsWith('.'));
    assert.deepEqual(leftover, [], `staging dirs should be cleaned, found: ${leftover.join(', ')}`);
  }

  it('downloads, verifies, extracts, registers, and makes the first runtime the default', async () => {
    const srv = await serveArchive('GE-Proton99-01');
    const events: string[] = [];
    const result = await installProton(paths, releaseFor('GE-Proton99-01', srv.url), {
      onProgress: (progress) => {
        if (progress.stage === 'download') {
          if (progress.received > 0) events.push('download');
        } else if (progress.stage === 'verify') {
          events.push(progress.verified ? 'verified' : 'verify-failed');
        } else {
          events.push(progress.stage);
        }
      },
    });
    assert.equal(result.tag, 'GE-Proton99-01');
    assert.equal(result.checksumVerified, true);
    assert.equal(result.defaultChanged, true);
    assert.equal(loadConfig(paths).defaultProton, 'GE-Proton99-01');
    assert.equal(installedProtonTags(paths).includes('GE-Proton99-01'), true);
    assert.equal(fs.readFileSync(path.join(result.dir, 'version'), 'utf8').trim(), 'GE-Proton99-01');
    assert.equal(fs.existsSync(path.join(result.dir, 'files', 'payload.txt')), true);
    assert.equal(events.includes('download'), true);
    assert.equal(events.includes('verified'), true);
    assert.equal(events.includes('extract'), true);
    assert.equal(events.includes('register'), true);
    assert.equal(events.indexOf('download') < events.indexOf('verified'), true);
    assert.equal(events.indexOf('verified') < events.indexOf('extract'), true);
    assertCleanDownloads();
    assert.deepEqual(srv.requests.sort(), ['/GE-Proton99-01-x86_64.sha512sum', '/GE-Proton99-01-x86_64.tar.gz']);
  });

  it('does not replace an existing default and keeps other installed runtimes', async () => {
    fakeInstalledRuntime(paths, 'GE-Proton11-20', '11-20');
    const config = loadConfig(paths);
    config.defaultProton = 'GE-Proton11-20';
    saveConfig(paths, config);

    const srv = await serveArchive('GE-Proton99-02');
    const result = await installProton(paths, releaseFor('GE-Proton99-02', srv.url));
    assert.equal(result.defaultChanged, false);
    assert.equal(loadConfig(paths).defaultProton, 'GE-Proton11-20');
    assert.deepEqual(listInstalledProtons(paths, loadConfig(paths), loadLibrary(paths), false).map((r) => r.tag), [
      'GE-Proton99-02',
      'GE-Proton11-20',
    ]);

    await assert.rejects(() => installProton(paths, releaseFor('GE-Proton99-02', srv.url)), /already installed/);
    assertCleanDownloads();
  });

  it('installs builds without a published checksum but reports it was not verified', async () => {
    const srv = await serveArchive('GE-Proton99-03', { checksum: 'missing' });
    const result = await installProton(paths, releaseFor('GE-Proton99-03', srv.url, false));
    assert.equal(result.checksumVerified, false);
    assert.equal(fs.existsSync(path.join(result.dir, 'proton')), true);
    assertCleanDownloads();
  });

  it('rejects a checksum mismatch and removes the download', async () => {
    const srv = await serveArchive('GE-Proton99-04', { checksum: 'wrong' });
    await assert.rejects(
      () => installProton(paths, releaseFor('GE-Proton99-04', srv.url)),
      /Checksum verification failed/,
    );
    assert.equal(fs.existsSync(path.join(paths.protonDir, 'GE-Proton99-04')), false);
    assert.equal(loadConfig(paths).defaultProton, null);
    assertCleanDownloads();
  });

  it('rejects malformed archives and HTTP errors without leaving staging junk behind', async () => {
    const srv = await serveArchive('GE-Proton99-05', { checksum: 'missing', archive: Buffer.from('not a tarball') });
    await assert.rejects(
      () => installProton(paths, releaseFor('GE-Proton99-05', srv.url, false)),
      /Could not extract/,
    );
    assert.equal(fs.existsSync(path.join(paths.protonDir, 'GE-Proton99-05')), false);
    assertCleanDownloads();

    await server?.close();
    server = await startServer({});
    await assert.rejects(() => installProton(paths, releaseFor('GE-Proton99-06', server!.url, false)), /Download failed/);
    assertCleanDownloads();
  });

  it('removes runtimes, rebinds pinned games, and picks a new default', () => {
    fakeInstalledRuntime(paths, 'GE-Proton11-20', '11-20');
    fakeInstalledRuntime(paths, 'GE-Proton11-19', '11-19');
    const config = loadConfig(paths);
    config.defaultProton = 'GE-Proton11-20';
    saveConfig(paths, config);

    const exe = path.join(root, 'Games', 'Celeste', 'Celeste.exe');
    writeExe(exe);
    const library = loadLibrary(paths);
    const game = addGame(paths, library, exe, { proton: 'GE-Proton11-20' }, root, paths.defaultGamesDir).game;
    saveLibrary(paths, library);

    assert.equal(resolveInstalledTag(paths, '11-20'), 'GE-Proton11-20');
    assert.equal(resolveInstalledTag(paths, 'ge-proton11-19'), 'GE-Proton11-19');
    assert.equal(resolveInstalledTag(paths, 'GE-Proton11-1'), 'GE-Proton11-19');
    assert.throws(() => resolveInstalledTag(paths, 'GE-Proton11'), /more than one installed runtime/);
    assert.throws(() => resolveInstalledTag(paths, '10-1'), /not installed/);

    assert.throws(() => removeProton(paths, 'GE-Proton11-20'), /selected by 1 game/);
    const removed = removeProton(paths, 'GE-Proton11-20', { force: true });
    assert.equal(removed.tag, 'GE-Proton11-20');
    assert.deepEqual(removed.reboundGames, [game.id]);
    assert.equal(removed.newDefault, 'GE-Proton11-19');
    assert.ok(removed.removedBytes > 0);
    assert.equal(loadConfig(paths).defaultProton, 'GE-Proton11-19');
    assert.equal(loadLibrary(paths).games[0]!.proton, null);
    assert.equal(fs.existsSync(path.join(paths.protonDir, 'GE-Proton11-20')), false);

    const last = removeProton(paths, 'GE-Proton11-19');
    assert.equal(last.newDefault, null);
    assert.equal(loadConfig(paths).defaultProton, null);

    fakeInstalledRuntime(paths, 'GE-Proton11-20', '11-20');
    const chosen = setDefaultProton(paths, '11-20');
    assert.equal(chosen.tag, 'GE-Proton11-20');
    assert.equal(chosen.changed, true);
    assert.equal(loadConfig(paths).defaultProton, 'GE-Proton11-20');
    const again = setDefaultProton(paths, 'GE-Proton11-20');
    assert.equal(again.changed, false);
    assert.throws(() => setDefaultProton(paths, 'does-not-exist'), /not installed/);
  });
});
