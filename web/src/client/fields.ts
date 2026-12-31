/** The fields of the forms about signing in: one place for what goes wrong in them, and for showing a password. */

export interface Field {
  input: HTMLInputElement;
  /** Says what is wrong below the field, and goes to it. */
  refuse(text: string): void;
  clear(): void;
}

/** The input with this id, and its error with `-error` after it. */
export function field(one: (selector: string) => HTMLElement, id: string): Field {
  const input = one(`#${id}`) as HTMLInputElement;
  const error = one(`#${id}-error`);
  const clear = () => {
    error.textContent = '';
    input.removeAttribute('aria-invalid');
  };
  input.addEventListener('input', clear);
  return {
    input,
    clear,
    refuse: (text) => {
      error.textContent = text;
      input.setAttribute('aria-invalid', 'true');
      input.focus();
    },
  };
}

const inputOf = (button: Element) => document.getElementById(button.getAttribute('aria-controls') ?? '') as HTMLInputElement | null;
function reveal(button: Element, visible: boolean) {
  const input = inputOf(button);
  if (!input) return;
  input.type = visible ? 'text' : 'password';
  button.firstElementChild!.textContent = visible ? 'Hide' : 'Show';
}
/** Makes every Show button in `page` work. */
export const revealable = (page: ParentNode) =>
  page.querySelectorAll('[data-reveal]').forEach((button) => button.addEventListener('click', () => reveal(button, inputOf(button)?.type === 'password')));
export const hidePasswords = (page: ParentNode) => page.querySelectorAll('[data-reveal]').forEach((button) => reveal(button, false));
/** The operator's address, to write to. */
export const mailTo = (address: string) =>
  Object.assign(document.createElement('a'), { href: `mailto:${encodeURIComponent(address).replace('%40', '@')}`, textContent: address });
