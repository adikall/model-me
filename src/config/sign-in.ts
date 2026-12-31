import type { Reader } from './reader.ts';

export interface ProviderSettings {
  clientId: string;
  clientSecret: string;
}
export type ProviderName = 'google' | 'github';
/** In the order the sign-in page shows them. */
export const PROVIDERS = ['google', 'github'] as const satisfies readonly ProviderName[];

export interface SignInConfig {
  /** Empty by default: sign-in is then with email and password, and nothing is called. */
  providers: Partial<Record<ProviderName, ProviderSettings>>;
  /** The invited addresses, in lower case. Never empty while a provider is on and sign-up is by invitation. */
  emails: string[];
  /** The owner's email and password. On by itself while no provider is. */
  password: boolean;
  /** Null while sign-up is by invitation, which is the default. Otherwise anybody with a provider account may make one here. */
  signUp: Terms | null;
  /** The texts that somebody who was here before sign-up opened is asked to agree to, once. Null, which is the default, asks nobody. */
  askTerms: Terms | null;
  /** Where somebody writes who cannot get into their account. */
  supportEmail: string | null;
  /** Whether people can delete a workspace and close their account on `/account`. Off by default. */
  accountPage: boolean;
}

/** What somebody is shown and agrees to: before an account is made for them, or once if they have one already. */
export interface Terms {
  /** Which version of both texts that is. It is stored with the account. */
  termsVersion: string;
  termsUrl: string;
  privacyUrl: string;
}

/** One plain address. No wildcard: every invited person is named. */
const ADDRESS = /^[^\s@,*]+@[^\s@,*]+\.[^\s@,*]+$/;

const settingsOf = (name: ProviderName): { id: string; secret: string; secretFile: string } => {
  const prefix = `${name.toUpperCase()}_CLIENT`;
  return { id: `${prefix}_ID`, secret: `${prefix}_SECRET`, secretFile: `${prefix}_SECRET_FILE` };
};

/** Whether any provider setting is present, complete or not. */
const anyProviderSetting = ({ get }: Reader): boolean => PROVIDERS.some((name) => Object.values(settingsOf(name)).some((setting) => get(setting) !== undefined));

/** PASSWORD_SIGN_IN turns it on beside a provider. Without one it is the only way in, so it cannot be turned off. */
export function passwordSetting(read: Reader): boolean {
  const alone = !anyProviderSetting(read);
  const said = read.get('PASSWORD_SIGN_IN');
  if (said !== undefined && said !== 'on' && (said !== 'off' || alone)) read.problems.add('PASSWORD_SIGN_IN');
  return alone || said === 'on';
}

export function signInSettings(read: Reader): SignInConfig {
  const { problems, get, secretFile } = read;
  const providers: SignInConfig['providers'] = {};
  for (const name of PROVIDERS) {
    const names = settingsOf(name);
    const clientId = get(names.id);
    const secretGiven = get(names.secret) !== undefined || get(names.secretFile) !== undefined;
    if (clientId === undefined && !secretGiven) continue;
    const clientSecret = get(names.secret) ?? secretFile(names.secretFile);
    if (clientId === undefined) problems.add(names.id);
    if (!secretGiven) problems.add(`${names.secret} or ${names.secretFile}`);
    if (clientId !== undefined && clientSecret !== undefined) providers[name] = { clientId, clientSecret };
  }
  const signUp = signUpSettings(read, Object.keys(providers).length > 0);
  const ask = get('ASK_TERMS') ?? 'off';
  if (ask !== 'on' && ask !== 'off') problems.add('ASK_TERMS');
  const terms = signUp.open || ask === 'on' ? termsSettings(read) : null;
  const supportEmail = get('SUPPORT_EMAIL') ?? null;
  // Somebody who is shut out has to be able to ask somebody. With open sign-up that is a stranger.
  if (supportEmail === null ? signUp.open : !ADDRESS.test(supportEmail)) problems.add('SUPPORT_EMAIL');
  const accountPage = get('ACCOUNT_PAGE') ?? 'off';
  // A stranger who can make an account has to be able to close it.
  if (accountPage !== 'on' && (accountPage !== 'off' || signUp.open)) problems.add('ACCOUNT_PAGE');
  const emails = (get('SIGN_IN_EMAILS') ?? '').split(',').map((item) => item.trim().toLowerCase()).filter((item) => item !== '');
  // Without the list anybody with a Google or GitHub account could sign up. That has to be said, not left out.
  const invalid = emails.some((item) => !ADDRESS.test(item));
  if (invalid || (emails.length === 0 && Object.keys(providers).length > 0 && !signUp.open)) problems.add('SIGN_IN_EMAILS');
  return { providers, emails: [...new Set(emails)], password: passwordSetting(read), signUp: signUp.open ? terms : null, askTerms: ask === 'on' ? terms : null, supportEmail, accountPage: accountPage === 'on' };
}

const TERMS_VERSION = /^[A-Za-z0-9][A-Za-z0-9._-]{0,39}$/;

/**
 * SIGN_UP, and what it needs. Open without a provider would let nobody in, and open without the two
 * texts would make accounts for people who were shown nothing: either stops the start.
 */
function signUpSettings({ problems, get }: Reader, withProvider: boolean): { open: boolean } {
  const said = get('SIGN_UP') ?? 'invitation';
  if (said !== 'open') {
    if (said !== 'invitation') problems.add('SIGN_UP');
    return { open: false };
  }
  if (!withProvider) problems.add('SIGN_UP');
  return { open: true };
}

function termsSettings({ problems, get }: Reader): Terms {
  const termsVersion = get('TERMS_VERSION') ?? '';
  if (!TERMS_VERSION.test(termsVersion)) problems.add('TERMS_VERSION');
  const [termsUrl, privacyUrl] = (['TERMS_URL', 'PRIVACY_URL'] as const).map((name) => {
    const url = get(name) ?? '';
    if (!isWebAddress(url)) problems.add(name);
    return url;
  }) as [string, string];
  return { termsVersion, termsUrl, privacyUrl };
}

function isWebAddress(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const { protocol, username, password } = new URL(value);
  return protocol === 'https:' && username === '' && password === '';
}
