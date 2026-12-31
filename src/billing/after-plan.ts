import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import type { RemovalOutbox } from '../backup/outbox.ts';
import { RateLimited } from '../auth/rate-limit.ts';
import { asOwner, enterWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { diagnose } from '../diagnostics.ts';
import { newId } from '../ids.ts';
import { removeNextProjects } from '../library/projects.ts';
import { forgetAnswers, removeOwners, removeReferences, turnIn } from '../library/store.ts';
import type { Logger } from '../logger.ts';
import type { MediaStore } from '../media/store.ts';
import { OperationError } from '../ops/errors.ts';
import type { SendMail } from '../quota/mail.ts';
import { holdsAnything, IS_BLOCKED, IS_CLOSING, isLeaving, lockPerson, toMinute, WARNED, WARNED_IN_TIME, WARN_DAYS, workspacesOf } from './countdown.ts';
import { CLOCK_MS } from './plans.ts';
import type { Certain, Plans } from './plans.ts';
import { dollars, PLAN } from './terms.ts';

/**
 * Warns whoever has no trial or plan any more, and deletes their files when the days are over (decision 0032).
 *
 * This erases for good, so everything here is built to rather not do it. The later mail has to be accepted by the mail
 * service seven days before the day it names; if it is not, the day moves. Directly before the first deletion Stripe is read again while
 * no plan can be started, and every piece that is deleted asks again, in its own transaction, whether that reading is still the last word.
 * An answer that is missing, a clock that is wrong, or anything heard from Stripe meanwhile means: not now.
 */
export interface AfterPlan {
  /** Sends what is due and deletes what is due, one person after the other. Never rejects. */
  look(signal: AbortSignal): Promise<void>;
  /** In how many milliseconds something is due next, as far as is written down. Null where nobody is waiting. */
  next(): Promise<number | null>;
}

/** The later mail is written this long before the seven days begin, so that a mail service that is away for a while moves no date. */
const LEAD = `(${WARNED} + interval '6 hours')`;
/** With less than this left of it, the day is moved at once. */
const LEAST_LEAD = `(${WARNED} + interval '1 hour')`;
/** The mail service remembers a key for 24 hours. After that the same key could send the mail twice. */
const KEY_HOLDS = "interval '23 hours'";
/** One process has a person to itself for this long, renewed with every piece (`busy_until`). So long it also takes until a deletion that was held up is tried again (`held_until`). */
const HELD = "interval '10 minutes'";
/** Where something else has to change first, it is asked about once in this time, so that nobody keeps a database awake for it that rests. */
const STANDS_STILL = "interval '1 hour'";
const BATCH = 200;
const PIECE = 500;
const REPORT_EVERY_MS = 60 * 60_000;

/** A time as the mails say it. In UTC, because nobody here knows the reader's clock. */
export const sayDate = (at: Date): string => `${at.toLocaleString('en-US', { dateStyle: 'long', timeStyle: 'short', timeZone: 'UTC' })} UTC`;
const sayDay = (at: Date): string => at.toLocaleString('en-US', { dateStyle: 'long', timeZone: 'UTC' });

/** Written from what is written down and from settings, so that a mail sent again is the same mail. */
export function countdownText(mail: { kind: 'begun' | 'week'; endedAt: Date; says: Date; moved: boolean }, site: string, taxAdded: boolean): { subject: string; text: string } {
  const { kind, endedAt, says, moved } = mail;
  const price = (cents: number): string => `${dollars(cents)}${taxAdded ? ' plus any tax' : ''}`;
  return {
    subject: kind === 'begun' ? `Your Model Me files are kept until ${sayDay(says)}` : `Your Model Me files will be deleted on ${sayDay(says)}`,
    text: [
      `Your trial or plan at Model Me ended on ${sayDate(endedAt)}. No other one is running, so new files are not taken.`,
      '',
      `What you saved is kept until ${sayDate(says)}. After that it is deleted for good: your files, and the characters, shoots, projects, descriptions and tags that belong to them. Nobody can bring them back then. Your account and your workspaces stay, empty.`,
      ...(moved ? ['', 'An earlier mail named another date. The one in this mail counts.'] : []),
      '',
      'Until then you and your agents can find, export and delete everything as before.',
      '',
      `To keep a copy: open ${site}/account and choose "Get a copy" beside each workspace, or ask your agent for an export.`,
      '',
      `To keep everything here: start a plan at ${site}/plan before that date. It costs ${price(PLAN.prices.month)} every month or ${price(PLAN.prices.year)} every year. Then nothing is deleted.`,
      '',
      'If you need neither, there is nothing to do.',
      '',
      kind === 'begun' ? `You get one more mail, about ${WARN_DAYS} days before the deletion.` : moved ? 'If this date has to move again, you hear of it.' : 'This is the last mail before the deletion.',
    ].join('\n'),
  };
}

export interface AfterPlanOptions {
  pool: pg.Pool;
  logger: Logger;
  plans: Pick<Plans, 'whileNothingRuns'>;
  store: Pick<MediaStore, 'remove'>;
  removals: Pick<RemovalOutbox, 'note' | 'settled'>;
  send: SendMail;
  /** Where the pages are. */
  site: string;
  taxAdded: boolean;
  now?: (() => number) | undefined;
}

type Piece = { workspaceId: string; files: string[] } | 'empty' | 'finished' | 'not_now' | 'not_yet';

export function createAfterPlan(options: AfterPlanOptions): AfterPlan {
  const { pool, logger, plans, store, removals, send, site, taxAdded, now = Date.now } = options;

  let toldOfClock = -Infinity;
  /** Days are counted by the clock of the database. If this computer says something else, one of the two is wrong and nothing is done. `before` was here when the database was asked for `at`. */
  const isTime = (at: Date, before: number): boolean => {
    if (at.getTime() > before - CLOCK_MS && at.getTime() < now() + CLOCK_MS) return true;
    if (performance.now() - toldOfClock >= REPORT_EVERY_MS) {
      toldOfClock = performance.now();
      logger.error('billing.clocks_differ');
    }
    return false;
  };
  const clocksAgree = async (): Promise<boolean> => {
    const before = now();
    return isTime((await pool.query<{ at: Date }>('SELECT clock_timestamp() AS at')).rows[0]?.at ?? new Date(0), before);
  };
  const standStill = async (userId: string): Promise<void> => {
    await pool.query(`UPDATE model_me.file_countdowns SET held_until = now() + ${STANDS_STILL} WHERE user_id = $1 AND erasing_at IS NULL`, [userId]);
  };

  // ── The mails ────────────────────────────────────────────────────────────────────────────
  interface Due { id: string; kind: 'begun' | 'week'; email: string; ended_at: Date; says: Date; moved: boolean; attempts: number }
  /** Settles which mail this person is to get now, and takes it for this process. */
  const nextMail = (userId: string): Promise<Due | 'stands_still' | undefined> =>
    asOwner(pool, userId, async (tx) => {
      await lockPerson(tx);
      const row = (await tx.query<{ due: boolean; week: boolean; warned: boolean; enough: boolean }>(
        `SELECT now() >= c.delete_at - ${LEAD} AS due, now() <= c.delete_at - ${LEAST_LEAD} AS enough, w.user_id IS NOT NULL AS week,
                -- A warning that still can be accepted in time, or was. One about a day that is long over is given again.
                coalesce(w.says = c.delete_at AND CASE WHEN w.accepted_at IS NULL THEN now() < c.delete_at - ${WARNED} ELSE w.accepted_at <= c.delete_at - ${WARNED} AND now() < c.delete_at + ${WARNED} END, false) AS warned
           FROM model_me.file_countdowns c JOIN model_me.billing_accounts a ON a.user_id = c.user_id LEFT JOIN model_me.countdown_mails w ON w.user_id = c.user_id AND w.kind = 'week'
          WHERE c.user_id = $1 AND c.erasing_at IS NULL AND a.restored_at IS NULL AND a.access_ended_at = c.ended_at AND a.status IN ('canceled', 'incomplete_expired') AND NOT ${IS_BLOCKED} AND NOT ${IS_CLOSING} FOR UPDATE OF c`,
        [userId],
      )).rows[0];
      if (!row) return 'stands_still';
      if (!(await holdsAnything(tx))) {
        // They deleted it all themselves. There is nothing left to say or to do.
        await tx.query('DELETE FROM model_me.file_countdowns WHERE user_id = $1', [userId]);
        return undefined;
      }
      if (row.due && !row.warned) {
        if (row.week || !row.enough) await tx.query(`UPDATE model_me.file_countdowns SET delete_at = GREATEST(delete_at, ${toMinute(`now() + ${LEAD}`)}) WHERE user_id = $1`, [userId]);
        await tx.query(
          `INSERT INTO model_me.countdown_mails AS m (user_id, kind, id, says, moved, next_try_at)
           SELECT c.user_id, 'week', $2, c.delete_at, EXISTS (SELECT 1 FROM model_me.countdown_mails o WHERE o.user_id = c.user_id AND (o.moved OR o.attempts > 0 AND o.says <> c.delete_at)), now() FROM model_me.file_countdowns c WHERE c.user_id = $1
           ON CONFLICT (user_id, kind) DO UPDATE SET id = EXCLUDED.id, says = EXCLUDED.says, moved = EXCLUDED.moved, next_try_at = now(), attempts = 0, first_try_at = NULL, accepted_at = NULL`,
          [userId, randomBytes(16).toString('hex')],
        );
      }
      return (await tx.query<Due>(
        `UPDATE model_me.countdown_mails m
            SET attempts = m.attempts + 1, next_try_at = now() + LEAST(interval '1 minute' * power(2, LEAST(m.attempts, 10)), interval '1 hour'),
                id = CASE WHEN m.first_try_at < now() - ${KEY_HOLDS} THEN $3 ELSE m.id END,
                first_try_at = CASE WHEN m.first_try_at < now() - ${KEY_HOLDS} THEN now() ELSE COALESCE(m.first_try_at, now()) END
           FROM model_me.file_countdowns c, model_me_auth."user" u
          WHERE m.user_id = $1 AND m.kind = $2 AND m.accepted_at IS NULL AND m.next_try_at <= now() AND c.user_id = m.user_id AND u."id" = m.user_id
          RETURNING m.id, m.kind, u."email" AS email, c.ended_at, m.says, m.moved, m.attempts`,
        // Once the later mail is due, the first one says nothing that the later one does not.
        [userId, row.due ? 'week' : 'begun', randomBytes(16).toString('hex')],
      )).rows[0];
    });

  const sendDue = async (signal: AbortSignal): Promise<void> => {
    const due = await pool.query<{ user_id: string }>(
      `SELECT c.user_id FROM model_me.file_countdowns c LEFT JOIN model_me.countdown_mails m ON m.user_id = c.user_id AND m.kind = CASE WHEN now() >= c.delete_at - ${LEAD} THEN 'week' ELSE 'begun' END
        WHERE c.erasing_at IS NULL AND (c.held_until IS NULL OR c.held_until < now()) AND CASE WHEN now() >= c.delete_at - ${LEAD}
          THEN m.user_id IS NULL OR (m.accepted_at IS NULL AND (m.next_try_at <= now() OR now() >= c.delete_at - ${WARNED})) OR (m.accepted_at IS NOT NULL AND (NOT ${WARNED_IN_TIME} OR now() >= c.delete_at + ${WARNED}))
          ELSE m.accepted_at IS NULL AND m.next_try_at <= now() END
        ORDER BY c.delete_at LIMIT ${BATCH}`,
    );
    for (const { user_id: userId } of due.rows) {
      if (signal.aborted) return;
      const mail = await nextMail(userId);
      if (mail === 'stands_still') await standStill(userId);
      if (!mail || mail === 'stands_still') continue;
      try {
        await send({ key: `after-plan/${mail.id}`, to: mail.email, ...countdownText({ kind: mail.kind, endedAt: mail.ended_at, says: mail.says, moved: mail.moved }, site, taxAdded) });
      } catch (error) {
        logger.warn('billing.countdown_mail_not_sent', { mail: mail.kind, attempts: mail.attempts, ...diagnose(error) });
        // If the mail service is not there for one it is not there for the others. They stay due, and this one waits a little longer.
        return;
      }
      // Counted from after the answer: that is never too early.
      await pool.query('UPDATE model_me.countdown_mails SET accepted_at = now() WHERE user_id = $1 AND kind = $2 AND id = $3 AND accepted_at IS NULL', [userId, mail.kind, mail.id]);
    }
  };

  // ── The deletion ─────────────────────────────────────────────────────────────────────────
  /**
   * Whether this person's files may go, asked in every transaction that deletes some of them, with every line held that could change the answer: that of
   * the person, the copy of the plan, the days, and that of the customer. Nobody can start a plan, be blocked, close the account, begin a reading of
   * Stripe or write down that a message came before it ends.
   *
   * The proof is a number and not a time: the last turn that was given out is the one that was written down, and it is that of the reading this deletion made
   * itself. Whatever was heard since, or began to be read, finished or not, has taken a later one.
   */
  const mayGo = async (tx: Tx, userId: string, certain: Certain): Promise<boolean> => {
    await lockPerson(tx);
    await tx.query('SELECT 1 FROM model_me.billing_accounts WHERE user_id = $1 FOR UPDATE', [userId]);
    await tx.query('SELECT 1 FROM model_me.file_countdowns WHERE user_id = $1 FOR UPDATE', [userId]);
    await tx.query('SELECT 1 FROM model_me.billing_customers WHERE user_id = $1 FOR UPDATE', [userId]);
    const before = now();
    const row = (await tx.query<{ at: Date }>(
      `SELECT clock_timestamp() AS at FROM model_me.file_countdowns c JOIN model_me.billing_accounts a ON a.user_id = c.user_id JOIN model_me.billing_customers s ON s.user_id = c.user_id
        WHERE c.user_id = $1 AND c.finished_at IS NULL AND c.delete_at <= clock_timestamp() AND ${WARNED_IN_TIME}
          AND s.turn = $2 AND a.turn = $2
          -- And it says that this end of access is the last word.
          AND a.restored_at IS NULL AND a.status IN ('canceled', 'incomplete_expired') AND a.access_ended_at = c.ended_at AND a.checkout_session_id IS NULL
          -- Nobody else has the person. This is what keeps new plans away (plans.ts).
          AND a.busy_id = $3 AND a.busy_until > clock_timestamp()
          AND NOT ${IS_BLOCKED} AND NOT ${IS_CLOSING}`,
      [userId, certain.turn, certain.lease],
    )).rows[0];
    // Compared here and not once before: a clock can be set at any moment.
    return row !== undefined && isTime(row.at, before) && Math.abs(row.at.getTime() - certain.time()) <= CLOCK_MS;
  };

  /** One piece, in one transaction, with its entry for the removal log. With `last`, whoever finds nothing left calls it finished. */
  const piece = async (userId: string, certain: Certain, last: boolean): Promise<Piece> =>
    asOwner(pool, userId, async (tx): Promise<Piece> => {
      if (!(await mayGo(tx, userId, certain))) return 'not_now';
      await tx.query(`UPDATE model_me.billing_accounts SET busy_until = clock_timestamp() + ${HELD} WHERE user_id = $1`, [userId]);
      await tx.query(`UPDATE model_me.file_countdowns SET erasing_at = COALESCE(erasing_at, now()), held_until = clock_timestamp() + ${HELD} WHERE user_id = $1`, [userId]);
      for (const workspaceId of await workspacesOf(tx)) {
        await enterWorkspace(tx, workspaceId);
        if (!(await turnIn(tx, true))) continue;
        const files = await removeSome(tx, workspaceId);
        if (files) return { workspaceId, files };
      }
      if (!last) return 'empty';
      // One that the person deleted themselves goes its own way (account/close.ts). A press that comes later waits for the person, and finds this done.
      if (await isLeaving(tx)) return 'not_yet';
      await tx.query('UPDATE model_me.file_countdowns SET finished_at = now(), held_until = NULL WHERE user_id = $1', [userId]);
      return 'finished';
    });

  /** Some of one workspace: files with their records first, then the characters, scenes and projects. Undefined when nothing is left. */
  const removeSome = async (tx: Tx, workspaceId: string): Promise<string[] | undefined> => {
    const ids = async (query: string, params: unknown[] = []): Promise<string[]> => (await tx.query<{ id: string }>(query, params)).rows.map((row) => row.id);
    const note = (recordIds: string[], mediaIds: string[]) => removals.note(tx, { removalId: newId('rmv'), workspaceId, recordIds, mediaIds, wholeWorkspace: false });
    const files = await ids(`SELECT id FROM model_me.media WHERE status = 'ready' ORDER BY id LIMIT ${PIECE}`);
    if (files.length > 0) {
      // The places of an upload before its files, as everybody takes them.
      await tx.query('SELECT 1 FROM model_me.upload_files WHERE media_id = ANY ($1::text[]) ORDER BY upload_id, position FOR UPDATE', [files]);
      const references = await ids('SELECT id FROM model_me.refs WHERE media_id = ANY ($1::text[]) ORDER BY id', [files]);
      await removeReferences(tx, references, files);
      await forgetAnswers(tx, references);
      await note(references, files);
      return files;
    }
    const characters = await ids(`SELECT id FROM model_me.characters ORDER BY id LIMIT ${PIECE}`);
    const scenes = await ids(`SELECT id FROM model_me.scenes ORDER BY id LIMIT ${PIECE}`);
    const projects = await removeNextProjects(tx, PIECE);
    if (characters.length + scenes.length + projects.length > 0) {
      await removeOwners(tx, characters, scenes);
      await forgetAnswers(tx, [...characters, ...scenes]);
      await note([...characters, ...scenes, ...projects], []);
      return [];
    }
    // What an agent still wanted to have deleted, and the names of files that were announced and never sent.
    await tx.query('DELETE FROM model_me.removal_requests WHERE workspace_id = model_me.current_workspace()');
    await tx.query('DELETE FROM model_me.upload_files WHERE media_id IS NULL');
    return undefined;
  };

  /** The stored files behind records that are gone. What fails stays on the cleanup list, where the hourly sweep finds it as well. */
  const removeStored = async (workspaceId: string, files: readonly string[]): Promise<boolean> => {
    let failure: unknown;
    let count = 0;
    for (const mediaId of files) {
      try {
        await store.remove(workspaceId, mediaId);
        await pool.query('DELETE FROM model_me.media_cleanup WHERE workspace_id = $1 AND media_id = $2', [workspaceId, mediaId]);
      } catch (error) {
        failure = error;
        count += 1;
      }
    }
    if (count > 0) logger.warn('files.removal_incomplete', { count, ...diagnose(failure) });
    return count === 0;
  };
  /** Whether nothing is left in the storage, and the removal log has every entry, so that no backup brings anything back. */
  const allSettled = async (userId: string): Promise<boolean> => {
    let settled = true;
    for (const workspaceId of await asOwner(pool, userId, workspacesOf)) {
      const left = await pool.query<{ media_id: string }>("SELECT media_id FROM model_me.media_cleanup WHERE workspace_id = $1 AND created_at = 'epoch'", [workspaceId]);
      if (!(await removeStored(workspaceId, left.rows.map((row) => row.media_id)))) settled = false;
      if (!(await removals.settled(workspaceId))) settled = false;
    }
    return settled;
  };

  const deleteFor = async (userId: string, signal: AbortSignal): Promise<void> => {
    const isDue = await pool.query(
      `UPDATE model_me.file_countdowns c SET held_until = clock_timestamp() + ${HELD}
        WHERE user_id = $1 AND finished_at IS NULL AND delete_at <= now() AND (held_until IS NULL OR held_until < now()) AND ${WARNED_IN_TIME}`,
      [userId],
    );
    if (isDue.rowCount !== 1) return;
    /** From the first piece to the last, by one reading of Stripe. Answers how far it came. */
    const all = async (certain: Certain): Promise<'finished' | 'not_now' | 'not_yet' | 'stopped'> => {
      for (let done = await piece(userId, certain, false); ; done = await piece(userId, certain, done === 'empty')) {
        if (typeof done === 'string' && done !== 'empty') return done;
        if (typeof done === 'object') await removeStored(done.workspaceId, done.files);
        if (signal.aborted || (done === 'empty' && !(await allSettled(userId)))) return 'stopped';
      }
    };
    const end = await plans.whileNothingRuns(userId, signal, all) ?? 'not_now';
    if (end === 'finished') logger.info('billing.files_deleted');
    else if (end !== 'stopped') logger.info('billing.deletion_waits');
    // Nothing was begun, and the reason may stay for days, such as an end of access that Stripe does not say. What was begun is tried again sooner.
    if (end === 'not_now') await standStill(userId);
  };

  return {
    // The same conditions as in `sendDue` and `look`, with the moment at which each begins to hold.
    next: async () => {
      const { rows } = await pool.query<{ ms: number | null }>(
        `SELECT (extract(epoch FROM min(GREATEST(c.held_until, CASE
                  WHEN c.erasing_at IS NOT NULL THEN now()
                  WHEN now() < c.delete_at - ${LEAD} THEN LEAST(c.delete_at - ${LEAD}, CASE WHEN m.accepted_at IS NULL THEN m.next_try_at END)
                  WHEN m.accepted_at IS NULL THEN CASE WHEN m.user_id IS NULL OR now() >= c.delete_at - ${WARNED} THEN now() ELSE LEAST(m.next_try_at, c.delete_at - ${WARNED}) END
                  WHEN ${WARNED_IN_TIME} AND now() < c.delete_at + ${WARNED} THEN c.delete_at
                  ELSE now() END)) - now()) * 1000)::float8 AS ms
           FROM model_me.file_countdowns c LEFT JOIN model_me.countdown_mails m ON m.user_id = c.user_id AND m.kind = CASE WHEN now() >= c.delete_at - ${LEAD} THEN 'week' ELSE 'begun' END
          WHERE c.finished_at IS NULL`,
      );
      return rows[0]?.ms ?? null;
    },
    look: async (signal) => {
      try {
        if (!(await clocksAgree())) return;
        await sendDue(signal);
        const due = await pool.query<{ user_id: string }>(
          `SELECT c.user_id FROM model_me.file_countdowns c WHERE c.finished_at IS NULL AND c.delete_at <= now() AND (c.held_until IS NULL OR c.held_until < now()) AND ${WARNED_IN_TIME}
              AND (c.erasing_at IS NOT NULL OR now() < c.delete_at + ${WARNED}) ORDER BY c.delete_at LIMIT ${BATCH}`,
        );
        for (const { user_id: userId } of due.rows) {
          if (signal.aborted) return;
          try {
            await deleteFor(userId, signal);
          } catch (error) {
            // eslint-disable-next-line @typescript-eslint/no-unnecessary-condition -- set by the caller while this waits
            if (signal.aborted) return;
            // Somebody is being sent to Stripe, or was blocked this very moment. Asked again later.
            if (error instanceof RateLimited || (error instanceof OperationError && error.code === 'unauthenticated')) continue;
            logger.warn('billing.deletion_failed', { ...diagnose(error) });
            if (diagnose(error).reason === 'billing_unavailable') return;
          }
        }
      } catch (error) {
        if (!signal.aborted) logger.warn('billing.countdown_failed', { ...diagnose(error) });
      }
    },
  };
}
