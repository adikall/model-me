import { createHash } from 'node:crypto';
import type pg from 'pg';
import { forgetCredentials } from '../auth/agents.ts';
import { asOwner, enterWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import { newId } from '../ids.ts';
import { takeTurn } from '../library/store.ts';
import type { Logger } from '../logger.ts';
import type { MediaStore } from '../media/store.ts';
import { OperationError } from '../ops/errors.ts';
import { logWasBegun } from '../backup/outbox.ts';
import type { Removal, RemovalLog } from '../backup/removal-log.ts';
import { END_SUBSCRIPTION, MAY_HAVE_A_PLAN } from './closing.ts';
import type { ClosingStep } from './closing.ts';

/**
 * Deleting a workspace, and closing an account (decision 0027).
 *
 * As with a removal an agent asked for (library/removal.ts), the server works out what would go, the
 * person sees it by name, and their press does exactly that, or nothing when something changed since.
 *
 * The press is one short transaction: it writes down what is to be done (model_me.closings), and from
 * then on the workspaces, and with an account everything of it, are out of reach. The work follows, in
 * this order: the steps of others that come first, the removal log, then records and files, then
 * sessions, grants, keys and the address. Every part may be done twice, and what is written down is
 * deleted together with the last thing it was about. So whoever finds it, at any moment, goes on.
 *
 * What it needs is written down with it at the press: the steps by their names, and an entry in the removal log. Whoever goes
 * on may run with other settings. If it lacks one of them it erases nothing, leaves the closing as it is and tells the operator.
 * A database that has begun a removal log needs it for every closing, whenever that was pressed. Only the operator's command
 * `account close-without` lets one go on without.
 *
 * Where there are backups, nothing is erased that the removal log does not know, and a closing is finished
 * only when the log has all of it. A closing can be held up for days, and the backups made meanwhile hold
 * everything. Entries are forgotten by their time (decision 0026). So one is written with the time directly before
 * the first erasing, and one more with the time directly before the statement that erases the workspace, or the person.
 */

/** What the person pays for, or would soon, that ends with the account. Asked in the transaction that looks. */
export type ClosingPlan = (tx: Tx) => Promise<'trial' | 'plan' | null>;

export interface ClosingOptions {
  pool: pg.Pool;
  store: Pick<MediaStore, 'remove'>;
  logger: Logger;
  /** What has to be ended elsewhere before an account may go, in this order. None in Community. */
  steps?: readonly ClosingStep[] | undefined;
  /** Absent where there are no plans. */
  planOf?: ClosingPlan | undefined;
  /** Absent where this process has no settings for backups. Where one was ever begun, nothing is erased then. */
  removalLog?: RemovalLog | undefined;
  /** How often the lease is renewed while files are being deleted. Shorter only in tests. */
  renewEveryMs?: number | undefined;
}

interface Named { id: string; name: string; version: number }
/** Everything of one workspace that somebody decides about. */
export interface WorkspaceOutlook {
  workspaceId: string;
  name: string;
  characters: Named[];
  scenes: Named[];
  projects: Named[];
  files: { count: number; bytes: number };
  /** The agents that are connected to it, by name. */
  agents: { id: string; name: string }[];
}
export interface Shown {
  workspaces: WorkspaceOutlook[];
  /** Only for the whole account, and only where something is there that ends with it. */
  plan: 'trial' | 'plan' | null;
  /** Stands for exactly this, down to the version of every record, and for whom and what it was asked about. */
  seen: string;
}

export interface Closings {
  /** What would go: one workspace, or without one the whole account. Undefined for a workspace that is not this person's. */
  show(userId: string, workspaceId?: string): Promise<Shown | undefined>;
  /** The press. After `begun` it cannot be taken back, and happens whatever becomes of this process. */
  begin(userId: string, seen: string, workspaceId?: string): Promise<'begun' | 'changed' | 'not_found'>;
  /**
   * Does what this person's presses began. True when nothing is left of the workspace, or without one of
   * the account: no record, no stored file, and nothing written down. Whatever else is tried again by the sweep.
   */
  finish(userId: string, workspaceId?: string): Promise<boolean>;
  /** Goes on with everything that was begun and that nobody is working on. False when nothing is left, neither here nor with somebody else. */
  sweep(): Promise<boolean>;
  /** Ends what is running here. Another process, or this one after its start, goes on with it. */
  stop(): Promise<void>;
}

/** How long one worker has a closing to itself. It is renewed while the work goes on, and no single piece may take longer. */
const LEASE = "interval '5 minutes'";
const RENEW_EVERY_MS = 60_000;
const STEP_LIMIT_MS = 60_000;
const BATCH = 500;
/** What waits for other settings is one report an hour, and not one at every look. */
const REPORT_EVERY_MS = 60 * 60_000;
const LOG = 'removal_log';

export function createClosings(options: ClosingOptions): Closings {
  const { pool, logger, steps = [], renewEveryMs = RENEW_EVERY_MS } = options;
  const stopping = new AbortController();
  const stopped = (): boolean => stopping.signal.aborted;
  /** What this process is working on, by person: a second press waits for the first. */
  const running = new Map<string, Promise<void>>();

  /** As the person, and able to see what is on its way out. */
  const closing = <T>(userId: string, workspaceId: string | null, work: (tx: Tx) => Promise<T>): Promise<T> =>
    asOwner(pool, userId, async (tx) => {
      await seeClosing(tx);
      if (workspaceId !== null) await enterWorkspace(tx, workspaceId);
      return work(tx);
    });

  /** The same for a transaction that erases. The log may have been begun since this process looked. */
  const erasing = <T>(userId: string, workspaceId: string | null, work: (tx: Tx) => Promise<T>): Promise<T> =>
    closing(userId, workspaceId, async (tx) => {
      if (!options.removalLog && (await logWasBegun(tx))) throw new ClassifiedError('removal_log_not_set');
      return work(tx);
    });

  const reportedAt = new Map<string, number>();
  /** Whether this process has everything that this closing needs. What is missing is named to the operator. */
  const canGoOn = (row: Closing): boolean => {
    const missing = [
      // Once it is ready they were all done.
      ...(row.ready_at === null ? row.needs_steps.filter((name) => !steps.some((step) => step.name === name)) : []),
      ...(row.needs_log && !options.removalLog ? [LOG] : []),
    ];
    for (const reason of missing) {
      const now = performance.now();
      if (now - (reportedAt.get(reason) ?? -Infinity) < REPORT_EVERY_MS) continue;
      reportedAt.set(reason, now);
      logger.error('account.closing_needs', { reason });
    }
    return missing.length === 0;
  };

  /** What is written down for this person at one moment: the account as a whole, and the workspaces that are to be deleted. */
  const written = async (userId: string): Promise<{ account: string | undefined; workspaces: string[] }> => {
    const { rows } = await pool.query<{ id: string; whole: boolean }>('SELECT id, workspace_id IS NULL AS whole FROM model_me.closings WHERE user_id = $1 ORDER BY begun_at, id', [userId]);
    return { account: rows.find((row) => row.whole)?.id, workspaces: rows.filter((row) => !row.whole).map((row) => row.id) };
  };

  const run = async (userId: string): Promise<void> => {
    const found = await written(userId);
    let { account } = found;
    if (account === undefined) {
      // Exactly these were pressed by themselves. What a press on the account adds from now on waits for its steps.
      await removeWorkspaces(userId, found.workspaces, []);
      // The account may have been closed meanwhile, by somebody who found one of these held here.
      ({ account } = await written(userId));
      if (account === undefined) return;
    }
    await working(account, async (row) => {
      const { id } = row;
      // For a closed account, the person's id stands in place of a workspace and is the only record.
      const person = { removalId: id, workspaceId: userId, recordIds: [userId], mediaIds: [], wholeWorkspace: true };
      if (row.ready_at === null) {
        for (const step of steps) {
          await renew([row]);
          const signal = AbortSignal.any([stopping.signal, AbortSignal.timeout(STEP_LIMIT_MS)]);
          await within(() => step.run(userId, signal), 'closing_step_timeout').catch((error: unknown) => {
            logger.warn('account.closing_step_failed', { step: step.name });
            throw error;
          });
        }
        // The person is named whatever became of their workspaces before: a restored backup must not bring back the account either.
        await log(person, () => erasingAt(id));
        await ready(id);
      }
      await removeWorkspaces(userId, (await written(userId)).workspaces, [row]);
      // One that somebody else is working on, or that is not finished, comes first. A later look does the last step.
      if ((await written(userId)).workspaces.length > 0) return;
      await renew([row]);
      await log(person, moment);
      await erasing(userId, null, (tx) => erasePerson(tx));
      logger.info('account.closed');
    });
  };

  /** These workspaces of this person, by what is written down for them. One that is held elsewhere, or fails, does not keep the others waiting. */
  const removeWorkspaces = async (userId: string, closingIds: readonly string[], leases: readonly Lease[]): Promise<void> => {
    for (const closingId of closingIds) {
      try {
        await working(closingId, (row) => removeWorkspace(userId, row, [...leases, row]));
      } catch (error) {
        if (stopped()) throw error;
        failed(error);
      }
    }
  };
  const failed = (error: unknown): void => { logger.warn('account.closing_failed', { ...diagnose(error instanceof OperationError ? error.cause : error) }); };

  /** A step that ignores its signal must not hold everything up. If it still succeeds later, doing it again does no harm. */
  const within = async <T>(work: () => Promise<T>, reason: ClassifiedError['reason']): Promise<T> => {
    let timer: NodeJS.Timeout | undefined;
    let ended = (): void => undefined;
    try {
      return await Promise.race([work(), new Promise<never>((_resolve, reject) => {
        ended = () => { reject(new ClassifiedError('stopping')); };
        timer = setTimeout(() => { reject(new ClassifiedError(reason)); }, STEP_LIMIT_MS);
        stopping.signal.addEventListener('abort', ended, { once: true });
      })]);
    } finally {
      clearTimeout(timer);
      stopping.signal.removeEventListener('abort', ended);
    }
  };

  const log = async (entry: Omit<Removal, 'at'>, time: () => Promise<Date>): Promise<void> => {
    const { removalLog } = options;
    if (!removalLog) return;
    const at = await time();
    await within(() => removalLog.record({ ...entry, at }), 'removal_log_timeout');
  };
  const timeOf = async (query: string, ids: string[] = []): Promise<Date> => {
    const [row] = (await pool.query<{ at: Date }>(query, ids)).rows;
    if (!row) throw new ClassifiedError('closing_lease_lost');
    return row.at;
  };
  /** By the clock of the database, as a backup has the moment it shows. */
  const moment = (): Promise<Date> => timeOf('SELECT now() AS at');
  /**
   * The time directly before the first erasing, kept, so that a repeat says the same. Only when the log was away
   * for so long that it is no longer directly before, it is taken anew: nothing was erased meanwhile.
   */
  const erasingAt = (id: string): Promise<Date> =>
    timeOf("UPDATE model_me.closings SET erasing_at = CASE WHEN erasing_at > now() - interval '1 hour' THEN erasing_at ELSE now() END WHERE id = $1 RETURNING erasing_at AS at", [id]);

  /** Everything of one workspace, in pieces. `leases` are the closings it is done for. */
  const removeWorkspace = async (userId: string, row: Closing, leases: readonly Lease[]): Promise<void> => {
    const workspaceId = row.workspace_id ?? '';
    let renewed = Date.now();
    const stillMine = async (): Promise<void> => {
      if (stopped()) throw new ClassifiedError('stopping');
      if (Date.now() - renewed < renewEveryMs) return;
      await renew(leases);
      renewed = Date.now();
    };
    await renew(leases);
    if (row.ready_at === null) {
      if (options.removalLog) {
        const { recordIds, mediaIds } = await closing(userId, workspaceId, (tx) => everyId(tx));
        await log({ removalId: row.id, workspaceId, recordIds, mediaIds, wholeWorkspace: true }, () => erasingAt(row.id));
      }
      await ready(row.id);
    }
    const removeStored = async (ids: readonly string[]): Promise<void> => {
      let count = 0;
      let failure: unknown;
      for (const mediaId of ids) {
        // The rest is on the cleanup list as well.
        await stillMine();
        try {
          await options.store.remove(workspaceId, mediaId);
          await pool.query('DELETE FROM model_me.media_cleanup WHERE workspace_id = $1 AND media_id = $2', [workspaceId, mediaId]);
        } catch (error) {
          count += 1;
          failure = error;
        }
      }
      // It stays on the cleanup list, and what is written down stays with it.
      if (count > 0) logger.warn('files.removal_incomplete', { count, ...diagnose(failure) });
    };
    // Whoever was at it before may have ended between the records and their files, or could not delete one.
    await removeStored((await pool.query<{ media_id: string }>("SELECT media_id FROM model_me.media_cleanup WHERE workspace_id = $1 AND created_at = 'epoch'", [workspaceId])).rows.map((item) => item.media_id));
    for (;;) {
      await stillMine();
      const files = await erasing(userId, workspaceId, (tx) => removeFiles(tx));
      if (files === null) break;
      await removeStored(files);
    }
    // Every file that is stored, or may still arrive, is on this list, and nothing new begins in this workspace.
    const filesLeft = async (db: Pick<Tx, 'query'>): Promise<boolean> => (await db.query('SELECT 1 FROM model_me.media_cleanup WHERE workspace_id = $1 LIMIT 1', [workspaceId])).rowCount !== 0;
    // Asked before the entry as well: while a storage is away this is tried for days, and each time would write one more.
    if (await filesLeft(pool)) return;
    // Outside the transaction, so that no lock is held while something else on the network answers.
    await renew(leases);
    await log({ removalId: row.id, workspaceId, recordIds: [], mediaIds: [], wholeWorkspace: true }, moment);
    const deleted = await erasing(userId, workspaceId, async (tx) => {
      if (await filesLeft(tx)) return false;
      await forgetCredentials(tx, workspaceId, (await tx.query<{ id: string }>('SELECT id FROM model_me.agents WHERE workspace_id = $1', [workspaceId])).rows.map((agent) => agent.id));
      await tx.query('DELETE FROM model_me.closings WHERE id = $1', [row.id]);
      // Single removals that still wait for the log. The entry of the whole workspace says more than they do.
      await tx.query('DELETE FROM model_me.removal_outbox WHERE workspace_id = $1', [workspaceId]);
      // Characters, scenes, projects, tags, uploads, recorded answers, agents and every address go with it.
      await tx.query('DELETE FROM model_me.workspaces WHERE id = $1', [workspaceId]);
      return true;
    });
    if (deleted) logger.info('workspace.deleted');
  };

  /** Whoever took longer than the lease finds that somebody else has it now, and leaves it to them. */
  const renew = async (leases: readonly Lease[]): Promise<void> => {
    for (const lease of leases) {
      const [row] = (await pool.query<{ until: string }>(`UPDATE model_me.closings SET working_until = now() + ${LEASE} WHERE id = $1 AND working_until = $2::timestamptz RETURNING working_until::text AS until`, [lease.id, lease.until])).rows;
      if (!row) throw new ClassifiedError('closing_lease_lost');
      lease.until = row.until;
    }
  };
  const ready = async (id: string): Promise<void> => { await pool.query('UPDATE model_me.closings SET ready_at = now() WHERE id = $1', [id]); };
  /** Takes the lease of one closing for as long as the work lasts. Nothing happens when somebody else holds it, or when this process lacks what it needs. */
  const working = async (id: string, work: (row: Closing & Lease) => Promise<void>): Promise<void> => {
    const [row] = (await pool.query<Closing & Lease>(
      // Made ready without an entry, by a process that had no log when there was none yet: with one it begins anew.
      `UPDATE model_me.closings SET working_until = now() + ${LEASE}, ready_at = CASE WHEN $2 AND erasing_at IS NULL THEN NULL ELSE ready_at END WHERE id = $1 AND (working_until IS NULL OR working_until < now()) RETURNING id, workspace_id, begun_at, ready_at, needs_steps, needs_log OR EXISTS (SELECT 1 FROM model_me.removal_log) AS needs_log, working_until::text AS until`,
      [id, options.removalLog !== undefined],
    )).rows;
    if (!row) return;
    try {
      if (canGoOn(row)) await work(row);
    } finally {
      // Whatever is left of it, the next one need not wait for the lease.
      await pool.query('UPDATE model_me.closings SET working_until = NULL WHERE id = $1 AND working_until = $2::timestamptz', [id, row.until]).catch(() => undefined);
    }
  };

  const finish = async (userId: string, workspaceId?: string): Promise<boolean> => {
    // It may have looked before this press was written down, so once it is through, somebody looks again.
    for (let before = running.get(userId); before; before = running.get(userId)) await before;
    if (stopped()) return false;
    const work = run(userId).catch(failed).finally(() => { running.delete(userId); });
    running.set(userId, work);
    await work;
    // Finished is what nothing is written down for any more. Another workspace of theirs is not this one's business.
    return pool.query('SELECT 1 FROM model_me.closings WHERE user_id = $1 AND ($2::text IS NULL OR workspace_id = $2) LIMIT 1', [userId, workspaceId ?? null]).then(
      (left) => left.rowCount === 0,
      (error: unknown) => { failed(error); return false; },
    );
  };

  /** The looks that are under way. They end by themselves once this is stopping. */
  const looks = new Set<Promise<boolean>>();
  const lookForAll = async (): Promise<boolean> => {
    try {
      const { rows } = await pool.query<{ user_id: string; free: boolean }>('SELECT user_id, bool_or(working_until IS NULL OR working_until < now()) AS free FROM model_me.closings GROUP BY user_id');
      let left = false;
      for (const { user_id: userId, free } of rows) if (!free || !(await finish(userId))) left = true;
      return left;
    } catch (error) {
      failed(error);
      return true;
    }
  };

  return {
    show: (userId, workspaceId) => asOwner(pool, userId, (tx) => look(tx, workspaceId, options.planOf)),
    begin: (userId, seen, workspaceId) =>
      asOwner(pool, userId, async (tx) => {
        // Two presses at once wait here for each other, and for a workspace that is being made (first-workspace.ts).
        await tx.query('SELECT 1 FROM model_me_auth."user" WHERE "id" = model_me.current_owner() FOR UPDATE');
        const again = await tx.query('SELECT 1 FROM model_me.closings WHERE user_id = model_me.current_owner() AND (workspace_id IS NULL OR workspace_id = $1)', [workspaceId ?? null]);
        if (again.rowCount !== 0) return 'begun';
        const shown = await look(tx, workspaceId, options.planOf, true);
        if (!shown) return 'not_found';
        if (shown.seen !== seen) return 'changed';
        await seeClosing(tx);
        const needsLog = options.removalLog !== undefined;
        await markWorkspaces(tx, shown.workspaces.map((item) => item.workspaceId), needsLog);
        if (workspaceId === undefined) {
          // Somebody who was ever at Stripe may still have a plan there, also when this is no longer Cloud.
          const mayHaveOne = (await tx.query(`SELECT 1 WHERE ${MAY_HAVE_A_PLAN}`)).rowCount !== 0;
          const needed = [...new Set([...steps.map((step) => step.name), ...(mayHaveOne ? [END_SUBSCRIPTION] : [])])];
          await tx.query(`INSERT INTO model_me.closings (id, user_id, needs_steps, needs_log) VALUES ($1, model_me.current_owner(), $2, ${NEEDS_LOG('$3')})`, [newId('rmv'), needed, needsLog]);
        }
        return 'begun';
      }),
    finish,
    sweep: () => {
      const look = lookForAll().finally(() => { looks.delete(look); });
      looks.add(look);
      return look;
    },
    stop: async () => {
      stopping.abort();
      // A look too: a question that is still waiting for a connection when the pool ends gets none.
      await Promise.all([...running.values(), ...looks]);
    },
  };
}

interface Closing { id: string; workspace_id: string | null; begun_at: Date; ready_at: Date | null; needs_steps: string[]; needs_log: boolean }
/** Until when a closing is held here, exactly as the database has it: that is how one's own is told from another's. */
interface Lease { id: string; until: string }

/** For the length of the transaction, workspaces that are on their way out can be seen, and marked as such. */
const seeClosing = async (tx: Tx): Promise<void> => { await tx.query("SELECT set_config('model_me.closing', 'on', true)"); };

/** Whether an entry in the log is needed: this process has one, or this database ever had. */
const NEEDS_LOG = (has: string): string => `(${has}::boolean OR EXISTS (SELECT 1 FROM model_me.removal_log))`;

async function markWorkspaces(tx: Tx, ids: readonly string[], needsLog: boolean): Promise<void> {
  for (const id of ids) {
    await tx.query('UPDATE model_me.workspaces SET closing_at = now() WHERE id = $1 AND closing_at IS NULL', [id]);
    // The steps are about the account. A workspace that goes with one waits for them there.
    await tx.query(`INSERT INTO model_me.closings (id, user_id, workspace_id, needs_steps, needs_log) VALUES ($1, model_me.current_owner(), $2, '{}', ${NEEDS_LOG('$3')}) ON CONFLICT (workspace_id) DO NOTHING`, [newId('rmv'), id, needsLog]);
  }
}

/** Reads all of it. With `alone`, nothing in these workspaces can change until the transaction ends. */
async function look(tx: Tx, only: string | undefined, planOf?: ClosingPlan, alone = false): Promise<Shown | undefined> {
  const found = await tx.query<{ id: string; name: string }>(
    'SELECT id, name FROM model_me.workspaces WHERE owner_user_id = model_me.current_owner() AND ($1::text IS NULL OR id = $1) ORDER BY created_at, id',
    [only ?? null],
  );
  if (only !== undefined && found.rows.length === 0) return undefined;
  const workspaces: WorkspaceOutlook[] = [];
  // It says whose it is and what it is about, so that one shown for a workspace never closes the account.
  const digest = createHash('sha256').update(JSON.stringify([(await tx.query<{ id: string }>('SELECT model_me.current_owner() AS id')).rows[0]?.id, only === undefined ? 'account' : 'workspace', only ?? null]));
  // Whoever was shown no plan, or a trial, has not been told what becomes of a plan.
  const plan = only === undefined ? ((await planOf?.(tx)) ?? null) : null;
  if (plan !== null) digest.update(plan);
  for (const { id, name } of found.rows) {
    await enterWorkspace(tx, id);
    if (alone) await takeTurn(tx, true);
    const characters = (await tx.query<Named>('SELECT id, name, version FROM model_me.characters ORDER BY created_at, id')).rows;
    const scenes = (await tx.query<Named>('SELECT id, name, version FROM model_me.scenes ORDER BY created_at, id')).rows;
    const projects = (await tx.query<Named>('SELECT id, name, version FROM model_me.projects ORDER BY created_at, id')).rows;
    const files = (await tx.query<{ count: number; bytes: string; versions: string }>(
      `SELECT count(*)::int AS count, coalesce(sum(m.size_bytes), 0)::text AS bytes, md5(coalesce(string_agg(r.id || ':' || r.version, ',' ORDER BY r.id), '')) AS versions
         FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id`,
    )).rows[0];
    const agents = (await tx.query<{ id: string; name: string }>('SELECT id, name FROM model_me.agents WHERE workspace_id = $1 AND revoked_at IS NULL ORDER BY created_at, id', [id])).rows;
    workspaces.push({ workspaceId: id, name, characters, scenes, projects, files: { count: files?.count ?? 0, bytes: Number(files?.bytes ?? 0) }, agents });
    digest.update(JSON.stringify([id, name, characters.map((item) => [item.id, item.version]), scenes.map((item) => [item.id, item.version]), projects.map((item) => [item.id, item.version]), files?.versions, agents.map((agent) => [agent.id, agent.name])]));
  }
  return { workspaces, plan, seen: digest.digest('hex') };
}

/** Everything a restored backup would have to forget again. */
async function everyId(tx: Tx): Promise<{ recordIds: string[]; mediaIds: string[] }> {
  const records = await tx.query<{ id: string }>('SELECT id FROM model_me.characters UNION ALL SELECT id FROM model_me.scenes UNION ALL SELECT id FROM model_me.projects UNION ALL SELECT id FROM model_me.refs');
  const media = await tx.query<{ id: string }>('SELECT id FROM model_me.media');
  return { recordIds: records.rows.map((row) => row.id), mediaIds: media.rows.map((row) => row.id) };
}

/** Deletes some records with their files' rows, and returns the stored files that have to follow. Null when none are left. */
async function removeFiles(tx: Tx): Promise<string[] | null> {
  const media = (await tx.query<{ id: string; status: string }>(`SELECT id, status FROM model_me.media ORDER BY id LIMIT ${BATCH}`)).rows;
  if (media.length === 0) return null;
  const ids = media.map((row) => row.id);
  // The places of an upload before its files, as a file that fails to arrive takes them (media/routes.ts): deleting the files changes both.
  await tx.query('SELECT 1 FROM model_me.upload_files WHERE media_id = ANY ($1::text[]) ORDER BY upload_id, position FOR UPDATE', [ids]);
  // One that is still arriving keeps the entry it has: whoever receives it finds out at the end that it is not wanted.
  const stored = media.filter((row) => row.status === 'ready').map((row) => row.id);
  await tx.query('DELETE FROM model_me.refs WHERE media_id = ANY ($1::text[])', [ids]);
  await tx.query('DELETE FROM model_me.media WHERE id = ANY ($1::text[])', [ids]);
  await tx.query('DELETE FROM model_me.media_cleanup WHERE workspace_id = model_me.current_workspace() AND media_id = ANY ($1::text[])', [stored]);
  await tx.query(`INSERT INTO model_me.media_cleanup (workspace_id, media_id, created_at) SELECT model_me.current_workspace(), m, 'epoch' FROM unnest($1::text[]) m`, [stored]);
  return stored;
}

/**
 * The last of an account: sessions, connected methods, what agents were allowed, what was agreed to,
 * the blocks there were, and the address. All of it hangs on the person's row and goes with it.
 */
async function erasePerson(tx: Tx): Promise<void> {
  // A sign-in or a connecting that was begun names the person in what it remembers.
  await tx.query('DELETE FROM model_me_auth."verification" WHERE strpos("value", model_me.current_owner()) > 0');
  await tx.query('DELETE FROM model_me.owner WHERE user_id = model_me.current_owner()');
  await tx.query('DELETE FROM model_me.closings WHERE user_id = model_me.current_owner() AND workspace_id IS NULL');
  // With a workspace left this fails, and nothing of this transaction happened. None is made any more since the press.
  await tx.query('DELETE FROM model_me_auth."user" WHERE "id" = model_me.current_owner()');
}
