/** The ways to sign in: names, addresses and the sentence for each way it can go wrong. */
import { addressOf, openIn, type Open } from './library/address.ts';
import { failureText, type Provider, type SignInMethod } from './account.ts';

export const PROVIDER_NAMES: Record<Provider, string> = { google: 'Google', github: 'GitHub' };
export const METHOD_NAMES: Record<SignInMethod, string> = { ...PROVIDER_NAMES, password: 'Email and password' };

/**
 * One sentence for each code the backend or this site puts in the address (contract,
 * account.signInErrors). The address carries only the code, never the words.
 */
const SENTENCES = new Map<string, string>([
  ['not_invited', 'That address isn’t invited yet. Use the account you were invited with.'],
  ['cancelled', 'You cancelled, so nothing was changed.'],
  ['not_verified', 'That took too long or couldn’t be verified. Please try again.'],
  ['email_not_verified', 'That account has no verified email address. Verify it there, then try again.'],
  ['method_in_use', 'That account is already connected to another Model Me account.'],
  ['too_many_tries', failureText('busy')],
  ['unavailable', failureText('unreachable')],
  ['terms_not_agreed', 'There is no account with that address yet, and none was made. To make one, tick “I agree” on the sign-in page, then continue.'],
  ['account_blocked', failureText('blocked')],
  ['account_closing', failureText('closing')],
  ['session_ended', failureText('signed-out')],
  ['uploads_missing', 'You were signed out before all files were uploaded. Sign in, then add the missing ones again.'],
  ['signed_out', 'You’re signed out.'],
]);
const GENERAL = 'Something went wrong. Please try again.';

/** The code in an address, if there is one: a known one as it is, any other as `failed`. */
export function codeIn(search: string): string | undefined {
  const code = new URLSearchParams(search).get('error');
  if (code === null) return undefined;
  return SENTENCES.has(code) ? code : 'failed';
}
export const sentenceFor = (code: string | undefined): string => (code === undefined ? '' : (SENTENCES.get(code) ?? GENERAL));
/** The other page with the code kept, so the sentence is not lost on the way. */
export const pageWith = (page: '/login' | '/start', code?: string): string => (code === undefined ? page : `${page}?error=${code}`);

/** A board on its way through Google or GitHub: the ids of a library and a project, and nothing else that was open. */
export type Board = Pick<Open, 'library' | 'project'>;
const isId = (prefix: string, id = '') => new RegExp(`^${prefix}_[0-9a-hjkmnp-tv-z]{26}$`).test(id);
const boardOf = ({ library, project }: Open): Board => ({ ...(isId('wsp', library) && { library }), ...(isId('prj', project) && { project }) });

/** What was open in the library when the session ended, or the board that came back from a provider. Only ever that, never an address to go to. */
export const openAfter = (search: string): Open => {
  const back = new URLSearchParams(search).get('back');
  return back ? openIn(back) : { ...boardOf(openIn(search)), find: '' };
};
export const libraryAfter = (search: string): string => addressOf(openAfter(search));
export const boardAfter = (search: string): Board => boardOf(openAfter(search));
/** The same, as it stands in the address of the sign-in page. */
export const backQuery = (search: string): string => {
  const back = new URLSearchParams(search).get('back');
  return back ? `back=${encodeURIComponent(back)}` : libraryAfter(search).split('?')[1] ?? '';
};

const HOSTS: Record<Provider, string> = { google: 'accounts.google.com', github: 'github.com' };
/** Whether an address is the provider's own page. The browser is sent nowhere else. */
export function isProviderPage(provider: Provider, address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, host, username, password } = new URL(address);
  return protocol === 'https:' && host === HOSTS[provider] && !username && !password;
}
