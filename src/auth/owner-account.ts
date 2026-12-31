import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { asOwner } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { accountStays } from '../account/first-workspace.ts';
import { OperationError } from '../ops/errors.ts';
import { NO_ADDRESS, PASSWORD_ACCOUNT } from './admission.ts';
import { consumeSetupCode, lockSetupCodes } from './setup-codes.ts';

/**
 * The one account with a password, the owner's: made once, and given a new password when the
 * old one is lost. Both need a code from the terminal, and use it up in the same transaction,
 * so whoever comes second finds the work done. Hashing is the session library's; what is
 * written here is a row in its shape.
 */
export type AccountRefusal = 'bad_code' | 'already_set_up' | 'not_set_up' | 'other_address_known';

class Refused extends Error {
  readonly reason: AccountRefusal;
  constructor(reason: AccountRefusal) {
    super(reason);
    this.reason = reason;
  }
}
/** The transaction is rolled back when it ends in a refusal, so a code is only used up by what it was for. */
const refusalOf = (error: unknown): AccountRefusal => {
  if (error instanceof Refused) return error.reason;
  throw error;
};

const ownerOf = async (db: Pick<pg.Pool, 'query'>): Promise<string | undefined> => (await db.query<{ user_id: string }>('SELECT user_id FROM model_me.owner')).rows[0]?.user_id;
const personWith = async (db: Pick<pg.Pool, 'query'>, email: string): Promise<string | undefined> =>
  (await db.query<{ id: string }>('SELECT "id" FROM model_me_auth."user" WHERE "email" = $1', [email])).rows[0]?.id;

/** The owner's address, once they have a password. */
export async function ownerWithPassword(db: Pick<pg.Pool, 'query'>): Promise<string | undefined> {
  return (await db.query<{ email: string }>(
    `SELECT u."email" FROM model_me.owner o JOIN model_me_auth."user" u ON u."id" = o.user_id
       JOIN model_me_auth."account" a ON a."userId" = u."id" AND a."providerId" = $1`,
    [PASSWORD_ACCOUNT],
  )).rows[0]?.email;
}

export interface NewOwner {
  setupCode: string;
  email: string;
  passwordHash: string;
  /** Whether somebody with this address and these connected accounts gets in with a provider. */
  getsIn: (email: string, connected: readonly string[]) => boolean;
}

/**
 * Gives the owner an address and a password. The owner is, in this order: the one there is, from
 * before there were passwords; whoever has the address already, from signing in with Google or
 * GitHub; or somebody new. If there are both of the first two, they are one person from now on.
 *
 * No library may be left behind. So an owner with an address of their own keeps it, and an address
 * that nobody has is taken only if everybody else who is here still gets in afterwards.
 */
export async function createOwnerAccount(pool: pg.Pool, { setupCode, email, passwordHash, getsIn }: NewOwner): Promise<AccountRefusal | null> {
  const owner = await ownerOf(pool);
  const id = owner ?? (await personWith(pool, email)) ?? randomBytes(24).toString('base64url');
  return asOwner(pool, id, async (tx) => {
    // From here on nobody else makes an account or a code.
    await lockSetupCodes(tx);
    if ((await ownerWithPassword(tx)) !== undefined) throw new Refused('already_set_up');
    if (!(await consumeSetupCode(tx, setupCode))) throw new Refused('bad_code');
    const own = owner === undefined ? undefined : await addressOf(tx, owner);
    if (own !== undefined && own !== NO_ADDRESS && own !== email) throw new Refused('other_address_known');
    const known = await personWith(tx, email);
    if (known === undefined && !(await othersGetIn(tx, id, getsIn))) throw new Refused('other_address_known');
    if (owner === undefined) await becomeOwner(tx, id, email);
    else if (known !== undefined && known !== owner) await joinPerson(tx, id, known);
    await tx.query(`UPDATE model_me_auth."user" SET "email" = $2, "emailVerified" = true, "updatedAt" = now() WHERE "id" = $1`, [id, email]);
    await tx.query(
      `INSERT INTO model_me_auth."account" ("id", "accountId", "providerId", "userId", "password", "updatedAt") VALUES ($1, $2, $3, $2, $4, now())`,
      [randomBytes(24).toString('base64url'), id, PASSWORD_ACCOUNT, passwordHash],
    );
    // A session begun with a setup code alone would otherwise open the account again.
    await endSessions(tx, id);
    return null;
  }).catch(refusalOf);
}

const addressOf = async (tx: Tx, id: string): Promise<string | undefined> => (await tx.query<{ email: string }>('SELECT "email" FROM model_me_auth."user" WHERE "id" = $1', [id])).rows[0]?.email;
const othersGetIn = async (tx: Tx, id: string, getsIn: NewOwner['getsIn']): Promise<boolean> =>
  (await tx.query<{ email: string; connected: string[] }>(
    'SELECT u."email", ARRAY(SELECT a."providerId" FROM model_me_auth."account" a WHERE a."userId" = u."id") AS connected FROM model_me_auth."user" u WHERE u."id" <> $1',
    [id],
  )).rows.every((other) => getsIn(other.email, other.connected));

async function becomeOwner(tx: Tx, id: string, email: string): Promise<void> {
  await tx.query(`INSERT INTO model_me_auth."user" ("id", "name", "email", "emailVerified") VALUES ($1, 'Owner', $2, true) ON CONFLICT ("id") DO NOTHING`, [id, email]);
  await tx.query('INSERT INTO model_me.owner (user_id) VALUES ($1)', [id]);
}

/** Everything of the other person becomes the owner's: ways to sign in, workspaces, agents. */
async function joinPerson(tx: Tx, owner: string, other: string): Promise<void> {
  // Workspaces change hands here, so neither of the two may be on their way out.
  for (const id of [owner, other].sort()) if (!(await accountStays(tx, id))) throw new OperationError('account_closing');
  await tx.query("SELECT set_config('model_me.joining_owner_id', $1, true)", [other]);
  await tx.query('UPDATE model_me.workspaces SET owner_user_id = model_me.current_owner() WHERE owner_user_id = model_me.joining_owner()');
  await tx.query("SELECT set_config('model_me.joining_owner_id', '', true)");
  for (const table of ['account', 'oauthClient', 'oauthRefreshToken', 'oauthAccessToken', 'oauthConsent']) {
    await tx.query(`UPDATE model_me_auth."${table}" SET "userId" = $1 WHERE "userId" = $2`, [owner, other]);
  }
  await tx.query('DELETE FROM model_me_auth."user" WHERE "id" = $1', [other]);
}

const endSessions = async (tx: Tx, userId: string): Promise<void> => { await tx.query('DELETE FROM model_me_auth."session" WHERE "userId" = $1', [userId]); };

/** Sets a new password and ends every browser session of the owner. Agents have credentials of their own and stay. */
export async function resetOwnerPassword(pool: pg.Pool, { setupCode, passwordHash }: Pick<NewOwner, 'setupCode' | 'passwordHash'>): Promise<AccountRefusal | null> {
  const owner = await ownerOf(pool);
  if (owner === undefined) return 'not_set_up';
  return asOwner(pool, owner, async (tx) => {
    await lockSetupCodes(tx);
    if ((await ownerWithPassword(tx)) === undefined) throw new Refused('not_set_up');
    if (!(await consumeSetupCode(tx, setupCode))) throw new Refused('bad_code');
    await tx.query('UPDATE model_me_auth."account" SET "password" = $2, "updatedAt" = now() WHERE "userId" = $1 AND "providerId" = $3', [owner, passwordHash, PASSWORD_ACCOUNT]);
    await endSessions(tx, owner);
    return null;
  }).catch(refusalOf);
}
