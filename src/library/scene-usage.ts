/**
 * What the files of a shoot are for when it goes on (decision 0019): place, light, colours and style, and for each character that was
 * asked for the one file that says what they wear. Every text about it is made here from one decision, so that no two of them disagree.
 * Only a picture or a video says what can be seen. A recording may be the anchor or the only file there is, and then says that it is one.
 */
export interface Person { characterId: string; name: string }
/** A file of the scene, as far as it matters here: which one it is, what kind and who is in it. */
export interface Frame { referenceId: string; mediaType: 'image' | 'video' | 'audio'; characters: Person[] }
/** A file of the scene that could say what somebody wears, and what stands against it where the anchor shows them too. */
export interface Newest extends Frame { anchorChosenAfter: boolean; addedByUser: boolean }
/** A character that was asked for, with the picture or video of the scene that store.latestReferenceInScene finds for them. */
export interface Asked extends Person { own: Newest | null }

export type Place = 'the anchor' | 'previousFrame' | 'lastInScene';
export interface SceneUsage {
  anchor: string;
  previousFrame: string;
  people: Map<string, {
    /** For their identity files: which file says what they wear. */
    identity: string;
    /** There only when the newest picture or video of the scene does not show them, or another one says what they wear although it does. */
    lastInScene?: string;
    /** No file here shows them, so the user is asked what they wear. Never because of recordings alone: the next file may be another one. */
    unseen: boolean;
  }>;
  /** What the texts call somebody: by name, and with the id behind it when two of this answer have the same. */
  called: (person: Person) => string;
  /** Where else in the answer an identity file of somebody stands and says what can be seen in it. */
  alsoAt: (characterId: string, referenceId: string) => Place | undefined;
}

const isSeen = <F extends Frame>(file: F | undefined): file is F => file !== undefined && file.mediaType !== 'audio';
const shows = (file: Frame | undefined, { characterId }: Person): boolean => file?.characters.some((shown) => shown.characterId === characterId) === true;
export const listed = (names: string[], word: 'and' | 'or'): string => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} ${word} ${names.at(-1) ?? ''}`);

/** Two different people can have one name, whatever its capitals. Then only the id tells them apart. */
function callingOf(people: Person[]): SceneUsage['called'] {
  const same = (name: string): string => name.normalize('NFKC').toLowerCase();
  const ids = new Map<string, Set<string>>();
  for (const { characterId, name } of people) ids.set(same(name), (ids.get(same(name)) ?? new Set()).add(characterId));
  return ({ characterId, name }) => ((ids.get(same(name))?.size ?? 0) > 1 ? `${name} (${characterId})` : name);
}

const FROM_SCENE = 'place, light, colours, photographic style and aspect ratio';
const RECORDING = 'It is a recording: nothing that can be seen comes from it.';
const NOTHING_SEEN = 'No file here shows anything of the shoot: for a picture or a video the user has to say which place, light and clothes it should have.';
const OWN_VIEW = 'Angle, distance and pose are the new picture’s own.';
const OWN_AND_USER = `If your generator does not offer that aspect ratio, take the nearest one. ${OWN_VIEW} All of this holds unless the user says otherwise.`;
const FOLLOWED = `${FROM_SCENE} come from it, also when another file of the scene shows another place. ${OWN_AND_USER}`;
const NEW_POSE = 'Do not copy its pose: the next picture is a new moment.';
/** Said once, at the file that the scene follows, so that no file sends the reader to a second one and from there back to the first. */
const CUT_OFF = 'What one file of the scene cuts off or hides comes from another one: shoes from one that shows the same clothes, the floor from one that shows the same place. If none does, choose it yourself and tell the user.';

const dressedHere = (names: string[]): string[] => (names.length === 0 ? [] : [`Hair and everything ${listed(names, 'and')} ${names.length === 1 ? 'wears and carries' : 'wear and carry'} come from this file.`]);
const dressedAt = (name: string, place: Place): string => `For hair and everything ${name} wears and carries see ${place}.`;

/** Who was asked for and is not in the file, and who is in it and was not asked for, by name. */
function aboutPeople(file: Frame, asked: Person[], called: SceneUsage['called']): string[] {
  const absent = asked.filter((person) => !shows(file, person)).map(called);
  const others = file.characters.filter((shown) => !asked.some(({ characterId }) => characterId === shown.characterId)).map(called);
  return [
    ...(absent.length === 0 ? [] : [`It does not show ${listed(absent, 'or')}: nothing of what ${listed(absent, 'and')} ${absent.length === 1 ? 'wears' : 'wear'} comes from it.`]),
    ...(others.length === 0 ? [] : [`It shows ${listed(others, 'and')}, not asked for: keep ${listed(others, 'and')} out of the new picture.`]),
  ];
}

/** Why the anchor says what somebody wears although this file is newer than it. */
const whyAnchor = ({ anchorChosenAfter }: Newest): string => (anchorChosenAfter ? 'but the user chose the anchor after it' : 'but the user added it on their library page, which never changes what somebody in the anchor wears');

export function sceneUsage(anchorFile: Frame | undefined, newestFile: Newest | undefined, asked: Asked[]): SceneUsage {
  // For everything that can be seen a recording is not there.
  const anchor = isSeen(anchorFile) ? anchorFile : undefined;
  const previousFrame = isSeen(newestFile) ? newestFile : undefined;
  const called = callingOf([...asked, ...[anchor, previousFrame, ...asked.map(({ own }) => own ?? undefined)].flatMap((file) => file?.characters ?? [])]);
  const isAnchor = (file: Frame | null | undefined): boolean => anchor !== undefined && file?.referenceId === anchor.referenceId;
  /** The files of the answer that show somebody, each by the name of its place. The anchor goes by its own, also when it is the newest file. */
  const seenIn = (person: Asked): Place[] => [
    ...(shows(anchor, person) ? ['the anchor' as const] : []),
    ...(person.own === null || isAnchor(person.own) ? [] : [person.own.referenceId === previousFrame?.referenceId ? ('previousFrame' as const) : ('lastInScene' as const)]),
  ];
  /** What was decided last: the newest file that shows somebody, or the anchor when it was chosen after that one was saved, or when the user added that one on their page. */
  const decides = new Map(asked.map((person) => {
    const places = seenIn(person);
    return [person.characterId, (person.own?.anchorChosenAfter || person.own?.addedByUser) && places.includes('the anchor') ? 'the anchor' : places.at(-1)] as const;
  }));
  const by = (place: Place, person: Asked): boolean => decides.get(person.characterId) === place;

  /** What stands at the anchor or the newest file about those who are in it. */
  const dresses = (file: Frame, place: Place): string[] => {
    const here = asked.filter((person) => shows(file, person));
    return [...dressedHere(here.filter((person) => by(place, person)).map(called)), ...here.flatMap((person) => {
      const at = decides.get(person.characterId);
      return at === undefined || at === place ? [] : [dressedAt(called(person), at)];
    })];
  };

  /** The different files that the answer has for this scene and that can be seen. */
  const files = new Set([anchor, previousFrame, ...asked.map(({ own }) => own)].flatMap((file) => file?.referenceId ?? []));
  const cutOff = files.size > 1 ? [CUT_OFF] : [];
  /** The scene has recordings and no picture or video of its own, or only a recording as its anchor. */
  const onlyHeard = previousFrame === undefined && (newestFile !== undefined || (anchorFile !== undefined && anchor === undefined));
  const sameFile = newestFile !== undefined && newestFile.referenceId === anchorFile?.referenceId;
  /** Which recording says that the user has to describe what nothing here shows. */
  const describedAt: Place = newestFile && !sameFile ? 'previousFrame' : 'the anchor';

  const atAnchor = (): string => {
    if (!anchorFile) return '';
    if (anchor) return [`The scene follows this file: ${FOLLOWED}`, ...dresses(anchor, 'the anchor'), ...aboutPeople(anchor, asked, called), ...cutOff].join(' ');
    const seen = previousFrame ? ['For that see previousFrame.'] : describedAt === 'the anchor' ? [NOTHING_SEEN] : [];
    return [`The user chose this file as the anchor. ${RECORDING}`, ...seen].join(' ');
  };
  const atPreviousFrame = (): string => {
    if (!newestFile) return '';
    if (sameFile) return 'This is the same file as the anchor, which says what it is for.';
    if (!previousFrame) {
      const unseen = asked.filter((person) => !shows(anchor, person)).map(called);
      const seen = !anchor ? [NOTHING_SEEN] : ['For that see the anchor.', ...(unseen.length === 0 ? [] : [`It does not show ${listed(unseen, 'or')}: for a picture or a video the user has to say what ${listed(unseen, 'and')} ${unseen.length === 1 ? 'wears and carries' : 'wear and carry'}.`])];
      return [`This is the newest file of the scene. ${RECORDING}`, ...seen].join(' ');
    }
    if (!anchor) {
      const why = `${anchorFile ? 'The anchor is a recording, so for everything that can be seen, unless' : 'The scene has no anchor, so unless'} this file shows only a detail or an object, the scene follows this file, its newest picture or video`;
      // The newest one can be a cut-out: following it would give a strip instead of a picture of somebody. Only the agent sees which it is, and the one before it can be a detail as well.
      const onlyOthers = previousFrame.characters.length > 0 && !asked.some((person) => shows(previousFrame, person));
      const detail = `But when this file shows only a detail or an object, take ${onlyOthers ? 'nothing from it. Everything' : 'just that from it. Everything else'}, aspect ratio included, then comes from the newest file of the scene that shows more than a detail: ` +
        'library_search with sceneId lists them. Leave out anybody else it shows.';
      return [`${why}: ${FOLLOWED}`, ...dresses(previousFrame, 'previousFrame'), ...aboutPeople(previousFrame, asked, called), detail, ...cutOff].join(' ');
    }
    const overruled = asked.some((person) => shows(previousFrame, person) && !by('previousFrame', person));
    return [
      `This is the newest picture or video of the scene${overruled ? `, ${whyAnchor(previousFrame)}` : ''}. For ${FROM_SCENE} see the anchor. ${OWN_VIEW}`,
      ...dresses(previousFrame, 'previousFrame'),
      ...aboutPeople(previousFrame, asked, called),
    ].join(' ');
  };
  const atLastInScene = (person: Asked): string => {
    const { own } = person;
    const name = called(person);
    if (own === null) return shows(anchor, person) ? `No file of this scene shows ${name} yet, but the anchor does and says what comes from it. ${NEW_POSE}` : `No file of this scene shows ${name} yet: see nextStep.`;
    if (isAnchor(own)) return `The newest picture or video of the scene that shows ${name} is the anchor, which says what comes from it. ${NEW_POSE}`;
    const newest = `This is the newest picture or video of the scene that shows ${name}`;
    return by('the anchor', person)
      ? `${newest}, ${whyAnchor(own)}. ${dressedAt(name, 'the anchor')} ${NEW_POSE}`
      : [`${newest}${shows(previousFrame, person) ? ', apart from what the user added on their library page' : ''}.`, ...dressedHere([name]), NEW_POSE].join(' ');
  };

  const nothing = !anchorFile && !newestFile;
  const people: SceneUsage['people'] = new Map(asked.map((person) => {
    const at = decides.get(person.characterId);
    return [person.characterId, {
      // Without any file and anchor nextStep asks for more than clothes.
      identity: nothing ? '' : at === undefined ? `For hair and clothes in this scene see ${onlyHeard ? describedAt : 'nextStep'}.` : `In this scene hair and clothes come from ${at}.`,
      ...(previousFrame && (!shows(previousFrame, person) || by('lastInScene', person)) ? { lastInScene: atLastInScene(person) } : {}),
      unseen: !nothing && at === undefined && !onlyHeard,
    }];
  }));
  return {
    anchor: atAnchor(),
    previousFrame: atPreviousFrame(),
    people,
    called,
    alsoAt: (characterId, referenceId) => {
      if (anchor?.referenceId === referenceId) return 'the anchor';
      if (previousFrame?.referenceId === referenceId) return 'previousFrame';
      return asked.some((person) => person.characterId === characterId && person.own?.referenceId === referenceId) ? 'lastInScene' : undefined;
    },
  };
}
