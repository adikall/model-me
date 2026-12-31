import { takenAtOf } from './manifest.ts';

const DAY_MS = 86_400_000;
const DAILY_DAYS = 7;

/**
 * Which backups stay: all of the last 24 hours, of the last seven days the newest of each day, before that the newest of each
 * week, and none that is older than `keepDays`. The newest one of all always stays, however old it is.
 * Days and weeks are those of UTC.
 */
export function backupsToKeep(backupIds: readonly string[], now: Date, keepDays: number): Set<string> {
  const keep = new Set<string>();
  const taken = new Set<string>();
  const newestFirst = [...backupIds].sort().reverse();
  const [newest] = newestFirst;
  if (newest !== undefined) keep.add(newest);
  for (const backupId of newestFirst) {
    const at = takenAtOf(backupId)?.getTime();
    if (at === undefined) continue;
    const age = now.getTime() - at;
    if (age > keepDays * DAY_MS) continue;
    const day = Math.floor(at / DAY_MS);
    // Day 0 was a Thursday; weeks begin on Monday. Every day also counts for its week, so the last one of a week is there when its day has passed.
    const slots = [...(age <= DAILY_DAYS * DAY_MS ? [`day ${day}`] : []), `week ${Math.floor((day + 3) / 7)}`];
    if (age <= DAY_MS || slots.some((slot) => !taken.has(slot))) keep.add(backupId);
    for (const slot of slots) taken.add(slot);
  }
  return keep;
}
