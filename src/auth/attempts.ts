import { createFailureLimiter } from './rate-limit.ts';

const WINDOW_MS = 15 * 60_000;
/** The same numbers for setup codes and for passwords. */
const PER_ADDRESS = 5;
const OVERALL = 30;
const MAX_KNOWN = 1_000;

/** One try that has begun. It counts as a wrong one until something else is said. */
export interface Attempt {
  /** It was right: forgets what was wrong from this address before, and remembers the address. */
  right(): void;
  /** It ended for a reason that says nothing about the secret. */
  void(): void;
}

export interface Attempts {
  /** Counts one try, or says how many seconds to wait. */
  begin(address: string): Attempt | { wait: number };
  /** Remembers an address that has proved in another way whose it is. */
  trust(address: string): void;
}

/**
 * Limits wrong tries at one secret: per client address, and overall for whoever has many
 * addresses. A password is counted before it is looked at, so that many at once are no way round.
 * A setup code that is live is not counted at all (account/password-routes.ts).
 *
 * The overall limit must not become a way to lock the owner out. So it does not hold for an
 * address that was right before; those still have their own limit.
 */
export function createAttempts(): Attempts {
  const perAddress = createFailureLimiter({ limit: PER_ADDRESS, windowMs: WINDOW_MS });
  const overall = createFailureLimiter({ limit: OVERALL, windowMs: WINDOW_MS });
  const known = new Set<string>();
  const trust = (address: string): void => {
    perAddress.forget(address);
    known.delete(address);
    known.add(address);
    const [oldest] = known;
    if (known.size > MAX_KNOWN && oldest !== undefined) known.delete(oldest);
  };
  return {
    trust,
    begin: (address) => {
      const wait = Math.max(perAddress.blocked(address), known.has(address) ? 0 : overall.blocked('all'));
      if (wait > 0) return { wait };
      perAddress.fail(address);
      overall.fail('all');
      return {
        right: () => {
          overall.forgive('all');
          trust(address);
        },
        void: () => {
          overall.forgive('all');
          perAddress.forgive(address);
        },
      };
    },
  };
}
