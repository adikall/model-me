import * as z from 'zod';
import { ULID_PATTERN } from '../ids.ts';

/**
 * The shapes of the library operations. The registry, both transports and the generated
 * contract all read these, so there is one definition of what an agent sends and receives.
 */

// ── Identifiers ────────────────────────────────────────────────────────────────────────────
const id = (prefix: string, noun: string) =>
  z.string().regex(new RegExp(`^${prefix}_${ULID_PATTERN}$`)).describe(`Stable ${noun} id, never a name.`);

export const characterId = id('chr', 'character');
export const sceneId = id('scn', 'scene');
export const referenceId = id('ref', 'reference');

export const uploadId = id('upl', 'upload').describe('The upload id that upload_prepare returned.');

// ── Shared fields ──────────────────────────────────────────────────────────────────────────
export const mutationKey = z
  .string()
  .regex(/^[A-Za-z0-9._:-]{16,128}$/)
  .describe(
    'New for every distinct change, such as a UUID. After a timeout send the same call and key: it gives the first ' +
      'result (replayed=true) and changes nothing twice.',
  );

const versionOf = (what: string) =>
  z
    .number()
    .int()
    .min(1)
    .describe(`The version of ${what} as a read last returned it, never computed or guessed. A stale one is refused with version_conflict and nothing changes: read again and decide afresh.`);
export const expectedVersion = versionOf('this record');

const version = z.number().int().min(1).describe('Send it unchanged as expectedVersion. Every change raises it by one.');
const replayed = z.boolean().describe('True when this repeats the first result of the same mutationKey.');

const displayName = z.string().trim().min(1).max(80);

export const description = z
  .string()
  .trim()
  .max(1000)
  .describe('What is in the file, in plain words, so a later agent can choose it without downloading. No secrets or file paths.');

/** Trimmed here; brought to lower case and single spaces by the database, by the rule every comparison uses (model_me.fold). */
const term = (max: number) => z.string().normalize('NFKC').trim().min(1).max(max);

// eslint-disable-next-line no-control-regex -- control characters are what is refused
const FILE_NAME = /^(?!\.{1,2}$)[^/\\\u0000-\u001f\u007f-\u009f\u2028\u2029]+$/;
/** The file's own name. A path would say where it was on somebody's computer, so it is refused. */
export const fileName = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(FILE_NAME, 'A file name only, without a folder or a line break.')
  .describe('The file’s own name, such as IMG_2041.HEIC, so that it can be found by it. A name only, never a path.');

/** The name a file is sent and saved by, exactly as it is on disk: spaces at its ends belong to it. */
const sentName = z.string().min(1).max(255).regex(FILE_NAME, 'A file name only, without a folder or a line break.');

/** How many files one call prepares, saves or fetches. */
const MAX_FILES = 20;

/** Where a tag belongs. Said wherever tags are put on. */
const TAGS_OF_FILE = 'Facts about the file as a whole, such as shot type, lighting, location. What two people in one picture could differ in belongs to the character instead. Of somebody who is no character yet, say it in the description.';
const TAGS_OF_CHARACTER = 'Facts about this character only: whatever two people in one picture could differ in, such as outfit, hair, expression, pose, view.';

/** Otherwise one agent tags the whole outfit and the next each garment, and a board sorted by outfit has an area for every one of them. */
const ONE_OUTFIT = 'What somebody wears is one outfit in one value: cream dress, cream flats. When a value in use means the same outfit, take that one, even if it says less.';
/** Said wherever somebody is put on a file. */
const ONLY_A_HAND = 'Leave out somebody of whom only a hand or the like shows and name them in the description, or the next picture takes their hair and clothes from this file. If the user has said who it is, tell them that you left that person out, and why.';
const tagLike = (kinds: string, facts: string, rule = '') =>
  z
    .strictObject({ category: term(40).describe(`The kind of fact: ${kinds}…`), value: term(80).describe(`The fact itself: ${facts}…${rule}`) })
    .describe('One fact, stored in lower case. No preset list: reuse the terms tags_in_use lists before inventing one.');
/** Each place has examples of what belongs there, and a search looks in both. */
const tagOfFile = tagLike('shot type, lighting, location', 'close-up, golden hour, rooftop');
const tagOfCharacter = tagLike('outfit, hair, pose, view', 'long red hair, left profile', ` ${ONE_OUTFIT}`);
export const tag = tagLike('outfit, view, lighting', 'cream dress, left profile, golden hour');
/** A tag as a read returns it: already normalised. */
const storedTag = z.strictObject({ category: z.string(), value: z.string() });

export const origin = z
  .enum(['captured', 'generated', 'unknown'])
  .describe('captured: from reality, as a photo or a recording. generated: by a model. unknown: nobody has said which. Never guess or wait for it: reference_correct can set it later.');

/** Said wherever a role is given, because a text at the field takes the place of the one here. */
const roles = (example = ''): string =>
  `primary_identity: a trusted likeness that defines who the character is (face, profile, voice)${example}. secondary_context: shows them in some outfit, scene or moment without defining identity.`;
export const role = z.enum(['primary_identity', 'secondary_context']).describe(roles());
/** Where a role is set and not only read. */
const ROLES = roles(', such as the first clear picture of a new character, also one that a model made');

/** The main photo, video or voice of a character. An agent may read only one of the two tools that set it, so both say all of it. */
const MAIN =
  'the one file that the user or their notes single out, in whatever words, as the one to follow for the face or voice of this character. The user decides, never you. ' +
  'Needs role primary_identity; other trusted files get only the role. reference_retrieve returns it first; without one the newest come first. One for each media type: the file that had it loses it, keeps its role and is in noLongerMain.';
const mainOnSave = z.boolean().optional().describe(`True for ${MAIN}`);
const mainOnCorrect = z.boolean().optional().describe(`True for ${MAIN} False takes it off; leave out to keep it as it is.`);
const noLongerMain = z
  .array(z.strictObject({ characterId, referenceId, version }))
  .optional()
  .describe('Files that were the main one until this call, at their new version. There only when it moved.');

export const mediaType = z.enum(['image', 'video', 'audio']);
export const mediaFormat = z.enum(['jpeg', 'png', 'webp', 'mp4', 'mov', 'webm', 'mp3', 'wav', 'm4a']);

// ── Records ────────────────────────────────────────────────────────────────────────────────
export const character = z
  .strictObject({ characterId, name: displayName, aliases: z.array(displayName).max(20), version })
  .describe('A character is a name and aliases, nothing else. Looks, outfits and settings live on references.');

const anchorReferenceId = referenceId.nullable().describe('The reference set as this scene’s anchor, or null when none is set.');

export const scene = z
  .strictObject({
    sceneId,
    name: displayName,
    anchorReferenceId,
    version,
  })
  .describe('A scene is one shoot. Its anchor is set on purpose with scene_anchor_set and never by saving.');

export const reference = z
  .strictObject({
    referenceId,
    mediaType,
    format: mediaFormat,
    width: z.number().int().min(1).nullable().describe('Pixels, when cheaply known; otherwise null.'),
    height: z.number().int().min(1).nullable(),
    durationMs: z.number().int().min(0).nullable().describe('Of audio and video, when cheaply known; otherwise null.'),
    sizeBytes: z.number().int().min(1),
    origin,
    description: z.string(),
    fileName: z.string().nullable().describe('The file’s own name as given when saving, or null.'),
    tags: z.array(storedTag).describe('Facts about the file as a whole, such as shot type, lighting, location.'),
    characters: z
      .array(
        z.strictObject({
          characterId,
          name: displayName,
          role,
          main: z.literal(true).optional().describe('Only in the file of its media type that the user wants followed for this character.'),
          tags: z.array(storedTag).describe('Facts about this character only, such as outfit, hair, expression, pose, view.'),
        }),
      )
      .describe('Who is in the file, each with their own role and tags.'),
    scene: z.strictObject({ sceneId, name: displayName }).nullable().describe('The shoot this file belongs to, or null.'),
    projects: z.array(displayName).describe('The user’s projects this file is in, by name. Empty when it is in none.'),
    createdAt: z.string().describe('When it was saved (ISO 8601, UTC).'),
    version,
  })
  .describe(
    'One saved file with everything needed to choose it without downloading. To fetch the file itself call download_prepare.',
  );

const identityReference = reference
  .extend({
    fromEarlierShoot: z
      .boolean()
      .describe(
        'True when this file belongs to a scene other than the one asked for: usage says what must not be carried over from that shoot.',
      ),
    usage: z.string().describe('What this file is here for, and what not to take from it, in plain words.'),
  })
  .describe('A trusted likeness of the character. Its tags and description say what else it shows, so you know what to leave out.');

const sceneFile = reference.extend({
  usage: z.string().describe('What this file is here for, whose hair and clothes come from it, whom of the characters asked for it does not show, and whom to keep out, in plain words.'),
});

const candidate = z.strictObject({ characterId, name: displayName, aliases: z.array(displayName).max(20), version });

const needsDisambiguation = z
  .strictObject({
    outcome: z.literal('needs_disambiguation'),
    question: z.string().max(300).describe('A question to put to the user. The service never picks between matches.'),
    candidates: z.array(candidate).min(1).max(20),
    candidateCount: z
      .number()
      .int()
      .min(1)
      .describe('How many characters match in all. When this is more than are listed, library_search with the name as query lists every one.'),
  })
  .describe('The name matches more than one character, or an existing one. Ask the user, then call again with a characterId.');

const characterSelector = z
  .discriminatedUnion('by', [
    z.strictObject({ by: z.literal('id'), characterId }),
    z.strictObject({ by: z.literal('name'), name: displayName.describe('The whole name or a whole alias: Mina finds Mina Park only if Mina is an alias of hers. Case and how accents are encoded do not matter.') }),
  ])
  .describe('Reads may select a character by name. Writes take the stable id.');

const sceneMatch = z.strictObject({
  sceneId,
  name: displayName,
  anchorReferenceId,
  characterIds: z.array(characterId).describe('Characters labelled in this scene’s references: what tells two scenes with similar names apart.'),
  version,
});

const patchOf = (added: typeof tag) =>
  z.strictObject({ add: z.array(added).max(32).default([]), remove: z.array(z.strictObject({ category: term(40), value: term(80) })).max(32).default([]) });

const trustedFiles = z
  .strictObject({ image: z.number().int().min(0), video: z.number().int().min(0), audio: z.number().int().min(0) })
  .describe('How many primary_identity files this character has of each media type, listed here or not. A voice alone is no likeness for a picture.');

const listedProject = z.strictObject({ name: displayName, filesInAll: z.number().int().min(0).describe('How many files are in it, whatever else was asked for.') });
const boardUrl = z.string().describe('Its board on the library page. Give it to the user when they want to look at the project or remove it; it opens only for them, signed in.');

// ── Inputs and outputs ─────────────────────────────────────────────────────────────────────
export const characterDefineInput = z.strictObject({
  mutationKey,
  name: displayName,
  aliases: z.array(displayName).max(20).default([]).describe('Other names to find this character by, such as the first name: Mina for Mina Park.'),
  confirmDistinct: z.boolean().default(false).describe('Set true only after the user confirmed this is a different character from the ones offered.'),
});
export const characterDefineOutput = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('created'), character, replayed }),
  needsDisambiguation,
]);

export const libraryRenameInput = z.strictObject({
  target: z
    .discriminatedUnion('kind', [z.strictObject({ kind: z.literal('character'), characterId }), z.strictObject({ kind: z.literal('scene'), sceneId })])
    .describe('The character or the scene, by the id a read returned.'),
  expectedVersion,
  mutationKey,
  name: displayName.optional().describe('The new name. Leave out to keep it and change only aliases.'),
  aliases: z
    .strictObject({ add: z.array(displayName).max(20).default([]), remove: z.array(displayName).max(20).default([]) })
    .optional()
    .describe('For a character: other names it answers to. Every alias not named stays. At most 20.'),
  dropOldName: z.boolean().default(false).describe('For a character with a new name: true only when the old name should go, for example because it was wrong or private. Otherwise it stays as an alias.'),
  confirmDistinct: z.boolean().default(false).describe('Set true only after the user confirmed that this character may share the word with the ones offered.'),
});
export const libraryRenameOutput = z.discriminatedUnion('outcome', [
  z.strictObject({ outcome: z.literal('character_renamed'), character, replayed }),
  z.strictObject({ outcome: z.literal('scene_renamed'), scene, replayed }),
  needsDisambiguation,
]);

export const sceneDefineInput = z.strictObject({ mutationKey, name: displayName });
export const sceneDefineOutput = z.strictObject({ scene, replayed });

export const referenceSaveInput = z.strictObject({
  mutationKey,
  upload: uploadId.optional(),
  files: z
    .array(
      z.strictObject({
        name: sentName.describe('As given to upload_prepare.'),
        origin,
        description: description.default(''),
        fileName: fileName.optional().describe('Only for a file that was converted before it was sent: its own name before that, such as IMG_2041.HEIC.'),
        tags: z.array(tagOfFile).max(32).default([]).describe(TAGS_OF_FILE),
        characters: z
          .array(
            z.strictObject({
              characterId,
              role: role.optional().describe(`${ROLES} Left out, it is secondary_context.`),
              main: mainOnSave,
              tags: z.array(tagOfCharacter).max(32).default([]).describe(TAGS_OF_CHARACTER),
            }),
          )
          .max(16)
          .default([])
          .describe(`Who is in the file, one entry per character. In a file of two people each keeps their own role and tags. ${ONLY_A_HAND}`),
        sceneId: sceneId.optional().describe('The shoot this file belongs to, if any.'),
        // Without a default: the input is part of what a repeated call is known by, and one from before this field has to stay the same.
        projects: z.array(displayName).max(10).optional().describe('The projects the user wants this file in, by name, such as Nike spring, and only those they named. Each has to exist: project_update makes one.'),
      }),
    )
    .min(1)
    .max(MAX_FILES)
    .describe('In the order they were made: the last file of a scene is its latest frame.'),
});
export const referenceSaveOutput = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('saved'),
    files: z
      .array(
        z.strictObject({
          name: z.string().describe('The name you gave the file in this call.'),
          referenceId,
          version,
          defaultedRoles: z.array(characterId).describe('Characters whose role you left out: this file is secondary_context for them.'),
          projects: z.array(displayName).describe('The projects it was put into, by name. Empty when it is in none.'),
        }),
      )
      .describe('One for each file, in the order of the call.'),
    noLongerMain,
    notice: z.string().nullable().describe('Plain words about roles that were left out, or null when every role was given.'),
    replayed,
  }),
  z
    .strictObject({
      outcome: z.literal('file_bridge_required'),
      nextStep: z.string().describe('What to do next, in plain words.'),
    })
    .describe('Nothing was saved: files are uploaded first, never sent through a tool call.'),
]);

export const librarySearchInput = z.strictObject({
  query: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .optional()
    .describe(
      'Words to look for, in any order and any case. A reference matches when every word appears somewhere in its ' +
        'description, file name, tags, character names and aliases, scene name, role, origin, media type or format. Characters, ' +
        'scenes and projects are listed when any word appears in their name. One search is enough for both: Ilse street week lists Ilse, the scene Street week and the files that have all three words.',
    ),
  characterIds: z.array(characterId).max(16).optional().describe('List only these characters, and only references, scenes and projects that include all of them.'),
  sceneId: sceneId.optional().describe('List only this scene, the characters in it, its references and the projects they are in.'),
  project: displayName.optional().describe('Only what is in this project of the user’s, such as a campaign, by its whole name: Nike spring. The name goes here, not into query. A character or a scene is in it when one of its files is. What defines a character often lies outside it: for a new picture go on with reference_retrieve.'),
  role: role.optional(),
  origin: origin.optional().describe('captured from reality, generated by a model, or unknown: nobody has said which.'),
  mediaType: mediaType.optional(),
  tags: z
    .array(z.strictObject({ category: tag.shape.category, value: tag.shape.value.optional() }))
    .max(8)
    .optional()
    .describe('Keep only references carrying every listed tag, on the file or on any character in it. The whole value has to match: “cream dress” does not find “cream dress, cream flats”, and query finds a part. Leave value out to match any value of a category.'),
  unlabelled: z.boolean().optional().describe('True for only the files nobody has said anything about yet, such as those the user just added on their library page, where they stand under New. Otherwise every file is listed.'),
  limit: z.number().int().min(1).max(50).default(20).describe('How many references to return. It does not limit characters, scenes or projects.'),
  cursor: z.string().max(256).optional().describe('nextCursor from the previous page of references.'),
  characterCursor: z.string().max(256).optional().describe('nextCharacterCursor from the previous answer, for the characters that did not fit in it.'),
  sceneCursor: z.string().max(256).optional().describe('nextSceneCursor from the previous answer, for the scenes that did not fit in it.'),
});
export const librarySearchOutput = z.strictObject({
  characters: z.array(candidate).max(50).describe('Oldest first.'),
  nextCharacterCursor: z
    .string()
    .max(256)
    .nullable()
    .describe('Null when every matching character has been listed. Otherwise more match: repeat the call with this as characterCursor.'),
  scenes: z.array(sceneMatch).max(50).describe('Newest first.'),
  nextSceneCursor: z
    .string()
    .max(256)
    .nullable()
    .describe('Null when every matching scene has been listed. Otherwise more match: repeat the call with this as sceneCursor.'),
  projects: z.array(listedProject.extend({ url: boardUrl.optional() })).max(50).describe('The user’s projects, newest first. One has no id: its name is what project here and project_update take. url is there only when you asked with project.'),
  references: z.array(reference).max(50).describe('Newest first.'),
  nextCursor: z.string().max(256).nullable().describe('Send as cursor for the next page of references, or null when there are no more.'),
  nextStep: z.string().optional().describe('In plain words: how to go through many files without a label, there with unlabelled when more than ten are listed or nextCursor is not null; how to get the files of a project that is listed because of query; or the projects that did not fit. There only when one of these is so.'),
});

const FILES_OF_A_CHANGE = 100;
const projectName = displayName.describe('The name it has now, such as Nike spring. Capital letters make no difference. With create, as the user calls the job. library_search without query lists the projects there are, and with limit 1 without all the files.');
export const projectUpdateInput = z.strictObject({
  mutationKey,
  name: projectName,
  create: z.boolean().optional().describe('True when the user wants a new project, or speaks of a job that has none yet: then tell them that you made it. Unless you have seen the names of all projects, leave it out at first when you add files: an unknown name then changes nothing, and the answer lists the projects there are, also one with a longer, shorter or differently spelled name. If only one of them can be meant, such as after a typo, take that one and tell the user. If several can, ask. Without files to add, look at the projects in library_search first. If there is one of exactly this name, it is used.'),
  add: z.array(referenceId).max(FILES_OF_A_CHANGE).optional().describe('Saved files to put in, such as the ones you just saved or found.'),
  remove: z.array(referenceId).max(FILES_OF_A_CHANGE).optional().describe('Files that do not belong in it. Taken out of the project, not out of the library.'),
  rename: displayName.optional().describe('Its new name, such as Nike summer, when the user calls it something else now. From then on only the new one finds it. A name that another project has is refused.'),
});
const fileNow = z.strictObject({ referenceId, version });
export const projectUpdateOutput = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('updated'),
    project: z.strictObject({ name: displayName.describe('Its name from now on, as it is written.'), filesInAll: z.number().int().min(0).describe('How many files are in it now.'), url: boardUrl }),
    created: z.boolean().describe('True when this call made the project, false when it was there.'),
    added: z.array(fileNow).max(FILES_OF_A_CHANGE).describe('The files that were not in it before, with the version each has now. One that was in it already is left out.'),
    removed: z.array(fileNow).max(FILES_OF_A_CHANGE).describe('The files that were in it and are not any more, with the version each has now. One that was not in it is left out.'),
    replayed,
  }),
  z
    .strictObject({
      outcome: z.literal('no_such_project'),
      projects: z.array(listedProject).max(50).describe('The projects there are, newest first. Empty when there is none yet.'),
      nextStep: z.string().describe('What to do next, in plain words.'),
    })
    .describe('No project has this name, and nothing was changed.'),
]);

export const tagsInUseInput = z.strictObject({
  characterId: characterId.optional().describe('Leave out for the whole workspace. Give one to see the terms used on references that include this character.'),
});
export const tagsInUseOutput = z.strictObject({
  scope: z.enum(['workspace', 'character']),
  categories: z
    .array(
      z.strictObject({
        category: z.string(),
        count: z.number().int().min(1).describe('References using this category.'),
        values: z.array(z.strictObject({ value: z.string(), count: z.number().int().min(1) })).describe('Most used first.'),
      }),
    )
    .describe('Most used first.'),
  truncated: z.boolean().describe('True when there were more terms than fit in one answer.'),
});

export const characterInspectInput = z.strictObject({ character: characterSelector });
export const characterInspectOutput = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('found'),
    character,
    scenes: z.array(z.strictObject({ sceneId, name: displayName, anchorReferenceId, version })).max(200).describe('Newest first.'),
    moreScenes: z.boolean().describe('True when the character is in more scenes than are listed. library_search with this characterId lists every one.'),
    referenceCounts: z.strictObject({ primaryIdentity: z.number().int().min(0), secondaryContext: z.number().int().min(0) }),
  }),
  needsDisambiguation,
  z.strictObject({ outcome: z.literal('not_found'), nextStep: z.string() }),
]);

export const referenceRetrieveInput = z.strictObject({
  characters: z.array(characterSelector).min(1).max(8),
  intent: z
    .discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('continue_scene'), sceneId }),
      z.strictObject({ kind: z.literal('new_scene') }),
    ])
    .describe('continue_scene: carry on an existing shoot. new_scene: a fresh shoot that takes only who the characters are from earlier ones.'),
  maxIdentityReferencesPerCharacter: z
    .number()
    .int()
    .min(1)
    .max(8)
    .default(3)
    .describe(
      'How many primary_identity references to return per character and per media type (image, video, audio): the main one, then the newest. For new_scene ' +
        'those that belong to no scene come before the others, and one from an earlier shoot only fills a place they leave.',
    ),
});
const retrieved = {
  characters: z
    .array(
      z.strictObject({
        characterId,
        name: displayName,
        trustedFiles,
        identity: z.array(identityReference).max(24),
        lastInScene: z
          .strictObject({
            reference: reference.nullable().describe('The newest picture or video of the scene that shows this character, or null when none does. One that the user added on their page is passed over for an earlier one that says what this character wears.'),
            usage: z.string().describe('Where hair and clothes of this character come from, in plain words.'),
          })
          .optional()
          .describe('There only when previousFrame is a picture or video that does not show this character, or that says nothing about what they wear because this one does.'),
      }),
    )
    .max(8),
  scene: z
    .strictObject({
      sceneId,
      name: displayName,
      anchor: sceneFile.nullable().describe('The reference set as this scene’s anchor, or null. It may show somebody else.'),
      previousFrame: sceneFile.nullable().describe('The newest picture or video of this scene, its newest recording when it has nothing else, or null. It may show somebody else: then lastInScene of the character has their own.'),
      version,
    })
    .nullable()
    .describe('Null for new_scene.'),
};
export const referenceRetrieveOutput = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('ready'),
    ...retrieved,
    nextStep: z.string().optional().describe('There only when neither a file of the scene nor its anchor shows somebody who was asked for: what to ask the user.'),
  }),
  z
    .strictObject({ outcome: z.literal('incomplete'), ...retrieved, nextStep: z.string().describe('What is missing and what to do about it, in plain words.') })
    .describe('A character has no trusted file, or the scene to continue has neither an anchor nor a saved file. Everything there is comes with it.'),
  needsDisambiguation,
  z.strictObject({ outcome: z.literal('not_found'), missing: z.array(displayName).describe('Names that match no character.'), nextStep: z.string() }),
]);

export const referenceCorrectInput = z.strictObject({
  mutationKey,
  files: z
    .array(
      z.strictObject({
        referenceId,
        expectedVersion: expectedVersion.describe('The version of this file as a read last returned it, never computed or guessed. With an older one the file is left as it is and comes back in notCorrected.'),
        description: description.optional().describe('Replaces the description.'),
        fileName: fileName.nullable().optional().describe('Replaces the file’s own name, or takes it off with null.'),
        origin: origin.optional(),
        sceneId: sceneId.nullable().optional().describe('Moves the reference to another scene, or out of any scene with null.'),
        tags: patchOf(tagOfFile).optional().describe(`Patch the file’s own tags. ${TAGS_OF_FILE}`),
        characters: z
          .strictObject({
            set: z
              .array(
                z.strictObject({
                  characterId,
                  role: role.optional().describe(`${ROLES} Leave out to keep it; a character new to this file gets secondary_context.`),
                  main: mainOnCorrect,
                  tags: patchOf(tagOfCharacter).optional().describe(`Patch this character’s own tags. ${TAGS_OF_CHARACTER}`),
                }),
              )
              .max(16)
              .default([])
              .describe(`Who is added or changed. ${ONLY_A_HAND}`),
            remove: z.array(characterId).max(16).default([]).describe('Characters to take off this reference, with their tags.'),
          })
          .optional()
          .describe('Patch who is in the file: set adds a character or changes one already there, remove takes one off, every other stays exactly as it is.'),
      }),
    )
    .min(1)
    .max(MAX_FILES)
    .describe('Each file once, with at least one change.'),
});
const corrected = z.array(fileNow).max(MAX_FILES);
export const referenceCorrectOutput = z.discriminatedUnion('outcome', [
  z.strictObject({
    outcome: z.literal('corrected'),
    files: corrected.describe('Every file of the call, in its order, with the version it has now.'),
    noLongerMain,
    replayed,
  }),
  z
    .strictObject({
      outcome: z.literal('changed_meanwhile'),
      nextStep: z.string().describe('What to do about the files in notCorrected, in plain words.'),
      notCorrected: z.array(reference).min(1).max(MAX_FILES).describe('The files that were left as they are, each with what it says now. One that was to replace a main file among them is left too.'),
      files: corrected.describe('The files that were corrected, with the version each has now. Empty when none was.'),
      noLongerMain,
      replayed,
    })
    .describe('Files that somebody changed after you read them were not corrected, nor one that was to replace a main file among them. Every other file of the call was.'),
]);

const count = z.number().int().min(0);
export const libraryRemoveInput = z.strictObject({
  references: z.array(z.strictObject({ referenceId, expectedVersion })).max(50).default([]).describe('Files to delete. With more than 50, delete the files first, in calls of their own, and the characters and scenes once those are gone.'),
  characters: z.array(z.strictObject({ characterId, expectedVersion })).max(20).default([]),
  scenes: z.array(z.strictObject({ sceneId, expectedVersion })).max(20).default([]),
  keepFiles: z.boolean().default(false).describe('True only after the user decided that files not in references stay. They stay in the library and lose only these characters or scenes.'),
  mutationKey: mutationKey.describe(
    'A key you choose (16–128 of A-Z a-z 0-9 . _ : -), new for every distinct request. The same call with the same key makes no second request: it tells you what the user decided.',
  ),
});
const filesThatLoseThem = count.nullable().describe('Files that stay in the library and lose only these characters or scenes. Null when the call named only files.');
export const libraryRemoveOutput = z.discriminatedUnion('outcome', [
  z
    .strictObject({
      outcome: z.literal('needs_approval'),
      approvalUrl: z.string().describe('For the user, who decides there. Of no use to anybody else.'),
      expiresAt: z.string().describe('ISO 8601, UTC. 24 hours after it was first given out.'),
      wouldGo: z.strictObject({
        references: z.array(z.strictObject({ referenceId, name: z.string().describe('The beginning of its description, or its file name, or empty.') })),
        characters: z.array(z.strictObject({ characterId, name: displayName })),
        scenes: z.array(z.strictObject({ sceneId, name: displayName })),
      }),
      filesThatLoseThem,
      scenesWithoutAnchor: z.array(z.strictObject({ sceneId, name: displayName })).describe('Scenes that would lose their anchor.'),
      charactersWithoutTrustedFile: z.array(z.strictObject({ characterId, name: displayName })).describe('Characters that would lose their last primary_identity file.'),
      nextStep: z.string(),
    })
    .describe('Nothing was deleted. The user has to decide.'),
  z
    .strictObject({
      outcome: z.literal('files_remain'),
      fileCount: count.describe('Files of these characters or scenes that are not in the call.'),
      filesWithOthersToo: count.describe('How many of them also show a character that is not in the call.'),
      nextStep: z.string(),
    })
    .describe('Nothing was deleted, and there is no link yet: ask the user about those files first.'),
  z
    .strictObject({
      outcome: z.literal('removed'),
      removed: z.strictObject({ references: z.array(referenceId), characters: z.array(characterId), scenes: z.array(sceneId) }),
      filesThatLoseThem,
      scenesWithoutAnchor: z.array(z.strictObject({ sceneId, name: displayName, version })).describe('Scenes that lost their anchor.'),
      charactersWithoutTrustedFile: z.array(z.strictObject({ characterId, name: displayName, version })).describe('Characters that lost their last primary_identity file.'),
    })
    .describe('The user said yes, and it is gone from the library for good.'),
  z.strictObject({ outcome: z.literal('declined'), nextStep: z.string() }).describe('The user said no.'),
]);

export const sceneAnchorSetInput = z.strictObject({ sceneId, expectedVersion: versionOf('the scene, not of the reference,'), mutationKey, referenceId: referenceId.nullable() });
export const sceneAnchorSetOutput = z.strictObject({ scene, replayed });

// ── One-time file addresses ────────────────────────────────────────────────────────────────
const command = z.string().describe('Ready to run where the file is. It needs curl and nothing else.');
const expiresAt = z.string().describe('ISO 8601, UTC. Ten minutes from now. After that, or once used, ask for a new one.');

export const uploadPrepareInput = z.strictObject({
  fileNames: z.array(sentName).min(1).max(MAX_FILES).describe('Names only, never a path, each once.'),
  upload: uploadId.optional().describe('To send files of an earlier upload again, or more files with it.'),
  windows: z.boolean().default(false).describe('True when the files are on a Windows computer.'),
});
export const uploadPrepareOutput = z.strictObject({
  upload: uploadId.describe('Give this to reference_save: one id for all these files.'),
  command: z.string().describe('A line for each file, to be run together in the folder the files are in. It needs curl and nothing else.'),
  files: z
    .array(z.strictObject({ name: z.string(), url: z.string().describe('Takes this one file, once, sent as it is with PUT. Do not save it or show it to anybody: until it is used it stands in for your permission.') }))
    .describe('The same addresses, for sending without curl.'),
  expiresAt: z.string().describe('ISO 8601, UTC. Ten minutes from now. While one file of this upload is arriving, the others get ten more minutes.'),
  nextStep: z.string(),
});

export const downloadPrepareInput = z.strictObject({
  referenceIds: z.array(referenceId).min(1).max(MAX_FILES).describe('Only the references you chose. Each gets an address of its own.'),
  windows: z.boolean().default(false).describe('True when they should go to a Windows computer.'),
});
export const downloadPrepareOutput = z.strictObject({
  command: z
    .string()
    .describe('A line for each file, to be run together in the folder they should go to. Each line prints the HTTP status, the name and the size: 200 and the sizeBytes given here mean that the whole file arrived.'),
  files: z.array(
    z.strictObject({
      referenceId,
      url: z.string().describe('Gives this one file, once. Do not save it or show it to anybody: until it is used it stands in for your permission.'),
      fileName: z.string().describe('The name the command writes, in the folder it runs in. To use another, change it after -o and keep the ref_ part.'),
      mediaType: z.enum(['image', 'video', 'audio']),
      sizeBytes: z.number().int().min(1),
      sha256: z.string().describe('Of the file, in lower-case hex, to check the download with.'),
      expiresAt,
    }),
  ),
});

export const libraryExportInput = z.strictObject({});
export const libraryExportOutput = z.strictObject({
  fileCount: z.number().int().min(0),
  sizeBytes: z.number().int().min(0).describe('Of all files together.'),
  parts: z
    .array(
      z.strictObject({
        part: z.number().int().min(1).max(50),
        fileCount: z.number().int().min(0),
        sizeBytes: z.number().int().min(0),
        fileName: z.string().describe('The name the command writes, in the folder it runs in.'),
        url: z.string().describe('Gives this one part, once. Do not save it. It stands in for your permission until it is used, so show it only to the user, if they want to open it in a browser.'),
        command,
      }),
    )
    .min(1)
    .max(50),
  expiresAt: z.string().describe('ISO 8601, UTC. Ten minutes from now. A transfer has to start before that and may take longer.'),
  nextStep: z.string().describe('How to fetch and unpack the parts, and what to do when one breaks off.'),
});

export type Character = z.infer<typeof character>;
export type Scene = z.infer<typeof scene>;
export type Reference = z.infer<typeof reference>;
export type Tag = z.infer<typeof storedTag>;
