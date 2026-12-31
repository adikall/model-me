/**
 * The page an agent's link opens when it asks to delete something: what would go, by name, and the
 * two answers. Nothing goes without a press here.
 *
 * Every name and description comes from the library or the agent, so it is only ever set as text.
 */
import { AccountError, accountApi, failureText, type Approval } from '../lib/account.ts';
import { approvalIn, approvalQuery, fileLine, whatElse } from '../lib/approval.ts';
import { onReturn } from './arrival.ts';

const root = document.querySelector<HTMLElement>('[data-approve-page]');
if (root) run(root);

function run(page: HTMLElement) {
  const one = <T extends HTMLElement = HTMLElement>(selector: string) => page.querySelector<T>(selector)!;
  const api = accountApi((input, init) => fetch(input, init));
  const id = approvalIn(location.search);
  const views = [...page.querySelectorAll<HTMLElement>('[data-view]')];
  const show = (view: 'loading' | 'closed' | 'ask' | 'end' | 'retry') => views.forEach((el) => (el.hidden = el.dataset.view !== view));
  const banner = one('[data-banner]');
  const title = one('h1');
  const heading = title.textContent;
  const other = [...page.querySelectorAll<HTMLButtonElement>('[data-other-account]')];
  const [keep, remove] = [one<HTMLButtonElement>('[data-keep]'), one<HTMLButtonElement>('[data-delete]')];
  const rest = (busy: boolean) => [keep, remove, ...other].forEach((button) => (button.disabled = busy));
  let asked: Approval | undefined;

  /** One of the five ends. There is nothing more to decide. */
  function end(heading: string, text: string, elsewhere = false) {
    banner.textContent = '';
    title.textContent = heading;
    one('[data-end]').textContent = text;
    one('[data-elsewhere]').hidden = !elsewhere;
    show('end');
    title.focus();
  }
  const deleted = () => end('Deleted for good', 'It’s gone from your library. Go back to your agent. You can close this page.');
  const ended = () => end('This link has ended', failureText('ended'), true);
  function failed(error: unknown) {
    const kind = error instanceof AccountError ? error.kind : 'unreachable';
    // Signed out: sign in first. The link comes back here.
    if (kind === 'signed-out') return location.replace(`/login?${approvalQuery(id)}`);
    if (kind === 'ended') return ended();
    if (kind === 'unfinished') return end('Not finished yet', failureText('unfinished'));
    if (kind === 'outdated') return end('Something has changed since', failureText('outdated'));
    banner.textContent = error instanceof AccountError ? error.message : failureText('unreachable');
    if (!asked) show('retry');
  }

  const item = (name: string, detail = '') => {
    const li = document.createElement('li');
    li.append(Object.assign(document.createElement('bdi'), { textContent: name }), ...(detail ? [Object.assign(document.createElement('span'), { textContent: detail })] : []));
    return li;
  };
  function list(name: string, items: HTMLLIElement[]) {
    const group = one(`[data-group="${name}"]`);
    group.hidden = items.length === 0;
    // With a long list, how much goes is seen without scrolling.
    group.querySelector('[data-count]')!.textContent = items.length > 1 && name !== 'changes' ? ` (${items.length})` : '';
    group.querySelector('ul')!.replaceChildren(...items);
  }
  function paint(next: Approval) {
    asked = next;
    title.textContent = heading;
    one('[data-agent]').textContent = next.agent;
    one('[data-workspace]').textContent = next.workspace;
    list('characters', next.characters.map((name) => item(name)));
    list('scenes', next.scenes.map((name) => item(name)));
    list('files', next.files.map((file) => item(...fileLine(file))));
    list('changes', whatElse(next).map(({ name, text }) => {
      const li = document.createElement('li');
      li.append(...(name === undefined ? [] : [Object.assign(document.createElement('bdi'), { textContent: name }), ' ']), text);
      return li;
    }));
    one('[data-email]').textContent = next.email;
    show('ask');
    title.focus();
  }

  async function answer(yes: boolean) {
    if (!asked) return;
    banner.textContent = '';
    rest(true);
    try {
      if (await api.answerApproval(id, yes ? { delete: true, seen: asked.seen } : { delete: false })) deleted();
      else end('Nothing was deleted', 'Everything is as it was. Go back to your agent. You can close this page.');
    } catch (error) {
      failed(error);
    } finally {
      rest(false);
    }
  }
  remove.addEventListener('click', () => void answer(true));
  keep.addEventListener('click', () => void answer(false));
  other.forEach((button) =>
    button.addEventListener('click', async () => {
      rest(true);
      banner.textContent = '';
      try {
        await api.signOut();
        location.assign(`/login?${approvalQuery(id)}`);
      } catch (error) {
        failed(error);
      } finally {
        rest(false);
      }
    }),
  );

  async function arrive() {
    if (document.documentElement.dataset.account !== 'open') return show('closed');
    if (!id) return ended();
    asked = undefined;
    banner.textContent = '';
    show('loading');
    try {
      const found = await api.approval(id);
      if (found === 'deleted') deleted();
      else paint(found);
    } catch (error) {
      failed(error);
    }
  }
  one<HTMLButtonElement>('[data-retry]').addEventListener('click', () => void arrive());
  onReturn(() => void arrive());
  void arrive();
}
