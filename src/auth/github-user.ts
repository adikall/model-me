import * as z from 'zod';

/**
 * Who a GitHub account is, read with the token of one sign-in. The session library would take
 * the address a person shows on the public profile, which may be any of theirs. Here it is
 * always the primary one, with GitHub's own word on whether it is verified.
 */
const API = 'https://api.github.com';
/** Together with the code exchange before it, less than a callback may take. */
const TIMEOUT_MS = 10_000;

const profile = z.object({ id: z.int().positive(), login: z.string(), name: z.string().nullish() });
const addresses = z.array(z.object({ email: z.string().min(1), primary: z.boolean(), verified: z.boolean() }));

export interface GitHubUser {
  id: number;
  name: string;
  /** Undefined when GitHub names no primary address. */
  email: string | undefined;
  emailVerified: boolean;
}

/** Null when either answer fails, cannot be read or takes too long: then nobody gets in. Never throws, so the token is in no error. */
export async function gitHubUser(token: string, timeoutMs = TIMEOUT_MS): Promise<GitHubUser | null> {
  const signal = AbortSignal.timeout(timeoutMs);
  const read = async (path: '/user' | '/user/emails?per_page=100'): Promise<unknown> => {
    const response = await fetch(`${API}${path}`, { signal, redirect: 'error', headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json', 'user-agent': 'model-me-core' } });
    return response.ok ? response.json() : null;
  };
  try {
    const [user, list] = await Promise.all([read('/user'), read('/user/emails?per_page=100')]);
    const { id, login, name } = profile.parse(user);
    const primary = addresses.parse(list).find((entry) => entry.primary);
    return { id, name: name || login, email: primary?.email, emailVerified: primary?.verified ?? false };
  } catch {
    return null;
  }
}
