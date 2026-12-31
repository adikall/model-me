import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { SentrySettings } from '../config/monitoring.ts';
import { issuedRequestIds } from '../http/context.ts';
import type { ErrorRecord } from '../logger.ts';
import { VERSION } from '../version.ts';
import { createOutbox } from './outbox.ts';
import type { DeliveryFailure } from './outbox.ts';

/**
 * Error reports to Sentry, off unless SENTRY_DSN is set.
 *
 * A report is made from an error line of the log and from nothing else. Nothing is hooked
 * and nothing is collected: `reportOf` writes every field there is, each one checked
 * against the form it must have. The list is in docs/wiki/decisions/0012-monitoring.md.
 */
export interface ErrorReporter {
  report: (record: ErrorRecord) => void;
  close: (withinMs: number) => Promise<void>;
}

/** The package root, one level above both `src/` and `dist/`. */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const FRAME = /^ {4}at (?:(?:async )?(.+?) (?:\[as [^\]]*\] )?\()?(?:async )?(?:file:\/\/)?(\/[^()]*):(\d+):\d+\)?$/;
const OWN_FILE = /^(?:src|dist)\/[A-Za-z0-9_./-]+\.[jt]s$/;
const FUNCTION = /^[A-Za-z0-9_$.<># ]{1,120}$/;

export interface Frame {
  filename: string;
  function?: string;
  lineno: number;
  in_app: true;
}

/** The stack as function, file inside this repository and line. Innermost last, as Sentry expects. */
export function ownFrames(error: unknown): Frame[] {
  if (!(error instanceof Error) || typeof error.stack !== 'string' || typeof error.message !== 'string') return [];
  // The stack text repeats the message, which could itself look like a frame. Only what follows it is read.
  const at = error.message === '' ? 0 : error.stack.lastIndexOf(`${error.message}\n`);
  if (at < 0) return [];
  const frames: Frame[] = [];
  for (const line of error.stack.slice(at + error.message.length).split('\n')) {
    const [, name, path, lineno] = FRAME.exec(line) ?? [];
    if (path === undefined || !path.startsWith(ROOT)) continue;
    const filename = path.slice(ROOT.length);
    if (!OWN_FILE.test(filename)) continue;
    frames.push({ filename, ...(name !== undefined && FUNCTION.test(name) ? { function: name } : {}), lineno: Number(lineno), in_app: true });
  }
  return frames.reverse();
}

const matching = (value: unknown, form: RegExp): string | undefined => (typeof value === 'string' && form.test(value) ? value : undefined);

/** Everything a report holds. There is no other place that adds to it. */
export function reportOf({ event, fields, cause }: ErrorRecord, settings: SentrySettings): Record<string, unknown> {
  const reason = matching(fields.reason, /^[A-Za-z_]{1,64}$/) ?? matching(fields.sqlState, /^[0-9A-Z]{5}$/) ?? matching(fields.code, /^[a-z_]{1,64}$/) ?? 'none';
  const operation = matching(fields.operation, /^[a-z][a-z0-9_]{0,63}$/);
  // A caller may choose the request ID, and could choose anything, even a key. Only one this service made is passed on.
  const requestId = typeof fields.requestId === 'string' && issuedRequestIds.has(fields.requestId) ? fields.requestId : undefined;
  const frames = ownFrames(cause);
  return {
    event_id: randomUUID().replaceAll('-', ''),
    timestamp: new Date().toISOString(),
    platform: 'node',
    level: event === 'process.fatal' ? 'fatal' : 'error',
    environment: settings.environment,
    release: settings.release ?? `model-me-core@${VERSION}`,
    // "never" tells Sentry not to add the address the report came from.
    sdk: { name: 'model-me-core', version: VERSION, settings: { infer_ip: 'never' } },
    fingerprint: [event, reason],
    tags: { reason, version: VERSION, ...(operation ? { operation } : {}), ...(requestId ? { request_id: requestId } : {}) },
    exception: { values: [{ type: event, value: reason, ...(frames.length > 0 ? { stacktrace: { frames } } : {}) }] },
  };
}

/** Agents retry through an outage. The same event and reason is reported once in this time; the log has every line. */
const REPEAT_AFTER_MS = 60_000;

export function createErrorReporter(settings: SentrySettings, onFailure: (failure: DeliveryFailure) => void, now: () => number = () => performance.now()): ErrorReporter {
  /** When each event and reason was last reported. Both come from fixed lists, so this stays small. */
  const reported = new Map<string, number>();
  const outbox = createOutbox<Record<string, unknown>>({
    url: settings.url,
    headers: {
      'content-type': 'application/x-sentry-envelope',
      'user-agent': `model-me-core/${VERSION}`,
      'x-sentry-auth': `Sentry sentry_version=7, sentry_client=model-me-core/${VERSION}, sentry_key=${settings.publicKey}`,
    },
    // One envelope holds one report.
    encode: ([report]) => `${JSON.stringify({ event_id: report?.event_id, sent_at: new Date().toISOString() })}\n{"type":"event"}\n${JSON.stringify(report)}\n`,
    limit: 100,
    batch: 1,
    delayMs: 0,
    onFailure,
  });
  return {
    report: (record) => {
      try {
        const report = reportOf(record, settings);
        const group = String(report.fingerprint);
        const at = now();
        if (at - (reported.get(group) ?? -Infinity) < REPEAT_AFTER_MS) return;
        reported.set(group, at);
        outbox.add(report);
      } catch {
        // A thrown value can be anything, also something that throws when it is read. The log line is already written.
      }
    },
    close: outbox.close,
  };
}
