import { ULID_PATTERN } from '../ids.ts';
import type { Reference } from './schemas.ts';

/**
 * What a file is called once it has left the library, so that whoever finds it later knows who it shows, whether
 * it defines that person or belongs to a shoot, which one of several it is, and what to look it up by:
 *
 *   mina-park_identity_img-2037_ref_01….webp      mina-park_pink-gallery_final-07_ref_01….webp
 *
 * A file that nobody was named in begins with its shoot or its own name: it may well show somebody.
 * Names of characters, scenes and files were chosen by somebody else and go into a shell command and an archive, so only
 * a to z, 0 to 9 and - are left of them. The reference id is whole, so no two files share a name.
 */
const LETTERS: Record<string, string> = { ß: 'ss', æ: 'ae', œ: 'oe', ø: 'o', ł: 'l', đ: 'd', ð: 'd', þ: 'th', ı: 'i' };

/** A path in the archive has 100 characters: 23 for the folders, 30 for the id and 5 for the ending. The rest is for the parts before the id, each with a line after it. */
const PATH = 100 - 'model-me-library/files/'.length;
const ROOM = PATH - 30 - 5;
const LABEL = 20;
/** Names from cameras and of versions differ at the end, so this much of one always stays, and "file-" in front of it where that is needed. */
const OWN_END = 12;

const cut = (text: string, length: number): string => text.slice(0, length).replace(/-+$/, '');

function plain(text: string, otherwise: string): string {
  const letters = text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[ßæœøłđðþı]/g, (letter) => LETTERS[letter] ?? '');
  return letters.replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || otherwise;
}

function people(names: string[], room: number): string {
  const [first = '', second, ...rest] = names.map((name) => plain(name, 'character'));
  if (second === undefined) return cut(first, room);
  const both = `${first}-and-${second}`;
  if (rest.length === 0 && both.length <= room) return both;
  const more = rest.length === 0 ? '' : `-and-${rest.length + 1}-more`;
  // Beside a long own name: a few letters of the first one say more than one letter of each.
  if (room < 3 + (more === '' ? 5 + 3 : more.length)) return `${cut(first, room - 5)}-more`;
  if (more !== '') return `${cut(first, room - more.length)}${more}`;
  const half = Math.floor((room - 5) / 2);
  const shorter = Math.min(half, first.length, second.length);
  const longer = room - 5 - shorter;
  return first.length <= second.length ? `${cut(first, shorter)}-and-${cut(second, longer)}` : `${cut(first, longer)}-and-${cut(second, shorter)}`;
}

/** Looking for a whole id takes longer than everything else about a long name, and hardly any name has one. */
const HAS_ID = /ref_/i;

/** The file's own name without its ending, or nothing when it says nothing or the file came out of the library under it and was saved again. */
const ownName = (fileName: string | null): string => plain((HAS_ID.test(fileName ?? '') ? idsInQuery(fileName ?? '').words : (fileName ?? '')).trim().replace(/\.(?=[a-z0-9]*[a-z])[a-z0-9]{1,4}$/i, ''), '');

export function fileNameOf(reference: Pick<Reference, 'referenceId' | 'characters' | 'scene' | 'fileName'> & { format: string }): string {
  const { referenceId, format, characters, scene, fileName } = reference;
  const defined = characters.filter((item) => item.role === 'primary_identity');
  const names = (defined.length > 0 ? defined : characters).map((item) => item.name);
  const role = defined.length === 0 ? '' : defined.length < characters.length ? 'identity-and-others' : 'identity';
  // Only a file that defines somebody may say so, whatever a shoot or a file is called. In one that does, its own name needs no word in front.
  const honest = (name: string, kind: string): string => (role === '' && /^identity/.test(name) ? `${kind}-${name}` : name);
  let label = role || (scene === null ? '' : cut(honest(plain(scene.name, 'scene'), 'scene'), LABEL));

  const whole = ownName(fileName);
  const ownEnd = (length: number): string => honest(whole.slice(-length).replace(/^-+/, ''), 'file');
  // The room is what all parts have together, so it is measured with everything that stands in them.
  const room = ROOM - [names.length > 0, label !== '', whole !== ''].filter(Boolean).length;
  const wanted = people(names, room).length + label.length;
  // Too little of it takes the front of the own name first, and only then something of the scene and of who. Beside the longest role and
  // 12 characters of the own name 8 are left for who, which is what people() needs. A scene can give way, so there "file-" has room, too.
  let length = Math.max(whole.length, OWN_END);
  while (length > OWN_END && wanted + ownEnd(length).length > room) length -= 1;
  const own = ownEnd(length);
  const rest = room - own.length;
  if (role === '' && own !== '') label = cut(label, Math.max(Math.floor(rest / 2), rest - people(names, rest).length));
  const bare = `${referenceId}.${format}`;
  const name = [people(names, rest - label.length), label, own, bare].filter((part) => part !== '').join('_');
  // One name must never keep a whole library from leaving, so what does not fit after all goes by its id.
  return name.length <= PATH && FIT.test(name) ? name : bare;
}

/** One to three parts of whole words before the id. */
const FIT = new RegExp(`^(?:[a-z0-9]+(?:-[a-z0-9]+)*_){1,3}ref_${ULID_PATTERN}\\.[a-z0-9]+$`);

const ID = new RegExp(`ref_${ULID_PATTERN}(?![0-9a-z])`, 'gi');
/** A whole name around an id: a folder before it, and what a computer adds to a second copy. */
const NAME = new RegExp(`\\S*ref_${ULID_PATTERN}(?![0-9a-z])(?:\\s*\\(\\d+\\))?\\S*`, 'gi');

/** Takes the reference ids out of the words of a search, with the file names they stand in. What such a name says about people and shoots may be out of date. */
export function idsInQuery(query: string): { referenceIds: string[]; words: string } {
  return { referenceIds: [...new Set((query.match(ID) ?? []).map((id) => id.toLowerCase()))], words: query.replace(NAME, ' ') };
}
