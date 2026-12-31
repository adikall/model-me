/**
 * The rules for a new password, as the backend has them (docs/frontend-contract.md): long, and
 * otherwise anything. The backend decides; this only saves a round trip.
 */
export const PASSWORD_MIN = 15;
export const PASSWORD_MAX = 128;
/** The same limit in the units the backend's library counts, of the text as it is sent. */
export const PASSWORD_MAX_UNITS = 2 * PASSWORD_MAX;

/** Characters as a person counts them. */
const lengthOf = (password: string): number => [...password.normalize('NFC')].length;

/** What is wrong with a new password, or nothing. The password itself is never part of the sentence. */
export function passwordProblem(password: string, email = ''): string {
  if (!password) return 'Choose a password.';
  if (lengthOf(password) < PASSWORD_MIN || password.length < PASSWORD_MIN) return `Use at least ${PASSWORD_MIN} characters. A few words in a row work well.`;
  if (lengthOf(password) > PASSWORD_MAX || password.length > PASSWORD_MAX_UNITS) return `Use ${PASSWORD_MAX} characters or fewer.`;
  if (email && password.toLowerCase() === email.trim().toLowerCase()) return 'Don’t use your email address as the password.';
  return '';
}

/** The code after the number sign of the link the setup command prints. */
export const codeInHash = (hash: string): string | undefined => /^#code=([0-9A-Za-z-]{1,64})$/.exec(hash)?.[1];

/** What somebody pasted, the whole link or only the code, as the code. */
export function cleanCode(raw: string): { value: string } | { problem: string } {
  const value = raw.trim();
  if (!value) return { problem: 'Paste the link or the code.' };
  const at = value.indexOf('#code=');
  if (at !== -1) return { value: value.slice(at + '#code='.length) };
  // An address without a code is the one of this page.
  return /^https?:\/\//.test(value) ? { problem: 'That link has no code in it. Copy the whole line the command printed.' } : { value };
}
