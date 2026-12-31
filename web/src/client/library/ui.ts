/** The small pieces the library page is made of: elements, a list to choose from, a question, and what was just done. */
import { cleanName } from '../../lib/start-flow.ts';

type Child = Node | string | false | null | undefined;
export function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> & { data?: Record<string, string> } = {}, ...children: Child[]): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const { data, ...rest } = props;
  Object.assign(node, rest);
  Object.assign(node.dataset, data);
  node.append(...children.filter((child): child is Node | string => child !== false && child !== null && child !== undefined));
  return node;
}
export const button = (text: string, press: () => void, props: Partial<HTMLButtonElement> & { data?: Record<string, string> } = {}): HTMLButtonElement => {
  const node = el('button', { type: 'button', ...props }, text);
  node.addEventListener('click', press);
  return node;
};
export const one = <T extends HTMLElement = HTMLElement>(selector: string): T => document.querySelector<T>(selector)!;

/** Asks for a name in place, and hands it over when it is one. */
export function nameForm(form: HTMLFormElement, done: (name: string) => void): (name?: string) => void {
  const input = form.querySelector('input')!;
  const wrong = form.querySelector<HTMLElement>('.wrong')!;
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const name = cleanName(input.value, 'the project');
    wrong.textContent = 'problem' in name ? name.problem : '';
    if ('problem' in name) return input.focus();
    form.hidden = true;
    done(name.value);
  });
  return (name = '') => {
    form.hidden = false;
    wrong.textContent = '';
    input.value = name;
    input.focus();
    input.select();
  };
}

const list = one('[data-choices]');
/** A list beside the button that asked for it. It closes by itself, as the browser's own lists do. */
export function choose(beside: HTMLElement, items: { text: string; pick: () => void }[], also?: HTMLElement): void {
  list.replaceChildren(...items.map(({ text, pick }) => button(text, () => (list.hidePopover(), pick()), { className: 'line' })), ...(also ? [also] : []));
  list.showPopover();
  const [at, box] = [beside.getBoundingClientRect(), list.getBoundingClientRect()];
  const above = at.top - box.height - 8;
  list.style.left = `${Math.max(8, Math.min(innerWidth - box.width - 8, at.left))}px`;
  list.style.top = `${above >= 8 ? above : Math.min(innerHeight - box.height - 8, at.bottom + 8)}px`;
  list.querySelector<HTMLElement>('button')?.focus();
}
export const closeChoices = () => list.hidePopover();

const question = one<HTMLDialogElement>('[data-ask]');
let yes = () => {};
question.querySelector('[data-keep]')!.addEventListener('click', () => question.close());
question.querySelector('[data-yes]')!.addEventListener('click', () => {
  question.close();
  yes();
});
/** Asks first, in the page. The safe answer has the focus. The other one waits for `then`, when that is not known yet. */
export function ask(title: string, more: string[], answer: string, then?: () => void): void {
  yes = then ?? (() => {});
  question.querySelector<HTMLButtonElement>('[data-yes]')!.disabled = !then;
  question.querySelector('h2')!.textContent = title;
  question.querySelector('[data-ask-more]')!.replaceChildren(...more.map((text) => el('p', { textContent: text })));
  question.querySelector('[data-yes]')!.textContent = answer;
  if (question.open) return;
  question.showModal();
  question.querySelector<HTMLElement>('[data-keep]')!.focus();
}

export const asking = () => question.open;
export const stopAsking = () => question.close();

const saidBox = one('[data-said]');
let clearing: ReturnType<typeof setTimeout> | undefined;
/** What was just done, for a few seconds, and Undo beside it when it can be taken back. */
export function say(text: string, undo = false, toSelect = false): void {
  clearTimeout(clearing);
  saidBox.firstElementChild!.textContent = text;
  saidBox.querySelector('button')!.hidden = !undo;
  // Nobody should press a message when they mean the picture under it.
  saidBox.toggleAttribute('data-through', !undo && !toSelect);
  saidBox.hidden = !text;
  clearing = setTimeout(() => (saidBox.hidden = true), undo ? 8000 : 5000);
}

const heardBox = one('[data-heard]');
/** For a screen reader alone. Emptied first, because the same words again are not read out. */
export function sayAloud(text: string): void {
  heardBox.textContent = '';
  setTimeout(() => (heardBox.textContent = text), 100);
}

/** The clipboard, or the words themselves where the browser does not allow it. Says whether it is in the clipboard. */
export async function copy(text: string, done: string, tell: (done: string) => void = say): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    say(`Copying didn’t work here. Select it and copy it by hand: ${text}`, false, true);
    return false;
  }
  tell(done);
  return true;
}
export const still = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
