import pg from 'pg';

/**
 * The only detail that may be taken from a thrown value and written to a log.
 *
 * A thrown value is arbitrary: its message, name, stack and properties can carry driver
 * text, SQL, file paths, host names, header or body values and credentials. None of that
 * is logged. `diagnose` reduces it to at most two values from closed vocabularies:
 *
 *   reason    a system error code from the allowlist below, or one of the fixed words this
 *             module assigns (`connect_timeout`, `query_timeout`, `connection_terminated`,
 *             `storage_refused`, `storage_timeout`, `stored_file_missing`,
 *             `role_can_bypass_row_security`, `role_missing`, `unencrypted_connection`,
 *             `sign_in_provider_timeout`, `closing_step_timeout`, `closing_lease_lost`,
 *             `removal_log_timeout`, `removal_log_not_set`, `stopping`, `billing_refused`, `billing_unavailable`,
 *             `mail_refused`, the words about backups below, `unclassified`)
 *   sqlState  PostgreSQL's five-character SQLSTATE, and only from a genuine server error
 *             reported by the driver (`pg.DatabaseError`), never from an arbitrary object
 *
 * A library may wrap the error that says what went wrong, so the causes of a thrown value
 * are looked at too, under the same rules.
 */
export interface SafeDiagnostic {
  reason?: string;
  sqlState?: string;
}

const SYSTEM_CODES = new Set([
  'EACCES', 'EADDRINUSE', 'EADDRNOTAVAIL', 'EAI_AGAIN', 'ECONNABORTED', 'ECONNREFUSED', 'ECONNRESET', 'EEXIST',
  'EHOSTUNREACH', 'EISDIR', 'EMFILE', 'ENETUNREACH', 'ENFILE', 'ENOENT', 'ENOSPC', 'ENOTDIR', 'ENOTFOUND', 'EPERM',
  'EPIPE', 'EROFS', 'ETIMEDOUT',
]);

/** Exact, constant messages the `pg` driver throws without a code. Matched whole, never logged. */
const DRIVER_CONDITIONS = new Map([
  ['timeout expired', 'connect_timeout'],
  ['timeout exceeded when trying to connect', 'connect_timeout'],
  ['Connection terminated due to connection timeout', 'connect_timeout'],
  ['Query read timeout', 'query_timeout'],
  ['Connection terminated unexpectedly', 'connection_terminated'],
  ['Connection terminated', 'connection_terminated'],
  ['Client has encountered a connection error and is not queryable', 'connection_terminated'],
]);

const SQLSTATE = /^[0-9A-Z]{5}$/;

/** What can be wrong with a backup or a restore. src/backup/words.ts says what each means and what to do. */
export type BackupReason =
  | 'backup_already_running'
  | 'backup_lock_lost'
  | 'backup_overdue'
  | 'backup_not_found'
  | 'backup_unfinished'
  | 'backup_damaged'
  | 'backup_key_wrong'
  | 'backup_from_newer_version'
  | 'backup_of_another_installation'
  | 'backup_files_missing'
  | 'backup_rows_hidden'
  | 'removal_log_missing'
  | 'removal_log_damaged'
  | 'restore_target_not_empty'
  | 'restore_unfinished'
  | 'interrupted';

/** A failure this codebase raises itself, with a reason that is safe to log by construction. */
export class ClassifiedError extends Error {
  readonly reason:
    | 'query_timeout'
    | 'connection_terminated'
    | 'storage_refused'
    | 'storage_timeout'
    /** The storage answered, and says a file the library has saved is not there. Trying again cannot help. */
    | 'stored_file_missing'
    | 'role_can_bypass_row_security'
    | 'role_missing'
    | 'unencrypted_connection'
    | 'sign_in_provider_timeout'
    /** Closing an account: something that has to come first took too long, or the process ended. */
    | 'closing_step_timeout'
    /** Or it took so long that another process has it now. */
    | 'closing_lease_lost'
    | 'removal_log_timeout'
    /** This database has begun a removal log, and this process has no settings for one. */
    | 'removal_log_not_set'
    | 'stopping'
    | 'billing_refused'
    | 'billing_unavailable'
    | 'mail_refused'
    | BackupReason;

  constructor(reason: ClassifiedError['reason'], options?: ErrorOptions) {
    super(reason, options);
    this.name = 'ClassifiedError';
    this.reason = reason;
  }
}

export function diagnose(error: unknown, depth = 0): SafeDiagnostic {
  if (error instanceof ClassifiedError) return { reason: error.reason };
  if (error instanceof pg.DatabaseError) {
    return typeof error.code === 'string' && SQLSTATE.test(error.code) ? { sqlState: error.code } : { reason: 'unclassified' };
  }
  if (error instanceof Error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string' && SYSTEM_CODES.has(code)) return { reason: code };
    const condition = DRIVER_CONDITIONS.get(error.message);
    if (condition) return { reason: condition };
    if (error.cause !== undefined && depth < 5) return diagnose(error.cause, depth + 1);
  }
  return { reason: 'unclassified' };
}
