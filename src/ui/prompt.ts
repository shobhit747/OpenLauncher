import readline from 'node:readline';
import { LauncherError } from '../core/errors.js';
import { t } from './theme.js';

/** Simple yes/no question used by destructive CLI subcommands on a normal terminal. */
export async function confirmCli(question: string): Promise<boolean> {
  if (!process.stdin.isTTY) return false;
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await new Promise<string>((resolve) => {
      let settled = false;
      const finish = (value: string): void => {
        if (settled) return;
        settled = true;
        resolve(value);
      };
      rl.once('SIGINT', () => finish(''));
      rl.once('close', () => finish(''));
      rl.question(`${t.yellow('?')} ${t.soft(question)} ${t.faint('[y/N]')} `, finish);
    });
    return /^(y|yes)$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

/** Ask for confirmation or demand --force when there is no terminal to ask on. */
export async function requireConfirmation(question: string, force: boolean, hint: string): Promise<boolean> {
  if (force) return true;
  if (!process.stdin.isTTY) {
    throw new LauncherError('Confirmation required in a non-interactive shell.', {
      hint: `Re-run with --force. ${hint}`,
    });
  }
  return confirmCli(question);
}
