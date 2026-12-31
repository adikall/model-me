import type pg from 'pg';
import { asOwner } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { newId } from '../ids.ts';
import { OperationError } from '../ops/errors.ts';

/** What a new person's first library is called. The start page suggests the same name. */
const FIRST_WORKSPACE = 'My characters';

/** For the length of the transaction nobody else makes a first workspace for this person. */
export async function lockFirstWorkspace(tx: Tx): Promise<void> {
  await tx.query(`SELECT pg_advisory_xact_lock(hashtextextended('model_me.admit:' || model_me.current_owner(), 0))`);
}

/**
 * Waits for a press that closes this account (account/close.ts), and holds the next one up until the
 * transaction ends. False when the account is being closed or is gone: then nothing new begins in it.
 */
export async function accountStays(tx: Tx, userId?: string): Promise<boolean> {
  const id = userId ?? null;
  const person = await tx.query('SELECT 1 FROM model_me_auth."user" WHERE "id" = coalesce($1, model_me.current_owner()) FOR NO KEY UPDATE', [id]);
  // A statement of its own, which sees what was committed while this one waited.
  return person.rowCount === 1 && (await tx.query('SELECT 1 FROM model_me.closings WHERE user_id = coalesce($1, model_me.current_owner()) AND workspace_id IS NULL', [id])).rowCount === 0;
}

/** Whether this person ever agreed to the texts. Whoever was invited before sign-up opened never was asked. */
export const hasAgreed = async (tx: Tx): Promise<boolean> =>
  (await tx.query('SELECT 1 FROM model_me_auth."user" WHERE "id" = model_me.current_owner() AND "agreedAt" IS NOT NULL')).rowCount === 1;

/**
 * Keeps what somebody who is here already agreed to, and when. The first answer stands. They came by invitation and make their
 * workspaces themselves, so it also says that no first one is due: agreeing must not make a library appear (giveFirstWorkspace below).
 */
export async function agreeOnce(tx: Tx, version: string): Promise<void> {
  await tx.query(
    'UPDATE model_me_auth."user" SET "agreedTo" = $1, "agreedAt" = now(), "firstWorkspaceAt" = COALESCE("firstWorkspaceAt", now()) WHERE "id" = model_me.current_owner() AND "agreedAt" IS NULL',
    [version],
  );
}

/** The only place where a workspace is made. Refused once the closing of the account was begun. */
export async function makeWorkspace(tx: Tx, name: string): Promise<string> {
  if (!(await accountStays(tx))) throw new OperationError('account_closing');
  const workspaceId = newId('wsp');
  await tx.query('INSERT INTO model_me.workspaces (id, owner_user_id, name) VALUES ($1, model_me.current_owner(), $2)', [workspaceId, name]);
  return workspaceId;
}

export const makeFirstWorkspace = (tx: Tx): Promise<string> => makeWorkspace(tx, FIRST_WORKSPACE);

/**
 * Gives somebody who signed up by themselves their first workspace, once. Asked at every sign-in, so
 * one that could not be made the first time is made the next, and one that was deleted stays deleted.
 * Null when there is nothing to do, which is always so for somebody who was invited.
 */
export function giveFirstWorkspace(pool: pg.Pool, userId: string): Promise<string | null> {
  return asOwner(pool, userId, async (tx) => {
    await lockFirstWorkspace(tx);
    if (!(await accountStays(tx))) return null;
    const due = await tx.query(
      `UPDATE model_me_auth."user" SET "firstWorkspaceAt" = now() WHERE "id" = model_me.current_owner() AND "agreedAt" IS NOT NULL AND "firstWorkspaceAt" IS NULL`,
    );
    if (due.rowCount !== 1 || (await tx.query('SELECT 1 FROM model_me.workspaces LIMIT 1')).rowCount !== 0) return null;
    return makeFirstWorkspace(tx);
  });
}
