import { createHash, randomInt } from 'node:crypto';

/**
 * Owner setup codes: printed once by the setup command, valid fifteen minutes, usable once, to
 * make the owner's account or to set a new password for it (owner-account.ts).
 * Only the SHA-256 of a code is stored. Twenty characters of a 32-letter alphabet carry
 * 100 random bits.
 */
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
export const SETUP_CODE_TTL_MINUTES = 15;

interface Queryable {
  query: (sql: string, params?: unknown[]) => Promise<{ rowCount: number | null }>;
}

export function generateSetupCode(): string {
  const letters = Array.from({ length: 20 }, () => ALPHABET.charAt(randomInt(ALPHABET.length)));
  return [0, 5, 10, 15].map((start) => letters.slice(start, start + 5).join('')).join('-');
}

/** Case, spaces and hyphens do not matter, and the letters people confuse with digits are folded. */
function hashSetupCode(code: string): Buffer {
  const normal = code.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1');
  return createHash('sha256').update(normal).digest();
}

/** For the length of the transaction nobody else issues or uses a code. */
export const lockSetupCodes = async (db: Queryable): Promise<void> => { await db.query('LOCK TABLE model_me.setup_codes IN SHARE ROW EXCLUSIVE MODE'); };

/**
 * Issues a new code and withdraws every earlier one. The table is locked for the length of
 * the transaction, so commands that overlap take turns and at most one code is ever live.
 * `db` must be a single connection.
 */
export async function issueSetupCode(db: Queryable): Promise<string> {
  const code = generateSetupCode();
  await db.query('BEGIN');
  await lockSetupCodes(db);
  await db.query('DELETE FROM model_me.setup_codes');
  await db.query(`INSERT INTO model_me.setup_codes (code_hash, expires_at) VALUES ($1, now() + interval '${SETUP_CODE_TTL_MINUTES} minutes')`, [hashSetupCode(code)]);
  await db.query('COMMIT');
  return code;
}

const LIVE = 'code_hash = $1 AND consumed_at IS NULL AND expires_at > now()';

/** Whether this code would work now. It is not used up by asking. */
export async function isLiveSetupCode(db: Queryable, code: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM model_me.setup_codes WHERE ${LIVE}`, [hashSetupCode(code)])).rowCount === 1;
}

/** True exactly once per valid code: the same statement that checks it also uses it up. */
export async function consumeSetupCode(db: Queryable, code: string): Promise<boolean> {
  return (await db.query(`UPDATE model_me.setup_codes SET consumed_at = now() WHERE ${LIVE}`, [hashSetupCode(code)])).rowCount === 1;
}
