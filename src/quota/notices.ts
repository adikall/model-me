import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import type { SendMail } from './mail.ts';
import { GB } from './storage.ts';
import type { StorageState } from './storage.ts';

/**
 * Telling a person that their storage is filling up: once at 80 and once at 95 percent of one limit,
 * by mail, before it is full and uploads pause. Another limit, such as the plan's after the trial's,
 * is told about anew. The plan page shows the same whenever it is open.
 *
 * A notice is a row first and a mail later. Whatever the mail service does, no upload waits for it.
 */
export const THRESHOLDS = [95, 80] as const;
/** The mail service remembers a key for 24 hours. After that a repeated mail could arrive twice, so it is given up before. */
const GIVE_UP_AFTER = "interval '23 hours'";
const BATCH = 100;

/** The highest threshold that was reached, or null. */
export function reached({ usedBytes, limitBytes }: StorageState): 80 | 95 | null {
  if (limitBytes === null) return null;
  return THRESHOLDS.find((percent) => usedBytes * 100 >= limitBytes * percent) ?? null;
}

/** Writes down that a person is to be told, unless they were. With `passed`, that they are not to be told of this any more. */
export async function noteThreshold(pool: Pick<pg.Pool | pg.PoolClient, 'query'>, userId: string, state: StorageState, as: 'waiting' | 'passed' = 'waiting'): Promise<void> {
  const highest = reached(state);
  if (highest === null) return;
  for (const percent of THRESHOLDS.filter((item) => item <= highest)) {
    await pool.query(
      `INSERT INTO model_me.storage_notices (id, user_id, limit_bytes, percent, used_bytes, mail) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (user_id, limit_bytes, percent) DO NOTHING`,
      [randomBytes(16).toString('hex'), userId, state.limitBytes, percent, state.usedBytes, percent === highest ? as : 'passed'],
    );
  }
}

/**
 * Writes down what nobody did after an upload, because the process ended in that moment. Rejects only
 * when the database is not there.
 */
export async function noteMissed(pool: pg.Pool, people: readonly string[], state: (userId: string) => Promise<StorageState>, signal: AbortSignal): Promise<void> {
  for (const userId of people) {
    if (signal.aborted) return;
    await noteThreshold(pool, userId, await state(userId));
  }
}

/** Rounded down to a tenth, so that nobody is told more than there is. */
export const inGB = (bytes: number): string => `${(Math.floor(bytes / (GB / 10)) / 10).toLocaleString('en-US')} GB`;

/** Written from what the notice holds and nothing else, so that a mail sent again is the same mail. */
export function noticeText(notice: { percent: number; usedBytes: number; limitBytes: number; planPage: string }): { subject: string; text: string } {
  const { percent, usedBytes, limitBytes, planPage } = notice;
  return {
    subject: `Your Model Me storage is ${percent}% full`,
    text: [
      `Your Model Me library uses ${inGB(usedBytes)} of ${inGB(limitBytes)}, counted over all your workspaces.`,
      '',
      'Nothing has changed yet. When it is full, new uploads pause. Everything you saved stays, and searching, using, correcting, exporting and deleting go on as before.',
      '',
      'Deleting files you no longer need makes room at once. Your agent can find them and ask you to approve it.',
      '',
      `What is used, and your plan: ${planPage}`,
      '',
      ...(percent === 80 ? ['You get one more mail like this, at 95%.'] : ['This is the last mail about this limit.']),
    ].join('\n'),
  };
}

interface Due { id: string; user_id: string; email: string; limit_bytes: string; percent: 80 | 95; used_bytes: string; attempts: number; too_late: boolean }

/** In how many milliseconds one is due next. Null where none is waiting. */
export async function nextNotice(pool: pg.Pool): Promise<number | null> {
  const { rows } = await pool.query<{ ms: number | null }>(
    `SELECT (extract(epoch FROM min(n.next_try_at) - now()) * 1000)::float8 AS ms FROM model_me.storage_notices n
      WHERE n.mail = 'waiting' AND NOT EXISTS (SELECT 1 FROM model_me.closings c WHERE c.user_id = n.user_id AND c.workspace_id IS NULL)`,
  );
  return rows[0]?.ms ?? null;
}

/** Sends what is waiting. Never rejects. */
export async function sendNotices(options: { pool: pg.Pool; logger: Logger; send: SendMail; state: (userId: string) => Promise<StorageState>; planPage: string }): Promise<void> {
  const { pool, logger, send, state, planPage } = options;
  try {
    const waiting = await pool.query<{ id: string }>(`SELECT id FROM model_me.storage_notices WHERE mail = 'waiting' AND next_try_at <= now() ORDER BY next_try_at LIMIT ${BATCH}`);
    for (const { id } of waiting.rows) {
      // Taken by one process at a time, and out of the way of the next look before anything is sent.
      const due = (await pool.query<Due>(
        `UPDATE model_me.storage_notices n SET attempts = attempts + 1, first_try_at = COALESCE(first_try_at, now()), next_try_at = now() + LEAST(interval '1 minute' * power(2, n.attempts), interval '2 hours')
           FROM model_me_auth."user" u
          WHERE n.id = $1 AND n.mail = 'waiting' AND n.next_try_at <= now() AND u."id" = n.user_id
            -- Somebody who is closing their account is told nothing any more.
            AND NOT EXISTS (SELECT 1 FROM model_me.closings c WHERE c.user_id = n.user_id AND c.workspace_id IS NULL)
          RETURNING n.id, n.user_id, u."email" AS email, n.limit_bytes, n.percent, n.used_bytes, n.attempts, n.first_try_at < now() - ${GIVE_UP_AFTER} AS too_late`,
        [id],
      )).rows[0];
      if (!due) continue;
      const settle = (mail: 'sent' | 'gave_up') => pool.query('UPDATE model_me.storage_notices SET mail = $2 WHERE id = $1', [id, mail]);
      if (due.too_late) {
        await settle('gave_up');
        logger.warn('storage.notice_given_up', { attempts: due.attempts - 1 });
        continue;
      }
      // The first time only: it may not be true any more. Then it was never said, and can be said later.
      if (due.attempts === 1) {
        const now = await state(due.user_id);
        if (now.limitBytes !== Number(due.limit_bytes) || (reached(now) ?? 0) < due.percent) {
          // The lower one that was passed over for this mail goes too, and is said now if that much is still used.
          await pool.query("DELETE FROM model_me.storage_notices WHERE id = $1 OR (user_id = $2 AND limit_bytes = $3 AND percent < $4 AND mail = 'passed')", [id, due.user_id, due.limit_bytes, due.percent]);
          await noteThreshold(pool, due.user_id, now);
          continue;
        }
      }
      try {
        await send({ key: `storage-notice/${id}`, to: due.email, ...noticeText({ percent: due.percent, usedBytes: Number(due.used_bytes), limitBytes: Number(due.limit_bytes), planPage }) });
      } catch (error) {
        logger.warn('storage.notice_not_sent', { attempts: due.attempts, ...diagnose(error) });
        continue;
      }
      await settle('sent');
    }
  } catch (error) {
    logger.warn('storage.notices_failed', { ...diagnose(error) });
  }
}
