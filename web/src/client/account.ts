/**
 * The person's own page: their address, their workspaces with a copy of each, and the two things
 * that cannot be undone, deleting a workspace and closing the account. As on /approve the server
 * says by name what would go, and a press deletes exactly that or nothing.
 *
 * Every name comes from the library or an agent, so it is only ever set as text. An address for a
 * copy works once; it is in the page while it is on screen, and nowhere else.
 */
import { AccountError, accountApi, failureText, isProvider, type Closing, type Copy, type Going, type Method, type Session } from '../lib/account.ts';
import { countText, holds, planGoes, sizeText, whatGoes } from '../lib/closing.ts';
import { codeIn, isProviderPage, METHOD_NAMES, pageWith, sentenceFor } from '../lib/sign-in.ts';
import { loadFilesLine } from '../lib/after-plan.ts';
import { onReturn } from './arrival.ts';
import { field, hidePasswords, mailTo, revealable } from './fields.ts';

const root = document.querySelector<HTMLElement>('[data-account-page]');
if (root) run(root);

function run(page: HTMLElement) {
  const one = <T extends HTMLElement = HTMLElement>(selector: string) => page.querySelector<T>(selector)!;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]) => {
    const el = Object.assign(document.createElement(tag), props);
    el.append(...children);
    return el;
  };
  const api = accountApi((input, init) => fetch(input, init));
  const views = [...page.querySelectorAll<HTMLElement>('[data-view]')];
  const show = (view: 'loading' | 'closed' | 'off' | 'account' | 'ask' | 'end' | 'retry') => views.forEach((el) => (el.hidden = el.dataset.view !== view));
  const banner = one('[data-banner]');
  const title = one('h1');
  const [keep, remove] = [one<HTMLButtonElement>('[data-keep]'), one<HTMLButtonElement>('[data-delete]')];
  const providers = [...page.querySelectorAll<HTMLButtonElement>('[data-provider]')];
  const again = one<HTMLFormElement>('[data-again-password]');
  const password = field(one, 'again-password');
  revealable(page);
  let methods: Method[] = [];
  /** What this service lets people sign in with now. A method may still be connected and be switched off. */
  let on: Session['signInWith'] = [];
  /** What the person is asked about: the answer that is on the page, and which workspace, if it is about one. */
  let asked: { what: Closing; workspaceId?: string } | undefined;

  /** One thing at a time. Every button rests meanwhile. */
  async function busy(work: () => Promise<void>) {
    const buttons = [...page.querySelectorAll('button')].filter((button) => !button.disabled);
    buttons.forEach((button) => (button.disabled = true));
    banner.textContent = '';
    try {
      await work();
    } catch (error) {
      failed(error);
    } finally {
      buttons.forEach((button) => (button.disabled = false));
    }
  }
  const kindOf = (error: unknown) => (error instanceof AccountError ? error.kind : 'unreachable');
  const say = (error: unknown) => {
    banner.textContent = error instanceof AccountError ? error.message : failureText('unreachable');
  };
  function failed(error: unknown) {
    if (kindOf(error) === 'signed-out') return location.replace(pageWith('/login', 'session_ended'));
    say(error);
  }

  /** The addresses of a copy, one line for each part. */
  function copyLinks({ parts }: Copy) {
    const list = make('ul', { className: 'parts' }, ...parts.map((part) => make('li', {}, make('a', { href: part.url, textContent: `Download ${part.fileName}` }), make('span', { textContent: part.fileCount ? `${countText(part.fileCount, 'file')}, ${sizeText(part.sizeBytes)}` : 'Everything that is recorded. There are no files' }))));
    return [make('p', { className: 'hint', textContent: `Start ${parts.length === 1 ? 'the download' : 'each download'} within ten minutes. Each link works once; ask for a new copy if one breaks off.` }), list];
  }
  function copyButton({ workspaceId, name }: Going, words: string, into: HTMLElement) {
    const button = make('button', { className: 'btn small ghost', type: 'button' }, words, make('span', { className: 'vh', textContent: ` of ${name}` }));
    button.addEventListener('click', () =>
      void busy(async () => {
        into.replaceChildren(...copyLinks(await api.copyOf(workspaceId)));
        into.querySelector('a')?.focus();
      }),
    );
    return button;
  }

  function paintAccount({ email, workspaces }: Closing) {
    asked = undefined;
    title.textContent = 'Your account';
    one('[data-email]').textContent = email;
    one('[data-methods]').textContent = methods.map((method) => METHOD_NAMES[method.provider]).join(', ');
    one('[data-workspaces-part]').hidden = workspaces.length === 0;
    one('[data-workspaces]').replaceChildren(
      ...workspaces.map((item) => {
        const copy = make('div', { className: 'copy' });
        const forget = make('button', { className: 'btn small ghost', type: 'button' }, 'Delete…', make('span', { className: 'vh', textContent: ` ${item.name}` }));
        forget.addEventListener('click', () => void busy(() => ask(item.workspaceId)));
        const agents = item.agents.length ? [make('span', {}, `Connected: `, ...item.agents.flatMap((name, i) => [...(i ? [', '] : []), make('bdi', { textContent: name })]))] : [];
        return make('li', {}, make('bdi', { textContent: item.name }), make('span', { textContent: holds(item) }), ...agents, make('div', { className: 'row' }, copyButton(item, 'Get a copy', copy), forget), copy);
      }),
    );
    show('account');
  }

  /** Shows by name what would go: one workspace, or everything. */
  async function ask(workspaceId?: string) {
    const what = await api.closing(workspaceId);
    asked = { what, ...(workspaceId === undefined ? {} : { workspaceId }) };
    const whole = workspaceId === undefined;
    title.textContent = whole ? 'Close your account for good?' : 'Delete this workspace for good?';
    one('[data-for]').textContent = what.email;
    one('[data-going]').replaceChildren(
      ...what.workspaces.map((item) =>
        make('div', {}, make('h2', {}, make('bdi', { textContent: item.name })), make('ul', {}, ...whatGoes(item).map(({ name, text }) => (name === undefined ? make('li', { textContent: text }) : make('li', {}, make('bdi', { textContent: name }), make('span', { textContent: text })))))),
      ),
    );
    const full = what.workspaces.filter((item) => item.characterCount + item.sceneCount + item.projectCount + item.fileCount > 0);
    one('[data-copies-first]').hidden = full.length === 0;
    one('[data-copies]').replaceChildren(
      ...full.map((item) => {
        const copy = make('div', { className: 'copy' });
        return make('li', {}, make('bdi', { textContent: item.name }), make('div', { className: 'row' }, copyButton(item, 'Get a copy', copy)), copy);
      }),
    );
    one('[data-account-goes]').hidden = !whole;
    one('[data-plan-goes]').hidden = what.plan === undefined;
    one('[data-plan-goes-title]').textContent = what.plan === 'trial' ? 'Your trial' : 'Your plan';
    one('[data-plan-goes-lines]').replaceChildren(...planGoes(what.plan).map((text) => make('li', { textContent: text })));
    const stale = whole && !what.signedInRecently;
    one('[data-again]').hidden = !stale;
    remove.hidden = stale;
    const connected = on.filter((name) => methods.some((method) => method.provider === name));
    // None that is connected is on: another one that is on opens the account by its address.
    const offered = connected.length ? connected : on.filter(isProvider);
    providers.forEach((button) => (button.hidden = !offered.some((name) => name === button.dataset.provider)));
    again.hidden = !offered.includes('password');
    one<HTMLInputElement>('[data-again-for]').value = what.email;
    show('ask');
    scrollTo(0, 0);
    title.focus();
  }

  function end(heading: string, text: string, back: boolean) {
    title.textContent = heading;
    one('[data-end]').textContent = text;
    one('[data-back]').hidden = !back;
    show('end');
    title.focus();
  }
  remove.addEventListener('click', () =>
    void busy(async () => {
      if (!asked) return;
      const { what, workspaceId } = asked;
      try {
        const finished = await api.close(what.seen, workspaceId);
        const rest = `Nobody can reach it any more. ${what.plan ? `Ending your ${what.plan} and deleting everything isn’t finished yet.` : 'Some of it is still being deleted.'} That goes on by itself.`;
        if (workspaceId !== undefined) end('Workspace deleted', finished ? 'Everything in it is gone.' : rest, true);
        else end('Your account is closed', finished ? 'Everything in it is gone, and you’re signed out in every browser. You can close this page.' : `You’re signed out in every browser. ${rest} You can close this page.`, false);
      } catch (error) {
        const kind = kindOf(error);
        if (kind === 'gone') {
          if (!(await overview())) return;
        } else if (kind === 'moved' || kind === 'again') await ask(workspaceId);
        else throw error;
        say(error);
      }
    }),
  );
  keep.addEventListener('click', () =>
    void busy(async () => {
      await overview();
      scrollTo(0, 0);
      title.focus();
    }),
  );
  one('[data-close-account]').addEventListener('click', () => void busy(() => ask()));

  providers.forEach((button) =>
    button.addEventListener('click', () =>
      void busy(async () => {
        const { provider } = button.dataset;
        if (!isProvider(provider)) return;
        const address = await api.signInToClose(provider);
        if (!isProviderPage(provider, address)) throw new AccountError('rejected', failureText('rejected'));
        location.assign(address);
      }),
    ),
  );
  again.addEventListener('submit', (event) => {
    event.preventDefault();
    password.clear();
    hidePasswords(page);
    if (!password.input.value) return password.refuse('Enter your password.');
    void busy(async () => {
      try {
        await api.signIn(asked?.what.email ?? '', password.input.value);
      } catch (error) {
        if (kindOf(error) !== 'wrong-password') throw error;
        return password.refuse('That password isn’t right.');
      }
      password.input.value = '';
      await ask();
    });
  });

  /** Until when the files are kept after a trial or plan ended, where the service deletes them. Nobody waits for it, and /plan says it as well. */
  async function sayFiles() {
    const line = await loadFilesLine((input, init) => fetch(input, init));
    const part = one('[data-plan]');
    part.querySelector('[data-files]')?.remove();
    if (line === undefined) return;
    const said = make('p', { textContent: line });
    said.dataset.files = '';
    part.append(said);
  }

  /** What there is. False where the operator has not switched this page on: then it says so, to anybody. */
  async function overview() {
    const { accountPage, planPage, supportEmail, signedIn, signInWith }: Session = await api.session();
    if (!accountPage) {
      title.textContent = 'Your account';
      if (supportEmail) one('[data-support]').replaceChildren(mailTo(supportEmail));
      show('off');
      return false;
    }
    // That answer is enough. Nothing else is asked for somebody who is not signed in.
    if (!signedIn) throw new AccountError('signed-out', failureText('signed-out'));
    on = signInWith;
    const [everything, ways] = await Promise.all([api.closing(), api.methods()]);
    methods = ways;
    // Made here and not on the page: where there are no plans, there is nothing about them.
    one('[data-plan]').hidden = !planPage;
    if (planPage) Object.assign(one<HTMLAnchorElement>('[data-plan-link]'), { href: '/plan', textContent: 'See your plan and what you store' });
    paintAccount(everything);
    if (planPage) void sayFiles();
    return true;
  }
  async function arrive(reason?: string, close = false) {
    if (document.documentElement.dataset.account !== 'open') return show('closed');
    banner.textContent = sentenceFor(reason);
    show('loading');
    try {
      if ((await overview()) && close) await ask();
    } catch (error) {
      // Not signed in yet: the sign-in page first.
      if (kindOf(error) === 'signed-out') return location.replace(pageWith('/login', reason));
      say(error);
      show('retry');
    }
  }
  one('[data-retry]').addEventListener('click', () => void arrive());
  onReturn(() => void arrive());
  const code = codeIn(location.search);
  // Back from signing in again: the page that was open. Neither stays in the address, so a reload shows the account.
  const close = code === undefined && new URLSearchParams(location.search).get('close') === 'account';
  if (location.search) history.replaceState(null, '', location.pathname);
  void arrive(code, close);
}
