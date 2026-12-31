import type { Reader } from './reader.ts';

export interface SentrySettings {
  /** Where reports are posted. Built from the DSN's host, path and project. */
  url: string;
  publicKey: string;
  environment: string;
  release: string | undefined;
}

export interface PostHogSettings {
  /** The capture address on the configured host. */
  url: string;
  key: string;
}

/** Both are absent unless the operator sets them, and then nothing is ever sent. */
export interface MonitoringConfig {
  sentry?: SentrySettings;
  posthog?: PostHogSettings;
}

export const POSTHOG_DEFAULT_HOST = 'https://us.i.posthog.com';

/** An address reports may go to: https, or http to this machine itself. */
function address(value: string): URL | undefined {
  if (!URL.canParse(value)) return undefined;
  const url = new URL(value);
  const local = url.protocol === 'http:' && ['127.0.0.1', 'localhost'].includes(url.hostname);
  return (url.protocol === 'https:' || local) && url.search === '' && url.hash === '' && url.password === '' ? url : undefined;
}

export function sentrySettings({ problems, get }: Pick<Reader, 'problems' | 'get'>): SentrySettings | undefined {
  const environment = get('SENTRY_ENVIRONMENT') ?? 'production';
  // Sentry's own limits: at most 64 characters, no space or slash, and not the word None.
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(environment) || environment === 'None') problems.add('SENTRY_ENVIRONMENT');
  const release = get('SENTRY_RELEASE');
  if (release !== undefined && !/^[A-Za-z0-9][A-Za-z0-9._@+-]{0,199}$/.test(release)) problems.add('SENTRY_RELEASE');
  const dsn = get('SENTRY_DSN');
  if (dsn === undefined) return undefined;
  const url = address(dsn);
  const path = /^((?:\/[A-Za-z0-9._-]+)*)\/(\d+)$/.exec(url?.pathname ?? '');
  if (!url || !path || !/^[A-Za-z0-9]{1,64}$/.test(url.username)) {
    problems.add('SENTRY_DSN');
    return undefined;
  }
  return { url: `${url.origin}${path[1] ?? ''}/api/${path[2] ?? ''}/envelope/`, publicKey: url.username, environment, release };
}

export function posthogSettings({ problems, get }: Pick<Reader, 'problems' | 'get'>): PostHogSettings | undefined {
  const host = address(get('POSTHOG_HOST') ?? POSTHOG_DEFAULT_HOST);
  if (!host || host.username !== '' || host.pathname !== '/') problems.add('POSTHOG_HOST');
  const key = get('POSTHOG_KEY');
  if (key === undefined) return undefined;
  // A project key only. A personal key (phx_…) is a secret that can read the account, so it is refused.
  if (!/^phc_[A-Za-z0-9_-]{8,128}$/.test(key)) problems.add('POSTHOG_KEY');
  return host && { url: `${host.origin}/batch/`, key };
}
