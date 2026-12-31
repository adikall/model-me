import { COMMON_PASSWORDS } from './common-passwords.ts';

/**
 * What a password must be, after NIST SP 800-63B-4: long, because it is the only thing asked
 * for, and otherwise anything. How it is stored and compared is the session library's work.
 */
export const PASSWORD_MIN = 15;
export const PASSWORD_MAX = 128;
/** The same limit in the units the library counts: a character beyond the first plane is two of them. */
export const PASSWORD_MAX_UNITS = 2 * PASSWORD_MAX;

/**
 * The same password whichever way a keyboard composed it. The library compares it so as well, but
 * counts the text as it was sent; given this form, what was accepted once is never too long later.
 */
export const composed = (password: string): string => password.normalize('NFC');
/** Characters as a person counts them. */
const lengthOf = (password: string): number => Array.from(composed(password)).length;
/** Both also hold for the text as it was sent, which is what the library counts. */
export const isLongEnough = (password: string): boolean => lengthOf(password) >= PASSWORD_MIN && password.length >= PASSWORD_MIN;
export const isShortEnough = (password: string): boolean => lengthOf(password) <= PASSWORD_MAX && password.length <= PASSWORD_MAX_UNITS;

/** Whether it is what anybody would try first: the address itself, one character over and over, or a common one. */
export function isGuessable(password: string, email: string): boolean {
  // Folded as the library folds it before hashing, so another spelling of the same password is no way round.
  const folded = password.normalize('NFKC').toLowerCase();
  return folded === email.normalize('NFKC').toLowerCase() || COMMON_PASSWORDS.has(folded) || new Set(folded).size === 1;
}
