import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import pg from 'pg';
import type { DatabaseConnection } from '../config/index.ts';
import { APP_ROLE } from '../config/index.ts';
import type { BACKUP_ROLE } from '../backup/settings.ts';
import { ClassifiedError } from '../diagnostics.ts';
import { MigrationError, withSession } from './migrations.ts';
import type { ConnectionLimits } from './migrations.ts';

/**
 * PostgreSQL's stored form of a SCRAM-SHA-256 password. Sending this instead of the password
 * means the password itself never appears in a statement, and so never in a server log.
 */
export function scramVerifier(password: string, salt: Buffer = randomBytes(16), iterations = 4096): string {
  const salted = pbkdf2Sync(password.normalize('NFKC'), salt, iterations, 32, 'sha256');
  const clientKey = createHmac('sha256', salted).update('Client Key').digest();
  const storedKey = createHash('sha256').update(clientKey).digest();
  const serverKey = createHmac('sha256', salted).update('Server Key').digest();
  return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

/**
 * Lets the application role log in with the given password. Run by the migrate command, as
 * the database owner, after the migrations that create the role, within the same limits. It
 * refuses to proceed if the role could bypass row level security.
 *
 * Neon refuses a password that is already hashed. There, and only there (its servers have
 * the role neon_superuser), the password itself is sent, and only over an encrypted
 * connection. Every failure is `app_role_failed`, whose cause never carries the password.
 */
export async function provisionAppRole(connection: DatabaseConnection, password: string, limits: ConnectionLimits = {}): Promise<void> {
  await provisionRole(APP_ROLE, connection, password, limits);
}

/** The same for either role of ours. `prepare` runs first, as the database owner. */
export async function provisionRole(name: typeof APP_ROLE | typeof BACKUP_ROLE, connection: DatabaseConnection, password: string, limits: ConnectionLimits, prepare?: (client: pg.Client) => Promise<void>): Promise<void> {
  await withSession(connection, limits, async ({ client }) => {
    await prepare?.(client);
    const role = (await client.query<{ unsafe: boolean; neon: boolean }>(
      `SELECT rolsuper OR rolbypassrls AS unsafe, EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'neon_superuser') AS neon
         FROM pg_catalog.pg_roles WHERE rolname = $1`,
      [name],
    )).rows[0];
    if (!role) throw new ClassifiedError('role_missing');
    if (role.unsafe) throw new ClassifiedError('role_can_bypass_row_security');
    // Seen from this end on purpose: Neon's proxy ends the encryption, so the server itself reports none.
    if (role.neon && !isEncrypted(client)) throw new ClassifiedError('unencrypted_connection');
    // A role attribute cannot be a bind parameter, so the value is quoted as a literal.
    await client.query(`ALTER ROLE ${name} LOGIN PASSWORD ${pg.escapeLiteral(role.neon ? password : scramVerifier(password))}`);
  }).catch((error: unknown) => {
    throw new MigrationError(name === APP_ROLE ? 'app_role_failed' : 'backup_role_failed', undefined, { cause: withoutText(error instanceof MigrationError ? error.cause : error) });
  });
}

function isEncrypted(client: pg.Client): boolean {
  // Only a TLS socket has this property, and there it is always true.
  return (client as unknown as { connection: { stream: { encrypted?: boolean } } }).connection.stream.encrypted === true;
}

/** A server error reduced to its SQLSTATE: its text could quote the statement it is about. */
function withoutText(error: unknown): unknown {
  if (!(error instanceof pg.DatabaseError)) return error;
  const bare = new pg.DatabaseError('app_role_failed', 0, 'error');
  bare.code = error.code;
  return bare;
}
