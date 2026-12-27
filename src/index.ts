#!/usr/bin/env node
import { main } from './cli.js';

/** Exit quietly when a downstream pipe (for example `| head`) closes early. */
function installPipeGuards(): void {
  const guard = (stream: NodeJS.WriteStream): void => {
    stream.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'EPIPE') process.exit(0);
      throw error;
    });
  };
  guard(process.stdout);
  guard(process.stderr);
}

installPipeGuards();

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`);
    process.exitCode = 1;
  });
