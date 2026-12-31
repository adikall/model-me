/**
 * A fixed-window counter held in this process, for failures, and for the calls of an agent
 * (call-limit.ts). `blocked` says whether a subject has used up its window, `fail` records one more. Entries expire on their
 * own, and the table is bounded so a flood of distinct subjects cannot grow it without limit.
 */
export interface FailureLimiter {
  /** Seconds until the subject may try again, or 0 when it is not blocked. */
  blocked(subject: string): number;
  fail(subject: string, times?: number): void;
  /** Takes one failure back. */
  forgive(subject: string): void;
  /** Starts the subject over. */
  forget(subject: string): void;
  /** How many subjects the table holds. */
  size(): number;
}

export function createFailureLimiter(options: { limit: number; windowMs: number; maxSubjects?: number; now?: () => number }): FailureLimiter {
  const now = options.now ?? Date.now;
  const maxSubjects = options.maxSubjects ?? 10_000;
  const windows = new Map<string, { started: number; failures: number }>();
  const current = (subject: string) => {
    const entry = windows.get(subject);
    if (entry && now() - entry.started >= options.windowMs) {
      windows.delete(subject);
      return undefined;
    }
    return entry;
  };
  return {
    blocked: (subject) => {
      const entry = current(subject);
      if (!entry || entry.failures < options.limit) return 0;
      return Math.max(1, Math.ceil((entry.started + options.windowMs - now()) / 1000));
    },
    fail: (subject, times = 1) => {
      const entry = current(subject);
      if (entry) {
        entry.failures += times;
        return;
      }
      if (windows.size >= maxSubjects) {
        // Drop the oldest window. Map iteration order is insertion order.
        const oldest = windows.keys().next();
        if (!oldest.done) windows.delete(oldest.value);
      }
      windows.set(subject, { started: now(), failures: times });
    },
    forgive: (subject) => {
      const entry = current(subject);
      if (entry && entry.failures > 0) entry.failures -= 1;
    },
    forget: (subject) => { windows.delete(subject); },
    size: () => windows.size,
  };
}

/** Thrown to answer 429 with a Retry-After the limiter computed. */
export class RateLimited extends Error {
  readonly retryAfterSeconds: number;

  constructor(retryAfterSeconds: number) {
    super('rate_limited');
    this.name = 'RateLimited';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
