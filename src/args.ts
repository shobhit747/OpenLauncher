import { LauncherError } from './core/errors.js';

export interface ArgSpec {
  /** Long option names that take no value. */
  booleans?: string[];
  /** Long option names that take exactly one value. */
  values?: string[];
  /** Long option names that take a value and may be repeated. */
  multi?: string[];
  /** Extra aliases without leading dashes, e.g. { n: 'name' }. */
  aliases?: Record<string, string>;
  /** Command path used in error hints, e.g. "games add". */
  command?: string;
}

export interface ParsedArgs {
  flags: Record<string, string | boolean | string[]>;
  positionals: string[];
  passthrough: string[];
  help: boolean;
}

export function parseArgs(tokens: string[], spec: ArgSpec = {}): ParsedArgs {
  const booleans = new Set(spec.booleans ?? []);
  const values = new Set(spec.values ?? []);
  const multi = new Set(spec.multi ?? []);
  const aliases = new Map<string, string>(Object.entries(spec.aliases ?? {}));
  aliases.set('h', 'help');

  const parsed: ParsedArgs = { flags: {}, positionals: [], passthrough: [], help: false };
  const commandHint = spec.command ? `openlauncher ${spec.command} --help` : 'openlauncher --help';

  const assignValue = (name: string, value: string): void => {
    if (multi.has(name)) {
      const existing = parsed.flags[name];
      const list = Array.isArray(existing) ? existing : [];
      list.push(value);
      parsed.flags[name] = list;
    } else {
      parsed.flags[name] = value;
    }
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]!;
    if (token === '--') {
      parsed.passthrough = tokens.slice(index + 1);
      break;
    }
    if (token === '-') {
      parsed.positionals.push(token);
      continue;
    }
    if (token === '-h' || token === '--help') {
      parsed.help = true;
      continue;
    }
    if (token.startsWith('--')) {
      const body = token.slice(2);
      const eq = body.indexOf('=');
      const rawName = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
      const name = aliases.get(rawName) ?? rawName;

      if (booleans.has(name)) {
        if (inlineValue !== undefined) {
          throw new LauncherError(`Option --${name} does not take a value.`, { hint: `Run "${commandHint}".` });
        }
        parsed.flags[name] = true;
        continue;
      }
      if (values.has(name) || multi.has(name)) {
        let value = inlineValue;
        if (value === undefined) {
          const next = tokens[index + 1];
          if (next === undefined) {
            throw new LauncherError(`Option --${name} needs a value.`, { hint: `Run "${commandHint}".` });
          }
          value = next;
          index += 1;
        }
        assignValue(name, value);
        continue;
      }
      throw new LauncherError(`Unknown option --${rawName}.`, { hint: `Run "${commandHint}" to see available options.` });
    }
    if (token.startsWith('-')) {
      const body = token.slice(1);
      const eq = body.indexOf('=');
      const rawName = eq >= 0 ? body.slice(0, eq) : body;
      const inlineValue = eq >= 0 ? body.slice(eq + 1) : undefined;
      const name = aliases.get(rawName);
      if (!name) {
        throw new LauncherError(`Unknown option -${rawName}.`, { hint: `Run "${commandHint}" to see available options.` });
      }
      if (booleans.has(name)) {
        if (inlineValue !== undefined) {
          throw new LauncherError(`Option -${rawName} does not take a value.`, { hint: `Run "${commandHint}".` });
        }
        parsed.flags[name] = true;
        continue;
      }
      if (values.has(name) || multi.has(name)) {
        let value = inlineValue;
        if (value === undefined) {
          const next = tokens[index + 1];
          if (next === undefined) {
            throw new LauncherError(`Option -${rawName} needs a value.`, { hint: `Run "${commandHint}".` });
          }
          value = next;
          index += 1;
        }
        assignValue(name, value);
        continue;
      }
    }
    parsed.positionals.push(token);
  }

  return parsed;
}

export function flagBool(parsed: ParsedArgs, name: string): boolean {
  return parsed.flags[name] === true;
}

export function flagString(parsed: ParsedArgs, name: string): string | undefined {
  const value = parsed.flags[name];
  return typeof value === 'string' ? value : undefined;
}

export function flagList(parsed: ParsedArgs, name: string): string[] | undefined {
  const value = parsed.flags[name];
  return Array.isArray(value) ? value : undefined;
}

export function hasFlag(parsed: ParsedArgs, name: string): boolean {
  return Object.prototype.hasOwnProperty.call(parsed.flags, name);
}
