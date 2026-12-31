import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import type pg from 'pg';
import { getSchemaStatus } from '../db/migrations.ts';
import type { MigrationSet, SchemaStatus } from '../db/migrations.ts';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import { asProbe } from '../looks.ts';

export interface Readiness {
  database: 'ok' | 'unavailable';
  /** How the database schema relates to the migrations this build ships. */
  schema: SchemaStatus | 'unknown';
  /** Whether the local media volume is a present, writable directory. */
  media: 'ok' | 'unavailable';
}

export const NOT_READY: Readiness = { database: 'unavailable', schema: 'unknown', media: 'unavailable' };

export function isReady(readiness: Readiness): boolean {
  return readiness.database === 'ok' && readiness.schema === 'current' && readiness.media === 'ok';
}

/**
 * Wraps a readiness source so that a draining process reports not ready through every
 * consumer of it. `/readyz` and `service_status` both read this one function, so they
 * cannot disagree during shutdown.
 */
export function drainingReadiness(source: () => Promise<Readiness>, isDraining: () => boolean): () => Promise<Readiness> {
  return () => (isDraining() ? Promise.resolve(NOT_READY) : source());
}

export interface ReadinessProbeOptions {
  pool: pg.Pool;
  migrations: MigrationSet;
  mediaRoot: string;
  /** Overrides the directory check, for a file store that is not a local directory. */
  media?: (signal: AbortSignal) => Promise<boolean>;
  /**
   * When set, the database counts as unusable if the connected role is a superuser or may
   * bypass row level security: workspace isolation would then rest on nothing.
   */
  requireRestrictedRole?: boolean;
  logger: Logger;
  /**
   * When the database was asked last by anybody but this probe, on the clock of `performance.now`. With it, a good answer about the database that is newer
   * than that is believed for up to an hour while nobody uses it: a database that sleeps would be kept awake by being asked whether it is there (decision 0033).
   */
  lastAsked?: () => number;
  /** A settled result is reused for this long, so unauthenticated probes cannot stampede the database. */
  ttlMs?: number;
  /** Bound on the database query, and on how long any caller waits for an answer. */
  timeoutMs?: number;
}

/** This long after somebody used the database it counts as resting. */
const REST_AFTER_MS = 60_000;
const BELIEVED_FOR_MS = 60 * 60_000;

async function mediaStatus(root: string): Promise<Readiness['media']> {
  try {
    if (!(await stat(root)).isDirectory()) return 'unavailable';
    await access(root, constants.R_OK | constants.W_OK | constants.X_OK);
    return 'ok';
  } catch {
    return 'unavailable';
  }
}

/**
 * At most one probe is in flight, however many callers ask and however slow the database
 * is. Its result is shared, and reused for `ttlMs` counted from the moment it settled.
 *
 * The database work itself is bounded, not only the wait: the probe takes one pooled
 * connection (bounded by the pool's connect timeout), and if the query has not answered
 * within `timeoutMs` that connection is destroyed, which ends the query on the server. A
 * caller never waits longer than `timeoutMs`; if the work is still winding down it is told
 * what is known by then, with the rest unavailable, and no second probe starts until the
 * first has finished. Storage is checked at the same time, and its check is ended after
 * `timeoutMs` too.
 */
export function createReadinessProbe(options: ReadinessProbeOptions): () => Promise<Readiness> {
  const ttlMs = options.ttlMs ?? 1_000;
  const timeoutMs = options.timeoutMs ?? 2_000;
  let inFlight: Promise<Readiness> | undefined;
  let settled: { at: number; value: Readiness } | undefined;

  const schemaStatus = async (): Promise<SchemaStatus> => {
    const client = await options.pool.connect();
    let timer: NodeJS.Timeout | undefined;
    let failed = true;
    // A checked-out client reports a lost connection as an 'error' event as well as through
    // the failing query. Without a listener that event would crash the process.
    const onError = (): void => undefined;
    client.on('error', onError);
    try {
      const query = (async () => {
        if (options.requireRestrictedRole) {
          const role = await client.query<{ unsafe: boolean }>('SELECT rolsuper OR rolbypassrls AS unsafe FROM pg_catalog.pg_roles WHERE rolname = current_user');
          if (role.rows[0]?.unsafe !== false) {
            options.logger.error('db.role_can_bypass_row_security');
            throw new ClassifiedError('role_can_bypass_row_security');
          }
        }
        return getSchemaStatus(client, options.migrations);
      })();
      // If the timer wins, the query later rejects because its connection was destroyed.
      query.catch(() => undefined);
      const status = await Promise.race([
        query,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => { reject(new ClassifiedError('query_timeout')); }, timeoutMs);
        }),
      ]);
      failed = false;
      return status;
    } finally {
      clearTimeout(timer);
      // After any failure the connection is destroyed rather than returned to the pool, and
      // keeps its listener: closing it can still raise a late 'error'.
      if (!failed) client.off('error', onError);
      client.release(failed);
    }
  };

  const mediaNow = async (signal: AbortSignal): Promise<Readiness['media']> =>
    options.media ? ((await options.media(signal).catch(() => false)) ? 'ok' : 'unavailable') : mediaStatus(options.mediaRoot);

  /** When the database last was there with the right tables. */
  let goodAt = -Infinity;
  const isResting = (): boolean => {
    if (!options.lastAsked) return false;
    const [now, asked] = [performance.now(), options.lastAsked()];
    return now - asked >= REST_AFTER_MS && goodAt > asked && now - goodAt < BELIEVED_FOR_MS;
  };
  /** What the check in flight has found out so far. */
  let known: Readiness = NOT_READY;

  const probe = async (): Promise<Readiness> => {
    known = NOT_READY;
    const database = isResting() ? Promise.resolve().then(() => { known = { ...known, database: 'ok', schema: 'current' }; }) : asProbe(schemaStatus).then(
      (schema) => {
        known = { ...known, database: 'ok', schema };
        goodAt = schema === 'current' ? performance.now() : -Infinity;
      },
      (error: unknown) => {
        goodAt = -Infinity;
        options.logger.warn('readiness.database_unavailable', { ...diagnose(error) });
      },
    );
    const media = mediaNow(AbortSignal.timeout(timeoutMs)).then((status) => { known = { ...known, media: status }; });
    await Promise.all([database, media]);
    return known;
  };

  return () => {
    if (settled && performance.now() - settled.at < ttlMs) return Promise.resolve(settled.value);
    inFlight ??= probe().then((value) => {
      settled = { at: performance.now(), value };
      inFlight = undefined;
      return value;
    });
    const work = inFlight;
    return new Promise<Readiness>((resolve) => {
      const timer = setTimeout(() => { resolve(known); }, timeoutMs);
      void work.then((value) => {
        clearTimeout(timer);
        resolve(value);
      });
    });
  };
}
