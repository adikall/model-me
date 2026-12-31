/** What the page that asks about a deletion says. Kept apart from the DOM so it can be tested on its own. */
import type { Approval } from './account.ts';

/** The id an address carries, or nothing. It is only ever this, never an address to go to. */
export function approvalIn(search: string): string {
  const id = new URLSearchParams(search).get('approval') ?? '';
  return /^[0-9a-f]{32}$/.test(id) ? id : '';
}
export const approvalQuery = (id: string): string => (id ? `approval=${id}` : '');

const KINDS: Record<Approval['files'][number]['mediaType'], string> = { image: 'Picture', video: 'Video', audio: 'Sound' };
/** A file as one line and a smaller one below it. */
export function fileLine({ description, fileName, mediaType }: Approval['files'][number]): [string, string] {
  const kind = KINDS[mediaType];
  if (description) return [description, fileName ? `${kind} · ${fileName}` : kind];
  return [fileName ?? 'No description', kind];
}

/** What changes besides what goes. A name stands apart from its sentence, so that it can be shown as a name. */
export function whatElse(asked: Pick<Approval, 'characters' | 'scenes' | 'filesThatLoseThem' | 'scenesWithoutAnchor' | 'charactersWithoutTrustedFile'>): { name?: string; text: string }[] {
  const several = (n: number, word: string) => (n === 0 ? [] : [n === 1 ? word : `${word}s`]);
  const going = [...several(asked.characters.length, 'character'), ...several(asked.scenes.length, 'shoot')];
  const kept = asked.filesThatLoseThem ?? 0;
  const these = asked.characters.length + asked.scenes.length === 1 ? 'this' : 'these';
  return [
    ...(kept > 0 ? [{ text: `${kept === 1 ? '1 file stays' : `${kept} files stay`} in your library, without ${these} ${going.join(' and ')}.` }] : []),
    ...asked.scenesWithoutAnchor.map((name) => ({ name, text: 'loses the picture this shoot follows.' })),
    ...asked.charactersWithoutTrustedFile.map((name) => ({ name, text: 'loses the last file that shows agents who this is.' })),
  ];
}
