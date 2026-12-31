import { randomBytes } from 'node:crypto';

const CROCKFORD = '0123456789abcdefghjkmnpqrstvwxyz';

/** The character class of a lower-case ULID body, for patterns that validate identifiers. */
export const ULID_PATTERN = '[0-9a-hjkmnp-tv-z]{26}';

/** A lower-case ULID: 48 bits of time, 80 random bits. Sortable by creation time, never derived from a name. */
function ulid(now: number = Date.now()): string {
  let time = '';
  let rest = now;
  for (let index = 0; index < 10; index += 1) {
    time = CROCKFORD.charAt(rest % 32) + time;
    rest = Math.floor(rest / 32);
  }
  let random = '';
  const bytes = randomBytes(16);
  for (let index = 0; index < 16; index += 1) random += CROCKFORD.charAt((bytes[index] ?? 0) % 32);
  return time + random;
}

export type IdPrefix = 'wsp' | 'agt' | 'chr' | 'scn' | 'ref' | 'upl' | 'prj' | 'rmv';

export function newId(prefix: IdPrefix): string {
  return `${prefix}_${ulid()}`;
}

/** An opaque name for a stored file. It never leaves the service. */
export function newMediaHandle(): string {
  return `mh_${randomBytes(18).toString('base64url')}`;
}
