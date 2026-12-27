/**
 * An error that is safe and useful to show directly to a user.
 * Anything thrown as a LauncherError is rendered without a stack trace.
 */
export class LauncherError extends Error {
  readonly hint?: string;
  readonly exitCode: number;

  constructor(message: string, options: { hint?: string; exitCode?: number } = {}) {
    super(message);
    this.name = 'LauncherError';
    this.hint = options.hint;
    this.exitCode = options.exitCode ?? 1;
  }
}

export function isLauncherError(error: unknown): error is LauncherError {
  return error instanceof LauncherError;
}

export function describeUnknownError(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}

/** Convert an unknown thrown value into a LauncherError with a clean message. */
export function toLauncherError(error: unknown, prefix?: string): LauncherError {
  if (isLauncherError(error)) return error;
  const message = describeUnknownError(error);
  return new LauncherError(prefix ? `${prefix}: ${message}` : message);
}
