#!/usr/bin/env node
/**
 * Build a self-contained `./openlauncher` executable.
 *
 * 1. The small GTK3/Cairo/Pango window host is compiled from native/window.c.
 * 2. esbuild bundles the TypeScript entry point into one CommonJS file.
 * 3. Node turns that bundle (plus the window host asset) into a SEA blob.
 * 4. The current Node binary is copied next to the project and the blob is
 *    injected with postject. The result runs without Node or npm installed.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { inject } from 'postject';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const buildDir = path.join(projectRoot, 'build');
const bundlePath = path.join(buildDir, 'openlauncher.cjs');
const seaConfigPath = path.join(buildDir, 'sea-config.json');
const seaBlobPath = path.join(buildDir, 'sea-prep.blob');
const outputPath = path.join(projectRoot, 'openlauncher');
const helperSourcePath = path.join(projectRoot, 'native', 'window.c');
const helperPath = path.join(buildDir, 'openlauncher-window');
const renderScriptPath = path.join(projectRoot, 'scripts', 'render_ascii.py');
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

function pkgConfig(args) {
  const result = spawnSync('pkg-config', args, { cwd: projectRoot, encoding: 'utf8' });
  if (result.error || result.status !== 0) {
    const detail = result.error?.message ?? (result.stderr || result.stdout || '').trim();
    throw new Error(
      `GTK 3 development files are required to build the window host (pkg-config gtk+-3.0 cairo pangocairo).${detail ? ` ${detail}` : ''}`,
    );
  }
  return result.stdout.trim().split(/\s+/).filter(Boolean);
}

function buildWindowHelper() {
  console.log('Building the GTK window host...');
  const compiler = process.env.CC || 'cc';
  const args = [
    '-O2',
    '-std=c11',
    '-Wall',
    '-Wextra',
    '-Wno-deprecated-declarations',
    '-o',
    helperPath,
    helperSourcePath,
    ...pkgConfig(['--cflags', 'gtk+-3.0', 'cairo', 'pangocairo']),
    ...pkgConfig(['--libs', 'gtk+-3.0', 'cairo', 'pangocairo']),
    '-lutil',
  ];
  const compiled = spawnSync(compiler, args, { cwd: projectRoot, stdio: 'inherit' });
  if (compiled.error) throw new Error(`Could not run C compiler "${compiler}": ${compiled.error.message}`);
  if (compiled.status !== 0) {
    throw new Error(`Window host compilation failed (exit ${compiled.status ?? 'signal'}).`);
  }
  const selfTest = spawnSync(helperPath, ['--self-test'], { cwd: projectRoot, encoding: 'utf8' });
  if (selfTest.error) throw selfTest.error;
  if (selfTest.status !== 0) {
    throw new Error(`Window host self-test failed:\n${selfTest.stdout}${selfTest.stderr}`);
  }
  console.log(`Built window host (${Math.round(fs.statSync(helperPath).size / 1024)} KiB).`);
  return helperPath;
}

async function main() {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  if (major < 22) {
    throw new Error(`Node 22 or newer is required to build a SEA executable (found ${process.version}).`);
  }

  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.mkdirSync(buildDir, { recursive: true });

  const windowHelper = buildWindowHelper();

  console.log('Bundling TypeScript with esbuild...');
  await build({
    absWorkingDir: projectRoot,
    entryPoints: [path.join(projectRoot, 'src', 'index.ts')],
    outfile: bundlePath,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    minify: false,
    keepNames: true,
    legalComments: 'none',
    logLevel: 'warning',
  });

  fs.writeFileSync(
    seaConfigPath,
    `${JSON.stringify(
      {
        main: bundlePath,
        output: seaBlobPath,
        disableExperimentalSEAWarning: true,
        useSnapshot: false,
        useCodeCache: false,
        assets: {
          'openlauncher-window': windowHelper,
          'openlauncher-render-ascii': renderScriptPath,
        },
      },
      null,
      2,
    )}\n`,
  );

  console.log('Creating the Node SEA blob...');
  const blob = spawnSync(process.execPath, ['--experimental-sea-config', seaConfigPath], {
    cwd: projectRoot,
    stdio: 'inherit',
  });
  if (blob.error) throw blob.error;
  if (blob.status !== 0) throw new Error(`Node SEA blob generation failed (exit ${blob.status ?? 'signal'}).`);

  console.log('Preparing executable...');
  // Build into a sibling temp file and rename so a running OpenLauncher binary
  // never blocks the build with ETXTBSY and readers see an atomic swap.
  const tempOutputPath = `${outputPath}.tmp-${process.pid}`;
  try {
    fs.copyFileSync(process.execPath, tempOutputPath);
    fs.chmodSync(tempOutputPath, 0o755);
    // Inject into the fresh copy; previous builds are replaced by the rename below.
    await inject(tempOutputPath, 'NODE_SEA_BLOB', fs.readFileSync(seaBlobPath), {
      sentinelFuse: SEA_FUSE,
    });
    fs.renameSync(tempOutputPath, outputPath);
  } catch (error) {
    try {
      fs.rmSync(tempOutputPath, { force: true });
    } catch {
      // Ignore cleanup failures and surface the original build error.
    }
    throw error;
  }

  const bundleKiB = Math.round(fs.statSync(bundlePath).size / 1024);
  const helperKiB = Math.round(fs.statSync(windowHelper).size / 1024);
  const converterKiB = Math.max(1, Math.round(fs.statSync(renderScriptPath).size / 1024));
  console.log(
    `Built ${path.relative(projectRoot, outputPath)} (bundle ${bundleKiB} KiB, window host ${helperKiB} KiB, converter ${converterKiB} KiB, Node ${process.version}).`,
  );
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
