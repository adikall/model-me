/**
 * The page an agent opens: who is asking, for which workspace, and Allow or Cancel.
 *
 * Everything about the agent is its own claim, so it is only ever set as text. The signed
 * query of this page goes back to the backend as it came; the page takes nothing else from it.
 */
import { AccountError, accountApi, failureText, type AgentRequest } from '../lib/account.ts';
import { destination, isAnswerAddress, reasonIn, requestIn } from '../lib/agents.ts';
import { onReturn } from './arrival.ts';

const root = document.querySelector<HTMLElement>('[data-connect-page]');
if (root) run(root);

function run(page: HTMLElement) {
  const one = <T extends HTMLElement = HTMLElement>(selector: string) => page.querySelector<T>(selector)!;
  const api = accountApi((input, init) => fetch(input, init));
  const request = requestIn(location.search);
  const views = [...page.querySelectorAll<HTMLElement>('[data-view]')];
  const show = (view: 'loading' | 'closed' | 'ask' | 'end' | 'retry') => views.forEach((el) => (el.hidden = el.dataset.view !== view));
  const banner = one('[data-banner]');
  const title = one('h1');
  const say = (text: string) => {
    banner.textContent = text;
  };
  const pick = one<HTMLSelectElement>('#connect-workspace');
  const pickError = one('#connect-workspace-error');
  const allow = one<HTMLButtonElement>('[data-allow]');
  const cancel = one<HTMLButtonElement>('[data-cancel]');
  const other = one<HTMLButtonElement>('[data-other-account]');
  const buttons = [allow, cancel, other];
  let asked: AgentRequest | undefined;

  /** The last thing this page says. There is nothing more to press. */
  function end(heading: string, text: string) {
    say('');
    title.textContent = heading;
    one('[data-end]').textContent = text;
    show('end');
    title.focus();
  }
  function failed(error: unknown) {
    const kind = error instanceof AccountError ? error.kind : 'unreachable';
    // Signed out: sign in first. The request goes along and comes back here.
    if (kind === 'signed-out') return location.replace(`/login?${request}`);
    if (kind === 'expired') return end('Connect again', failureText('expired'));
    say(error instanceof AccountError ? error.message : failureText('unreachable'));
    if (!asked) show('retry');
  }

  function paint(next: AgentRequest) {
    asked = next;
    title.replaceChildren('Let ', Object.assign(document.createElement('bdi'), { textContent: next.name }), ' use your library?');
    one('[data-to]').textContent = destination(next);
    one('[data-identified]').hidden = next.identifiedBy === null;
    one('[data-identified-by]').textContent = next.identifiedBy ?? '';
    const [only] = next.workspaces;
    const several = next.workspaces.length > 1;
    one('[data-one-workspace]').hidden = several;
    one('[data-workspace]').textContent = only?.name ?? 'My characters';
    one('[data-first-workspace]').hidden = only !== undefined;
    one('[data-several-workspaces]').hidden = !several;
    pick.replaceChildren(new Option('Choose a workspace', ''), ...next.workspaces.map((w) => new Option(w.name, w.workspaceId)));
    one('[data-access]').hidden = next.access === 'read';
    one('[data-read-only]').hidden = next.access !== 'read';
    one('[data-email]').textContent = next.email;
    show('ask');
    title.focus();
  }

  const rest = (busy: boolean) => buttons.forEach((button) => (button.disabled = busy));
  async function answer(allowed: boolean) {
    if (!asked) return;
    say('');
    pickError.textContent = '';
    pick.removeAttribute('aria-invalid');
    if (allowed && asked.workspaces.length > 1 && !pick.value) {
      pickError.textContent = 'Choose the workspace this agent may use.';
      pick.setAttribute('aria-invalid', 'true');
      pick.focus();
      return;
    }
    const read = asked.access === 'read' || one<HTMLInputElement>('#access-read').checked;
    // Always the one this page shows: also that there was none, and the first is to be made.
    const [only] = asked.workspaces;
    const where = only ? { workspaceId: asked.workspaces.length > 1 ? pick.value : only.workspaceId } : { firstWorkspace: true as const };
    rest(true);
    try {
      const url = await api.answerAgent(request, allowed ? { allow: true, access: read ? 'read' : 'read_and_save', ...where } : { allow: false });
      if (!isAnswerAddress(url)) throw new AccountError('rejected', failureText('rejected'));
      // An app of this device takes the answer without the page being left, so it says how it ended.
      if (!url.startsWith('/')) end(allowed ? 'You’re connected' : 'Nothing was allowed', allowed ? 'Go back to your agent. You can close this page.' : 'Your agent was told no. You can close this page.');
      location.assign(url);
    } catch (error) {
      if (error instanceof AccountError && error.kind === 'changed') await askAgain(error.message);
      else failed(error);
    } finally {
      rest(false);
    }
  }
  /** Nothing was allowed: the same request once more, with the workspaces there are now, and why. */
  async function askAgain(why: string) {
    try {
      paint(await api.agentRequest(request));
      say(why);
    } catch (error) {
      failed(error);
    }
  }
  allow.addEventListener('click', () => void answer(true));
  cancel.addEventListener('click', () => void answer(false));
  pick.addEventListener('change', () => {
    pickError.textContent = '';
    pick.removeAttribute('aria-invalid');
  });
  other.addEventListener('click', async () => {
    rest(true);
    say('');
    try {
      await api.signOut();
      location.assign(`/login?${request}`);
    } catch (error) {
      failed(error);
    } finally {
      rest(false);
    }
  });

  async function arrive() {
    if (document.documentElement.dataset.account !== 'open') return show('closed');
    if (!request) return end('Connect an agent', reasonIn(location.search));
    asked = undefined;
    say('');
    show('loading');
    try {
      paint(await api.agentRequest(request));
    } catch (error) {
      failed(error);
    }
  }
  one<HTMLButtonElement>('[data-retry]').addEventListener('click', () => void arrive());
  one<HTMLAnchorElement>('[data-home]').href = '/library';
  onReturn(() => void arrive());
  void arrive();
}
