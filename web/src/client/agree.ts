/**
 * The one clear step before an account is made: a box that nobody ticked beforehand, with both texts. The sign-in page shows it
 * where anybody may sign up, and the start page and the library page to somebody whose account is older than the texts, once.
 */
import { AccountError, failureText, type accountApi, type Terms } from '../lib/account.ts';

const link = (textContent: string, href: string) => Object.assign(document.createElement('a'), { textContent, href });

export function agreement({ termsUrl, privacyUrl }: Terms): { box: HTMLInputElement; parts: Node[] } {
  const box = Object.assign(document.createElement('input'), { type: 'checkbox', checked: false });
  const words = document.createElement('span');
  words.append('I agree to the ', link('Terms', termsUrl), ' and am at least 18.');
  const label = document.createElement('label');
  label.className = 'agree';
  label.append(box, words);
  const data = document.createElement('span');
  data.append('What happens to your data is in the ', link('Privacy Policy', privacyUrl), '.');
  return { box, parts: [label, data] };
}

/**
 * Puts the question under `after`, or takes it away. Nothing else on the page waits for the answer. `away`: it lies over what somebody
 * came for, as on the library page, so it can be sent away until the next visit, and goes by itself once it is answered.
 */
export function askOnce(after: HTMLElement, terms: Terms | undefined, api: ReturnType<typeof accountApi>, again: () => void, away?: (said?: string) => void): void {
  after.parentElement?.querySelector('[data-ask-terms]')?.remove();
  if (!terms) return;
  const { box, parts } = agreement(terms);
  const form = document.createElement('form');
  form.className = 'ask-terms';
  form.dataset.askTerms = '';
  const line = (textContent: string, className = 'hint') => Object.assign(document.createElement('p'), { textContent, className });
  const data = line('');
  data.append(parts[1]);
  const problem = line('', 'error');
  problem.setAttribute('role', 'alert');
  const button = Object.assign(document.createElement('button'), { type: 'submit', className: 'btn ghost', textContent: 'Save my answer' });
  const later = Object.assign(document.createElement('button'), { type: 'button', className: 'btn ghost', textContent: 'Not now' });
  const gone = (said?: string) => (form.remove(), away?.(said));
  later.addEventListener('click', () => gone());
  form.append(line('Your account is older than our Terms, so we ask you once. Your library and your agents go on either way.'), parts[0], data, problem, button, ...(away ? [later] : []));
  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    problem.textContent = '';
    if (!box.checked) {
      problem.textContent = 'Tick the box first, if you agree.';
      box.focus();
      return;
    }
    button.disabled = true;
    try {
      await api.agree(terms.termsVersion);
      const SAVED = 'Saved. We don’t ask again.';
      if (away) return gone(SAVED);
      const saved = line(SAVED);
      saved.setAttribute('role', 'status');
      form.replaceChildren(saved);
    } catch (error) {
      button.disabled = false;
      const kind = error instanceof AccountError ? error.kind : 'unreachable';
      // Newer texts, or no session any more: the page looks again and shows what is so now.
      if (kind === 'newer-terms' || kind === 'signed-out') return again();
      problem.textContent = error instanceof AccountError ? error.message : failureText('unreachable');
    }
  });
  after.after(form);
}
