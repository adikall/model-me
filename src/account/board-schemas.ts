import * as z from 'zod';
import { characterId, expectedVersion, mediaFormat, mediaType, origin, reference, referenceCorrectInput, referenceId, role, sceneId } from '../library/schemas.ts';
import { planPage } from '../billing/schemas.ts';
import { projectId, workspace, workspaceId } from './schemas.ts';

/** What the page at /library asks and sends (decision 0022). Published in the contract beside the account routes. */
const name = z.string().trim().min(1).max(80);
const version = z.number().int().min(1).describe('Goes back as expectedVersion.');
const project = z.strictObject({ projectId, name, version });
const tags = reference.shape.tags;

export const boardFile = z.strictObject({
  referenceId,
  version,
  name: z.string().describe('What the file is called in the folder of an agent and in an export. library_search finds it by this.'),
  mediaType,
  format: mediaFormat,
  width: z.number().int().min(1).nullable().describe('As it is seen, after any rotation the file asks for.'),
  height: z.number().int().min(1).nullable(),
  durationMs: z.number().int().min(0).nullable(),
  sizeBytes: z.number().int().min(1),
  picture: z.enum(['made', 'not_yet', 'none']).describe('not_yet: ask for an image and it is made; a video needs a still from the browser. none: sound, or it cannot be made.'),
  colour: z.string().regex(/^#[0-9a-f]{6}$/).nullable().describe('The average of the picture. Null until it is made.'),
  hue: z.number().int().min(0).max(359).nullable().describe('Its most vivid hue. Null when it is grey or not made yet.'),
  description: z.string(),
  fileName: z.string().nullable().describe('Its own name, such as IMG_2041.HEIC.'),
  origin,
  savedBy: z.string().nullable().describe('The name of the agent that saved it, also when it has been disconnected since. Null when the person added the file on the page.'),
  sceneId: sceneId.nullable(),
  projectIds: z.array(projectId),
  tags,
  characters: z.array(z.strictObject({ characterId, role, main: z.literal(true).optional(), tags })),
  createdAt: z.string().describe('ISO 8601, UTC.'),
});

const board = z.strictObject({
  workspaces: z.array(workspace).describe('All of this person’s, oldest first.'),
  workspaceId: workspaceId.nullable().describe('The one shown. Null when there is none yet, and then every list is empty.'),
  characters: z.array(z.strictObject({ characterId, name, version })).describe('Oldest first.'),
  scenes: z.array(z.strictObject({ sceneId, name, anchorReferenceId: referenceId.nullable(), version })).describe('Oldest first.'),
  projects: z.array(project).describe('Oldest first.'),
  files: z.array(boardFile).describe('Newest first, at most 5,000.'),
  fileCount: z.number().int().min(0).describe('How many there are in all.'),
  removalsWaiting: z.number().int().min(0).optional().describe('There only where the operator keeps backups: how many deletions in this library are not yet written down for them. While it is above 0 the last deletions are not finished; the service tries every minute by itself.'),
  afterPlan: planPage.shape.afterPlan.describe('Only in the Cloud edition, where it deletes files some time after a trial or plan has ended, and only once that began: the same as in GET /v1/account/plan. Say this and not what removalsWaiting says, because it was not the person who deleted.'),
  askTerms: z.literal(true).optional().describe('There only while the operator still has to ask this person about the terms. The texts are in askTerms of the session answer, so a page needs that answer only when this is here.'),
});

const waitsForLog = z.literal(true).optional().describe('Gone from the library, but not yet written down for the backups, so it is not finished. The service goes on by itself, and removalsWaiting of the board says when it is.');

const filesToRemove = z.array(z.strictObject({ referenceId, expectedVersion })).min(1).max(1_000).describe('Each file once.');
const { origin: newOrigin, sceneId: newScene, tags: tagPatch, characters } = referenceCorrectInput.shape.files.element.shape;
const who = characters.unwrap().shape;
const shown = who.set.unwrap().element.extend({
  main: z.union([z.boolean(), z.literal('if_free')]).optional().describe('True takes the mark of the main file from the one that has it. if_free takes it only when no other file of that media type has it at that moment, and the rest is done either way: send it to undo. False takes it off; leave out to keep it.'),
});
const change = z.strictObject({
  referenceId,
  expectedVersion,
  origin: newOrigin,
  sceneId: newScene,
  tags: tagPatch,
  characters: z.strictObject({ set: z.array(shown).max(16).default([]), remove: who.remove }).optional(),
  projects: z.strictObject({ add: z.array(projectId).max(50).default([]), remove: z.array(projectId).max(50).default([]) }).optional(),
});

export const BOARD_ROUTES = {
  board: {
    method: 'GET',
    path: '/v1/workspaces/board',
    session: 'required',
    summary: 'Everything the page at /library shows of one library, in one answer; without workspaceId, of the person’s oldest one. It has an ETag: an unchanged one is 304 for If-None-Match. Compressed when the browser accepts it.',
    request: z.strictObject({ workspaceId: workspaceId.optional() }),
    response: board,
  },
  changeFiles: {
    method: 'POST',
    path: '/v1/workspaces/files/change',
    session: 'required',
    summary: 'Change what is recorded about up to 100 files, all of them or none, by the rules of reference_correct. version_conflict has one issue for each stale file, such as changes.3.expectedVersion.',
    request: z.strictObject({ workspaceId, changes: z.array(change).min(1).max(100).describe('Each file once.') }),
    response: z.strictObject({ files: z.array(boardFile).describe('As they are now, in the order of the call, then any other file whose version moved.') }),
  },
  fileRemoval: {
    method: 'POST',
    path: '/v1/workspaces/files/removal',
    session: 'required',
    summary: 'What deleting these files would change in others. Changes nothing. Ask it before the person is asked.',
    request: z.strictObject({ workspaceId, files: filesToRemove }),
    response: z.strictObject({
      seen: z.string().describe('Stands for exactly what this answer shows. Send it back to delete.'),
      scenes: z.array(z.strictObject({ sceneId, name })).describe('Shoots that lose the picture they follow.'),
      characters: z.array(z.strictObject({ characterId, name })).describe('Characters left without a file that defines them.'),
    }),
  },
  removeFiles: {
    method: 'POST',
    path: '/v1/workspaces/files/remove',
    session: 'required',
    summary: 'Delete these files for good, all of them or none, with what is stored of them, as the press on /approve does. version_conflict, and nothing is deleted, when a file or anything that was shown is different by now.',
    request: z.strictObject({ workspaceId, files: filesToRemove, seen: z.string().max(64) }),
    response: z.strictObject({ removed: z.array(referenceId), waitsForLog }),
  },
  createProject: {
    method: 'POST',
    path: '/v1/workspaces/projects',
    session: 'required',
    summary: 'Create a project: a name that files can be put under. name_taken when the library has a project of this name, in whatever case.',
    request: z.strictObject({ workspaceId, name }),
    response: project,
  },
  renameProject: {
    method: 'POST',
    path: '/v1/workspaces/projects/rename',
    session: 'required',
    summary: 'Rename a project. name_taken as above.',
    request: z.strictObject({ workspaceId, projectId, expectedVersion, name }),
    response: project,
  },
  removeProject: {
    method: 'POST',
    path: '/v1/workspaces/projects/remove',
    session: 'required',
    summary: 'Remove a project. Its files stay in the library, each with a new version. version_conflict, and nothing is done, when it has another version or another number of files by now.',
    request: z.strictObject({ workspaceId, projectId, expectedVersion, expectedFiles: z.number().int().min(0).describe('How many files of the board are in it, as the person was told.') }),
    response: z.strictObject({ projectId, waitsForLog }),
  },
} as const;
export type BoardRouteName = keyof typeof BOARD_ROUTES;
