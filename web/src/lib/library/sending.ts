/** Why files were not uploaded, and how far an upload is, in plain words. */
import { number } from './words.ts';

const TAKEN = 'Pictures can be JPEG, PNG or WebP, videos MP4, MOV or WebM, and sound MP3, WAV or M4A.';

/** The first three are known by the name before anything is sent, the others from the file or the server. The last two are about the account and not the file. */
export type Never = 'HEIC' | 'GIF' | 'PDF' | 'type' | 'size' | 'empty' | 'full' | 'no-plan';
/** Where somebody sees what they store and what they can choose. */
export interface More {
  text: string;
  href: string;
}

export const neverTaken = (name: string): Never | undefined => /\.(heic|heif|gif|pdf)$/i.exec(name)?.[1]?.toUpperCase().replace('HEIF', 'HEIC') as Never | undefined;

/** One line for all files with the same reason. A single file is called by its name. */
export function notTaken(why: Never, names: string[]): { who: string; says: string; more?: More } {
  const one = names.length === 1;
  const kind = why === 'HEIC' || why === 'GIF' || why === 'PDF';
  const who = one ? names[0]! : `${number(names.length)}${kind ? ` ${why}` : ''} files`;
  const because = {
    type: `${one ? 'it isn’t' : 'they aren’t'} a kind of file we take. ${TAKEN}`,
    size: `${one ? 'it is' : 'they are'} larger than this library takes in one file.`,
    empty: `${one ? 'it is' : 'they are'} empty.`,
    full: `your storage has no room for ${one ? 'it' : 'them'}. Deleting files makes room at once.`,
    'no-plan': 'no trial or plan is running. Your plan page says what that means for your files.',
  };
  const says = kind ? `${why} isn’t taken today. ${why === 'HEIC' ? `Save ${one ? 'it' : 'them'} as JPEG first.` : TAKEN}` : because[why];
  return { who, says: `${one ? 'wasn’t' : 'weren’t'} uploaded, because ${says}`, ...((why === 'full' || why === 'no-plan') && { more: { text: 'Plan and storage', href: '/plan' } }) };
}
/** Those that only did not arrive. Trying again can help. */
export const didNotArrive = (names: string[], signedOut: boolean): { who: string; says: string } => ({
  who: names.length === 1 ? names[0]! : `${number(names.length)} files`,
  says: signedOut ? 'didn’t arrive, because you’ve been signed out.' : 'didn’t arrive.',
});

export const underWay = (done: number, names: string[]): string => {
  const all = done + names.length;
  return `Uploading ${all === 1 ? names[0] : `${number(done + 1)} of ${number(all)}`}. Keep this page open.`;
};
/** `already` are the names of those that were in the library before. */
export function arrived(all: number, already: string[]): string {
  const none = already.length === all;
  if (none) return all === 1 ? `${already[0]} is in your library already.` : `All ${number(all)} files were in your library already.`;
  const were = already.length === 1 ? 'One of them was' : `${number(already.length)} of them were`;
  return `${number(all)} ${all === 1 ? 'file' : 'files'} uploaded.${already.length ? ` ${were} in your library already.` : ''}`;
}
