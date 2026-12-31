/** What the library page says. Kept apart from the DOM so it can be tested on its own. */
import type { BoardFile } from '../board/model.ts';
import type { Removal } from './server.ts';
import { DELETE_AT_ONCE, type Step } from './steps.ts';
import type { Undone } from './store.ts';

/** For a person to give to their agent. */
export const LABEL_THESE = 'Look at the new files in my Model Me library and label them: who is in them, which shoot they belong to and what can be seen.';
export const OFFLINE = 'We can’t reach the Model Me server. You can go on: what you do here is sent as soon as it answers.';
export const OFFLINE_DELETE = 'We can’t reach the Model Me server, so nothing can be deleted now.';
/** Where the operator keeps backups, a deletion is finished once it is written down for them too (decision 0026). As /approve says it. */
export const NOT_FINISHED = 'What you deleted is gone from your library, but not yet written down for the backups, so it isn’t finished: a backup restored now could bring it back. The server tries again every minute by itself.';
export const FINISHED = 'What you deleted is written down for the backups now, so the deletion is finished.';
export const deleted = (n: number) => `${files(n)} deleted.`;
export const deleting = (n: number) => `Deleting ${files(n)}…`;
export const TOO_MANY = `Up to ${DELETE_AT_ONCE.toLocaleString('en')} files can be deleted at once. Choose fewer.`;
export const OLDEST_MISSING = (shown: number, all: number) => `Your library has ${number(all)} files. The newest ${number(shown)} are shown here, and your agent finds the others.`;

export const number = (n: number) => n.toLocaleString('en');
export const files = (n: number) => `${number(n)} ${n === 1 ? 'file' : 'files'}`;
const DAY = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long' });
const DAY_OF_YEAR = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
export function day(iso: string, now = new Date()): string {
  const at = new Date(iso);
  return (at.getFullYear() === now.getFullYear() ? DAY : DAY_OF_YEAR).format(at);
}
export const savedLine = (file: Pick<BoardFile, 'savedBy' | 'createdAt'>, now?: Date) => `${file.savedBy === null ? 'Added by you' : `Saved by ${file.savedBy}`} on ${day(file.createdAt, now)}`;

export const bytes = (n: number) => (n >= 1e9 ? `${(n / 1e9).toFixed(1)} GB` : n >= 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
export const ORIGINS: Record<BoardFile['origin'], string> = { captured: 'Original', generated: 'AI-made', unknown: 'Not sure' };
export const KINDS: Record<BoardFile['mediaType'], string> = { image: 'Photo', video: 'Video', audio: 'Sound' };

/** Behind what became of a step, when others had been worked out from it. */
export const LATER_TOO = ' Later changes that built on it were taken back too.';
/** What was refused, said for what was tried. */
export function refusal(step: Step, code: string, message: string): string {
  const not = step.kind === 'delete' ? 'deleted' : step.kind === 'change' ? 'moved' : 'changed';
  if (code === 'version_conflict') return step.kind === 'delete' || step.kind === 'change' ? `Your agent changed ${count(step) === 1 ? 'this file' : 'one of these files'} at the same moment, so nothing was ${not}.` : `This project was changed at the same moment, so nothing was ${not}.`;
  if (code === 'not_found') return `That isn’t there any more, so nothing was ${not}.`;
  if (code === 'name_taken') return `There is a project called ${(step as { name: string }).name} already.`;
  return `The server didn’t accept that, so nothing was ${not}. ${message}`.trim();
}
const count = (step: Step) => (step.kind === 'change' ? step.changes.length : step.kind === 'delete' ? step.files.length : 1);

/** What becomes of the files of a project that is removed. `unseen`: the library has older files than the board shows, and nobody here knows whether some of those are in it. */
export const filesStay = (count: number, unseen: boolean) =>
  unseen ? 'Its files stay in your library, also older ones that the board does not show.' : count ? `Its ${files(count)} ${count === 1 ? 'stays' : 'stay'} in your library.` : 'It has no files.';

/**
 * What was done to the files a person meant when they opened a list, and what was not. `done` says it for those it was done to.
 * `kept`: somebody else has changed them since. `coming`: they are still on their way.
 */
export function doneTo(done: string, did: 'moved' | 'added' | 'deleted', { count, kept = 0, gone = 0, coming = 0 }: { count: number; kept?: number; gone?: number; coming?: number }): string {
  if (!count && kept + gone + coming === 1) {
    if (kept) return `Your agent changed this file at the same moment, so nothing was ${did}.`;
    if (gone) return `That isn’t there any more, so nothing was ${did}.`;
  }
  if (!count && !gone && !coming && kept) return takenBack({ back: 0, kept, gone });
  if (!count && !kept && !coming && gone) return `That isn’t there any more, so nothing was ${did}.`;
  return [count && done, ...stayed(kept, gone), coming && `${number(coming)} ${are(coming)} still on ${coming === 1 ? 'its' : 'their'} way and not ${did}.`].filter(Boolean).join(' ');
}
const stayed = (kept: number, gone: number) => [kept && `${number(kept)} ${kept === 1 ? 'was changed since and stays as it is' : 'were changed since and stay as they are'}.`, gone && `${number(gone)} ${are(gone)} not there any more.`];

/** What Undo did, and what it left alone. */
export function takenBack({ back, kept, gone }: Undone): string {
  if (!kept && !gone) return 'Taken back.';
  if (!back && !gone) return kept === 1 ? 'It was changed since, so it stays as it is.' : 'They were changed since, so they stay as they are.';
  if (!back && !kept) return 'That isn’t there any more, so nothing was taken back.';
  return [back && `${files(back)} taken back.`, ...stayed(kept, gone)].filter(Boolean).join(' ');
}
const are = (n: number) => (n === 1 ? 'is' : 'are');

/** What the question says when some of the files that were chosen have gone meanwhile. */
export const someGone = (gone: number, all: number) => `${number(gone)} of the ${number(all)} ${are(gone)} not there any more.`;

/** What else changes when files go. */
export const whatElse = ({ scenes, characters }: Removal): string[] => [
  ...scenes.map(({ name }) => `The shoot ${name} loses the picture it follows.`),
  ...characters.map(({ name }) => `${name} is left without a file that shows agents who this is.`),
];
