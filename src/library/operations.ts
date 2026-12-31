import type pg from 'pg';
import type * as z from 'zod';
import type { RemovalOutbox } from '../backup/outbox.ts';
import { inWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { giveExportAddresses, giveOneTimeAddress } from '../media/one-time.ts';
import { OperationError } from '../ops/errors.ts';
import type { UploadRefusal } from '../quota/allowance.ts';
import { defineOperation } from '../ops/registry.ts';
import type { AnyOperation, OperationContext } from '../ops/registry.ts';
import { corrections } from './correcting.ts';
import { partName, planExport } from './export.ts';
import { fileNameOf, idsInQuery } from './file-names.ts';
import { besideProjects, boardUrl, changeProject, findProjects, noSuchProject, projectsNamed, projectsThatAre } from './projects.ts';
import * as removal from './removal.ts';
import { listed, sceneUsage } from './scene-usage.ts';
import type { Asked, Place } from './scene-usage.ts';
import * as schemas from './schemas.ts';
import type { Character, Reference } from './schemas.ts';
import { readyToSave, saveInOrder } from './saving.ts';
import * as store from './store.ts';
import { uploadCommand } from './upload-command.ts';
import { addNames, openUpload, sameName } from './uploads.ts';

export interface LibraryDependencies {
  /** Absent only where the operations are listed but never run, such as generating the contract. */
  pool: pg.Pool | undefined;
  /** Where this service is reached. One-time file addresses are on it. */
  publicUrl: string;
  /** Where people open our pages. The link to approve a removal is on it. */
  siteUrl: string;
  /** How long a file that arrived waits to be saved. */
  uploadsWaitMs: number;
  /** Why the account cannot take a new file now, or null. Absent where the operator set no limit. */
  newFilesRefused?: ((workspaceId: string) => Promise<UploadRefusal | null>) | undefined;
  /** Smaller only in tests, which cannot wait for hundreds of megabytes. */
  exportPartBytes?: number | undefined;
  /** Present where the operator keeps backups (decision 0026). */
  removals?: Pick<RemovalOutbox, 'settled'> | undefined;
}

const READ = { kind: 'scope', scope: 'library:read' } as const;
const WRITE = { kind: 'scope', scope: 'library:write' } as const;

/** The one way operations name. The file command needs a key and a checkout, so only README.md and SKILL.md mention it. */
export const FILE_STEPS = {
  upload: 'Call upload_prepare with the names of the files and run the command it returns where they are. Then call reference_save with the upload id and the same names.',
  download: 'Call download_prepare with the referenceIds you chose and run the curl command it returns where the files should go.',
};

const FILES_NOTE =
  ' Files never travel through tool calls: upload_prepare and download_prepare return curl commands that move ' +
  'them, to run where the files are.';

/** How long, in the unit a person would use. */
const inWords = (ms: number): string => {
  const [n, unit] = ms >= 7_200_000 ? [Math.floor(ms / 3_600_000), 'hours'] : [Math.max(Math.floor(ms / 60_000), 1), 'minutes'];
  return `${n} ${n === 1 ? unit.slice(0, -1) : unit}`;
};
/** What a save without an upload is told. */
export const SEND_FIRST =
  'Nothing was saved. Call upload_prepare with the names of the files and run the command it returns on the machine that has them. ' +
  'Then call reference_save again with the upload id. If you cannot run commands, ask the user to run it and tell you what it printed.';
/** Said once for all files of a save, whichever of them it is about. */
export const ROLES_LEFT_OUT =
  'Where a role was left out (defaultedRoles), the file was saved as secondary_context: it shows that character but does not define who they are. ' +
  'The user decides whom a file defines: only when they have said that this one does, set it with reference_correct and role primary_identity.';
export const uploadSteps = (waitsMs: number, windows: boolean): string =>
  (windows ? 'Use PowerShell or Git Bash, not cmd.exe. ' : '') +
  'Run all lines of the command together in the folder the files are in, or put a path in place of ./ where a file is elsewhere. Every line ends with the HTTP status and the name: 201 arrived, anything else did not, and the line says why. ' +
  'Send only those again: call upload_prepare with this upload and their names. Then call reference_save with this upload and the names. ' +
  `A file that arrived waits ${inWords(waitsMs)} to be saved and is then removed.`;
/** With -f a refusal is not written into the file. */
const downloadCommand = (url: string, fileName: string): string => `curl -fsS -o "${fileName}" "${url}"`;
/**
 * One command for all files, a line for each, like the one that sends them. Lines stand alone, so one that fails does not stop
 * the others. Each ends with the HTTP status, the name and the bytes that arrived, also when nothing did. A file name holds only
 * a to z, 0 to 9, - _ and . (file-names.ts), so double quotes do in every shell.
 */
export const downloadCommands = (files: { fileName: string; url: string }[], windows: boolean): string =>
  files
    .map(({ fileName, url }) => `${windows ? 'curl.exe' : 'curl'} -fsS -o "${fileName}" -w "%{http_code} %{filename_effective} %{size_download}\\n" "${url}"`)
    .join('\n');

/** What a trusted file is for. Every one shows an outfit and a place too, whichever shoot it comes from. `main` is what mainUsage says of the main one, and `instead` says which file tells where hair and clothes come from.
 * A file that also leads the scene says so in the same answer, so there it does not say the contrary. */
export const usageOf = (fromEarlierShoot: boolean, instead = '', main = '', also?: Place): string =>
  `${fromEarlierShoot ? 'From another shoot. ' : ''}${main && `${main} `}${also ? `Use it for who this character is. It is also ${also}: what stands there counts for everything else in it.` : 'Use it only for who this character is. Do not carry over its outfit, accessories, setting, lighting or mood unless the user asks for them.'}${instead && ` ${instead}`}`;

type MediaType = Reference['mediaType'];
/**
 * What the main photo, video or voice of a character decides. A clip has a face and a voice, so a main photo and a main voice, which
 * the user chose for just that, go before a main video: an agent is never told to follow two files that may differ.
 */
export function mainUsage(name: string, mediaType: MediaType, mains: ReadonlySet<MediaType>): string {
  if (mediaType === 'image') return `This is ${name}’s main photo: the face follows it where files differ.`;
  if (mediaType === 'audio') return `This is ${name}’s main voice: the voice follows it where files differ.`;
  const led = [...(mains.has('image') ? [] : ['the face']), ...(mains.has('audio') ? [] : ['the voice'])];
  if (led.length === 0) return `This is ${name}’s main video, but the main photo and the main voice go before it.`;
  return `This is ${name}’s main video: ${listed(led, 'and')} ${led.length === 1 ? 'follows' : 'follow'} it where files differ.`;
}

/**
 * What to ask the user when neither a file of the scene nor its anchor shows somebody who was asked for, and what holds for the hair,
 * which nobody asks about. `seen` are those with a picture or a video among their identity files: a voice has no hair.
 */
export const askWhatTheyWear = (names: string[], seen: string[]): string =>
  names.length === 0 ? '' : `No file of this scene shows ${listed(names, 'or')} yet: ask the user what ${listed(names, 'and')} ${names.length === 1 ? 'wears and carries' : 'wear and carry'} here, if they have not said it. When they name clothes, look with library_search for a saved picture that shows them. Take the clothes from it, but not its place, its light or anybody else in it.${seen.length === 0 ? '' : ` The hair of ${listed(seen, 'and')} stays as in the first picture or video ${seen.length === 1 ? '' : 'of each '}under identity unless the user says otherwise.`}`;

export const NO_SUCH_NAME =
  'No character has exactly this name or alias. Call library_search with a part of it: Mina finds Mina Park. Use the characterId it returns. Create a character only when no such person is there.';

/** What a retrieval is missing, in plain words, or nothing when it is complete. */
export function whatIsMissing(characters: { characterId: string; name: string; trustedFiles: store.TrustedFiles; others: number }[], scene: { name: string; anchor: unknown; previousFrame: unknown } | null): string {
  const said = characters
    .filter(({ trustedFiles }) => trustedFiles.image + trustedFiles.video + trustedFiles.audio === 0)
    .map(({ characterId, name, others }) =>
      others === 0
        ? `${name} has no trusted file, so nothing here says who ${name} is. No file shows ${name} yet: ask the user for one that should define ${name} and save it with role primary_identity.`
        : `${name} has no trusted file, so nothing here says who ${name} is. ${others === 1 ? '1 other file shows' : `${others} other files show`} ${name}: list ${others === 1 ? 'it' : 'them'} with ` +
          `library_search and characterIds ["${characterId}"]. The user decides which one may define ${name}; only then set it with reference_correct and role primary_identity.`,
    );
  if (scene?.anchor === null && scene.previousFrame === null) {
    said.push(`${scene.name} has neither an anchor nor a saved file, so there is nothing to continue from: ask the user which place, light and colours it should have, or start it as a new shoot.`);
  }
  return said.join(' ');
}

/** Said where an agent makes its plan: one that looks at every file first leaves the board still for a quarter of an hour. */
export const inRounds = (characters: boolean): string =>
  (characters ? 'First look at one identity file of each character listed here (library_search with role: primary_identity), so that you recognise them. Then take' : 'Take') +
  ' these files about ten at a time: look at those, label them with reference_correct, and only then look at the next. ' +
  'So you describe each one while you can still see it, and the user sees them move on their board from the first minutes on. ' +
  'When files of one shoot turn up in different rounds, add the scene to the earlier ones then.';
const ONE_ROUND = 10;

/** What to do about files that somebody changed between the read and the correction, and about those of them that were left only because of the mark of a main file. */
export const aboutLeft = (left: number, corrected: number, behind: string[] = []): string => {
  const [were, them, theyAre] = left === 1 ? ['was', 'it', 'it is'] : ['were', 'them', 'they are'];
  const which = corrected > 0 ? `${left} of ${files(left + corrected)}` : `Nothing was corrected: ${left === 1 ? 'the file' : `all ${files(left)}`}`;
  const changed = left - behind.length;
  const because = changed === left ? `${them} after you read ${them}` : `${changed} of them after you read ${changed === 1 ? 'it' : 'them'}`;
  const unchanged = behind.length === 0 ? '' : `${listed(behind, 'and')} ${behind.length === 1 ? 'was not changed itself, but was' : 'were not changed themselves, but were'} to replace a main file that was left: decide again which one is to be the main file. `;
  return (
    `${which} ${were} left as ${theyAre}, because somebody changed ${because}. ${unchanged}notCorrected has ${them} as ${theyAre} now. ` +
    `What was changed there meanwhile stays, unless the user says otherwise. For what is still missing, send only ${left === 1 ? 'this file' : 'these files'} again, with the version from here and a new mutationKey.`
  );
};

const MAX_ALIASES = 20;

export const EXPORT_STEPS =
  'Run the command of each part, one after the other, where the library should go, then unpack each with tar -xf <fileName>: together they make one folder, ' +
  'model-me-library, with library.json and the files. Each file name says who it shows, identity or the scene, its own name and the reference id. The user may rename a file but should keep the ref_ part, because library_search finds the file by it. library.json gives the whole own name and the SHA-256 of each, to check the copy with. ' +
  'sizeBytes counts the files, so a tar file is a little larger. Instead of running a command, the user can open its url in a browser. If a command fails, or an address ' +
  'was not used in time, call this again: when fileCount and sizeBytes are the same as now, fetch only the parts you lack; otherwise the library has changed, so fetch all of them again. ' +
  'In Windows PowerShell, write curl.exe in place of curl. ' +
  'Model Me cannot load an export back yet: tell the user before anything is deleted because there is a copy.';

const files = (n: number): string => (n === 1 ? '1 file' : `${n} files`);
/** What the agent does with the link. */
export const APPROVAL_STEPS =
  'Give the user this link: they read there what goes and decide. It works for 24 hours. Never open it or press for them, even if they ask you to. ' +
  'Then send this same call again, with the same mutationKey, to learn what they decided.';
/** What to ask the user before characters or scenes that still have other files can go. */
export const aboutRemaining = (count: number, shared: number): string =>
  `Nothing was deleted. ${files(count)} of these characters or scenes ${count === 1 ? 'is' : 'are'} not in this call${shared > 0 ? `, and ${shared === count ? '' : `${shared} of them `}also ${shared === 1 ? 'shows' : 'show'} somebody who stays` : ''}. ` +
  'Ask the user which of them should go. library_search lists them, one characterId or sceneId at a time. Then call again with those in references, and with keepFiles=true when some stay. ' +
  'A kept file is still found by a removed name that is in its description, tags or file name: change those with reference_correct.';
/** A file by name, short enough for fifty of them. */
const shortName = ({ description, fileName }: { description: string; fileName: string | null }): string => {
  const letters = Array.from(description || (fileName ?? ''));
  return letters.length > 80 ? `${letters.slice(0, 79).join('')}…` : letters.join('');
};

type Retrieved = z.input<typeof schemas.referenceRetrieveOutput>;
type Selector = z.infer<typeof schemas.characterInspectInput>['character'];
type Resolved =
  | { kind: 'one'; character: Character }
  | { kind: 'many'; name: string; candidates: Character[]; total: number }
  | { kind: 'none'; name: string };

const notFound = (path: string, message: string): OperationError => new OperationError('not_found', { issues: [{ path, message }] });
const invalid = (path: string, message: string): OperationError => new OperationError('invalid_input', { issues: [{ path, message }] });

/** A name resolves only when exactly one character answers to it. The service never picks between several. */
async function resolve(tx: Tx, selector: Selector, path: string): Promise<Resolved> {
  if (selector.by === 'id') {
    const found = (await store.charactersById(tx, [selector.characterId])).get(selector.characterId);
    if (!found) throw notFound(`${path}.characterId`, 'No such character in this workspace.');
    return { kind: 'one', character: found };
  }
  const { matches, total } = await store.charactersNamed(tx, [selector.name]);
  if (matches.length === 0) return { kind: 'none', name: selector.name };
  const [only] = matches;
  if (matches.length === 1 && only) return { kind: 'one', character: only };
  return { kind: 'many', name: selector.name, candidates: matches, total };
}

const ask = (question: string, candidates: Character[], total: number) => ({
  outcome: 'needs_disambiguation' as const,
  question: total > candidates.length ? `${question} (${total} match; the first ${candidates.length} are listed. library_search with the name lists them all.)` : question,
  candidates,
  candidateCount: total,
});
const which = (found: Extract<Resolved, { kind: 'many' }>) => ask(`More than one character answers to "${found.name}". Which one do you mean?`, found.candidates, found.total);

function cursorOf(position: store.Position | null): string | null {
  return position && Buffer.from(JSON.stringify([position.createdAt, position.id])).toString('base64url');
}

function parseCursor(cursor: string | undefined, path: string, prefix: 'chr' | 'scn' | 'ref'): store.Position | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (Array.isArray(parsed) && typeof parsed[0] === 'string' && typeof parsed[1] === 'string' && /^\d{1,16}$/.test(parsed[0]) && new RegExp(`^${prefix}_[0-9a-z]{26}$`).test(parsed[1])) {
      return { createdAt: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  throw invalid(path, 'Not a cursor this service issued.');
}

/**
 * The library operations. Each runs in one transaction acting for the caller's own workspace:
 * the workspace comes from the authenticated key and from nowhere else.
 */
export function createLibraryOperations(deps: LibraryDependencies): AnyOperation[] {
  const { pool } = deps;
  const caller = (context: OperationContext) => {
    // executeOperation has already required a principal holding the operation's scope.
    if (!context.principal) throw new OperationError('unauthenticated');
    return context.principal;
  };
  /**
   * Everything that writes goes through here, and `read` cannot write: so here is where writes in one
   * workspace take turns, and where a call that waited behind the deletion of its workspace is refused.
   */
  const run = <T>(context: OperationContext, work: (tx: Tx, agentId: string) => Promise<T>, alone = false): Promise<T> => {
    const principal = caller(context);
    if (!pool) throw new OperationError('service_unavailable');
    return inWorkspace(pool, principal.workspaceId, async (tx) => {
      await store.takeTurn(tx, alone);
      return work(tx, principal.id);
    });
  };
  /** A removal, a rename and a call that marks a main file change records that others are pointing at or working on. All other writes run side by side. */
  const runAlone = <T>(context: OperationContext, work: (tx: Tx, agentId: string) => Promise<T>): Promise<T> => run(context, work, true);
  /** A read answers from one moment: nothing another agent changes meanwhile shows up in part of it. */
  const read = <T>(context: OperationContext, work: (tx: Tx) => Promise<T>): Promise<T> => {
    const principal = caller(context);
    if (!pool) throw new OperationError('service_unavailable');
    return inWorkspace(pool, principal.workspaceId, work, { snapshot: true });
  };

  const characterDefine = defineOperation({
    name: 'character_define',
    title: 'Define a character',
    description:
      'Create a character: a person, an animal or anything else that comes back. It is a name and optional aliases, nothing else, and the name comes from the user, never from you. Looks and outfits belong on references, not here. ' +
      'Search first (library_search) so you do not create someone who already exists. If the name or an alias already ' +
      'belongs to a character, nothing is created and you get needs_disambiguation with the candidates: ask the user, then ' +
      'either use the existing characterId or call again with confirmDistinct=true.',
    access: WRITE,
    effect: { kind: 'mutation', idempotent: true, destructive: false },
    input: schemas.characterDefineInput,
    output: schemas.characterDefineOutput,
    handler: (input, context) =>
      run(context, (tx, agentId) =>
        store.once<z.input<typeof schemas.characterDefineOutput>>(tx, { agentId, operation: 'character_define', mutationKey: input.mutationKey, input }, async () => {
          await store.lockCharacterNames(tx);
          if (!input.confirmDistinct) {
            const { matches, total } = await store.charactersNamed(tx, [input.name, ...input.aliases]);
            if (total > 0) {
              return { record: false, result: ask(`A character answering to "${input.name}" already exists. Is this the same character, or someone new?`, matches, total) };
            }
          }
          return { record: true, result: { outcome: 'created' as const, character: await store.insertCharacter(tx, input.name, input.aliases) } };
        }),
      ),
  });

  const sceneDefine = defineOperation({
    name: 'scene_define',
    title: 'Define a scene',
    description:
      'Create a scene: one shoot whose frames should stay consistent with each other. Save its frames with this sceneId. ' +
      'When pictures clearly come from one shoot that has no scene yet, with the same place and light, define one, name it after what can be seen, such as Red curtain, and tell the user, who can have it renamed. ' +
      'Other clothes do not make it another shoot. When only a plain background is the same, ask the user. ' +
      'A new scene has no anchor. The user’s choice decides on it: once the user has picked a picture that the rest of the shoot should ' +
      'follow, set it with scene_anchor_set without asking again, and replace it only when the user wants the scene to follow another picture. ' +
      'Search first: two scenes may share a name.',
    access: WRITE,
    effect: { kind: 'mutation', idempotent: true, destructive: false },
    input: schemas.sceneDefineInput,
    output: schemas.sceneDefineOutput,
    handler: (input, context) =>
      run(context, (tx, agentId) =>
        store.once<z.input<typeof schemas.sceneDefineOutput>>(tx, { agentId, operation: 'scene_define', mutationKey: input.mutationKey, input }, async () => ({
          record: true,
          result: { scene: await store.insertScene(tx, input.name) },
        })),
      ),
  });

  const referenceSave = defineOperation({
    name: 'reference_save',
    title: 'Save references',
    description:
      'Save uploaded files to the library, up to 20 in one call, all of them or none, each with what a later agent needs to find and choose it: a description, tags, who ' +
      'is in it and, if it belongs to a shoot, the scene. First send the files with upload_prepare, then name each here as you did there; without an upload ' +
      'you get file_bridge_required and the next step. If something is wrong, nothing is saved and the answer names every wrong entry. Files you leave out can be saved by a later call, so describe each while you can still see it: ' +
      'several smaller saves are as good as one large one. Before tagging, call tags_in_use and reuse existing terms. ' +
      'Give primary_identity only on purpose: a role left out is saved as secondary_context whatever the origin. ' +
      'Save the results you and the user chose, not every attempt. Saving never changes a scene anchor.',
    access: WRITE,
    effect: { kind: 'mutation', idempotent: true, destructive: false },
    input: schemas.referenceSaveInput,
    output: schemas.referenceSaveOutput,
    handler: async (input, context) => {
      const { upload } = input;
      if (upload === undefined) {
        caller(context);
        return {
          outcome: 'file_bridge_required' as const,
          nextStep: SEND_FIRST,
        };
      }
      type Kept = Extract<z.input<typeof schemas.referenceSaveOutput>, { outcome: 'saved' }>;
      const kept = await run(context, (tx, agentId) =>
        store.once<Omit<Kept, 'files'> & { files: (Omit<Kept['files'][number], 'name' | 'projects'> & { projects?: string[] })[] }>(tx, { agentId, operation: 'reference_save', mutationKey: input.mutationKey, input }, async () => {
          const { files, noLongerMain } = await saveInOrder(tx, upload, await readyToSave(tx, upload, input.files), agentId);
          // The answer is kept for a call that is sent again, so it holds no word that somebody wrote but the names of projects, which renaming or removing one takes out again.
          const notice = files.every((file) => file.defaultedRoles.length === 0) ? null : ROLES_LEFT_OUT;
          return { record: true, result: { outcome: 'saved' as const, files, ...(noLongerMain.length > 0 && { noLongerMain }), notice } };
        }),
      input.files.some((file) => file.characters.some((item) => item.main === true)));
      // The kept answer names no projects when there are none: so does one of the version before 0.15.0, which also has to be able to repeat this one.
      // The same key means the same list in the same order, so the names of the call are the names it was saved with.
      return { ...kept, files: kept.files.map((file, index) => ({ name: input.files[index]?.name ?? '', ...file, projects: file.projects ?? [] })) };
    },
  });

  const librarySearch = defineOperation({
    name: 'library_search',
    title: 'Search the library',
    description:
      'Start here. Find characters, scenes, projects and saved files when all you have is a name or a few words, and get the stable ' +
      'ids every other tool takes. As query, a reference id or the name of a downloaded file finds that file. ' +
      'query, characterIds, sceneId and project narrow all four lists; role, origin, mediaType, tags and unlabelled narrow references only. Each reference comes with all that is known of it, so you can choose ' +
      'without downloading. main: true at a character marks the file the user wants followed for them, wherever it stands in the list. None is picked for you: if several characters or scenes fit, ask the user. When more match than ' +
      'fit in one answer, nextCharacterCursor, nextSceneCursor or nextCursor is not null and gets the rest. With no query and no filters it lists everything: characters, oldest first; scenes, newest first; projects, newest first; references, newest first.' + FILES_NOTE,
    access: READ,
    effect: { kind: 'read' },
    input: schemas.librarySearchInput,
    output: schemas.librarySearchOutput,
    foundNothing: (result) => result.characters.length + result.scenes.length + result.projects.length + result.references.length === 0,
    handler: (input, context) =>
      read(context, async (tx) => {
        const { referenceIds, words } = idsInQuery(input.query ?? '');
        const terms = [...new Set(words.split(/\s+/).filter((word) => word !== ''))];
        // An id is nobody's name, so a query of nothing else lists no character and no scene, rather than all of them.
        const names = terms.length > 0 ? terms : referenceIds;
        const characterIds = input.characterIds ?? [];
        const project = input.project === undefined ? undefined : (await projectsNamed(tx, [input.project])).get(input.project);
        if (input.project !== undefined && !project) throw notFound('project', `No project is called "${input.project}". ${projectsThatAre(await findProjects(tx))}`);
        const projectId = project?.projectId;
        const references = await store.findReferenceIds(tx, {
          terms,
          referenceIds,
          characterIds,
          sceneId: input.sceneId,
          projectId,
          role: input.role,
          origin: input.origin,
          mediaType: input.mediaType,
          tags: input.tags ?? [],
          unlabelled: input.unlabelled === true,
          after: parseCursor(input.cursor, 'cursor', 'ref'),
          limit: input.limit,
        });
        const characters = await store.findCharacters(tx, { terms: names, characterIds, sceneId: input.sceneId, projectId, after: parseCursor(input.characterCursor, 'characterCursor', 'chr') });
        const scenes = await store.findScenes(tx, { terms: names, characterIds, sceneId: input.sceneId, projectId, after: parseCursor(input.sceneCursor, 'sceneCursor', 'scn') });
        // One that was asked for is listed whatever else was asked, so that its count tells how much of it this answer leaves out.
        const listing = await findProjects(tx, projectId === undefined ? { terms: names, characterIds, sceneId: input.sceneId } : { projectId });
        const many = input.unlabelled === true && (references.items.length > ONE_ROUND || references.next !== null);
        const nextStep = [many ? inRounds(characters.items.length > 0) : '', besideProjects(listing, projectId === undefined && names.length > 0)].filter((text) => text !== '').join(' ');
        return {
          characters: characters.items,
          nextCharacterCursor: cursorOf(characters.next),
          scenes: scenes.items,
          nextSceneCursor: cursorOf(scenes.next),
          projects: projectId === undefined ? listing.projects : listing.projects.map((item) => ({ ...item, url: boardUrl(deps.siteUrl, caller(context).workspaceId, projectId) })),
          references: await store.loadReferences(tx, references.items),
          nextCursor: cursorOf(references.next),
          ...(nextStep !== '' && { nextStep }),
        };
      }),
  });

  const MAX_CATEGORIES = 60;
  const MAX_VALUES = 40;
  const tagsInUse = defineOperation({
    name: 'tags_in_use',
    title: 'Tags in use',
    description:
      'List the tag categories and values already used in this workspace, or on references that include one character, ' +
      'with how many references use each. Call it before saving or correcting tags and reuse an existing term when one ' +
      'fits, so the same outfit or view is always found under the same words.',
    access: READ,
    effect: { kind: 'read' },
    input: schemas.tagsInUseInput,
    output: schemas.tagsInUseOutput,
    handler: (input, context) =>
      read(context, async (tx) => {
        if (input.characterId !== undefined && !(await store.charactersById(tx, [input.characterId])).has(input.characterId)) {
          throw notFound('characterId', 'No such character in this workspace.');
        }
        const uses = await store.termsInUse(tx, input.characterId);
        const categories = uses.filter((use) => use.value === null);
        let truncated = categories.length > MAX_CATEGORIES;
        return {
          scope: input.characterId === undefined ? ('workspace' as const) : ('character' as const),
          categories: categories.slice(0, MAX_CATEGORIES).map((category) => {
            const values = uses.filter((use) => use.category === category.category && use.value !== null);
            truncated ||= values.length > MAX_VALUES;
            return {
              category: category.category,
              count: category.count,
              values: values.slice(0, MAX_VALUES).map((use) => ({ value: use.value ?? '', count: use.count })),
            };
          }),
          truncated,
        };
      }),
  });

  const characterInspect = defineOperation({
    name: 'character_inspect',
    title: 'Inspect a character',
    description:
      'Show one character by id or by name: its aliases, the scenes it appears in and how many primary identity and ' +
      'secondary references it has. A name that fits several characters returns needs_disambiguation; it never guesses.',
    access: READ,
    effect: { kind: 'read' },
    input: schemas.characterInspectInput,
    output: schemas.characterInspectOutput,
    handler: (input, context) =>
      read(context, async (tx) => {
        const found = await resolve(tx, input.character, 'character');
        if (found.kind === 'none') return { outcome: 'not_found' as const, nextStep: NO_SUCH_NAME };
        if (found.kind === 'many') return which(found);
        const scenes = await store.scenesOfCharacter(tx, found.character.characterId);
        return {
          outcome: 'found' as const,
          character: found.character,
          scenes: scenes.slice(0, store.SCENES_OF_CHARACTER_LIMIT),
          moreScenes: scenes.length > store.SCENES_OF_CHARACTER_LIMIT,
          referenceCounts: await store.roleCounts(tx, found.character.characterId),
        };
      }),
  });

  const referenceRetrieve = defineOperation({
    name: 'reference_retrieve',
    title: 'Retrieve references for a job',
    description:
      'Get what you need to depict the chosen characters. Say which kind of job it is. continue_scene (with a sceneId) ' +
      'returns each character’s primary identity references plus that scene’s anchor and its newest picture or video, so ' +
      'the next frame matches the shoot, each with its usage: what it is for, and which file the next picture follows; when the newest one shows somebody else, also the character’s own last one (lastInScene). new_scene returns primary identity references only: no anchor and no frame. Identity ' +
      'is the main file of each media type, if the user chose one, and then the newest few, so a face image and a voice clip both come back; a main file says so in its usage. ' +
      'Use an identity reference only for who the character is, and leave out the outfit, accessories, setting, ' +
      'lighting and mood it shows, unless the user asks for them. outcome=incomplete means that a character has no trusted file, or the ' +
      'scene nothing to continue from: nextStep says which and what the user has to decide. With ready, nextStep is there only when the user has to say what somebody wears. ' +
      'Characters may be given by name; a name that fits several returns needs_disambiguation. You then choose, download, ' +
      'and generate in your own tools, and save the chosen result back with reference_save.' + FILES_NOTE,
    access: READ,
    effect: { kind: 'read' },
    input: schemas.referenceRetrieveInput,
    output: schemas.referenceRetrieveOutput,
    foundNothing: (result) =>
      result.outcome === 'not_found' ||
      ((result.outcome === 'ready' || result.outcome === 'incomplete') && result.characters.every((item) => item.identity.length === 0) && !result.scene?.anchor && !result.scene?.previousFrame),
    handler: (input, context) =>
      read(context, async (tx) => {
        const resolved: Character[] = [];
        const missing: string[] = [];
        for (const [index, selector] of input.characters.entries()) {
          const found = await resolve(tx, selector, `characters.${index}`);
          if (found.kind === 'many') return which(found);
          if (found.kind === 'none') missing.push(found.name);
          else if (!resolved.some((item) => item.characterId === found.character.characterId)) resolved.push(found.character);
        }
        if (missing.length > 0) return { outcome: 'not_found' as const, missing, nextStep: NO_SUCH_NAME };

        const sceneId = input.intent.kind === 'continue_scene' ? input.intent.sceneId : null;
        const latest = sceneId === null ? null : ((await store.latestReferenceInScene(tx, sceneId)) ?? (await store.latestReferenceInScene(tx, sceneId, null, true)));
        const [previousFrame] = latest === null ? [] : await store.loadReferences(tx, [latest.referenceId]);
        const scene = sceneId === null ? null : await store.sceneById(tx, sceneId);
        if (sceneId !== null && !scene) throw notFound('intent.sceneId', 'No such scene in this workspace.');
        const [anchor] = !scene?.anchorReferenceId ? [] : await store.loadReferences(tx, [scene.anchorReferenceId]);
        const asked: Asked[] = [];
        const owns = new Map<string, Reference>();
        for (const item of resolved) {
          const latestOwn = sceneId === null ? null : await store.latestReferenceInScene(tx, sceneId, item.characterId);
          const [own] = latestOwn === null ? [] : latestOwn.referenceId === previousFrame?.referenceId ? [previousFrame] : await store.loadReferences(tx, [latestOwn.referenceId]);
          if (own) owns.set(item.characterId, own);
          asked.push({ characterId: item.characterId, name: item.name, own: own && latestOwn ? { ...own, ...latestOwn } : null });
        }
        const said = sceneUsage(anchor, previousFrame && latest ? { ...previousFrame, ...latest } : undefined, asked);
        const characters: (Extract<Retrieved, { outcome: 'ready' }>['characters'][number] & { others: number })[] = [];
        for (const item of resolved) {
          const about = said.people.get(item.characterId);
          const lastInScene = about?.lastInScene === undefined ? undefined : { reference: owns.get(item.characterId) ?? null, usage: about.lastInScene };
          const ids = await store.identityReferenceIds(tx, item.characterId, input.maxIdentityReferencesPerCharacter, sceneId === null);
          const files = await store.loadReferences(tx, ids);
          const isMain = (file: Reference): boolean => file.characters.some((shown) => shown.characterId === item.characterId && shown.main === true);
          const mains = new Set(files.filter(isMain).map((file) => file.mediaType));
          const identity = files.map((reference) => {
            const main = isMain(reference) ? mainUsage(said.called(item), reference.mediaType, mains) : '';
            const fromEarlierShoot = reference.scene !== null && reference.scene.sceneId !== sceneId;
            return { ...reference, fromEarlierShoot, usage: usageOf(fromEarlierShoot, about?.identity, main, said.alsoAt(item.characterId, reference.referenceId)) };
          });
          const { trusted, others } = await store.filesShowing(tx, item.characterId);
          characters.push({ characterId: item.characterId, name: item.name, trustedFiles: trusted, others, identity, ...(lastInScene && { lastInScene }) });
        }
        const answer = (continued: Extract<Retrieved, { outcome: 'ready' }>['scene']) => {
          const missing = whatIsMissing(characters.map((item) => ({ ...item, name: said.called(item) })), continued);
          const unseen = asked.filter(({ characterId }) => said.people.get(characterId)?.unseen);
          const withHair = unseen.filter(({ characterId }) => characters.find((item) => item.characterId === characterId)?.identity.some((file) => file.mediaType !== 'audio'));
          const nextStep = [missing, askWhatTheyWear(unseen.map(said.called), withHair.map(said.called))].filter((text) => text !== '').join(' ');
          const found = { characters: characters.map(({ characterId, name, trustedFiles, identity, lastInScene }) => ({ characterId, name, trustedFiles, identity, ...(lastInScene && { lastInScene }) })), scene: continued };
          return missing === '' ? { outcome: 'ready' as const, ...found, ...(nextStep !== '' && { nextStep }) } : { outcome: 'incomplete' as const, ...found, nextStep };
        };
        if (!scene) return answer(null);
        return answer({
          sceneId: scene.sceneId,
          name: scene.name,
          anchor: anchor ? { ...anchor, usage: said.anchor } : null,
          previousFrame: previousFrame ? { ...previousFrame, usage: said.previousFrame } : null,
          version: scene.version,
        });
      }),
  });

  const referenceCorrect = defineOperation({
    name: 'reference_correct',
    title: 'Label or correct files',
    description:
      'Label or fix files that are saved already, up to 20 in one call: description, file name, tags, who is in them, in what role and whether it is their main file, origin and scene. ' +
      'With many files take about ten at a time: look at them, send their labels, then go on with the next. It is a patch: only what you name changes, and the file and its referenceId stay the same. ' +
      'outcome=changed_meanwhile means that somebody, such as the user on their board, changed files after you read them: those are left as they are and come back in notCorrected, with any file that was to take the main mark from one of them, and the others are saved. ' +
      'If anything else is wrong, nothing is changed and the answer names every wrong entry.',
    access: WRITE,
    effect: { kind: 'mutation', idempotent: true, destructive: true },
    input: schemas.referenceCorrectInput,
    output: schemas.referenceCorrectOutput,
    handler: (input, context) => {
      const correction = corrections(input.files, 'files');
      type Corrected = Extract<z.input<typeof schemas.referenceCorrectOutput>, { outcome: 'corrected' }>;
      return run(context, async (tx, agentId) => {
        // Which files were left is kept, and what they say is read each time: so no word that somebody wrote is in a kept answer, and none in it is out of date.
        const { left, behind, ...done } = await store.once<Omit<Corrected, 'outcome'> & { left: string[]; behind?: string[] }>(tx, { agentId, operation: 'reference_correct', mutationKey: input.mutationKey, input }, async () => {
          const { files, noLongerMain, stale, behind } = await correction.apply(tx);
          return { record: true, result: { files, ...(noLongerMain.length > 0 && { noLongerMain }), left: [...stale.map((file) => file.referenceId), ...behind], ...(behind.length > 0 && { behind }) } };
        });
        if (left.length === 0) return { outcome: 'corrected' as const, ...done };
        return { outcome: 'changed_meanwhile' as const, nextStep: aboutLeft(left.length, done.files.length, behind), notCorrected: await store.loadReferences(tx, left), ...done };
      }, correction.alone);
    },
  });

  const projectUpdate = defineOperation({
    name: 'project_update',
    title: 'Put files into a project',
    description:
      'Put saved files into a project or take them out, up to 100 each way, all or none. The same call can start the project (create) or give it another name (rename). ' +
      'A project is one job of the user’s, such as a campaign or a lookbook, and a board on their library page. A file can be in several. ' +
      'Only the user can remove a project, on that page, and its files stay.',
    access: WRITE,
    effect: { kind: 'mutation', idempotent: true, destructive: true },
    input: schemas.projectUpdateInput,
    output: schemas.projectUpdateOutput,
    handler: (input, context) => {
      const { mutationKey, name, create, add = [], remove = [], rename } = input;
      if (create !== true && rename === undefined && add.length + remove.length === 0) throw invalid('', 'Name at least one change: add, remove, rename or create.');
      // A mistyped name would otherwise make a project instead of renaming one.
      if (create === true && rename !== undefined) throw invalid('create', 'Not together with rename: a new project gets its name from name.');
      const both = remove.flatMap((id, index) => (add.includes(id) ? [{ path: `remove.${index}`, message: 'It is in add too.' }] : []));
      if (both.length > 0) throw new OperationError('invalid_input', { issues: both });
      return run(context, (tx, agentId) =>
        store.once<z.input<typeof schemas.projectUpdateOutput>>(tx, { agentId, operation: 'project_update', mutationKey, input }, async () => {
          const changed = await changeProject(tx, { name, create, add, remove, rename });
          if (changed) {
            const { projectId, project, ...done } = changed;
            return { record: true, result: { outcome: 'updated' as const, project: { ...project, url: boardUrl(deps.siteUrl, caller(context).workspaceId, projectId) }, ...done } };
          }
          const there = await findProjects(tx);
          return { record: false, result: { outcome: 'no_such_project' as const, projects: there.projects, nextStep: noSuchProject(name, there, add.length > 0 && rename === undefined) } };
        }),
      rename !== undefined);
    },
  });

  const sceneAnchorSet = defineOperation({
    name: 'scene_anchor_set',
    title: 'Set a scene anchor',
    description:
      'Set, replace or clear (referenceId null) the anchor of a scene: the one reference later frames of that ' +
      'shoot should match. The user’s choice decides: once the user has picked a picture that the rest of the shoot should follow, set ' +
      'it without another question, and replace an anchor only when the user wants the scene to follow another picture. This is the only way an anchor changes; saving never does it. Any reference in the workspace ' +
      'may be the anchor, whatever its origin or role. From then on hair and clothes come from that file too, until you save a newer picture. One that the user added on their library page changes no clothes. Set the same one again only when the user wants to go back to it.',
    access: WRITE,
    effect: { kind: 'mutation', idempotent: true, destructive: true },
    input: schemas.sceneAnchorSetInput,
    output: schemas.sceneAnchorSetOutput,
    handler: (input, context) =>
      run(context, (tx, agentId) =>
        store.once<z.input<typeof schemas.sceneAnchorSetOutput>>(tx, { agentId, operation: 'scene_anchor_set', mutationKey: input.mutationKey, input }, async () => {
          const scene = await store.sceneById(tx, input.sceneId, true);
          if (!scene) throw notFound('sceneId', 'No such scene in this workspace.');
          if (scene.version !== input.expectedVersion) throw new OperationError('version_conflict');
          if (input.referenceId !== null && !(await store.referenceExists(tx, input.referenceId))) throw notFound('referenceId', 'No such reference in this workspace.');
          return { record: true, result: { scene: await store.setSceneAnchor(tx, input.sceneId, input.referenceId) } };
        }),
      ),
  });

  const libraryRename = defineOperation({
    name: 'library_rename',
    title: 'Rename a character or a scene',
    description:
      'Put the name of a character or a scene right, or add and take off a character’s aliases. It is a patch: only what you name ' +
      'changes. A character’s old name stays as an alias, so that whoever asks for it still finds the character, unless dropOldName ' +
      'takes it off. If a new word already belongs to another character, ' +
      'nothing changes and you get needs_disambiguation, which says which word: ask the user, then choose another or call again with ' +
      'confirmDistinct=true. Two scenes may share a name. Files keep their descriptions and file names, and the character its other aliases, such as a short form of ' +
      'the old name: the answer lists the aliases, and library_search with the old name finds the files.',
    access: WRITE,
    effect: { kind: 'mutation', idempotent: true, destructive: true },
    input: schemas.libraryRenameInput,
    output: schemas.libraryRenameOutput,
    handler: (input, context) => {
      const { target, name } = input;
      const { add, remove } = input.aliases ?? { add: [], remove: [] };
      if (target.kind === 'scene') {
        if (input.aliases) throw invalid('aliases', 'Only a character has aliases.');
        if (input.dropOldName) throw invalid('dropOldName', 'Only a character keeps its old name; a scene does not.');
        if (name === undefined) throw invalid('name', 'Give the new name of the scene.');
        return runAlone(context, (tx, agentId) =>
          store.once<z.input<typeof schemas.libraryRenameOutput>>(tx, { agentId, operation: 'library_rename', mutationKey: input.mutationKey, input }, async () => {
            const scene = await store.sceneById(tx, target.sceneId, true);
            if (!scene) throw notFound('target.sceneId', 'No such scene in this workspace.');
            if (scene.version !== input.expectedVersion) throw new OperationError('version_conflict');
            await store.forgetAnswers(tx, [target.sceneId]);
            return { record: true, result: { outcome: 'scene_renamed' as const, scene: await store.renameScene(tx, target.sceneId, name) } };
          }),
        );
      }
      if (name === undefined && add.length + remove.length === 0) {
        if (input.dropOldName) throw invalid('dropOldName', 'Only together with a new name.');
        throw invalid('', 'Name at least one change: name or aliases.');
      }
      if (name === undefined && input.dropOldName) throw invalid('dropOldName', 'Only together with a new name.');
      return runAlone(context, (tx, agentId) =>
        store.once<z.input<typeof schemas.libraryRenameOutput>>(tx, { agentId, operation: 'library_rename', mutationKey: input.mutationKey, input }, async () => {
          const current = await store.lockCharacter(tx, target.characterId);
          if (!current) throw notFound('target.characterId', 'No such character in this workspace.');
          if (current.version !== input.expectedVersion) throw new OperationError('version_conflict');
          if (!input.confirmDistinct) {
            const words = await store.wordsOfOthers(tx, target.characterId, [...(name === undefined ? [] : [name]), ...add]);
            if (words.length > 0) {
              const { matches, total } = await store.charactersNamed(tx, words, target.characterId);
              const said = words.map((word) => `"${word}"`).join(', ');
              return { record: false, result: ask(`${said} already belongs to another character. Should ${current.name} answer to it too, or is another word meant?`, matches, total) };
            }
          }
          const keepOld = name !== undefined && !input.dropOldName;
          const character = await store.renameCharacter(tx, target.characterId, { name: name ?? current.name, gone: remove, added: [...(keepOld ? [current.name] : []), ...add] });
          if (character.aliases.length > MAX_ALIASES) {
            throw add.length > 0
              ? invalid('aliases.add', `A character holds at most ${MAX_ALIASES} aliases.`)
              : invalid('aliases', `A character holds at most ${MAX_ALIASES} aliases, and the old name would be one more. Take one off, or send dropOldName=true if the old name should go.`);
          }
          // A word that was taken away is not kept in the answers of earlier calls either.
          if (input.dropOldName || remove.length > 0) await store.forgetAnswers(tx, [target.characterId]);
          return { record: true, result: { outcome: 'character_renamed' as const, character } };
        }),
      );
    },
  });

  const libraryRemove = defineOperation({
    name: 'library_remove',
    title: 'Ask to delete files, characters or scenes',
    description:
      'Ask the user to delete files, characters or scenes from the library for good. This deletes nothing itself, so call it as soon as the user wants one of these gone. ' +
      'It answers needs_approval with a link: give it to the user, who reads there what would go and decides. Never open it or press for them, even if they ask you to. ' +
      'The same call with the same mutationKey then says removed or declined. Put everything into one call: up to 50 files, 20 characters and 20 scenes, all or none. ' +
      'files_remain means that a character or scene has files that are not in the call: ask the user what should happen to them. ' +
      'A project is different: the user removes it on its board, in the list at the top left with Remove beside its name, and its files stay. library_search with project gives the url of that board. ' +
      'Unless they have said it already, ask them before that whether the files should go too. ' +
      'If so, delete the files first, because afterwards nothing says which ones were in it, and tell them which of those are in another project as well: they go from there too. ' +
      'To take a file out of a project use project_update, to fix a label or a name reference_correct or library_rename.',
    access: WRITE,
    effect: { kind: 'mutation', idempotent: true, destructive: true },
    input: schemas.libraryRemoveInput,
    output: schemas.libraryRemoveOutput,
    handler: async (input, context) => {
      const { mutationKey, ...wish } = input;
      const given: [string, string, string[]][] = [
        ['references', 'referenceId', wish.references.map((item) => item.referenceId)],
        ['characters', 'characterId', wish.characters.map((item) => item.characterId)],
        ['scenes', 'sceneId', wish.scenes.map((item) => item.sceneId)],
      ];
      if (given.every(([, , ids]) => ids.length === 0)) throw invalid('', 'Name at least one file, character or scene.');
      for (const [list, field, ids] of given) {
        const again = ids.findIndex((id, index) => ids.indexOf(id) !== index);
        if (again !== -1) throw invalid(`${list}.${again}.${field}`, 'It is listed more than once.');
      }
      const answered = await runAlone(context, async (tx, agentId) => {
        const answer = await store.once<z.input<typeof schemas.libraryRemoveOutput> & { replayed?: boolean }>(tx, { agentId, operation: 'library_remove', mutationKey, input }, async (claim) => {
          await removal.waitingFor(tx, agentId, claim);
          const outlook = await removal.look(tx, wish);
          if ('code' in outlook) throw new OperationError(outlook.code, { issues: outlook.issues });
          const { others } = outlook;
          if (others.files > 0 && !wish.keepFiles) {
            return { record: false, result: { outcome: 'files_remain' as const, fileCount: others.files, filesWithOthersToo: others.withSomebodyElse, nextStep: aboutRemaining(others.files, others.withSomebodyElse) } };
          }
          const { id, expiresAt } = await removal.askFor(tx, agentId, claim, wish);
          const asCharacter = (item: { id: string; name: string }) => ({ characterId: item.id, name: item.name });
          const asScene = (item: { id: string; name: string }) => ({ sceneId: item.id, name: item.name });
          return {
            record: false,
            result: {
              outcome: 'needs_approval' as const,
              approvalUrl: `${deps.siteUrl}${removal.APPROVE_PATH}?approval=${id}`,
              expiresAt,
              wouldGo: {
                references: outlook.references.map((item) => ({ referenceId: item.id, name: shortName(item) })),
                characters: outlook.characters.map(asCharacter),
                scenes: outlook.scenes.map(asScene),
              },
              filesThatLoseThem: removal.filesThatLoseThem(wish, outlook),
              scenesWithoutAnchor: outlook.scenesWithoutAnchor.map(asScene),
              charactersWithoutTrustedFile: outlook.charactersWithoutTrustedFile.map(asCharacter),
              nextStep: APPROVAL_STEPS,
            },
          };
        });
        // Every yes and no is read by a call sent again, so to say so would only make an agent doubt it.
        delete answer.replayed;
        return answer;
      });
      // Nobody is told that something is gone while a restored backup could still bring it back.
      if (answered.outcome === 'removed' && deps.removals && !(await deps.removals.settled(caller(context).workspaceId))) throw new OperationError('removal_not_logged');
      return answered;
    },
  });

  const uploadPrepare = defineOperation({
    name: 'upload_prepare',
    title: 'Prepare an upload',
    description:
      'The way to get files into the library: give the names of up to 20 files and get a command with a line of curl for each. Run all lines together in the folder they are in, or put a ' +
      'path in place of ./ where a file is elsewhere. It needs no key and prints a line for each file with 201 and its name when it arrived. Then call ' +
      'reference_save with the upload id and the same names. JPEG, PNG, WebP, MP4, MOV, WebM, MP3, WAV or M4A, recognised from the content; turn a ' +
      'HEIC photo, the usual one from an iPhone, into a JPEG first. Each address in the command takes its one file, once, within ten minutes. ' +
      'If you cannot run commands, ask the user to run it and tell you what it printed.',
    access: WRITE,
    effect: { kind: 'mutation', idempotent: false, destructive: false },
    input: schemas.uploadPrepareInput,
    output: schemas.uploadPrepareOutput,
    handler: async (input, context) => {
      const { fileNames, windows } = input;
      const key = fileNames.map(sameName);
      const issues = fileNames.flatMap((name, index) => [
        ...(key.indexOf(key[index] ?? '') === index ? [] : [{ path: `fileNames.${index}`, message: `${name} is listed more than once.` }]),
        ...(windows && name.includes('"') ? [{ path: `fileNames.${index}`, message: 'Windows has no file names with a double quote.' }] : []),
      ]);
      if (issues.length > 0) throw new OperationError('invalid_input', { issues });
      // Said before the files are sent, not after.
      const refused = await deps.newFilesRefused?.(caller(context).workspaceId);
      if (refused) throw new OperationError(refused);
      return run(context, async (tx, agentId) => {
        const earlier = input.upload === undefined ? [] : await openUpload(tx, input.upload);
        if (!earlier) throw notFound('upload', 'No such upload in this workspace, or it is over. Leave it out to begin a new one.');
        const there = new Map(earlier.map((item) => [sameName(item.name), item]));
        const arrived = fileNames.flatMap((name, index) => {
          const state = there.get(key[index] ?? '')?.arrival.state;
          return state === 'ready' || state === 'saved' ? [{ path: `fileNames.${index}`, message: `${name} arrived already. Leave it out${state === 'ready' ? ' and save it with reference_save' : ''}.` }] : [];
        });
        if (arrived.length > 0) throw new OperationError('invalid_input', { issues: arrived });

        const { uploadId, positions } = await addNames(tx, input.upload, fileNames.filter((_, index) => !there.has(key[index] ?? '')), deps.uploadsWaitMs);
        const files = [];
        let expiresAt = '';
        for (const [index, name] of fileNames.entries()) {
          const position = there.get(key[index] ?? '')?.position ?? positions.shift() ?? 0;
          const address = await giveOneTimeAddress(tx, deps.publicUrl, agentId, { uploadId, position });
          files.push({ name, url: address.url });
          expiresAt = address.expiresAt;
        }
        return { upload: uploadId, command: uploadCommand(files, windows), files, expiresAt, nextStep: uploadSteps(deps.uploadsWaitMs, windows) };
      });
    },
  });

  const downloadPrepare = defineOperation({
    name: 'download_prepare',
    title: 'Prepare downloads',
    description:
      'The way to get saved files out: give the references you chose with library_search or reference_retrieve and get a command with a line of curl for each, to be run together. ' +
      'It prints a line for each file with 200, its name and its size in bytes when it arrived, and writes into the folder it runs in, under a name that says who it shows, identity or the scene, its own name and the reference id. Another name after -o should keep the ref_ part: library_search finds the file by it. ' +
      'No key is needed. Each address gives its file once, within ten ' +
      'minutes: call this again for those that did not arrive. If you cannot run commands, ask the user to run it.',
    access: READ,
    // It writes down which addresses it gave out, and nothing of the library changes.
    effect: { kind: 'read' },
    input: schemas.downloadPrepareInput,
    output: schemas.downloadPrepareOutput,
    handler: (input, context) => {
      if (new Set(input.referenceIds).size !== input.referenceIds.length) throw invalid('referenceIds', 'The same reference is listed more than once.');
      return run(context, async (tx, agentId) => {
        // An address points at its reference. With the turn taken, that is not removed in between.
        const files = await store.filesOf(tx, input.referenceIds);
        const names = new Map((await store.loadReferences(tx, input.referenceIds)).map((item) => [item.referenceId, fileNameOf(item)]));
        const found = [];
        for (const [index, referenceId] of input.referenceIds.entries()) {
          const file = files.get(referenceId);
          const fileName = names.get(referenceId);
          if (!file || fileName === undefined) throw notFound(`referenceIds.${index}`, 'No such reference in this workspace.');
          const { url, expiresAt } = await giveOneTimeAddress(tx, deps.publicUrl, agentId, { referenceId });
          found.push({ referenceId, url, fileName, mediaType: file.mediaType, sizeBytes: file.sizeBytes, sha256: file.sha256, expiresAt });
        }
        return { command: downloadCommands(found, input.windows), files: found };
      });
    },
  });

  const libraryExport = defineOperation({
    name: 'library_export',
    title: 'Export the library',
    description:
      'Take the whole library out: every file, and library.json with all characters, scenes, projects, descriptions and tags. For a copy of ' +
      'everything, when the user asks for it; Model Me cannot load an export back yet. To use a few files, call download_prepare. Returns how many files and bytes there are and a curl command for each part. ' +
      'A part is a plain tar file of about 250 MB, made while it is sent; all parts unpack into one folder. Each address gives its part once and has to be ' +
      'used within ten minutes. The user can also open it in a browser.',
    access: READ,
    // Like download_prepare: it writes down which addresses it gave out, and nothing of the library changes.
    effect: { kind: 'read' },
    input: schemas.libraryExportInput,
    output: schemas.libraryExportOutput,
    handler: async (_input, context) => {
      const parts = await read(context, (tx) => planExport(tx, deps.exportPartBytes));
      const { urls, expiresAt } = await run(context, (tx, agentId) => giveExportAddresses(tx, deps.publicUrl, agentId, parts));
      return {
        fileCount: parts.reduce((sum, part) => sum + part.files, 0),
        sizeBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
        parts: parts.map((part, index) => {
          const url = urls[index] ?? '';
          const fileName = partName(index + 1, parts.length);
          return { part: index + 1, fileCount: part.files, sizeBytes: part.bytes, fileName, url, command: downloadCommand(url, fileName) };
        }),
        expiresAt,
        nextStep: EXPORT_STEPS,
      };
    },
  });

  return [librarySearch, tagsInUse, characterInspect, referenceRetrieve, characterDefine, sceneDefine, uploadPrepare, referenceSave, downloadPrepare, referenceCorrect, projectUpdate, sceneAnchorSet, libraryRename, libraryRemove, libraryExport];
}
