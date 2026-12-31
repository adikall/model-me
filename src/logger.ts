export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

/**
 * Log fields are flat and primitive on purpose. An error object, a request, a header map or
 * a body cannot be passed: thrown values go through `diagnose` (src/diagnostics.ts), which
 * keeps only codes from closed vocabularies.
 */
export type LogFields = Record<string, string | number | boolean | readonly string[] | undefined>;

export interface Logger {
  debug(event: string, fields?: LogFields): void;
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  /** `cause` is the thrown value, for the optional error report's stack only. It is never written to the log. */
  error(event: string, fields?: LogFields, cause?: unknown): void;
}

/** One error line, as handed to the optional error report (src/monitoring/errors.ts). */
export interface ErrorRecord {
  event: string;
  fields: LogFields;
  cause: unknown;
}

const ORDER: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]+(?::[^\s/@]*)?@/gi;

/**
 * Removes credentials embedded in URLs. Applied to every line as a last line of defence;
 * the primary rule is that no free text from an error or a request is logged at all.
 */
export function redact(text: string): string {
  return text.replace(URL_CREDENTIALS, '$1[redacted]@');
}

export function createLogger(level: LogLevel, write: (line: string) => void = (line) => process.stdout.write(line), onError?: (record: ErrorRecord) => void): Logger {
  const emit = (at: LogLevel, event: string, fields: LogFields = {}): void => {
    if (ORDER[at] < ORDER[level]) return;
    const line = JSON.stringify({ time: new Date().toISOString(), level: at, event, ...fields });
    write(`${redact(line)}\n`);
  };
  return {
    debug: (event, fields) => { emit('debug', event, fields); },
    info: (event, fields) => { emit('info', event, fields); },
    warn: (event, fields) => { emit('warn', event, fields); },
    error: (event, fields = {}, cause) => {
      emit('error', event, fields);
      onError?.({ event, fields, cause });
    },
  };
}

export const silentLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
