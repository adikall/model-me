import { AsyncLocalStorage } from 'node:async_hooks';
import type pg from 'pg';

/**
 * When the service looks in the database for what is to be done (decision 0033).
 *
 * A hosted database sleeps while nobody asks it anything, and it is paid for by the hour it is awake. So with nothing to do nobody
 * here asks it more than once an hour, all of them in the same moment. In between a look happens
 * - at the moment for which something is written down: every look says when the next one is needed;
 * - once, a minute after somebody used the database, a person, an agent or a message from Stripe: it is awake then, and whatever they left
 *   behind, or another process wrote down meanwhile, is found soon. Later would find it asleep again, or keep it from going to sleep;
 * - again after its pace, as long as something is unfinished or could not be done. Nobody's visit hurries that.
 */
export interface Look {
  /** At once. Called while it is going on, it goes round once more. */
  now(): void;
  /** Within a minute, or at its pace while something is unfinished: there is something new, and it was left here by another look, which does not count as use. */
  soon(): void;
  /** What is going on, if anything. */
  readonly running: Promise<void> | undefined;
}
export interface Looks {
  /**
   * `work` answers in how many milliseconds it is needed again, or null when nothing is waiting. What is needed sooner than after `paceMs`
   * waits until then, except through `now`. `hourly` is true at the start and once an hour. If it rejects, it is tried again after its pace.
   * With a pace of an hour nobody's visit wakes it.
   */
  add(paceMs: number, work: (hourly: boolean) => Promise<number | null>): Look;
  /** Everything at once, now and then every hour. */
  start(): void;
  stop(): void;
}

const AFTER_USE_MS = 60_000;

/** Who is asking the database. Nothing said means somebody who came to the service, or something they set going. */
const asking = new AsyncLocalStorage<'look' | 'probe'>();
/** For a check that only wants to know whether the database is there: it does not count as use. */
export const asProbe = <T>(work: () => T): T => asking.run('probe', work);

/** For what is set going while the service starts, and may ask only later: nobody came yet, so it does not count as use. */
export const asStart = <T>(work: () => T): T => asking.run('look', work);

/** What was asked of this pool: `used` is told of each time somebody else than a look or a probe takes a connection. */
export function watchUse(pool: pg.Pool, used: () => void): { /** When anybody but a probe asked last, or a connection was lost, on the clock of `performance.now`. */ lastAsked: () => number } {
  let last = performance.now();
  const connect = pool.connect.bind(pool) as (...args: unknown[]) => unknown;
  // `pool.query` takes its connection here too, and before anything is waited for, so it is still known who asks.
  pool.connect = ((...args: unknown[]) => {
    const who = asking.getStore();
    if (who !== 'probe') last = performance.now();
    if (who === undefined) used();
    return connect(...args);
  }) as typeof pool.connect;
  pool.on('error', () => { last = performance.now(); });
  return { lastAsked: () => last };
}

export function createLooks(everyMs: number): Looks & { used: () => void } {
  let started = false;
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const all: { tick: () => void; used: () => void; stop: () => void }[] = [];

  const add: Looks['add'] = (paceMs, work) => {
    let running: Promise<void> | undefined;
    let again = false;
    let hourly = false;
    /** While something is unfinished, not before its pace is over. */
    let notBefore = -Infinity;
    let next: { at: number; timer: NodeJS.Timeout } | undefined;
    /** What was wished for while it was going on. */
    let wished = Infinity;

    const forget = (): void => { clearTimeout(next?.timer); next = undefined; };
    /** The earliest wish wins. */
    const at = (moment: number): void => {
      if (running) {
        wished = Math.min(wished, moment);
        return;
      }
      const when = Math.max(moment, notBefore);
      // Whatever is further away than that, the hourly look finds again.
      if (stopped || when === Infinity || (next && next.at <= when)) return;
      forget();
      const wait = Math.max(when - performance.now(), 0);
      if (wait >= everyMs) return;
      next = { at: when, timer: setTimeout(now, wait) };
      next.timer.unref();
    };
    const now = (): void => {
      if (stopped) return;
      if (running) {
        again = true;
        return;
      }
      forget();
      const first = hourly;
      hourly = false;
      running = asking.run('look', () => work(first)).catch(() => 0).then((ms) => {
        running = undefined;
        const endedAt = performance.now();
        notBefore = ms !== null && ms < paceMs ? endedAt + paceMs : -Infinity;
        const moment = Math.min(wished, ms === null ? Infinity : endedAt + ms);
        wished = Infinity;
        if (again) {
          again = false;
          now();
        } else {
          at(moment);
        }
      });
    };
    const soon = (): void => { at(performance.now() + Math.min(AFTER_USE_MS, paceMs)); };
    all.push({ tick: () => { hourly = true; now(); }, used: () => { if (paceMs < everyMs) soon(); }, stop: forget });
    return { now, soon, get running() { return running; } };
  };

  const tick = (): void => { for (const look of all) look.tick(); };
  return {
    add,
    used: () => { if (started) for (const look of all) look.used(); },
    start: () => {
      started = true;
      tick();
      timer = setInterval(tick, everyMs);
      timer.unref();
    },
    stop: () => {
      stopped = true;
      clearInterval(timer);
      for (const look of all) look.stop();
    },
  };
}
