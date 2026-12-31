/**
 * The sign-in page: Google and GitHub where they are on, and the email address and password. On an
 * installation without an account it makes the account, for whoever has the link from the terminal;
 * the same link sets a new password later.
 *
 * A code or a password lives only in its field or in this script, and in the one request that needs it.
 */
import { AccountError, accountApi, failureText, isProvider, type Session } from '../lib/account.ts';
import { requestIn, wantsSignIn } from '../lib/agents.ts';
import { approvalIn, approvalQuery } from '../lib/approval.ts';
import { cleanCode, passwordProblem } from '../lib/password.ts';
import { boardAfter, isProviderPage, libraryAfter, pageWith, PROVIDER_NAMES, sentenceFor } from '../lib/sign-in.ts';
import { onReturn, takeCode, takeSetupCode } from './arrival.ts';
import { agreement } from './agree.ts';
import { besideCopy, copyTo } from './copy.ts';
import { field, hidePasswords, mailTo, revealable } from './fields.ts';

const root = document.querySelector<HTMLElement>('[data-login]');
if (root) run(root);

type View = 'loading' | 'closed' | 'providers' | 'password' | 'code' | 'account' | 'reset' | 'blocked' | 'retry';

function run(page: HTMLElement) {
  /** From the link of the setup command, or pasted. Out of the address bar before anything else happens. */
  let setupCode = takeSetupCode();
  const one = <T extends HTMLElement = HTMLElement>(selector: string) => page.querySelector<T>(selector)!;
  const api = accountApi((input, init) => fetch(input, init));
  /** Set when an agent sent the person here: they go on to the page that asks, and not to the library. */
  const request = requestIn(location.search);
  /** Set when they were on the way to a deletion that waits for them. An id and nothing more: the page it belongs to is ours. */
  const approval = request ? '' : approvalIn(location.search);
  const approve = `/approve?${approvalQuery(approval)}`;
  /** Where everybody else goes: to what they had open there. Somebody without a library goes on to the start page from it. */
  const library = libraryAfter(location.search);
  const board = boardAfter(location.search);
  const forAgent = one('[data-for-agent]');
  const title = one('h1');
  const views = [...page.querySelectorAll<HTMLElement>('[data-view]')];
  let showing: View[] = [];
  const show = (...wanted: View[]) => {
    showing = wanted;
    views.forEach((el) => (el.hidden = !wanted.includes(el.dataset.view as View)));
  };
  const banner = one('[data-banner]');
  const say = (text: string) => {
    banner.textContent = text;
  };
  const done = one('[data-done]');
  const kindOf = (error: unknown) => (error instanceof AccountError ? error.kind : 'unreachable');
  const textOf = (error: unknown) => (error instanceof AccountError ? error.message : failureText('unreachable'));

  /* Google and GitHub */
  const status = one('[data-status]');
  const buttons = [...page.querySelectorAll<HTMLButtonElement>('[data-provider]')];
  /** Where anybody may sign up: whether this person agreed, by their own tick. */
  let agreed: HTMLInputElement | undefined;
  /** Pressed once: both buttons rest, and the pressed one shows it. They keep the focus, so they are not `disabled`. */
  const rest = (pressed?: HTMLButtonElement) => {
    buttons.forEach((button) => {
      button.setAttribute('aria-disabled', String(pressed !== undefined));
      button.setAttribute('aria-busy', String(button === pressed));
    });
    if (!pressed) status.textContent = '';
  };
  buttons.forEach((button) =>
    button.addEventListener('click', async () => {
      const { provider } = button.dataset;
      if (!isProvider(provider) || button.getAttribute('aria-disabled') === 'true') return;
      say('');
      rest(button);
      status.textContent = `Opening ${PROVIDER_NAMES[provider]}…`;
      try {
        const address = await api.startSignIn(provider, request, approval, board, agreed?.checked ? here?.signUp?.termsVersion : undefined);
        if (!isProviderPage(provider, address)) throw new AccountError('rejected', failureText('rejected'));
        location.assign(address);
      } catch (error) {
        rest();
        say(textOf(error));
      }
    }),
  );
  onReturn(() => {
    rest();
    void arrive();
  });

  /* The email address and the password */
  const email = field(one, 'email');
  const password = field(one, 'password');
  const code = field(one, 'setup-code');
  const newEmail = field(one, 'new-email');
  const newPassword = field(one, 'new-password');
  const resetPassword = field(one, 'reset-password');
  revealable(page);

  /** One request at a time. Whatever was typed is hidden again first, as a browser expects when it offers to keep it. */
  function form(name: View, submit: () => Promise<void>) {
    const el = one<HTMLFormElement>(`form[data-view="${name}"]`);
    const button = el.querySelector<HTMLButtonElement>('button[type=submit]')!;
    el.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (button.disabled) return;
      say('');
      done.textContent = '';
      for (const item of [email, password, code, newEmail, newPassword, resetPassword]) item.clear();
      hidePasswords(page);
      button.disabled = true;
      try {
        await submit();
      } finally {
        button.disabled = false;
      }
    });
  }
  /** The account is open: nothing typed stays behind on a page the browser may keep. */
  function goOn(url: string) {
    if (url !== '/library' && !url.startsWith('/connect?')) throw new AccountError('rejected', failureText('rejected'));
    setupCode = undefined;
    for (const item of [password, code, newPassword, resetPassword]) item.input.value = '';
    location.replace(url !== '/library' ? url : approval ? approve : library);
  }
  const isSetUp = async () => (await api.session().catch(() => undefined))?.firstTime === false;
  /** A code that did not work is asked for again. Everything else that was typed stays. */
  function askForCode() {
    setupCode = undefined;
    present('code');
    code.refuse(failureText('bad-code'));
  }
  /** After many wrong ones the backend says to wait. That is for wrong ones only: a new code works at once. */
  const badCode = (kind: string) => kind === 'bad-code' || kind === 'busy';

  form('password', async () => {
    if (!email.input.value.trim()) return email.refuse('Enter your email address.');
    if (!password.input.value) return password.refuse('Enter your password.');
    try {
      goOn(await api.signIn(email.input.value.trim(), password.input.value, request));
    } catch (error) {
      if (kindOf(error) === 'wrong-password') password.refuse(textOf(error));
      else if (kindOf(error) === 'blocked') blocked();
      else say(textOf(error));
    }
  });
  form('code', async () => {
    const cleaned = cleanCode(code.input.value);
    if ('problem' in cleaned) return code.refuse(cleaned.problem);
    setupCode = cleaned.value;
    code.input.value = '';
    await arrive();
  });
  form('account', async () => {
    const address = newEmail.input.value.trim();
    if (!address || !newEmail.input.validity.valid) return newEmail.refuse(failureText('bad-email'));
    const problem = passwordProblem(newPassword.input.value, address);
    if (problem) return newPassword.refuse(problem);
    try {
      const url = await api.setup({ setupCode: setupCode ?? '', email: address, password: newPassword.input.value }, request || passed);
      goOn(url);
    } catch (error) {
      const kind = kindOf(error);
      const quicker = kind === 'set-up' || (badCode(kind) && (await isSetUp()));
      if (quicker) {
        // Somebody was quicker, perhaps in another tab, and the code is used up by that.
        setupCode = undefined;
        await arrive();
        say(failureText('set-up'));
      } else if (badCode(kind)) askForCode();
      else if (kind === 'bad-email' || kind === 'other-address') newEmail.refuse(textOf(error));
      else if (kind === 'weak-password') newPassword.refuse(textOf(error));
      else say(textOf(error));
    }
  });
  form('reset', async () => {
    const problem = passwordProblem(resetPassword.input.value);
    if (problem) return resetPassword.refuse(problem);
    try {
      await api.resetPassword(setupCode ?? '', resetPassword.input.value);
      setupCode = undefined;
      resetPassword.input.value = '';
      await arrive();
      done.textContent = 'Your new password is set. Sign in with it.';
    } catch (error) {
      const kind = kindOf(error);
      if (badCode(kind)) askForCode();
      else if (kind === 'weak-password') resetPassword.refuse(textOf(error));
      else if (kind === 'set-up') await arrive();
      else say(textOf(error));
    }
  });
  one('[data-copy-code]').addEventListener('click', ({ currentTarget }) => void copyTo(one('[data-copied-command]'), besideCopy(currentTarget as Element), 'Command'));
  one('[data-forgot]').addEventListener('click', () => {
    say('');
    present('code');
  });
  one('[data-set-up]').addEventListener('click', () => {
    say('');
    present('code');
  });
  one('[data-back]').addEventListener('click', () => {
    say('');
    code.clear();
    present();
  });

  /*
   * The link from the terminal opens a tab of its own. If an agent sent the person to this page
   * before, that tab asks the one that still waits here for the agent's request, and goes on with it.
   * The tabs talk to each other directly: nothing is stored, and only pages of this address hear it.
   */
  const WAITING = 'is an agent waiting?';
  let tabs: BroadcastChannel | undefined;
  let passed = '';
  let handedOn = false;
  function meet() {
    if (tabs || typeof BroadcastChannel === 'undefined') return;
    tabs = new BroadcastChannel('model-me-first-time');
    tabs.addEventListener('message', ({ data }: MessageEvent<unknown>) => {
      if (data === WAITING && request && showing.includes('code')) {
        handedOn = true;
        tabs?.postMessage({ request });
      } else if (typeof data === 'object' && data !== null && 'request' in data && typeof data.request === 'string' && showing.includes('account')) {
        passed = requestIn(data.request);
        forAgent.hidden = !passed;
      }
    });
  }

  /* What is shown */
  let here: Session | undefined;
  /** Shut out: what that means, who to write to, and the way to another account. */
  function blocked() {
    say('');
    password.input.value = '';
    title.textContent = document.title = 'This account is blocked';
    const address = here?.supportEmail;
    if (address) one('[data-support]').replaceChildren(mailTo(address));
    forAgent.hidden = true;
    show('blocked');
  }
  one('[data-not-blocked]').addEventListener('click', () => present());
  /** Draws the part that fits: what the code is for, or the ways in that are on. */
  function present(wanted?: 'code') {
    if (!here) return;
    const { firstTime } = here;
    const providers = here.signInWith.filter(isProvider);
    const withPassword = here.signInWith.includes('password');
    const alone = firstTime && !providers.length;
    const asking = wanted === 'code' || (alone && setupCode === undefined);
    const heading = asking ? (firstTime ? 'Set up Model Me' : 'Set a new password') : setupCode === undefined ? 'Sign in to Model Me' : firstTime ? 'Create your account' : 'Set a new password';
    title.textContent = document.title = heading;
    if (firstTime && withPassword) meet();
    forAgent.hidden = !request && !approval && !(passed && setupCode !== undefined);
    forAgent.textContent = `${approval ? 'An agent asked to delete something.' : 'An agent asked to use your library.'} ${firstTime && withPassword && (alone || setupCode !== undefined) ? 'Create your account first' : 'Sign in first'}, then you decide.`;
    if (asking) {
      one('[data-copied-command]').textContent = '';
      one('[data-back]').hidden = alone;
      show('code');
      code.input.focus();
    } else if (setupCode !== undefined) {
      show(firstTime ? 'account' : 'reset');
      if (firstTime && !request && !passed) tabs?.postMessage(WAITING);
      (firstTime ? newEmail : resetPassword).input.focus();
    } else {
      buttons.forEach((button) => (button.hidden = !providers.some((name) => name === button.dataset.provider)));
      one('[data-set-up]').hidden = !(withPassword && firstTime);
      show(...(providers.length ? (['providers'] as const) : []), ...(withPassword && !firstTime ? (['password'] as const) : []));
      const { signUp } = here;
      const agree = one('[data-agree]');
      agree.hidden = !signUp;
      if (signUp) {
        // Whoever has an account needs no tick, and the server knows who has one. Above the buttons, because it comes first.
        const { box, parts } = agreement(signUp);
        agreed = box;
        agree.replaceChildren('New here? Tick this first. If you have an account, just continue.', parts[0], parts[1]);
        buttons[0].before(agree);
      }
      // What the website says by invitation, its own line of consent included. One of the two is shown, never both.
      page.querySelectorAll<HTMLElement>('[data-preview]').forEach((line) => (line.hidden = signUp !== undefined));
      page.dataset.ways = providers.length && withPassword && !firstTime ? 'both' : 'one';
      if (!providers.length) email.input.focus();
    }
  }
  /** Where a signed-in person goes from here. */
  const onward = (reason?: string) => (request && !wantsSignIn(request) ? `/connect?${request}` : approval ? approve : reason ? pageWith('/start', reason) : library);

  /** Draws what is on here, or moves on to the library. A check that fails stays here: going on would only come back. */
  async function arrive(reason?: string) {
    if (document.documentElement.dataset.account !== 'open') return show('closed');
    say(sentenceFor(reason));
    try {
      here = await api.session();
      if (!here.signInWith.length) throw new AccountError('unreachable', failureText('unreachable'));
      // Where there is no password, a code is good for nothing.
      if (!here.signInWith.includes('password')) setupCode = undefined;
      if (here.signedIn && setupCode === undefined && !(request && wantsSignIn(request))) return location.replace(onward(reason));
      if (reason === 'account_blocked') blocked();
      else present();
    } catch (error) {
      say(textOf(error));
      show('retry');
    }
  }
  /**
   * The person comes back to a tab that was waiting for the link to be opened, and has made the
   * account in the other one meanwhile. If that one has taken the agent's request along, this one does not ask again.
   */
  document.addEventListener('visibilitychange', async () => {
    if (document.visibilityState !== 'visible' || !here?.firstTime || !showing.includes('code') || code.input.value) return;
    const now = await api.session().catch(() => undefined);
    if (!now || now.firstTime || !showing.includes('code')) return;
    here = now;
    if (now.signedIn) location.replace(handedOn ? library : onward());
    else present();
  });
  // The link from the terminal, opened in a tab that shows this page already: the browser loads nothing anew.
  addEventListener('hashchange', () => {
    const next = takeSetupCode();
    if (next === undefined) return;
    setupCode = next;
    void arrive();
  });
  one<HTMLButtonElement>('[data-retry]').addEventListener('click', () => void arrive());
  void arrive(takeCode());
}
