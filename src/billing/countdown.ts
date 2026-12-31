import type * as z from 'zod';
import { enterWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import type { planPage } from './schemas.ts';
import { storageOf } from './terms.ts';
import type { PlanStatus } from './terms.ts';

/**
 * The days between the end of a trial or plan and the deletion of what it left behind (decision 0032). What is written down
 * here is made in one place, the reading of Stripe (plans.ts), in the same transaction as the copy of what Stripe said. What
 * is done with it, the mails and the deleting, is in after-plan.ts.
 */
type Queries = Pick<Tx, 'query'>;
export const KEEP_DAYS = 30;
export const WARN_DAYS = 7;
/** In hours, because a day of an interval is not always 24 of them where clocks are changed. */
export const KEPT = `interval '${KEEP_DAYS * 24} hours'`;
export const WARNED = `interval '${WARN_DAYS * 24} hours'`;
/** To the minute, as the mails say it, and never before the moment that is meant. */
export const toMinute = (moment: string): string => `(date_trunc('minute', ${moment}) + interval '1 minute')`;

/** The later mail names the day that counts, and was accepted seven days before it. For a query over file_countdowns `c`. */
export const WARNED_IN_TIME = `EXISTS (SELECT 1 FROM model_me.countdown_mails w WHERE w.user_id = c.user_id AND w.kind = 'week' AND w.says = c.delete_at AND w.accepted_at <= c.delete_at - ${WARNED})`;
export const IS_BLOCKED = 'EXISTS (SELECT 1 FROM model_me.account_blocks b WHERE b.user_id = $1 AND b.lifted_at IS NULL)';
export const IS_CLOSING = 'EXISTS (SELECT 1 FROM model_me.closings l WHERE l.user_id = $1 AND l.workspace_id IS NULL)';

/** Whoever changes whether somebody has a plan, is blocked, or loses files waits for this line. It is always locked first. */
export const lockPerson = async (tx: Queries): Promise<void> => { await tx.query('SELECT 1 FROM model_me_auth."user" WHERE "id" = model_me.current_owner() FOR NO KEY UPDATE'); };

export const workspacesOf = async (tx: Queries): Promise<string[]> =>
  (await tx.query<{ id: string }>('SELECT id FROM model_me.workspaces WHERE owner_user_id = model_me.current_owner() ORDER BY id')).rows.map((row) => row.id);

/**
 * Whether a workspace of this person is being deleted and is not gone yet. Nobody sees it any more (V0020), so it has to be asked for in the list of
 * closings. Until it is gone, with its files and its entry in the removal log, a backup could bring it back.
 */
export const isLeaving = async (tx: Queries): Promise<boolean> => (await tx.query('SELECT 1 FROM model_me.closings WHERE user_id = model_me.current_owner() AND workspace_id IS NOT NULL LIMIT 1')).rowCount === 1;

/** Whether there is anything a deletion would take: a file, a character, a scene or a project, or a workspace that is on its way out. */
export async function holdsAnything(tx: Queries): Promise<boolean> {
  let found = await isLeaving(tx);
  for (const id of await workspacesOf(tx)) {
    await enterWorkspace(tx, id);
    const { rows } = await tx.query<{ found: boolean }>("SELECT EXISTS (SELECT 1 FROM model_me.media WHERE status = 'ready') OR EXISTS (SELECT 1 FROM model_me.characters) OR EXISTS (SELECT 1 FROM model_me.scenes) OR EXISTS (SELECT 1 FROM model_me.projects) AS found");
    found ||= rows[0]?.found === true;
  }
  await enterWorkspace(tx, '');
  return found;
}

/**
 * After Stripe was read, in the transaction that writes down what it said. A plan ends the countdown completely. An end of access that
 * was not known before begins one. `endedAt` is null where Stripe knows of no end: then nothing begins, and what is there stands still.
 */
export async function noteAccess(tx: Tx, userId: string, status: PlanStatus | null, endedAt: Date | null): Promise<void> {
  if (storageOf(status) !== null || status === 'unpaid' || status === 'paused') {
    await tx.query('DELETE FROM model_me.file_countdowns WHERE user_id = $1', [userId]);
    return;
  }
  // A first payment is being processed. It may still fail, so the countdown stays, and nothing is deleted meanwhile (after-plan.ts).
  if (status === 'incomplete' || endedAt === null) return;
  if ((await tx.query('SELECT 1 FROM model_me.file_countdowns WHERE user_id = $1 AND ended_at = $2 FOR UPDATE', [userId, endedAt])).rowCount === 1) return;
  // What a blocked account holds waits for the operator, and what a closed one holds goes with it.
  if ((await tx.query<{ out: boolean }>(`SELECT ${IS_BLOCKED} OR ${IS_CLOSING} AS out`, [userId])).rows[0]?.out !== false) return;
  await tx.query('DELETE FROM model_me.file_countdowns WHERE user_id = $1', [userId]);
  if (!(await holdsAnything(tx))) return;
  // Counted from the end, or from the day a block was lifted. If that was noticed late, for example because the setting was off, the person
  // still gets all of the days from now on.
  await tx.query(
    `INSERT INTO model_me.file_countdowns (user_id, ended_at, delete_at)
     SELECT $1, $2, ${toMinute(`CASE WHEN since > now() - ${WARNED} THEN since ELSE now() END + ${KEPT}`)}
       FROM (SELECT GREATEST($2::timestamptz, (SELECT max(lifted_at) FROM model_me.account_blocks WHERE user_id = $1)) AS since) s`,
    [userId, endedAt],
  );
  await tx.query(
    "INSERT INTO model_me.countdown_mails (user_id, kind, id, says, next_try_at) SELECT user_id, 'begun', replace(gen_random_uuid()::text, '-', ''), delete_at, now() FROM model_me.file_countdowns WHERE user_id = $1",
    [userId],
  );
}

/** Whether a deletion is under way, or was finished and the person has not seen it yet. Then what a page shows about a plan is not all there is to know. */
export async function deletionOf(tx: Tx): Promise<'under_way' | 'not_seen' | null> {
  const row = (await tx.query<{ finished: boolean; shown: boolean }>(
    'SELECT finished_at IS NOT NULL AS finished, shown_at IS NOT NULL AS shown FROM model_me.file_countdowns WHERE user_id = model_me.current_owner() AND erasing_at IS NOT NULL',
  )).rows[0];
  if (!row) return null;
  if (!row.finished) return 'under_way';
  return row.shown ? null : 'not_seen';
}

type Shown = NonNullable<z.input<typeof planPage>['afterPlan']>;
interface Times { delete_at: Date; erasing_at: Date | null; finished_at: Date | null }
const OF_THE_LAST_END = 'user_id = model_me.current_owner() AND ended_at = (SELECT access_ended_at FROM model_me.billing_accounts a WHERE a.user_id = c.user_id)';
/** For the plan page. Notes that the person has seen that it is done. */
export async function shownOf(tx: Tx): Promise<Shown> {
  return said((await tx.query<Times>(
    `UPDATE model_me.file_countdowns c SET shown_at = CASE WHEN finished_at IS NULL THEN NULL ELSE COALESCE(shown_at, now()) END WHERE ${OF_THE_LAST_END} RETURNING delete_at, erasing_at, finished_at`,
  )).rows[0]);
}
/** For the library page, from the first piece that was deleted on. Reads only: that somebody saw it there does not sell them a plan on an older page. */
export async function goneOf(tx: Tx): Promise<Shown | null> {
  const row = (await tx.query<Times>(`SELECT delete_at, erasing_at, finished_at FROM model_me.file_countdowns c WHERE erasing_at IS NOT NULL AND ${OF_THE_LAST_END}`)).rows[0];
  return row ? said(row) : null;
}
function said(row: Times | undefined): Shown {
  const files = !row ? null
    : row.finished_at ? { state: 'deleted' as const, at: row.finished_at.toISOString() }
      : row.erasing_at ? { state: 'being_deleted' as const, at: row.erasing_at.toISOString() }
        : { state: 'kept' as const, at: row.delete_at.toISOString() };
  return { keepDays: KEEP_DAYS, files };
}

interface Listed {
  holds: boolean; leaving: boolean; email: string; status: PlanStatus | null; access_ended_at: Date | null; restored: boolean; bytes: string; blocked: boolean; closing: boolean;
  ended_at: Date | null; delete_at: Date | null; erasing_at: Date | null; finished_at: Date | null; due: boolean | null;
  begun: Date | null; week: Date | null; week_tries: number | null; warned: boolean | null;
}
/** For the operator: whose files are due, when, and what stands in the way. Reads only. `on`: whether this installation deletes. */
export async function listCountdowns(db: Queries, on: boolean): Promise<string[]> {
  const people = (await db.query<{ user_id: string }>('SELECT user_id FROM model_me.billing_customers ORDER BY user_id')).rows;
  const found: Listed[] = [];
  for (const { user_id: userId } of people) {
    await db.query('BEGIN READ ONLY');
    try {
      // A workspace that is being deleted counts as well: it is not gone yet.
      await db.query("SELECT set_config('model_me.owner_id', $1, true), set_config('model_me.closing', 'on', true)", [userId]);
      const { rows } = await db.query<Omit<Listed, 'holds' | 'leaving'>>(
        `SELECT u."email", a.status, a.access_ended_at, a.restored_at IS NOT NULL AS restored, (SELECT coalesce(sum(bytes), 0) FROM model_me.storage_used)::text AS bytes, ${IS_BLOCKED} AS blocked, ${IS_CLOSING} AS closing,
                c.ended_at, c.delete_at, c.erasing_at, c.finished_at, c.delete_at <= now() AS due, b.accepted_at AS begun, w.accepted_at AS week, w.attempts AS week_tries, ${WARNED_IN_TIME} AS warned
           FROM model_me_auth."user" u JOIN model_me.billing_accounts a ON a.user_id = u."id" LEFT JOIN model_me.file_countdowns c ON c.user_id = u."id"
           LEFT JOIN model_me.countdown_mails b ON b.user_id = u."id" AND b.kind = 'begun' LEFT JOIN model_me.countdown_mails w ON w.user_id = u."id" AND w.kind = 'week'
          WHERE u."id" = $1 AND (a.access_ended_at IS NOT NULL OR c.user_id IS NOT NULL)`,
        [userId],
      );
      for (const row of rows) found.push({ ...row, holds: await holdsAnything(db), leaving: await isLeaving(db) });
    } finally {
      await db.query('ROLLBACK');
    }
  }
  const lines = [on ? `Files are deleted ${KEEP_DAYS} days after a trial or plan ended (DELETE_AFTER_PLAN=on). This list deletes nothing.` : 'Nothing is deleted here after a trial or plan ended (DELETE_AFTER_PLAN is not on). This is whom it would be about.'];
  const order = (row: Listed): number => (row.delete_at ?? row.access_ended_at)?.getTime() ?? 0;
  const said = found.filter((row) => row.delete_at !== null || row.holds).sort((a, b) => order(a) - order(b));
  if (said.length === 0) lines.push('Nobody.');
  for (const row of said) {
    const size = `${(Number(row.bytes) / 1e9).toFixed(2)} GB`;
    const ended = `ended ${(row.access_ended_at ?? row.ended_at)?.toISOString() ?? 'on a day Stripe does not say'}`;
    lines.push(`${row.finished_at ? `deleted ${row.finished_at.toISOString()}` : row.delete_at ? `${row.due ? 'due since' : 'not before'} ${row.delete_at.toISOString()}` : 'no date'}  ${size}  ${ended}  ${stateOf(row, on)}  ${row.email}`);
  }
  return lines;
}
const stateOf = (row: Listed, on: boolean): string => {
  if (row.finished_at) return 'finished';
  if (row.closing) return 'the account is being closed';
  if (row.blocked) return 'blocked: kept until the operator decides';
  if (row.restored) return 'waits: Stripe was not read again since the restore';
  if (row.status === 'incomplete') return 'waits: a first payment is being processed';
  if (row.access_ended_at === null) return 'waits: Stripe says nothing of an end now';
  if (row.delete_at === null) return on ? 'gets a date when Stripe is read next, within a day' : `would get a date, and ${KEEP_DAYS} days from then on`;
  if (row.erasing_at) return `being deleted since ${row.erasing_at.toISOString()}${row.leaving ? ', waits for a workspace that the person deleted' : ''}`;
  const mails = [row.begun ? `first mail accepted ${row.begun.toISOString()}` : 'first mail not accepted', row.week ? `last mail accepted ${row.week.toISOString()}` : row.week_tries === null ? 'last mail not due yet' : `last mail NOT accepted, tries: ${row.week_tries}`];
  return `${mails.join(', ')}${row.due ? (row.warned ? ', deleted at the next look unless Stripe says otherwise' : ', waits for the last mail, and the date moves') : ''}`;
};
