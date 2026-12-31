/**
 * The start page: workspace, agent key, then waiting for the agent; and the workspace view
 * with the account. Someone signed out is sent to the sign-in page, whose script is loaded too.
 *
 * Privacy rules this file keeps: the agent key lives only in memory and in the page while it
 * is on screen. It is never put in an address, in storage, in a log or in any request.
 * Nothing here talks to another origin.
 */
import './account.ts';
import './approve.ts';
import './connect.ts';
import './login.ts';
import { AccountError, accountApi, failureText, isProvider, type Activity, type Agent, type Method, type NewAgent, type Provider, type Session, type SignInMethod, type Workspace } from '../lib/account.ts';
import { ADDRESS, isPublic, signInMessage } from '../lib/agents.ts';
import { activityLine, agentLine, agentMessage, cleanName, connection, createPoller, newcomer, landing, stepStates, SUGGESTED_AGENT, SUGGESTED_WORKSPACE, type Connection, type Step } from '../lib/start-flow.ts';
import { addressOf } from '../lib/library/address.ts';
import { passwordProblem } from '../lib/password.ts';
import { isProviderPage, METHOD_NAMES, pageWith, PROVIDER_NAMES, sentenceFor } from '../lib/sign-in.ts';
import { onReturn, takeCode } from './arrival.ts';
import { askOnce } from './agree.ts';
import { besideCopy, copyTo } from './copy.ts';
import { field, hidePasswords, revealable } from './fields.ts';

const root = document.querySelector<HTMLElement>('[data-start]');
if (root) run(root);

function run(page: HTMLElement) {
  const one = <T extends HTMLElement = HTMLElement>(selector: string) => page.querySelector<T>(selector)!;
  const api = accountApi((input, init) => fetch(input, init));
  const banner = one('[data-banner]');
  const views = [...page.querySelectorAll<HTMLElement>('[data-view]')];
  const steps = [...page.querySelectorAll<HTMLElement>('[data-step]')];

  let workspaces: Workspace[] = [];
  /** The workspace every action uses. Once one is on the page, it changes only together with the page. */
  let workspace: Workspace | undefined;
  /** The workspace whose name and agents the workspace view holds, if any. */
  let shown: Workspace | undefined;
  /** The workspace being fetched, and a number that tells a late answer that something newer has begun. */
  let opening: Workspace | undefined;
  let turn = 0;
  const overtake = () => {
    opening = undefined;
    return (turn += 1);
  };
  /**
   * The agent being connected in this visit, and how many references the workspace had before it.
   * One that signs in has no `agentId` until the server has seen it: `known` are the agents as they were
   * before, and `back` says that it was one of them.
   */
  let fresh: { agentId?: string; known?: Agent[]; back?: boolean; before: number } | undefined;
  /** What to give an agent that signs in, or null where agents need a key. */
  let address: string | null = null;
  let state: Connection = 'waiting';
  /** True while adding an agent or workspace from the workspace view, so Cancel can go back. */
  let returning = false;
  let signingOut = false;
  const signOut = one<HTMLButtonElement>('[data-sign-out]');

  const show = (view: 'loading' | 'closed' | 'setup' | 'home') => {
    views.forEach((el) => (el.hidden = el.dataset.view !== view));
    page.dataset.showing = view;
  };
  const setStep = (step: Step) => {
    // A workspace still being fetched must not take over the step that starts now.
    overtake();
    const states = stepStates(step);
    steps.forEach((li) => (li.dataset.state = states[li.dataset.step as Step]));
    page.dataset.at = step;
    show('setup');
  };
  const focusIn = (el: HTMLElement | null) => el?.focus({ preventScroll: false });
  const say = (text: string) => {
    banner.textContent = text;
  };

  /** Signed out, or the session has ended: nothing of the workspace or a key stays, and the sign-in page says why. */
  function leave(code?: string) {
    poller.stop();
    forgetKey();
    closeChange();
    overtake();
    fresh = undefined;
    workspaces = [];
    workspace = shown = undefined;
    for (const part of ['[data-ws-name]', '[data-ws-counts]', '[data-sum="workspace"]', '[data-sum="agent"]', '[data-email]']) one(part).textContent = '';
    list.replaceChildren();
    wsPick.replaceChildren();
    one('[data-who]').hidden = true;
    askOnce(banner, undefined, api, () => undefined);
    show('loading');
    location.replace(pageWith('/login', code));
  }

  /** Any failure that means "start again" or "can't reach the server" is handled in one place. */
  function failed(error: unknown, field?: HTMLElement, input?: HTMLInputElement): void {
    const kind = error instanceof AccountError ? error.kind : 'unreachable';
    const text = error instanceof AccountError ? error.message : failureText('unreachable');
    if (kind === 'signed-out') {
      // While signing out this is the expected answer to whatever else was still being asked.
      if (!signingOut) leave('session_ended');
      return;
    }
    if (field) {
      field.textContent = text;
      input?.setAttribute('aria-invalid', 'true');
      input?.focus();
    } else say(text);
  }
  const busy = async (button: HTMLButtonElement | null, work: () => Promise<void>) => {
    if (button?.disabled) return;
    if (button) button.disabled = true;
    try {
      await work();
    } finally {
      if (button) button.disabled = false;
    }
  };
  function form(name: string, submit: (input: HTMLInputElement, error: HTMLElement, button: HTMLButtonElement) => Promise<void>) {
    const el = one<HTMLFormElement>(`[data-form="${name}"]`);
    const input = el.querySelector<HTMLInputElement>('input')!;
    const error = el.querySelector<HTMLElement>('.error')!;
    const button = el.querySelector<HTMLButtonElement>('button[type=submit]')!;
    input.addEventListener('input', () => {
      error.textContent = '';
      input.removeAttribute('aria-invalid');
    });
    el.addEventListener('submit', (event) => {
      event.preventDefault();
      // What is being made, a key above all, must have a page to appear on: not while signing out, nor the other way round.
      if (signOut.disabled) return;
      error.textContent = '';
      input.removeAttribute('aria-invalid');
      say('');
      signOut.disabled = true;
      void busy(button, () => submit(input, error, button)).finally(() => (signOut.disabled = false));
    });
    return { input, error };
  }
  const reject = (input: HTMLInputElement, error: HTMLElement, problem: string) => {
    error.textContent = problem;
    input.setAttribute('aria-invalid', 'true');
    input.focus();
  };

  /* 1 · workspace */
  const workspaceForm = form('workspace', async (input, error) => {
    const name = cleanName(input.value, 'the workspace');
    if ('problem' in name) return reject(input, error, name.problem);
    try {
      workspace = await api.createWorkspace(name.value);
      workspaces = [...workspaces, workspace];
      one('[data-sum="workspace"]').textContent = workspace.name;
      startAgent();
    } catch (e) {
      failed(e, error, input);
    }
  });

  /* 2 · agent and its key */
  const keyBox = one('[data-key]');
  const agentFormEl = one<HTMLFormElement>('[data-form="agent"]');
  const connectBox = one('[data-connect]');
  const cancelAgent = one<HTMLButtonElement>('[data-cancel-agent]');
  const cancelKey = one<HTMLButtonElement>('[data-cancel-key]');
  const copied = one('[data-copied]');
  let secret: NewAgent | undefined;
  function forgetKey() {
    secret = undefined;
    one('[data-agent-key]').textContent = '';
    one('[data-agent-message]').textContent = '';
    one('[data-mcp-url]').textContent = '';
    copied.textContent = '';
    keyBox.hidden = true;
    agentFormEl.hidden = false;
  }
  /** Signing in where that is on. A key is one step further, and the only way elsewhere. */
  function startAgent() {
    if (address === null) return startKey();
    poller.stop();
    forgetKey();
    fresh = { before: 0 };
    agentFormEl.hidden = true;
    connectBox.hidden = false;
    one('[data-copied-address]').textContent = '';
    cancelAgent.hidden = !returning;
    one('[data-which]').hidden = workspaces.length < 2;
    one('[data-which-name]').textContent = workspace?.name ?? '';
    one('[data-address]').textContent = address;
    one('[data-sign-in-message]').textContent = signInMessage(address);
    page.querySelectorAll<HTMLElement>('[data-code]').forEach((el) => (el.textContent = el.dataset.code!.replaceAll(ADDRESS, address!)));
    // An agent that runs at its maker's cannot reach this computer.
    const local = !isPublic(address);
    page.querySelectorAll<HTMLElement>('[data-hosted]').forEach((el) => (el.hidden = local));
    one('[data-local]').hidden = !local;
    one('[data-sum="workspace"]').textContent = workspace?.name ?? '';
    one('[data-sum="agent"]').textContent = '';
    setStep('agent');
    focusIn(connectBox);
    syncPolling();
  }
  function startKey() {
    poller.stop();
    forgetKey();
    fresh = undefined;
    connectBox.hidden = true;
    agentForm.input.value = SUGGESTED_AGENT;
    agentForm.error.textContent = '';
    cancelKey.hidden = address === null && !returning;
    one('[data-sum="workspace"]').textContent = workspace?.name ?? '';
    setStep('agent');
    focusIn(agentForm.input);
    agentForm.input.select();
  }
  const agentForm = form('agent', async (input, error) => {
    const name = cleanName(input.value, 'the agent');
    if ('problem' in name) return reject(input, error, name.problem);
    if (!workspace) return;
    // The key is shown once. Until the server has answered, nothing may lead away from where it will appear.
    overtake();
    cancelKey.disabled = true;
    try {
      const before = await api.activity(workspace.workspaceId).then((a) => a.referenceCount);
      secret = await api.createAgent(workspace.workspaceId, name.value);
      fresh = { agentId: secret.agentId, before };
      // Shown exactly as the backend returned them.
      one('[data-mcp-url]').textContent = secret.mcpUrl;
      one('[data-agent-key]').textContent = secret.key;
      one('[data-agent-message]').textContent = agentMessage(secret.mcpUrl, secret.key);
      one('[data-sum="agent"]').textContent = `${secret.name}. Key created.`;
      agentFormEl.hidden = true;
      keyBox.hidden = false;
      focusIn(keyBox);
    } catch (e) {
      failed(e, error, input);
    } finally {
      cancelKey.disabled = false;
    }
  });
  const copy = (text: string, label: string, status = copied) => copyTo(status, text, label);
  page.querySelectorAll<HTMLButtonElement>('[data-copy]').forEach((button) =>
    button.addEventListener('click', () => {
      const what = button.dataset.copy;
      if (address !== null && what === 'address') return void copy(address, 'Address', one('[data-copied-address]'));
      if (address !== null && what === 'sign-in-message') return void copy(signInMessage(address), 'Message', one('[data-copied-address]'));
      if (!secret) return;
      void copy(what === 'url' ? secret.mcpUrl : what === 'key' ? secret.key : agentMessage(secret.mcpUrl, secret.key), what === 'url' ? 'Address' : what === 'key' ? 'Key' : 'Message');
    }),
  );
  page.querySelectorAll<HTMLButtonElement>('[data-copy-code]').forEach((button) =>
    button.addEventListener('click', () => void copy(besideCopy(button), 'Text', one('[data-copied-address]'))),
  );
  one<HTMLButtonElement>('[data-use-key]').addEventListener('click', startKey);
  one<HTMLButtonElement>('[data-connect-done]').addEventListener('click', startWait);
  one<HTMLButtonElement>('[data-key-saved]').addEventListener('click', () => {
    forgetKey();
    startWait();
  });
  cancelAgent.addEventListener('click', () => {
    if (workspace) void openHome(workspace);
  });
  cancelKey.addEventListener('click', () => {
    if (address !== null) startAgent();
    else if (workspace) void openHome(workspace);
  });

  /* 3 · wait for the agent, honestly */
  const stateItems = [...page.querySelectorAll<HTMLElement>('[data-states] li')];
  const waitStatus = one('[data-wait-status]');
  const waitHint = one('[data-wait-hint]');
  const order: Connection[] = ['waiting', 'connected', 'saved'];
  const HINTS: Record<Connection, string> = {
    waiting: 'Paste the message to your agent. This page checks every few seconds and updates by itself.',
    connected: 'Your agent has reached Model Me. Ask it to save something.',
    saved: 'Your first file is saved. You’re set up.',
  };
  const SIGN_IN_HINT = 'Your agent opens your browser. Press Allow there, then come back here. This page updates by itself.';
  function paintState(next: Connection, announce: boolean) {
    state = next;
    const at = order.indexOf(next);
    stateItems.forEach((li, i) => (li.dataset.on = i < at || next === 'saved' ? 'done' : i === at ? 'now' : 'todo'));
    waitHint.textContent = next === 'waiting' && fresh?.agentId === undefined ? SIGN_IN_HINT : HINTS[next];
    if (announce) waitStatus.textContent = next === 'waiting' ? 'Waiting for your agent to connect.' : next === 'connected' ? 'Agent connected.' : 'First file saved.';
    page.dataset.connection = next;
  }
  const stillTrying = failureText('unreachable') + ' Still trying.';
  const poller = createPoller(async () => {
    const mine = fresh;
    if (!workspace || !mine) return;
    try {
      const [agents, activity] = await Promise.all([api.agents(workspace.workspaceId), api.activity(workspace.workspaceId)]);
      if (mine !== fresh) return;
      if (mine.agentId === undefined) {
        if (mine.known === undefined) {
          mine.known = agents;
          mine.before = activity.referenceCount;
        }
        const found = newcomer(agents, mine.known);
        if (found) {
          mine.agentId = found.agentId;
          mine.back = mine.known.some((a) => a.agentId === found.agentId);
          one('[data-sum="agent"]').textContent = found.name;
          if (page.dataset.at === 'agent') startWait();
        }
      }
      const next = connection(agents.find((a) => a.agentId === mine.agentId), activity, mine.before, mine.back);
      // Only its own words are taken back, not why signing out failed.
      if (banner.textContent === stillTrying) say('');
      if (next !== state) paintState(next, true);
      if (next === 'saved') poller.stop();
    } catch (e) {
      if (e instanceof AccountError && e.kind === 'signed-out') failed(e);
      else say(stillTrying);
    }
    page.dataset.polling = String(poller.active);
  }, 2500);
  const syncPolling = () => {
    const wanted = page.dataset.showing === 'setup' && (page.dataset.at === 'wait' ? state !== 'saved' : page.dataset.at === 'agent' && !connectBox.hidden) && document.visibilityState === 'visible';
    if (wanted) poller.start();
    else poller.stop();
    page.dataset.polling = String(poller.active);
  };
  document.addEventListener('visibilitychange', syncPolling);
  function startWait() {
    paintState('waiting', false);
    waitStatus.textContent = '';
    setStep('wait');
    focusIn(one('#step-wait'));
    syncPolling();
  }
  one('#step-wait').tabIndex = -1;
  one<HTMLButtonElement>('[data-go-home]').addEventListener('click', () => {
    if (workspace) void openHome(workspace);
  });

  /* signed in: the workspace and its agents */
  const list = one('[data-agents]');
  const wsPick = one<HTMLSelectElement>('#ws-pick');
  const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text = '', className = '') => {
    const node = document.createElement(tag);
    if (text) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  function paintAgents(agents: Agent[], activity: Activity) {
    one('[data-ws-counts]').textContent = activityLine(activity);
    list.replaceChildren(
      ...agents.map((agent) => {
        const li = el('li');
        li.dataset.agent = agent.agentId;
        li.dataset.revoked = String(agent.revokedAt !== null);
        const info = el('div');
        info.append(el('b', agent.name), el('span', agentLine(agent, Date.now())));
        li.append(info);
        if (!agent.revokedAt) {
          const revoke = el('button', 'Disconnect', 'btn small ghost');
          revoke.type = 'button';
          revoke.setAttribute('aria-label', `Disconnect ${agent.name}`);
          revoke.addEventListener('click', () => askRevoke(li, agent, revoke));
          li.append(revoke);
        }
        return li;
      }),
    );
    one('[data-no-agents]').hidden = agents.length > 0;
  }
  /** Disconnecting asks first, in the page, and says what will happen. */
  function askRevoke(li: HTMLElement, agent: Agent, opener: HTMLButtonElement) {
    if (li.querySelector('.ask')) return;
    opener.hidden = true;
    const ask = el('div', '', 'ask');
    ask.setAttribute('role', 'group');
    const question = el('p', `Disconnect ${agent.name}? It loses access straight away${agent.connectedBy === 'sign_in' ? '. To come back it has to ask you again.' : ', and its key can’t be turned back on.'}`);
    const error = el('p', '', 'error');
    error.setAttribute('role', 'alert');
    const row = el('div', '', 'row');
    const yes = el('button', 'Disconnect this agent', 'btn small danger');
    const no = el('button', 'Keep it', 'btn small ghost');
    yes.type = no.type = 'button';
    row.append(yes, no);
    ask.append(question, error, row);
    li.append(ask);
    no.focus();
    no.addEventListener('click', () => {
      ask.remove();
      opener.hidden = false;
      opener.focus();
    });
    yes.addEventListener('click', () =>
      void busy(yes, async () => {
        try {
          await api.revoke(agent.agentId);
          // A switch made meanwhile is what the owner wants to see. Away from the workspace view there is
          // nothing to refresh, and a new key may be on the screen.
          const next = opening ?? (page.dataset.showing === 'home' ? workspace : undefined);
          if (next) await openHome(next);
        } catch (e) {
          failed(e, error);
        }
      }),
    );
  }
  const paintPicker = (selected: Workspace) => {
    wsPick.replaceChildren(...workspaces.map((w) => new Option(w.name, w.workspaceId, false, w.workspaceId === selected.workspaceId)));
    one('[data-ws-switch]').hidden = workspaces.length < 2;
  };
  /** Without a workspace on the page, the workspace view offers one thing: to try again. */
  const retry = one<HTMLButtonElement>('[data-retry]');
  const usable = (yes: boolean) => {
    page.querySelectorAll<HTMLElement>('[data-needs-workspace]').forEach((part) => (part.hidden = !yes));
    retry.hidden = yes;
  };
  /**
   * Shows a workspace. The name, the agents, the picker and the workspace that actions use
   * change together, once both answers are in. If that fails, the workspace shown before stays.
   */
  async function openHome(next: Workspace) {
    poller.stop();
    forgetKey();
    fresh = undefined;
    returning = false;
    say('');
    const mine = overtake();
    opening = next;
    try {
      const [agents, activity] = await Promise.all([api.agents(next.workspaceId), api.activity(next.workspaceId)]);
      if (mine !== turn) return;
      opening = undefined;
      workspace = shown = next;
      one('[data-ws-name]').textContent = next.name;
      one<HTMLAnchorElement>('[data-library-link]').href = addressOf({ find: '', ...(next !== workspaces[0] && { library: next.workspaceId }) });
      paintPicker(next);
      paintAgents(agents, activity);
      usable(true);
      show('home');
      page.dataset.at = '';
      syncPolling();
      focusIn(one('[data-ws-name]'));
    } catch (e) {
      if (mine !== turn) return;
      opening = undefined;
      if (shown) {
        workspace = shown;
        paintPicker(shown);
      }
      usable(shown !== undefined);
      retry.onclick = () => void openHome(next);
      show('home');
      if (!shown) focusIn(retry);
      failed(e);
    }
  }
  wsPick.addEventListener('change', () => {
    const next = workspaces.find((w) => w.workspaceId === wsPick.value);
    if (next) void openHome(next);
  });
  one<HTMLButtonElement>('[data-connect-another]').addEventListener('click', () => {
    say('');
    returning = true;
    startAgent();
  });
  one<HTMLButtonElement>('[data-new-workspace]').addEventListener('click', () => {
    say('');
    returning = true;
    workspaceForm.input.value = workspaces.length ? '' : SUGGESTED_WORKSPACE;
    workspaceForm.error.textContent = '';
    setStep('workspace');
    focusIn(workspaceForm.input);
  });
  signOut.addEventListener('click', () =>
    void busy(signOut, async () => {
      signingOut = true;
      poller.stop();
      try {
        await api.signOut();
        leave('signed_out');
      } catch (e) {
        signingOut = false;
        syncPolling();
        failed(e);
      }
    }),
  );

  /* the account: its address and the ways into it */
  const accountStatus = one('[data-account-status]');
  const methodList = one('[data-methods]');
  let connecting = false;
  function paintAccount({ email, signInWith: on, accountPage }: Session) {
    one('[data-who]').hidden = false;
    one('[data-who]').classList.toggle('linked', accountPage === true);
    one('[data-account-link]').hidden = !accountPage;
    one('[data-signed-in-as]').hidden = email === null;
    one('[data-email]').textContent = email ?? '';
    one<HTMLInputElement>('[data-change-for]').value = email ?? '';
    one('[data-methods-part]').hidden = on.length === 0;
    one('[data-methods-hint]').textContent = on.includes('password') ? (on.length > 1 ? 'Each one that is connected opens this account.' : '') : 'Connect both, and either button opens this account.';
    if (on.length) void loadMethods(on);
  }
  async function loadMethods(on: SignInMethod[], focus?: SignInMethod) {
    try {
      paintMethods(on, await api.methods(), focus);
    } catch (e) {
      if (e instanceof AccountError && e.kind === 'signed-out') failed(e);
      else accountStatus.textContent = 'Your sign-in methods couldn’t be loaded. Reload the page to try again.';
    }
  }
  function paintMethods(on: SignInMethod[], methods: Method[], focus?: SignInMethod) {
    // One that is connected is listed even if it has been turned off since. A password comes from the terminal, so it is not offered here.
    const names = (['google', 'github', 'password'] as const).filter((name) => (name !== 'password' && on.includes(name)) || methods.some((m) => m.provider === name));
    methodList.replaceChildren(
      ...names.map((provider) => {
        const label = METHOD_NAMES[provider];
        const method = methods.find((m) => m.provider === provider);
        // The backend refuses this too: a connected one that is off here opens nothing.
        const last = method !== undefined && !methods.some((m) => m !== method && on.includes(m.provider));
        const li = el('li');
        li.dataset.method = provider;
        const info = el('div');
        info.append(el('b', label), el('span', last && on.includes(provider) ? 'Connected. Your only way in, so it can’t be disconnected.' : method ? 'Connected.' : 'Not connected.'));
        li.append(info);
        if (provider === 'password' && on.includes('password')) {
          const change = el('button', 'Change password', 'btn small ghost');
          change.type = 'button';
          change.dataset.changePassword = '';
          change.addEventListener('click', openChange);
          li.append(change);
        }
        if (!last) {
          const button = el('button', method ? 'Disconnect' : 'Connect', 'btn small ghost');
          button.type = 'button';
          button.setAttribute('aria-label', `${method ? 'Disconnect' : 'Connect'} ${label}`);
          button.addEventListener('click', () => {
            if (method) void disconnect(on, provider, method, button);
            else if (isProvider(provider)) void connect(provider, button);
          });
          li.append(button);
          if (provider === focus) queueMicrotask(() => button.focus());
        }
        return li;
      }),
    );
  }
  async function connect(provider: Provider, button: HTMLButtonElement) {
    if (connecting) return;
    connecting = true;
    say('');
    button.setAttribute('aria-disabled', 'true');
    accountStatus.textContent = `Opening ${PROVIDER_NAMES[provider]}…`;
    try {
      const address = await api.startConnect(provider);
      if (!isProviderPage(provider, address)) throw new AccountError('rejected', failureText('rejected'));
      // The buttons stay at rest: the browser is on its way out.
      location.assign(address);
    } catch (e) {
      ready();
      failed(e);
    }
  }
  function ready() {
    connecting = false;
    accountStatus.textContent = '';
    methodList.querySelectorAll('button').forEach((button) => button.removeAttribute('aria-disabled'));
  }
  const disconnect = (on: SignInMethod[], provider: SignInMethod, method: Method, button: HTMLButtonElement) =>
    busy(button, async () => {
      say('');
      try {
        await api.disconnect(method.id);
        if (provider === 'password') closeChange();
        accountStatus.textContent = provider === 'password' ? 'Your password is removed.' : `${METHOD_NAMES[provider]} is disconnected.`;
        await loadMethods(on, provider);
      } catch (e) {
        failed(e);
      }
    });
  /* changing the password, below the list */
  const changeForm = one<HTMLFormElement>('[data-change]');
  const [current, next] = [field(one, 'current-password'), field(one, 'changed-password')];
  revealable(changeForm);
  function openChange() {
    accountStatus.textContent = '';
    changeForm.hidden = false;
    current.input.focus();
  }
  /** Nothing that was typed stays in the page. */
  function closeChange() {
    changeForm.hidden = true;
    for (const item of [current, next]) {
      item.input.value = '';
      item.clear();
    }
    hidePasswords(changeForm);
  }
  const backToChange = () => methodList.querySelector<HTMLButtonElement>('[data-change-password]')?.focus();
  one('[data-change-cancel]').addEventListener('click', () => {
    closeChange();
    backToChange();
  });
  changeForm.addEventListener('submit', (event) => {
    event.preventDefault();
    say('');
    current.clear();
    next.clear();
    hidePasswords(changeForm);
    if (!current.input.value) return current.refuse('Enter your current password.');
    const problem = passwordProblem(next.input.value, one('[data-email]').textContent ?? '');
    if (problem) return next.refuse(problem);
    void busy(changeForm.querySelector<HTMLButtonElement>('button[type=submit]'), async () => {
      try {
        await api.changePassword(current.input.value, next.input.value);
        closeChange();
        accountStatus.textContent = 'Your password is changed. Every other browser is signed out.';
        backToChange();
      } catch (e) {
        const kind = e instanceof AccountError ? e.kind : 'unreachable';
        if (kind === 'wrong-password') current.refuse('That isn’t your current password.');
        else if (kind === 'weak-password') next.refuse(failureText('weak-password'));
        else failed(e);
      }
    });
  });
  onReturn(() => {
    closeChange();
    ready();
    void arrive();
  });

  /* arrive */
  async function arrive(code?: string) {
    if (document.documentElement.dataset.account !== 'open') return show('closed');
    signingOut = false;
    say('');
    try {
      const session: Session = await api.session();
      const where = landing(session);
      if (where === 'login') return leave(code);
      workspaces = session.workspaces;
      address = session.agentAddress;
      paintAccount(session);
      askOnce(banner, session.askTerms, api, () => void arrive());
      if (where === 'home') await openHome(workspaces[0]);
      else {
        setStep('workspace');
        focusIn(workspaceForm.input);
        workspaceForm.input.select();
      }
      if (code !== undefined && !banner.textContent) say(sentenceFor(code));
    } catch (e) {
      // The server did not answer. Stay here: the sign-in page could not tell either.
      usable(false);
      retry.onclick = () => void arrive(code);
      show('home');
      focusIn(retry);
      failed(e);
    }
  }
  void arrive(takeCode());
}
