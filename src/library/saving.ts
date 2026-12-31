import type * as z from 'zod';
import type { Tx } from '../db/tx.ts';
import { ERROR_CATALOG, OperationError } from '../ops/errors.ts';
import type { ErrorCode, InputIssue } from '../ops/errors.ts';
import { addToProjects, findProjects, projectsNamed, projectsThatAre } from './projects.ts';
import type { Membership, Project } from './projects.ts';
import type { referenceSaveInput } from './schemas.ts';
import * as store from './store.ts';
import * as uploads from './uploads.ts';

/** Saving the files of one upload: all of a call or nothing, and every fault of it in one answer. */
export type FileToSave = z.infer<typeof referenceSaveInput>['files'][number];
interface Ready { file: FileToSave; position: number; mediaId: string; projects: Project[] }

const REFUSED: Partial<Record<string, string>> = {
  payload_too_large: 'It is larger than this service takes.',
  unsupported_file_type: ERROR_CATALOG.unsupported_file_type.message,
  interrupted: 'The transfer broke off.',
  checksum_mismatch: 'It arrived damaged.',
  invalid_request: 'It was empty.',
  storage_full: 'The account had no room left for it.',
  no_plan: 'The account had no trial or plan running, so new files were not taken.',
};
const AGAIN = 'Call upload_prepare with this upload and this name, and run its command.';

/** Said of an entry that is to be the main file of somebody it does not define. The role is never raised silently: the user decides on it. */
export const MAIN_NEEDS_ROLE =
  'main needs role primary_identity for this character in this file. Send both only when the user singled this file out as the one to follow, otherwise leave main out.';

/** What stands in the way of saving a file by this name, or nothing. */
export function faultOf(name: string, arrival: uploads.Arrival | undefined): { code: ErrorCode; message: string } | null {
  switch (arrival?.state) {
    case undefined: return { code: 'not_found', message: `${name} was never named in this upload, or is saved under another name by now. Names count letter by letter. ${AGAIN}` };
    case 'awaited': return { code: 'media_not_ready', message: `${name} did not arrive. Run its line of the command, or, if that is more than ten minutes old: ${AGAIN}` };
    case 'arriving': return { code: 'media_not_ready', message: `${name} is still arriving, or its transfer broke off. Wait for the command to end. If it has ended: ${AGAIN}` };
    case 'refused': return { code: 'media_not_ready', message: `${name} was not kept. ${REFUSED[arrival.code] ?? 'The service could not store it.'} Leave it out, or put it right first. ${AGAIN}` };
    case 'saved': return { code: 'media_already_saved', message: `${name} is saved already, as ${arrival.referenceId}. Leave it out; reference_correct changes what is recorded.` };
    case 'ready': return null;
  }
}

/** Finds the uploaded file of every entry, or throws one error that lists everything that is wrong with any of them. */
export async function readyToSave(tx: Tx, uploadId: string, files: FileToSave[]): Promise<Ready[]> {
  const upload = await uploads.openUpload(tx, uploadId);
  if (!upload) {
    throw new OperationError('not_found', { issues: [{ path: 'upload', message: 'No such upload in this workspace, or it is over: a file waits only so long to be saved. Call upload_prepare and send the files again.' }] });
  }
  const byName = new Map(upload.map((item) => [uploads.sameName(item.name), item]));
  const known = await store.charactersById(tx, [...new Set(files.flatMap((file) => file.characters.map((item) => item.characterId)))]);
  const scenes = await store.scenesThere(tx, files.flatMap((file) => file.sceneId ?? []));
  const wanted = files.flatMap((file) => file.projects ?? []);
  const projects = await projectsNamed(tx, wanted);
  // Said once, at the first name that is wrong.
  let thereAre = wanted.every((name) => projects.has(name)) ? '' : ` ${projectsThatAre(await findProjects(tx))} When the user wants a new one, project_update makes it.`;

  // Which entries want to be the main file of the same character and media type.
  const mains = new Map<string, Set<number>>();
  const kindOf = (file: FileToSave, characterId: string): string | null => {
    const arrival = byName.get(uploads.sameName(file.name))?.arrival;
    return arrival?.state === 'ready' ? `${characterId} ${arrival.mediaType}` : null;
  };
  for (const [index, file] of files.entries()) {
    for (const { characterId, main } of file.characters) {
      const kind = main === true ? kindOf(file, characterId) : null;
      if (kind !== null) mains.set(kind, (mains.get(kind) ?? new Set()).add(index));
    }
  }

  const faults: (InputIssue & { code: ErrorCode })[] = [];
  const ready: Ready[] = [];
  const seen = new Set<string>();
  for (const [index, file] of files.entries()) {
    const add = (field: string, code: ErrorCode, message: string): void => { faults.push({ code, path: `files.${index}.${field}`, message }); };
    const name = uploads.sameName(file.name);
    const found = byName.get(name);
    if (seen.has(name)) {
      add('name', 'invalid_input', `${file.name} is listed more than once.`);
    } else {
      const fault = faultOf(file.name, found?.arrival);
      if (fault) add('name', fault.code, fault.message);
      if (found?.arrival.state === 'ready') ready.push({ file, position: found.position, mediaId: found.arrival.mediaId, projects: [...new Map((file.projects ?? []).flatMap((item) => projects.get(item) ?? []).map((project) => [project.projectId, project])).values()] });
    }
    seen.add(name);
    const listed = new Set<string>();
    for (const [at, { characterId, role, main }] of file.characters.entries()) {
      if (listed.has(characterId)) add(`characters.${at}.characterId`, 'invalid_input', `${file.name}: the same character is listed more than once.`);
      else if (!known.has(characterId)) add(`characters.${at}.characterId`, 'not_found', `${file.name}: no such character in this workspace.`);
      listed.add(characterId);
      if (main !== true) continue;
      if (role !== 'primary_identity') add(`characters.${at}.main`, 'invalid_input', `${file.name}: ${MAIN_NEEDS_ROLE}`);
      const rivals = [...(mains.get(kindOf(file, characterId) ?? '') ?? [])].filter((other) => other !== index).map((other) => files[other]?.name);
      if (rivals.length > 0) add(`characters.${at}.main`, 'invalid_input', `${file.name}: main is also set for this character in ${rivals.join(', ')}, and there is one main file for each media type. Set it only in the one the user singled out.`);
    }
    if (file.sceneId !== undefined && !scenes.has(file.sceneId)) add('sceneId', 'not_found', `${file.name}: no such scene in this workspace.`);
    for (const [at, project] of (file.projects ?? []).entries()) {
      if (projects.has(project)) continue;
      add(`projects.${at}`, 'not_found', `${file.name}: no project is called "${project}".${thereAre}`);
      thereAre = '';
    }
  }
  const [first] = faults;
  if (first) {
    // One kind of fault has its own code; several are, together, an input that has to be put right.
    const code = faults.every((fault) => fault.code === first.code) ? first.code : 'invalid_input';
    throw new OperationError(code, { issues: faults.map(({ path, message }) => ({ path, message })) });
  }
  return ready;
}

/** Writes the files down in the order given, which is the order they were made in. */
export async function saveInOrder(tx: Tx, uploadId: string, files: Ready[], createdBy: string): Promise<{ files: { referenceId: string; version: number; defaultedRoles: string[]; projects?: string[] }[]; noLongerMain: (store.Mark & { version: number })[] }> {
  const saved: { referenceId: string; version: number; defaultedRoles: string[]; projects?: string[] }[] = [];
  const memberships: Membership[] = [];
  const marks: store.Mark[] = [];
  for (const [index, { file, mediaId, projects }] of files.entries()) {
    const referenceId = await store.insertReference(tx, {
      mediaId,
      origin: file.origin,
      description: file.description,
      fileName: file.fileName ?? file.name,
      sceneId: file.sceneId ?? null,
      createdBy,
      place: index,
    });
    await store.addTags(tx, referenceId, null, file.tags);
    for (const item of file.characters) {
      await store.setLabel(tx, referenceId, item.characterId, item.role);
      await store.addTags(tx, referenceId, item.characterId, item.tags);
      if (item.main === true) marks.push({ referenceId, characterId: item.characterId });
    }
    memberships.push(...projects.map(({ projectId }) => ({ projectId, referenceId })));
    saved.push({ referenceId, version: 1, defaultedRoles: file.characters.filter((item) => item.role === undefined).map((item) => item.characterId), ...(projects.length > 0 && { projects: projects.map((project) => project.name) }) });
  }
  // They are new, so they stay at version 1.
  await addToProjects(tx, memberships);
  await uploads.forgetNames(tx, uploadId, files.map((item) => item.position));
  return { files: saved, noLongerMain: await store.markMain(tx, marks) };
}
