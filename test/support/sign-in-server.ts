import { startProgramHost } from './agent-client.ts';
import { CLIENTS, gitHubPerson, googlePerson, startFakeProviders } from './fake-providers.ts';
import { startTestService } from './library.ts';
import { loadPages } from '../../src/http/pages.ts';

/**
 * The real service beside the stand-in for Google and GitHub, for the website's own browser test
 * (web/tests/sign-in). It needs TEST_DATABASE_URL, a throwaway server, and is no part of the service.
 *
 *   SITE_ORIGIN=http://127.0.0.1:4178 PORT=4179 PROVIDER_PORT=4180 OPEN_PORT=4182 node test/support/sign-in-server.ts
 */
const { SITE_ORIGIN = '', PORT = '', PROVIDER_PORT = '', OPEN_PORT = '' } = process.env;
const providers = await startFakeProviders(Number(PROVIDER_PORT));
/** A second service, with sign-up open. It shows its own pages, so no website stands in front of it. */
const open = `http://127.0.0.1:${OPEN_PORT}`;
providers.state.redirectUris = new Set([SITE_ORIGIN, open].flatMap((origin) => ['google', 'github'].map((provider) => `${origin}/api/auth/callback/${provider}`)));
// One person with another address at each provider. Only the first one is invited.
providers.people.google = googlePerson('mina@example.test');
providers.people.github = gitHubPerson('mina-at-work@example.test');
// Someone new, for the agent's test, so that the two tests do not share a library.
providers.people.another = googlePerson('lena@example.test');
// And one more who has no workspace yet, for the test with two tabs.
providers.people.third = googlePerson('noor@example.test');
// And one for the library page.
providers.people.fourth = googlePerson('ines@example.test');
// An agent program that says who it is at an address of its own, as the usual ones on a computer do.
const programs = await startProgramHost();
programs.publish('desk', { client_name: 'Desk agent', redirect_uris: ['http://localhost/callback', 'http://127.0.0.1/callback'], application_type: 'native' });
// A test may say which address its person comes from, as the website's forwarding does, because each address may sign in ten times a minute.
if (OPEN_PORT) {
  await startTestService({ PORT: OPEN_PORT, TRUSTED_PROXY_HOPS: '1', ...CLIENTS.google, ...CLIENTS.github, SIGN_UP: 'open', ACCOUNT_PAGE: 'on', TERMS_VERSION: '2026-12-29', TERMS_URL: 'https://model-me.test/terms', PRIVACY_URL: 'https://model-me.test/privacy', SUPPORT_EMAIL: 'help@model-me.test' }, undefined, () => loadPages());
}
await startTestService({ TRUSTED_PROXY_HOPS: '1', PORT, PUBLIC_URL: `http://127.0.0.1:${PORT}`, BROWSER_ORIGINS: SITE_ORIGIN, ...CLIENTS.google, ...CLIENTS.github, SIGN_IN_EMAILS: 'mina@example.test, lena@example.test, noor@example.test, ines@example.test' });
