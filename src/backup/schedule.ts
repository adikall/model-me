import { ClassifiedError, diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import type { Created } from './create.ts';
import { takenAtOf } from './manifest.ts';

export interface ScheduleOptions {
  everyMs: number;
  /** When the newest finished backup was made. */
  newest: () => Promise<Date | undefined>;
  make: (signal: AbortSignal) => Promise<Created>;
  logger: Logger;
  /** A minute after the start, so that a service that restarts again and again does not begin a backup each time. */
  firstAfterMs?: number;
  /** The longest pause between two looks, and the pause after a failure. */
  lookEveryMs?: number;
  now?: () => number;
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** What a finished backup is worth saying about itself: numbers only. */
export function reportCreated(logger: Logger, created: Created): void {
  const { manifest, copied, copiedBytes, there, readAgain, repaired, thinned } = created;
  logger.info('backup.finished', { files: manifest.files.length, copied, copiedBytes, there, readAgain, repaired, thinned, goneMeanwhile: manifest.goneMeanwhile.length });
  if (repaired > 0) logger.error('backup.copies_repaired', { reason: 'backup_damaged', count: repaired });
  if (manifest.missing.length > 0) logger.error('backup.files_missing', { reason: 'backup_files_missing', count: manifest.missing.length });
  if (created.thinningFailed !== undefined) logger.error('backup.thinning_failed', { ...diagnose(created.thinningFailed) }, created.thinningFailed);
}

/**
 * Makes a backup whenever the newest one is old enough, and says so when that does not happen. What counts is
 * the place, not this process: after a restart, or with a second instance, nothing is made twice.
 */
export function startSchedule(options: ScheduleOptions): { stop: (graceMs: number) => Promise<void> } {
  const { everyMs, logger, lookEveryMs = HOUR_MS, now = Date.now } = options;
  const ending = new AbortController();
  /** As far as is known. Until something is, the time counts from the start. */
  let newestAt = now();
  let toldAt = -Infinity;
  let timer: NodeJS.Timeout | undefined;
  let running: Promise<void> = Promise.resolve();

  const tellOverdue = (): void => {
    if (now() - newestAt <= everyMs * 1.5 || now() - toldAt < DAY_MS) return;
    toldAt = now();
    logger.error('backup.overdue', { reason: 'backup_overdue', hours: Math.floor((now() - newestAt) / HOUR_MS) }, new ClassifiedError('backup_overdue'));
  };
  /** Answers how long to wait before the next look. */
  const look = async (): Promise<number> => {
    try {
      const found = await options.newest();
      if (found) newestAt = found.getTime();
      const left = found ? newestAt + everyMs - now() : 0;
      if (left > 0) return Math.min(left, lookEveryMs);
      tellOverdue();
      const created = await options.make(ending.signal);
      // By the clock of this computer, as `newest` and `now` are. The moment in the manifest is the database's.
      newestAt = takenAtOf(created.manifest.backupId)?.getTime() ?? now();
      toldAt = -Infinity;
      reportCreated(logger, created);
    } catch (error) {
      const { reason } = diagnose(error);
      if (reason === 'interrupted' && ending.signal.aborted) return lookEveryMs;
      if (reason === 'backup_already_running') logger.info('backup.already_running');
      else logger.error('backup.failed', { ...diagnose(error) }, error);
      tellOverdue();
    }
    return Math.min(everyMs, lookEveryMs);
  };
  const plan = (afterMs: number): void => {
    if (ending.signal.aborted) return;
    timer = setTimeout(() => { running = look().then(plan); }, afterMs);
    timer.unref();
  };
  plan(options.firstAfterMs ?? 60_000);
  // Beside the backups themselves, so that one that never ends is told as well.
  const watching = setInterval(tellOverdue, lookEveryMs);
  watching.unref();

  return {
    stop: async (graceMs) => {
      ending.abort();
      clearTimeout(timer);
      clearInterval(watching);
      let patience: NodeJS.Timeout | undefined;
      await Promise.race([running, new Promise<void>((resolve) => { patience = setTimeout(resolve, graceMs); })]);
      clearTimeout(patience);
    },
  };
}
