#!/usr/bin/env node
/**
 * Build a self-contained `./openlauncher` executable.
 *
 * 1. esbuild bundles the TypeScript entry point into one CommonJS file.
 * 2. Node turns that bundle into a single executable application (SEA) blob.
 * 3. The current Node binary is copied next to the project and the blob is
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
const SEA_FUSE = 'NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2';

async function main() {
  const major = Number.parseInt(process.versions.node.split('.')[0] ?? '0', 10);
  if (major < 22) {
    throw new Error(`Node 22 or newer is required to build a SEA executable (found ${process.version}).`);
  }

  fs.rmSync(buildDir, { recursive: true, force: true });
  fs.mkdirSync(buildDir, { recursive: true });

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
        assets: {},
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
  fs.copyFileSync(process.execPath, outputPath);
  fs.chmodSync(outputPath, 0o755);
  // Inject into the fresh copy; previous builds are overwritten by the copy above.
  await inject(outputPath, 'NODE_SEA_BLOB', fs.readFileSync(seaBlobPath), {
    sentinelFuse: SEA_FUSE,
  });

  const bundleKiB = Math.round(fs.statSync(bundlePath).size / 1024);
  console.log(`Built ${path.relative(projectRoot, outputPath)} (bundle ${bundleKiB} KiB, Node ${process.version}).`);
}

main().catch((error) => {
  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));
  process.exitCode = 1;
});
