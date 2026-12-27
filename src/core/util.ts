import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LauncherError } from './errors.js';

export function expandHome(input: string, home: string = os.homedir()): string {
  if (input === '~') return home;
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(home, input.slice(2));
  }
  return input;
}

/**
 * Clean a path typed or pasted by a human. Handles drag-and-drop artefacts such as
 * surrounding quotes, backslash-escaped spaces and file:// URIs.
 */
export function cleanInputPath(raw: string, cwd: string = process.cwd()): string {
  let value = raw.trim();
  if (!value) return value;

  if (
    (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
    (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
  ) {
    value = value.slice(1, -1);
  }

  if (value.startsWith('file://')) {
    try {
      value = fileURLToPath(value);
    } catch {
      // Keep the original string and let the caller fail with a useful message.
    }
  }

  // Terminals often escape spaces in dropped paths: /home/me/My\ Games/foo.exe
  value = value.replace(/\\ /g, ' ');
  value = expandHome(value);
  return path.resolve(cwd, value);
}

export function slugify(input: string): string {
  const normalized = input
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
  let slug = normalized
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
  if (!slug) slug = 'game';
  return slug;
}

/** Turn a filename or folder name into a pleasant display name. */
export function prettifyName(input: string): string {
  let value = input.trim().replace(/\.exe$/i, '');
  if (!value) return 'Untitled Game';

  const hadSeparators = /[_.]/.test(value);
  value = value.replace(/[_]+/g, ' ').replace(/\s+/g, ' ').trim();

  const shouldTitleCase = hadSeparators || value === value.toLowerCase();
  if (shouldTitleCase) {
    value = value
      .split(' ')
      .map((word) => (word ? word[0]!.toUpperCase() + word.slice(1) : word))
      .join(' ');
  }
  return value.slice(0, 80);
}

export function formatBytes(bytes: number, space = true): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return `0${space ? ' ' : ''}B`;
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  const digits = unit === 0 ? 0 : value >= 100 ? 0 : 1;
  return `${value.toFixed(digits)}${space ? ' ' : ''}${units[unit]}`;
}

export function formatPlaytime(totalSeconds: number): string {
  const seconds = Math.max(0, Math.round(totalSeconds));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const remMinutes = minutes % 60;
  if (hours < 24) return remMinutes ? `${hours}h ${remMinutes}m` : `${hours}h`;
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours ? `${days}d ${remHours}h` : `${days}d`;
}

export function formatElapsed(ms: number): string {
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`;
  return formatPlaytime(ms / 1000);
}

export function formatDate(iso: string | null | undefined): string {
  if (!iso) return '—';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '—';
  return new Intl.DateTimeFormat('en', { month: 'short', day: 'numeric', year: 'numeric' }).format(date);
}

export function relativeTime(iso: string | null | undefined, now: number = Date.now()): string {
  if (!iso) return 'never';
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return 'never';
  const diff = now - time;
  if (diff < 0) return 'just now';
  const seconds = Math.floor(diff / 1000);
  if (seconds < 45) return 'just now';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 14) return `${days}d ago`;
  return formatDate(iso);
}

export function writeJsonAtomic(file: string, value: unknown): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(value, null, 2)}\n`, 'utf8');
  fs.renameSync(tmp, file);
}

export function readJsonFile<T>(file: string, label: string): T {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    throw new LauncherError(`Could not read ${label} at ${file}.`, {
      hint: error instanceof Error ? error.message : undefined,
    });
  }
  try {
    return JSON.parse(raw) as T;
  } catch {
    throw new LauncherError(`${label} is not valid JSON: ${file}`, {
      hint: 'Fix or remove the file, then run the command again.',
    });
  }
}

export function sha512(text: string | Buffer): string {
  return createHash('sha512').update(text).digest('hex');
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function uniqueStrings(values: Iterable<string>): string[] {
  return [...new Set(values)];
}

/** Sort GE-Proton tags newest-first using their trailing numeric components. */
export function compareProtonTags(a: string, b: string): number {
  const extract = (tag: string): number[] => {
    // GE-Proton11-20 -> [11, 20], GE-Proton9-20 -> [9, 20], GE-Proton10-25.1 -> [10, 25, 1]
    const match = tag.match(/(\d+(?:[.-]\d+)*)$/);
    if (!match) return [0];
    return match[1]!.split(/[.-]/).map((part) => Number.parseInt(part, 10) || 0);
  };
  const an = extract(a);
  const bn = extract(b);
  const length = Math.max(an.length, bn.length);
  for (let i = 0; i < length; i += 1) {
    const diff = (bn[i] ?? 0) - (an[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return b.localeCompare(a);
}

export function isDirectory(dir: string): boolean {
  try {
    return fs.statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

export function isFile(file: string): boolean {
  try {
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * Split a shell-like argument string into individual arguments. Supports single
 * quotes, double quotes, and backslash escapes, so `--args '--name "My Save"'` works.
 */
export function splitShellWords(input: string): string[] {
  const words: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let inWord = false;

  for (let i = 0; i < input.length; i += 1) {
    const char = input[i]!;
    if (quote === "'") {
      if (char === "'") quote = null;
      else current += char;
      inWord = true;
      continue;
    }
    if (quote === '"') {
      if (char === '"') {
        quote = null;
      } else if (char === '\\' && i + 1 < input.length && ['"', '\\', '$', '`'].includes(input[i + 1]!)) {
        current += input[i + 1]!;
        i += 1;
      } else {
        current += char;
      }
      inWord = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      inWord = true;
      continue;
    }
    if (char === '\\' && i + 1 < input.length) {
      current += input[i + 1]!;
      i += 1;
      inWord = true;
      continue;
    }
    if (/\s/.test(char)) {
      if (inWord) {
        words.push(current);
        current = '';
        inWord = false;
      }
      continue;
    }
    current += char;
    inWord = true;
  }

  if (quote) throw new LauncherError('Unterminated quote in arguments.', { hint: 'Close the quote and try again.' });
  if (inWord) words.push(current);
  return words;
}

/** Expand --args values (each may contain several shell-quoted arguments). */
export function expandArgValues(values: string[] | undefined): string[] {
  const result: string[] = [];
  for (const value of values ?? []) result.push(...splitShellWords(value));
  return result;
}
