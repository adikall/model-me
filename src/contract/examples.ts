import { aboutLeft, aboutRemaining, APPROVAL_STEPS, downloadCommands, EXPORT_STEPS, FILE_STEPS, mainUsage, NO_SUCH_NAME, ROLES_LEFT_OUT, SEND_FIRST, uploadSteps, usageOf, whatIsMissing } from '../library/operations.ts';
import { boardUrl, noSuchProject, projectsThatAre } from '../library/projects.ts';
import { sceneUsage } from '../library/scene-usage.ts';
import { DECLINED } from '../library/removal.ts';
import { faultOf } from '../library/saving.ts';
import { uploadCommand } from '../library/upload-command.ts';
import { ERROR_CATALOG } from '../ops/errors.ts';
import { CONTRACT_VERSION, VERSION } from '../version.ts';
import { PLANNED_ERRORS, PLANNED_OPERATIONS } from './planned.ts';

/**
 * Worked examples. Requests and responses are complete REST exchanges. Their ids are
 * illustrative, so they are checked against the schemas and against each other; the
 * behaviour they describe is exercised for real by the integration and acceptance tests.
 * The two marked reproducible are replayed against a running service as they stand.
 */
export interface ContractExample {
  name: string;
  description: string;
  operation: string;
  request: unknown;
  response: { status: number; body: { ok: boolean; requestId: string } & Record<string, unknown> };
  /** True when the test suite replays this exchange against the running service. */
  reproducible: boolean;
}

export interface ContractScenario {
  name: string;
  description: string;
  steps: ContractExample[];
}

const REQUEST_ID = 'example-request-0001';
const errors: Record<string, { httpStatus: number; retryable: boolean; message: string }> = { ...ERROR_CATALOG, ...PLANNED_ERRORS };

function ok(name: string, operation: string, description: string, request: unknown, result: unknown, reproducible = false): ContractExample {
  return { name, description, operation, request, response: { status: 200, body: { ok: true, operation, result, requestId: REQUEST_ID } }, reproducible };
}

function fail(name: string, operation: string, description: string, request: unknown, code: string, extra: object = {}, reproducible = false): ContractExample {
  const entry = errors[code];
  if (!entry) throw new Error(`Unknown error code in example: ${code}`);
  return {
    name,
    description,
    operation,
    request,
    response: {
      status: entry.httpStatus,
      body: { ok: false, operation, error: { code, message: entry.message, retryable: entry.retryable, ...extra }, requestId: REQUEST_ID },
    },
    reproducible,
  };
}

// Illustrative identifiers. They are not real records.
const ulid = (suffix: string) => `01jf8zq3m5n7p9r2s4t6v8w0${suffix}`;
const MINA = `chr_${ulid('a1')}`;
const MINA_PARK = `chr_${ulid('a2')}`;
const TOM = `chr_${ulid('a3')}`;
const LENA = `chr_${ulid('a4')}`;
const ROOFTOP = `scn_${ulid('c1')}`;
const FACE = `ref_${ulid('d1')}`;
const SIDE = `ref_${ulid('d2')}`;
const VOICE = `ref_${ulid('d3')}`;
const ROOFTOP_ANCHOR = `ref_${ulid('d4')}`;
const ROOFTOP_FRAME = `ref_${ulid('d5')}`;
const CAFE = `ref_${ulid('d6')}`;
const UPLOAD = `upl_${ulid('f1')}`;
/** Shaped like a one-time address, and it never was one. */
const once = (letter: string) => `https://models.example.test/v1/files/once/${letter.repeat(43)}`;
// Illustrative versions. Deliberately not 1 and not alike, so an example that guessed one would be wrong.
const ROOFTOP_VERSION = 4;
const MINA_VERSION = 2;

const mina = { characterId: MINA, name: 'Mina', aliases: ['Mina K.'], version: MINA_VERSION };
const minaPark = { characterId: MINA_PARK, name: 'Mina Park', aliases: ['Mina'], version: 1 };
const rooftop = { sceneId: ROOFTOP, name: 'Rooftop at dusk' };

interface Who { characterId: string; name: string; role: 'primary_identity' | 'secondary_context'; tags: { category: string; value: string }[] }
const asMina = (role: Who['role'], tags: Who['tags'] = []): Who => ({ characterId: MINA, name: 'Mina', role, tags });

type Example = Record<string, unknown> & { referenceId: string; mediaType: 'image' | 'video' | 'audio'; characters: { characterId: string; name: string }[] };
function reference(referenceId: string, fields: Record<string, unknown>): Example {
  return {
    referenceId,
    mediaType: 'image',
    format: 'jpeg',
    width: 1536,
    height: 2048,
    durationMs: null,
    sizeBytes: 412_388,
    origin: 'captured',
    description: '',
    fileName: null,
    tags: [],
    characters: [],
    scene: null,
    projects: [],
    createdAt: '2026-12-21T10:15:00.000Z',
    version: 1,
    ...fields,
  };
}

const face = reference(FACE, {
  description: 'Mina, front-facing portrait, neutral expression, even daylight.',
  fileName: 'IMG_2041.HEIC',
  tags: [{ category: 'shot type', value: 'portrait' }],
  characters: [asMina('primary_identity', [{ category: 'hair', value: 'shoulder length, dark' }, { category: 'view', value: 'front' }])],
});
const side = reference(SIDE, {
  description: 'Mina, left profile, same session as the front portrait.',
  fileName: 'mina side.jpg',
  characters: [asMina('primary_identity', [{ category: 'view', value: 'left profile' }])],
  createdAt: '2026-12-21T10:16:00.000Z',
  version: 2,
});
const voice = reference(VOICE, {
  mediaType: 'audio',
  format: 'wav',
  width: null,
  height: null,
  durationMs: 8200,
  sizeBytes: 787_244,
  description: 'Mina reading two sentences in a calm voice.',
  tags: [{ category: 'language', value: 'english' }],
  characters: [asMina('primary_identity')],
  createdAt: '2026-12-21T10:20:00.000Z',
});
const plain = (continuing: boolean) => (item: Record<string, unknown>) => ({ ...item, fromEarlierShoot: false, usage: usageOf(false, continuing ? rooftopSays(rooftopFrame).people.get(MINA)?.identity : '') });
const minaFiles = { image: 2, video: 0, audio: 1 };
const minaFor = (continuing: boolean) => ({ characterId: MINA, name: 'Mina', trustedFiles: minaFiles, identity: [voice, side, face].map(plain(continuing)) });

const rooftopAnchor = reference(ROOFTOP_ANCHOR, {
  origin: 'generated',
  description: 'Mina on the rooftop, wide shot, city behind her.',
  fileName: 'rooftop-wide.jpg',
  tags: [{ category: 'lighting', value: 'dusk' }],
  characters: [asMina('secondary_context', [{ category: 'outfit', value: 'cream dress' }])],
  scene: rooftop,
  createdAt: '2026-12-21T11:00:00.000Z',
});
const rooftopFrame = reference(ROOFTOP_FRAME, {
  mediaType: 'video',
  format: 'mp4',
  width: 1080,
  height: 1920,
  durationMs: 6000,
  sizeBytes: 9_812_004,
  origin: 'generated',
  description: 'Mina turns towards the camera, rooftop, six seconds.',
  fileName: 'rooftop-turn.mp4',
  tags: [{ category: 'lighting', value: 'dusk' }],
  characters: [asMina('secondary_context', [{ category: 'outfit', value: 'cream dress' }])],
  scene: rooftop,
  createdAt: '2026-12-21T11:30:00.000Z',
});

/** The rooftop as somebody sees it who asked for Mina: its newest file, and the newest that shows her. Its anchor was chosen before both. */
const saved = { anchorChosenAfter: false, addedByUser: false };
const rooftopSays = (newest: Example, own = newest) => sceneUsage(rooftopAnchor, { ...newest, ...saved }, [{ characterId: MINA, name: 'Mina', own: { ...own, ...saved } }]);
const rooftopWith = (newest: Example, own = newest) => ({
  ...rooftop,
  anchor: { ...rooftopAnchor, usage: rooftopSays(newest, own).anchor },
  previousFrame: { ...newest, usage: rooftopSays(newest, own).previousFrame },
  version: ROOFTOP_VERSION,
});

/** A later file of the rooftop that shows somebody else. */
const tomOnly = reference(`ref_${ulid('d7')}`, {
  origin: 'generated',
  description: 'Tom at the other end of the rooftop.',
  fileName: 'rooftop-tom.jpg',
  characters: [{ characterId: TOM, name: 'Tom', role: 'secondary_context', tags: [{ category: 'outfit', value: 'navy suit' }] }],
  scene: rooftop,
  createdAt: '2026-12-21T12:10:00.000Z',
});
const minaWithTom = rooftopSays(tomOnly, rooftopFrame).people.get(MINA);

// ── Scenarios ──────────────────────────────────────────────────────────────────────────────
const retrieve = (intent: object) => ({ characters: [{ by: 'name', name: 'Mina' }], intent });

const twoShoots: ContractScenario = {
  name: 'two_shoots',
  description:
    'An agent continues Mina on the rooftop, then starts a new shoot. The first call returns her identity, the rooftop anchor and the ' +
    'last frame saved there. The second returns the same identity and nothing from the rooftop: no frame, no anchor, no cream dress.',
  steps: [
    ok('continue_mina_on_the_rooftop', 'reference_retrieve', 'Continue an existing scene.', retrieve({ kind: 'continue_scene', sceneId: ROOFTOP }), {
      outcome: 'ready',
      characters: [minaFor(true)],
      scene: rooftopWith(rooftopFrame),
    }),
    ok('start_a_new_shoot_with_mina', 'reference_retrieve', 'A new scene: identity only. Both references belong to no scene, so nothing is marked as coming from an earlier shoot.', retrieve({ kind: 'new_scene' }), {
      outcome: 'ready',
      characters: [minaFor(false)],
      scene: null,
    }),
  ],
};

const findByName: ContractScenario = {
  name: 'find_by_name_and_choose_without_downloading',
  description:
    'A fresh agent knows only the name Mina and wants her profile photo. One search returns the character with her id and the matching ' +
    'file with its description, tags, size and role, which is enough to choose it. Only then does the agent download it, with download_prepare.',
  steps: [
    ok('search_mina_profile', 'library_search', 'Every word must match somewhere on the reference: here a name and a tag value of hers.', { query: 'Mina profile', mediaType: 'image' }, {
      characters: [mina],
      scenes: [],
      references: [side],
      nextCharacterCursor: null,
      nextSceneCursor: null,
      projects: [],
      nextCursor: null,
    }),
  ],
};

const cafeFile = {
  name: 'IMG_2077.jpg',
  origin: 'captured',
  description: 'Mina and Tom at a café table, both facing the camera.',
  tags: [{ category: 'Location', value: 'café  terrace' }],
  characters: [
    { characterId: MINA, tags: [{ category: 'outfit', value: 'cream dress' }] },
    { characterId: TOM, role: 'secondary_context', tags: [{ category: 'outfit', value: 'navy suit' }] },
  ],
};
const cafeSave = { mutationKey: 'save:cafe-frame:2026-12-21:001', upload: UPLOAD, files: [cafeFile] };
const cafeReference = reference(CAFE, {
  description: cafeFile.description,
  fileName: cafeFile.name,
  tags: [{ category: 'location', value: 'café terrace' }],
  characters: [
    asMina('secondary_context', [{ category: 'outfit', value: 'cream dress' }]),
    { characterId: TOM, name: 'Tom', role: 'secondary_context', tags: [{ category: 'outfit', value: 'navy suit' }] },
  ],
  createdAt: '2026-12-21T12:00:00.000Z',
});
const cafeSaved = {
  outcome: 'saved',
  files: [{ name: cafeFile.name, referenceId: CAFE, version: 1, defaultedRoles: [MINA], projects: [] }],
  notice: ROLES_LEFT_OUT,
};
const cafeCorrection = {
  mutationKey: 'correct:cafe-frame:tom-outfit:001',
  files: [{
    referenceId: CAFE,
    expectedVersion: 1,
    characters: { set: [{ characterId: TOM, tags: { add: [{ category: 'outfit', value: 'grey suit' }], remove: [{ category: 'outfit', value: 'navy suit' }] } }] },
  }],
};

const cafeCorrected = {
  ...cafeReference,
  characters: [
    asMina('secondary_context', [{ category: 'outfit', value: 'cream dress' }]),
    { characterId: TOM, name: 'Tom', role: 'secondary_context', tags: [{ category: 'outfit', value: 'grey suit' }] },
  ],
  version: 2,
};

const twoPeopleOnePhoto: ContractScenario = {
  name: 'two_people_one_photo',
  description:
    'One photo shows Mina and Tom. Each keeps their own role and their own outfit tag, and the location is a tag about the whole file. ' +
    'Mina’s role was left out, so she is saved as secondary context and the answer says so. Later Tom’s outfit turns out to be wrong: ' +
    'it is corrected without uploading again. The reference keeps its id, its version goes up by one, and nothing about Mina changes. ' +
    'A second writer holding the old version changes nothing: the file comes back as it is now, and the writer decides afresh with that version.',
  steps: [
    ok('save_photo_of_two_people', 'reference_save', 'Tags are stored in lower case with single spaces. The omitted role is defaulted and reported.', cafeSave, { ...cafeSaved, replayed: false }),
    ok('correct_one_persons_tag', 'reference_correct', 'A patch: only Tom’s outfit tag changes.', cafeCorrection, {
      outcome: 'corrected',
      files: [{ referenceId: CAFE, version: 2 }],
      replayed: false,
    }),
    ok(
      'stale_correction_is_left_out',
      'reference_correct',
      'A second writer still holds version 1. The file is left as it is and comes back with what it says now.',
      { mutationKey: 'correct:cafe-frame:other-writer:001', files: [{ referenceId: CAFE, expectedVersion: 1, description: 'Two people at a café.' }] },
      { outcome: 'changed_meanwhile', nextStep: aboutLeft(1, 0), notCorrected: [cafeCorrected], files: [], replayed: false },
    ),
    ok(
      'decide_afresh_with_the_version_from_the_answer',
      'reference_correct',
      'A new decision is a new mutationKey, sent with the version from the answer. The call that was left out is never sent again as it was.',
      { mutationKey: 'correct:cafe-frame:other-writer:002', files: [{ referenceId: CAFE, expectedVersion: 2, description: 'Mina and Tom at a café table on the terrace.' }] },
      { outcome: 'corrected', files: [{ referenceId: CAFE, version: 3 }], replayed: false },
    ),
  ],
};

const dropped = [
  reference(`ref_${ulid('d9')}`, { origin: 'unknown', fileName: 'IMG_2102.jpg', createdAt: '2026-12-22T09:00:00.000Z' }),
  reference(`ref_${ulid('d8')}`, { origin: 'unknown', fileName: 'IMG_2101.jpg', createdAt: '2026-12-22T09:00:00.000Z' }),
] as const;
const [movedByUser, labelled] = dropped;
const movedNow = { ...movedByUser, scene: rooftop, version: 2 };
const newFiles: ContractScenario = {
  name: 'label_what_the_user_added',
  description:
    'The user dropped two photos on their library page and asks the agent to label them. One search finds exactly those. While the agent looks at them, the user moves one into ' +
    'the rooftop shoot. The other one is labelled, and that one comes back as it is now, so that the agent sends only what is still missing.',
  steps: [
    ok('find_the_new_files', 'library_search', 'Only files that nobody has said anything about.', { unlabelled: true }, {
      characters: [mina],
      nextCharacterCursor: null,
      scenes: [],
      nextSceneCursor: null,
      projects: [],
      references: dropped,
      nextCursor: null,
    }),
    ok('label_both_in_one_call', 'reference_correct', 'One call for all files of a round. The one that was changed meanwhile is left as it is.', {
      mutationKey: 'correct:new-files:2026-12-22:001',
      files: dropped.map(({ referenceId }) => ({ referenceId, expectedVersion: 1, description: 'Mina laughing, close-up.', characters: { set: [{ characterId: MINA }] } })),
    }, { outcome: 'changed_meanwhile', nextStep: aboutLeft(1, 1), notCorrected: [movedNow], files: [{ referenceId: labelled.referenceId, version: 2 }], replayed: false }),
    ok('label_the_one_that_was_left', 'reference_correct', 'With the version from the answer, a new mutationKey, and without touching the shoot that the user chose.', {
      mutationKey: 'correct:new-files:2026-12-22:002',
      files: [{ referenceId: movedByUser.referenceId, expectedVersion: 2, description: 'Mina laughing, close-up.', characters: { set: [{ characterId: MINA }] } }],
    }, { outcome: 'corrected', files: [{ referenceId: movedByUser.referenceId, version: 3 }], replayed: false }),
  ],
};

const reuseTerms: ContractScenario = {
  name: 'reuse_terms_before_inventing',
  description:
    'Before tagging a new rooftop frame the agent asks which terms already exist for Mina. It finds outfit: cream dress and reuses those ' +
    'exact words, so the frame is found by the same search as the earlier ones.',
  steps: [
    ok('list_terms_for_mina', 'tags_in_use', 'Categories and values on references that include Mina, most used first.', { characterId: MINA }, {
      scope: 'character',
      categories: [
        { category: 'outfit', count: 3, values: [{ value: 'cream dress', count: 3 }] },
        { category: 'view', count: 2, values: [{ value: 'front', count: 1 }, { value: 'left profile', count: 1 }] },
        { category: 'lighting', count: 2, values: [{ value: 'dusk', count: 2 }] },
      ],
      truncated: false,
    }),
    ok(
      'save_frame_reusing_the_term',
      'reference_save',
      'A generated frame saved into the scene. Its role is given, so nothing is defaulted. The scene anchor is untouched.',
      {
        mutationKey: 'save:rooftop-frame:2026-12-21:004',
        upload: UPLOAD,
        files: [{
          name: 'rooftop-turn.mp4',
          origin: 'generated',
          description: 'Mina turns towards the camera, rooftop, six seconds.',
          tags: [{ category: 'lighting', value: 'dusk' }],
          characters: [{ characterId: MINA, role: 'secondary_context', tags: [{ category: 'outfit', value: 'cream dress' }] }],
          sceneId: ROOFTOP,
        }],
      },
      { outcome: 'saved', files: [{ name: 'rooftop-turn.mp4', referenceId: ROOFTOP_FRAME, version: 1, defaultedRoles: [], projects: [] }], notice: null, replayed: false },
    ),
  ],
};

const safeRetry: ContractScenario = {
  name: 'safe_retry',
  description:
    'A save times out on the client. Retrying with the same mutationKey returns the original result marked replayed. Reusing the key for different input is refused.',
  steps: [
    ok('first_attempt', 'reference_save', 'The original call.', cafeSave, { ...cafeSaved, replayed: false }),
    ok('retry_with_same_key', 'reference_save', 'The identical retry.', cafeSave, { ...cafeSaved, replayed: true }),
    fail('same_key_different_input', 'reference_save', 'The key is reused with different input.', { ...cafeSave, files: [{ ...cafeFile, origin: 'unknown' }] }, 'mutation_key_reused'),
  ],
};

const nameAmbiguity: ContractScenario = {
  name: 'name_ambiguity',
  description: 'Two characters answer to "Mina". The service asks; the agent relays the question and continues with an id.',
  steps: [
    ok('inspect_by_ambiguous_name', 'character_inspect', 'A name that matches two characters.', { character: { by: 'name', name: 'Mina' } }, {
      outcome: 'needs_disambiguation',
      question: 'More than one character answers to "Mina". Which one do you mean?',
      candidates: [mina, minaPark],
      candidateCount: 2,
    }),
    ok('inspect_by_id', 'character_inspect', 'The follow-up uses the stable id.', { character: { by: 'id', characterId: MINA } }, {
      outcome: 'found',
      character: mina,
      scenes: [{ ...rooftop, anchorReferenceId: ROOFTOP_ANCHOR, version: ROOFTOP_VERSION }],
      moreScenes: false,
      referenceCounts: { primaryIdentity: 3, secondaryContext: 3 },
    }),
  ],
};

const anchorOnPurpose: ContractScenario = {
  name: 'anchor_changes_only_on_purpose',
  description:
    'Saving frames into the rooftop scene never moved its anchor. The creator now decides the scene has changed and deliberately makes the ' +
    'newest frame the anchor. expectedVersion is the scene version a read just returned; origin and role play no part.',
  steps: [
    ok('read_the_scene', 'reference_retrieve', 'The scene with its current version, anchor and newest frame.', retrieve({ kind: 'continue_scene', sceneId: ROOFTOP }), {
      outcome: 'ready',
      characters: [minaFor(true)],
      scene: rooftopWith(rooftopFrame),
    }),
    ok(
      'deliberately_change_the_anchor',
      'scene_anchor_set',
      'The generated video frame replaces the anchor.',
      { sceneId: ROOFTOP, expectedVersion: ROOFTOP_VERSION, mutationKey: 'anchor:rooftop:2026-12-21:002', referenceId: ROOFTOP_FRAME },
      { scene: { ...rooftop, anchorReferenceId: ROOFTOP_FRAME, version: ROOFTOP_VERSION + 1 }, replayed: false },
    ),
  ],
};

/** Mina’s entry in a file that is her main one. */
const withMain = (item: Example): Example => ({ ...item, characters: item.characters.map(({ characterId, name, ...rest }) => ({ characterId, name, main: true, ...rest })) });
const mainFace = { ...withMain(face), version: 2 };
const mainPhoto: ContractScenario = {
  name: 'one_main_photo',
  description:
    'Two photos define Mina, and the side view was marked as her main one. The user says that the portrait is the right one. One correction marks it, the side view ' +
    'loses the mark in the same moment and gets a new version, and from then on every agent gets the portrait first.',
  steps: [
    ok('find_her_portraits', 'library_search', 'Both files with their current versions. main stands only where there is a mark.', { query: 'Mina', role: 'primary_identity', mediaType: 'image' }, {
      characters: [mina],
      nextCharacterCursor: null,
      scenes: [],
      nextSceneCursor: null,
      projects: [],
      references: [withMain(side), face],
      nextCursor: null,
    }),
    ok('mark_the_main_photo', 'reference_correct', 'The user chose it. The file already defines her, so the role need not be sent again.', {
      mutationKey: 'correct:mina-portrait:main:0001',
      files: [{ referenceId: FACE, expectedVersion: 1, characters: { set: [{ characterId: MINA, main: true }] } }],
    }, { outcome: 'corrected', files: [{ referenceId: FACE, version: 2 }], noLongerMain: [{ characterId: MINA, referenceId: SIDE, version: 3 }], replayed: false }),
    ok('get_only_the_main_photo', 'reference_retrieve', 'With one file asked for of each media type, the main photo is the picture that comes. The voice has no mark, so it is the newest.', { characters: [{ by: 'id', characterId: MINA }], intent: { kind: 'new_scene' }, maxIdentityReferencesPerCharacter: 1 }, {
      outcome: 'ready',
      characters: [{ characterId: MINA, name: 'Mina', trustedFiles: minaFiles, identity: [{ ...mainFace, fromEarlierShoot: false, usage: usageOf(false, '', mainUsage('Mina', 'image', new Set(['image']))) }, plain(false)(voice)] }],
      scene: null,
    }),
  ],
};

const nameRight: ContractScenario = {
  name: 'put_a_name_right',
  description: 'The user says that Lena is really called Helena. The old name stays as an alias, so the next agent that is asked for Lena still finds her.',
  steps: [
    ok('find_lena', 'library_search', 'The character with its current version.', { query: 'lena' }, {
      characters: [{ characterId: LENA, name: 'Lena', aliases: [], version: 3 }],
      nextCharacterCursor: null,
      scenes: [],
      nextSceneCursor: null,
      projects: [],
      references: [],
      nextCursor: null,
    }),
    ok('rename_lena', 'library_rename', 'Only the name is given; nothing says that the old one should go.', {
      target: { kind: 'character', characterId: LENA },
      expectedVersion: 3,
      mutationKey: '4b7e2a90-51c8-4f1f-9d35-8a6c1e0f7b21',
      name: 'Helena',
    }, { outcome: 'character_renamed', character: { characterId: LENA, name: 'Helena', aliases: ['Lena'], version: 4 }, replayed: false }),
  ],
};

/** The projects there are in the examples about a name that none has. */
const thereAre = { projects: [{ name: 'Nike summer', filesInAll: 40 }, { name: 'Hermes', filesInAll: 12 }], more: 0 };
const AUTUMN_BOARD = boardUrl('https://models.example.test', `wsp_${ulid('b1')}`, `prj_${ulid('e1')}`);
const found = { characters: [mina], nextCharacterCursor: null, scenes: [], nextSceneCursor: null, nextCursor: null };
const aProject: ContractScenario = {
  name: 'a_project_by_its_name',
  description:
    'The user says: start a project for the autumn job with the profile of Mina. Later they ask what is in it, and then the job has another name. ' +
    'Every call takes the name as the user says it. A file that goes in or out has a new version.',
  steps: [
    ok('find_what_goes_in', 'library_search', 'The files the user means, and beside them the projects there are.', { query: 'Mina profile' }, { ...found, projects: [], references: [side] }),
    ok('start_a_project', 'project_update', 'The user wants a new one, so create is true. The project and what is in it are one call.', { mutationKey: 'project:autumn-job:start:0001', name: 'Autumn job', create: true, add: [SIDE] },
      { outcome: 'updated', project: { name: 'Autumn job', filesInAll: 1, url: AUTUMN_BOARD }, created: true, added: [{ referenceId: SIDE, version: 3 }], removed: [], replayed: false }),
    ok('what_is_in_a_project', 'library_search', 'One search, with the name as the user says it. Mina is in the project because one of its files shows her.', { project: 'autumn job' },
      { ...found, projects: [{ name: 'Autumn job', filesInAll: 1, url: AUTUMN_BOARD }], references: [{ ...side, projects: ['Autumn job'], version: 3 }] }),
    ok('rename_a_project', 'project_update', 'The user calls the job something else now. Its files stay in it.', { mutationKey: 'project:autumn-job:rename:0001', name: 'Autumn job', rename: 'Harvest job' },
      { outcome: 'updated', project: { name: 'Harvest job', filesInAll: 1, url: AUTUMN_BOARD }, created: false, added: [], removed: [], replayed: false }),
  ],
};

export const SCENARIOS: ContractScenario[] = [findByName, twoShoots, twoPeopleOnePhoto, newFiles, reuseTerms, anchorOnPurpose, mainPhoto, aProject, nameRight, nameAmbiguity, safeRetry];

// ── Per-operation examples ─────────────────────────────────────────────────────────────────
/** What `service_status` answers on a healthy installation to a caller without a key. */
export function statusExample(implemented: string[]): Record<string, unknown> {
  return {
    service: 'model-me-core',
    version: VERSION,
    contractVersion: CONTRACT_VERSION,
    edition: 'community',
    ready: true,
    database: 'ok',
    schema: 'current',
    media: 'ok',
    authentication: 'agent_key',
    authenticated: false,
    scopes: [],
    files: FILE_STEPS,
    operations: { implemented, planned: PLANNED_OPERATIONS.map((operation) => operation.name) },
  };
}

/** The files of the upload examples, each with its own address. */
const toSend = [{ name: 'mina-front.jpg', url: once('U') }, { name: 'mina side.jpg', url: once('V') }];

/** The files of the download example. */
const toFetch = [
  { referenceId: FACE, url: once('D'), fileName: `mina_identity_img-2041_${FACE}.jpeg`, mediaType: 'image', sizeBytes: 412_388, sha256: '3c'.repeat(32), expiresAt: '2026-12-21T10:10:00.000Z' },
  { referenceId: VOICE, url: once('E'), fileName: `mina_identity_${VOICE}.wav`, mediaType: 'audio', sizeBytes: 787_244, sha256: '5e'.repeat(32), expiresAt: '2026-12-21T10:10:00.000Z' },
];

/** Sent three times in the examples: asked, and then after either answer. */
const removeFiles = { references: [{ referenceId: CAFE, expectedVersion: 2 }, { referenceId: ROOFTOP_ANCHOR, expectedVersion: 1 }], mutationKey: 'c3a9d1f4-6b20-4e85-9f3c-27d8e0b5a614' };

function standalone(implemented: string[]): ContractExample[] {
  const status = statusExample(implemented);
  return [
    ok('status_ready', 'service_status', 'A healthy installation, asked without a key.', {}, status, true),
    ok('status_database_down', 'service_status', 'The service answers even when its database is unreachable.', {}, {
      ...status,
      ready: false,
      database: 'unavailable',
      schema: 'unknown',
    }),
    fail('status_rejects_unknown_fields', 'service_status', 'Unknown fields are rejected, not ignored.', { verbose: true }, 'invalid_input', {
      issues: [{ path: '', message: 'Unrecognized field.' }],
    }, true),

    ok('define_character', 'character_define', 'A character is a name and aliases only.', { mutationKey: 'define:character:mina:0001', name: 'Mina', aliases: ['Mina K.'] }, {
      outcome: 'created',
      character: { ...mina, version: 1 },
      replayed: false,
    }),
    ok('define_character_name_taken', 'character_define', 'The name already belongs to a character, so nothing is created and the service asks.', { mutationKey: 'define:character:mina:0002', name: 'Mina' }, {
      outcome: 'needs_disambiguation',
      question: 'A character answering to "Mina" already exists. Is this the same character, or someone new?',
      candidates: [mina],
      candidateCount: 1,
    }),
    ok('define_scene', 'scene_define', 'A new scene has no anchor until one is set on purpose.', { mutationKey: 'define:scene:rooftop:000001', name: 'Rooftop at dusk' }, {
      scene: { ...rooftop, anchorReferenceId: null, version: 1 },
      replayed: false,
    }),
    ok('prepare_an_upload', 'upload_prepare', 'One command for all files, a line for each, run together in the folder they are in.', { fileNames: toSend.map((file) => file.name) }, {
      upload: UPLOAD,
      command: uploadCommand(toSend, false),
      files: toSend,
      expiresAt: '2026-12-21T10:10:00.000Z',
      nextStep: uploadSteps(86_400_000, false),
    }),
    ok('send_a_file_again', 'upload_prepare', 'One of them did not arrive. It gets a new address in the same upload, and the others stay as they are.', { upload: UPLOAD, fileNames: ['mina side.jpg'] }, {
      upload: UPLOAD,
      command: uploadCommand([{ name: 'mina side.jpg', url: once('W') }], false),
      files: [{ name: 'mina side.jpg', url: once('W') }],
      expiresAt: '2026-12-21T10:14:00.000Z',
      nextStep: uploadSteps(86_400_000, false),
    }),
    ok('prepare_downloads', 'download_prepare', 'The chosen files, each once. One command, a line for each, to be run together.', { referenceIds: [FACE, VOICE] }, {
      command: downloadCommands(toFetch, false),
      files: toFetch,
    }),
    fail(
      'prepare_an_unknown_download',
      'download_prepare',
      'One that does not exist here gives no address for any.',
      { referenceIds: [`ref_${ulid('zz')}`] },
      'not_found',
      { issues: [{ path: 'referenceIds.0', message: 'No such reference in this workspace.' }] },
    ),
    ok(
      'save_without_a_file_bridge',
      'reference_save',
      'No upload: nothing is saved, and the answer says how to move the files.',
      { mutationKey: 'save:no-upload:2026-12-21:001', files: [{ name: 'IMG_2041.jpg', origin: 'captured', description: 'Mina, front portrait.', characters: [{ characterId: MINA, role: 'primary_identity' }] }] },
      { outcome: 'file_bridge_required', nextStep: SEND_FIRST },
    ),
    ok(
      'save_two_files',
      'reference_save',
      'Both or neither, in the order they were made. fileName is the own name of a file that was converted before it was sent.',
      {
        mutationKey: 'e1b7c5a2-93f4-4d08-8a6e-1c20d9b3f745',
        upload: UPLOAD,
        files: [
          { name: 'mina-front.jpg', fileName: 'IMG_2041.HEIC', origin: 'captured', description: face.description, characters: [{ characterId: MINA, role: 'primary_identity' }] },
          { name: 'mina side.jpg', origin: 'captured', description: side.description, characters: [{ characterId: MINA, role: 'primary_identity' }] },
        ],
      },
      { outcome: 'saved', files: [{ name: 'mina-front.jpg', referenceId: FACE, version: 1, defaultedRoles: [], projects: [] }, { name: 'mina side.jpg', referenceId: SIDE, version: 1, defaultedRoles: [], projects: [] }], notice: null, replayed: false },
    ),
    fail(
      'save_with_an_unfinished_upload',
      'reference_save',
      'A file that did not arrive whole cannot be saved, and then none of the call is.',
      { mutationKey: 'save:not-arrived:2026-12-21:01', upload: UPLOAD, files: [{ name: 'mina-front.jpg', origin: 'captured' }, { name: 'mina side.jpg', origin: 'captured' }] },
      'media_not_ready',
      { issues: [{ path: 'files.1.name', message: faultOf('mina side.jpg', { state: 'awaited' })?.message }] },
    ),
    fail(
      'save_with_several_faults',
      'reference_save',
      'Every wrong entry is named at once, so all of them can be put right in one go.',
      {
        mutationKey: 'save:two-faults:2026-12-21:001',
        upload: UPLOAD,
        files: [
          { name: 'mina_front.jpg', origin: 'captured' },
          { name: 'mina side.jpg', origin: 'captured', characters: [{ characterId: `chr_${ulid('zz')}` }] },
        ],
      },
      'not_found',
      { issues: [
        { path: 'files.0.name', message: faultOf('mina_front.jpg', undefined)?.message },
        { path: 'files.1.characters.0.characterId', message: 'mina side.jpg: no such character in this workspace.' },
      ] },
    ),
    ok('search_newest', 'library_search', 'No query and no filters: every character, scene and reference, with a cursor for more references.', { limit: 2 }, {
      characters: [mina, minaPark],
      scenes: [{ ...rooftop, anchorReferenceId: ROOFTOP_ANCHOR, characterIds: [MINA], version: ROOFTOP_VERSION }],
      references: [cafeReference, rooftopFrame],
      nextCharacterCursor: null,
      nextSceneCursor: null,
      projects: [],
      nextCursor: 'WyIxNzk3ODUyNjAwMDAwMDAwIiwicmVmXzAxamY4enEzbTVuN3A5cjJzNHQ2djh3MGQ1Il0',
    }),
    ok('search_by_tag', 'library_search', 'A tag filter matches the file’s own tags and any character’s tags.', { tags: [{ category: 'outfit', value: 'cream dress' }], characterIds: [MINA], mediaType: 'video' }, {
      characters: [mina],
      scenes: [{ ...rooftop, anchorReferenceId: ROOFTOP_ANCHOR, characterIds: [MINA], version: ROOFTOP_VERSION }],
      references: [rooftopFrame],
      nextCharacterCursor: null,
      nextSceneCursor: null,
      projects: [],
      nextCursor: null,
    }),
    fail('search_in_an_unknown_project', 'library_search', 'A typing mistake. It is refused rather than answered with nothing, and says which projects there are.', { project: 'Nike sumer' }, 'not_found',
      { issues: [{ path: 'project', message: `No project is called "Nike sumer". ${projectsThatAre(thereAre)}` }] }),
    ok('put_into_an_unknown_project', 'project_update', 'The same mistake in a change. Nothing was changed, and the mutationKey is still free.', { mutationKey: 'project:nike-sumer:add:0001', name: 'Nike sumer', add: [CAFE] },
      { outcome: 'no_such_project', projects: thereAre.projects, nextStep: noSuchProject('Nike sumer', thereAre, true) }),
    fail('project_name_taken', 'project_update', 'Another project has this name, in whatever case, so nothing was changed.', { mutationKey: 'project:nike-summer:rename:0001', name: 'Nike summer', rename: 'HERMES' }, 'name_taken'),
    ok('terms_in_the_workspace', 'tags_in_use', 'Without a character: every term in the workspace.', {}, {
      scope: 'workspace',
      categories: [
        { category: 'outfit', count: 4, values: [{ value: 'cream dress', count: 3 }, { value: 'navy suit', count: 1 }] },
        { category: 'lighting', count: 2, values: [{ value: 'dusk', count: 2 }] },
      ],
      truncated: false,
    }),
    ok('inspect_unknown_name', 'character_inspect', 'A name nobody answers to.', { character: { by: 'name', name: 'Nobody' } }, { outcome: 'not_found', nextStep: NO_SUCH_NAME }),
    ok('retrieve_unknown_name', 'reference_retrieve', 'Names that match no character are listed; nothing is guessed.', { characters: [{ by: 'name', name: 'Nobody' }], intent: { kind: 'new_scene' } }, {
      outcome: 'not_found',
      missing: ['Nobody'],
      nextStep: NO_SUCH_NAME,
    }),
    ok('continue_a_scene_whose_newest_file_shows_somebody_else', 'reference_retrieve', 'The newest file of the scene shows only Tom. Mina’s own newest one comes with her, and the answer says what to take from which.', { characters: [{ by: 'id', characterId: MINA }], intent: { kind: 'continue_scene', sceneId: ROOFTOP } }, {
      outcome: 'ready',
      characters: [{
        ...minaFor(true),
        identity: [voice, side, face].map((item) => ({ ...item, fromEarlierShoot: false, usage: usageOf(false, minaWithTom?.identity) })),
        lastInScene: { reference: rooftopFrame, usage: minaWithTom?.lastInScene },
      }],
      scene: rooftopWith(tomOnly, rooftopFrame),
    }),
    ok('new_shoot_when_a_likeness_comes_from_an_earlier_one', 'reference_retrieve', 'The plain portrait comes first. A trusted likeness from an earlier shoot only fills the place left, and is marked: the agent takes the person from it, not the cream dress.', { characters: [{ by: 'id', characterId: MINA }], intent: { kind: 'new_scene' }, maxIdentityReferencesPerCharacter: 2 }, {
      outcome: 'ready',
      characters: [{
        characterId: MINA,
        name: 'Mina',
        trustedFiles: { image: 3, video: 0, audio: 1 },
        identity: [
          plain(false)(face),
          { ...rooftopAnchor, characters: [asMina('primary_identity', [{ category: 'outfit', value: 'cream dress' }])], version: 2, fromEarlierShoot: true, usage: usageOf(true) },
        ],
      }],
      scene: null,
    }),
    ok('new_shoot_without_a_trusted_file', 'reference_retrieve', 'Nothing defines who Tom is yet. The answer says so, and what the user has to decide.', { characters: [{ by: 'name', name: 'Tom' }], intent: { kind: 'new_scene' } }, {
      outcome: 'incomplete',
      characters: [{ characterId: TOM, name: 'Tom', trustedFiles: { image: 0, video: 0, audio: 0 }, identity: [] }],
      scene: null,
      nextStep: whatIsMissing([{ characterId: TOM, name: 'Tom', trustedFiles: { image: 0, video: 0, audio: 0 }, others: 1 }], null),
    }),
    ok('make_a_reference_primary', 'reference_correct', 'Promote a trusted likeness on purpose. The file is not uploaded again.', {
      mutationKey: 'correct:side:make-primary:0001',
      files: [{ referenceId: SIDE, expectedVersion: 2, characters: { set: [{ characterId: MINA, role: 'primary_identity' }] } }],
    }, { outcome: 'corrected', files: [{ referenceId: SIDE, version: 3 }], replayed: false }),
    ok(
      'save_generated_without_a_role',
      'reference_save',
      'A generated frame saved with the role left out. It is saved as secondary_context, like any file whose role is left out, and the answer says so.',
      {
        mutationKey: 'save:rooftop-frame:2026-12-21:007',
        upload: UPLOAD,
        files: [{
          name: 'rooftop-wide.jpg',
          origin: 'generated',
          description: 'Mina on the rooftop, wide shot, city behind her.',
          tags: [{ category: 'lighting', value: 'dusk' }],
          characters: [{ characterId: MINA, tags: [{ category: 'outfit', value: 'cream dress' }] }],
          sceneId: ROOFTOP,
        }],
      },
      { outcome: 'saved', files: [{ name: 'rooftop-wide.jpg', referenceId: ROOFTOP_ANCHOR, version: 1, defaultedRoles: [MINA], projects: [] }], notice: ROLES_LEFT_OUT, replayed: false },
    ),
    ok('clear_scene_anchor', 'scene_anchor_set', 'null clears the anchor.', { sceneId: ROOFTOP, expectedVersion: ROOFTOP_VERSION, mutationKey: 'anchor:rooftop:2026-12-21:009', referenceId: null }, {
      scene: { ...rooftop, anchorReferenceId: null, version: ROOFTOP_VERSION + 1 },
      replayed: false,
    }),
    ok('rename_scene', 'library_rename', 'A scene has one name, and two may share it.', {
      target: { kind: 'scene', sceneId: ROOFTOP },
      expectedVersion: ROOFTOP_VERSION,
      mutationKey: '0d3f6c1e-2f7a-4b8e-a1c4-5e9d7b60c8a2',
      name: 'Rooftop, evening',
    }, { outcome: 'scene_renamed', scene: { ...rooftop, name: 'Rooftop, evening', anchorReferenceId: ROOFTOP_ANCHOR, version: ROOFTOP_VERSION + 1 }, replayed: false }),
    ok('rename_to_a_taken_name', 'library_rename', 'The new name belongs to somebody else. Nothing changed; ask the user.', {
      target: { kind: 'character', characterId: MINA },
      expectedVersion: MINA_VERSION,
      mutationKey: '7c1b9e54-3a60-4d2f-8b17-f04e6d92a5c3',
      name: 'Mina Park',
    }, {
      outcome: 'needs_disambiguation',
      question: '"Mina Park" already belongs to another character. Should Mina answer to it too, or is another word meant?',
      candidates: [minaPark],
      candidateCount: 1,
    }),
    ok('ask_to_remove_files', 'library_remove', 'The user wants two pictures gone. Nothing is deleted yet: the agent gives them the link.', removeFiles, {
      outcome: 'needs_approval',
      approvalUrl: 'https://models.example.test/approve?approval=5d2f8c0a9b7e41f3a6c8d0e2b4f69713',
      expiresAt: '2026-12-22T12:00:00.000Z',
      wouldGo: { references: [{ referenceId: CAFE, name: cafeFile.description }, { referenceId: ROOFTOP_ANCHOR, name: rooftopAnchor.description }], characters: [], scenes: [] },
      filesThatLoseThem: null,
      scenesWithoutAnchor: [{ sceneId: ROOFTOP, name: rooftop.name }],
      charactersWithoutTrustedFile: [],
      nextStep: APPROVAL_STEPS,
    }),
    ok('after_the_user_said_yes', 'library_remove', 'The same call again, after the user pressed Delete for good.', removeFiles, {
      outcome: 'removed',
      removed: { references: [CAFE, ROOFTOP_ANCHOR], characters: [], scenes: [] },
      filesThatLoseThem: null,
      scenesWithoutAnchor: [{ sceneId: ROOFTOP, name: rooftop.name, version: ROOFTOP_VERSION + 1 }],
      charactersWithoutTrustedFile: [],
    }),
    ok('after_the_user_said_no', 'library_remove', 'The same call again, after the user pressed Keep everything.', removeFiles, { outcome: 'declined', nextStep: DECLINED }),
    ok('ask_to_remove_a_character_that_is_in_files', 'library_remove', 'Mina has files that are not in the call, so there is no link yet. The agent asks the user which of them should go.', {
      characters: [{ characterId: MINA, expectedVersion: MINA_VERSION }],
      mutationKey: '81f5e7c2-0d4b-4a96-b3e8-5c2a7f9d1046',
    }, { outcome: 'files_remain', fileCount: 6, filesWithOthersToo: 1, nextStep: aboutRemaining(6, 1) }),
    ok('ask_to_remove_a_character_and_one_file', 'library_remove', 'The user wants Mina and one of her pictures gone, and the others kept without her.', {
      references: [{ referenceId: CAFE, expectedVersion: 2 }],
      characters: [{ characterId: MINA, expectedVersion: MINA_VERSION }],
      keepFiles: true,
      mutationKey: '81f5e7c2-0d4b-4a96-b3e8-5c2a7f9d1046',
    }, {
      outcome: 'needs_approval',
      approvalUrl: 'https://models.example.test/approve?approval=c41b7e93d05f4a28b6e1907fa3d8425c',
      expiresAt: '2026-12-22T12:05:00.000Z',
      wouldGo: { references: [{ referenceId: CAFE, name: cafeFile.description }], characters: [{ characterId: MINA, name: 'Mina' }], scenes: [] },
      filesThatLoseThem: 5,
      scenesWithoutAnchor: [],
      charactersWithoutTrustedFile: [],
      nextStep: APPROVAL_STEPS,
    }),
    fail('remove_files_with_a_stale_one', 'library_remove', 'One of the two was changed since it was read, so there is no link. issues says which.', {
      references: [{ referenceId: FACE, expectedVersion: 1 }, { referenceId: SIDE, expectedVersion: 1 }],
      mutationKey: '5e0c8b7a-94d1-4f63-a2b7-e61f3d9c0528',
    }, 'version_conflict', { issues: [{ path: 'references.1.expectedVersion', message: 'Not its current version.' }] }),
    ok('export_the_library', 'library_export', 'The user wants everything out. One command for each part, and all parts unpack into one folder.', {}, {
      fileCount: 97,
      sizeBytes: 412_480_300,
      parts: [
        { part: 1, fileCount: 58, sizeBytes: 241_400_128, fileName: 'model-me-library-1-of-2.tar', url: once('D'), command: `curl -fsS -o "model-me-library-1-of-2.tar" "${once('D')}"` },
        { part: 2, fileCount: 39, sizeBytes: 171_080_172, fileName: 'model-me-library-2-of-2.tar', url: once('E'), command: `curl -fsS -o "model-me-library-2-of-2.tar" "${once('E')}"` },
      ],
      expiresAt: '2026-12-21T12:10:00.000Z',
      nextStep: EXPORT_STEPS,
    }),
  ];
}

export function examplesFor(operation: string, implemented: string[]): ContractExample[] {
  return [...standalone(implemented), ...SCENARIOS.flatMap((scenario) => scenario.steps)].filter((example) => example.operation === operation);
}
