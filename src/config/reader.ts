import { readFileSync } from 'node:fs';
import { ConfigError } from './errors.ts';

export interface LoadConfigOptions {
  readSecretFile?: (path: string) => string;
}

export interface Reader {
  problems: Set<string>;
  get: (name: string) => string | undefined;
  integer: (name: string, fallback: number, min: number, max: number) => number;
  secretFile: (name: string) => string | undefined;
}

/** Reads settings and collects the names, never the values, of those that are wrong. */
export function reader(env: NodeJS.ProcessEnv, options: LoadConfigOptions): Reader {
  const problems = new Set<string>();
  const readSecretFile = options.readSecretFile ?? ((path: string) => readFileSync(path, 'utf8'));
  const get = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value === undefined || value === '' ? undefined : value;
  };
  const integer = (name: string, fallback: number, min: number, max: number): number => {
    const raw = get(name);
    if (raw === undefined) return fallback;
    const value = /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      problems.add(name);
      return fallback;
    }
    return value;
  };
  /** The content of the file a `*_FILE` setting names, without its final newline. Undefined when unset. */
  const secretFile = (name: string): string | undefined => {
    const path = get(name);
    if (path === undefined) return undefined;
    try {
      const value = readSecretFile(path).replace(/\r?\n$/, '');
      if (value === '') throw new Error('empty');
      return value;
    } catch {
      problems.add(name);
      return undefined;
    }
  };
  return { problems, get, integer, secretFile };
}

export function throwIfInvalid(problems: Set<string>): void {
  if (problems.size > 0) throw new ConfigError('invalid_configuration', [...problems].sort());
}
