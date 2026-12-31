/** What the account page says about what would go. Kept apart from the DOM so it can be tested on its own. */
import type { Closing, Going } from './account.ts';

/** A size somebody can compare with their disk: decimal, as computers and shops show it. */
export function sizeText(bytes: number): string {
  if (bytes < 1000) return `${bytes} ${bytes === 1 ? 'byte' : 'bytes'}`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  while (Math.round(value) >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${(value < 10 ? Math.round(value * 10) / 10 : Math.round(value)).toLocaleString('en-US')} ${units[unit]}`;
}
export const countText = (n: number, word: string): string => `${n.toLocaleString('en-US')} ${word}${n === 1 ? '' : 's'}`;

/** One line for a workspace in the list. */
export function holds({ characterCount, sceneCount, projectCount, fileCount, sizeBytes }: Pick<Going, 'characterCount' | 'sceneCount' | 'projectCount' | 'fileCount' | 'sizeBytes'>): string {
  if (!characterCount && !sceneCount && !projectCount && !fileCount) return 'Empty';
  return [countText(characterCount, 'character'), ...(sceneCount ? [countText(sceneCount, 'shoot')] : []), ...(projectCount ? [countText(projectCount, 'project')] : []), fileCount ? `${countText(fileCount, 'file')}, ${sizeText(sizeBytes)}` : 'no files'].join(' · ');
}

/** Everything of a workspace, a line each. A name stands apart, so that it can be shown as a name. */
export function whatGoes(item: Going): { name?: string; text: string }[] {
  const more = (shown: number, all: number, word: string) => (all > shown ? [{ text: `and ${countText(all - shown, `more ${word}`)}` }] : []);
  return [
    ...item.characters.map((name) => ({ name, text: 'Character' })),
    ...more(item.characters.length, item.characterCount, 'character'),
    ...item.scenes.map((name) => ({ name, text: 'Shoot' })),
    ...more(item.scenes.length, item.sceneCount, 'shoot'),
    ...item.projects.map((name) => ({ name, text: 'Project' })),
    ...more(item.projects.length, item.projectCount, 'project'),
    { text: item.fileCount ? `${countText(item.fileCount, 'file')}, ${sizeText(item.sizeBytes)}` : 'No files' },
    ...item.agents.map((name) => ({ name, text: 'Agent. It loses access' })),
  ];
}

/** What becomes of a trial or a plan when the account is closed, a line each. Nothing where there is none. */
export function planGoes(plan: Closing['plan']): string[] {
  if (plan === undefined) return [];
  const access = 'Your access ends at once, not at the end of the time you have';
  if (plan === 'trial') return [access, 'Your trial ends with it, and the card isn’t charged for a plan after it'];
  return [access, 'Your plan ends with it and isn’t renewed', 'Nothing is refunded for the time that is left, unless the law requires it'];
}

/** Whether an address is one of the service's own for a file, which is all an answer may send the browser to. */
export function isFileAddress(address: string): boolean {
  if (!URL.canParse(address)) return false;
  const { protocol, pathname, username, password } = new URL(address);
  return (protocol === 'https:' || protocol === 'http:') && pathname.startsWith('/v1/files/once/') && !username && !password;
}
