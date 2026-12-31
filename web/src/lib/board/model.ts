/**
 * What the page knows about a library: the answer of GET /v1/workspaces/board, and what can be changed about its files.
 * The server's side of the same shapes is in src/account.
 */
import type { AfterPlan } from '../after-plan.ts';

export type MediaType = 'image' | 'video' | 'audio';
export type Origin = 'captured' | 'generated' | 'unknown';
export type Role = 'primary_identity' | 'secondary_context';
/** One of the three pictures the server makes of a file: it fits into 96, 480 or 1600 pixels each way. */
export type PictureSize = 'tiny' | 'small' | 'large';

export interface Tag {
  category: string;
  value: string;
}

export interface Label {
  characterId: string;
  role: Role;
  /** The one photo, video or voice the person wants followed for this character. */
  main?: true;
  /** About this character only. */
  tags: Tag[];
}

export interface BoardFile {
  referenceId: string;
  /** Goes back as `expectedVersion`. */
  version: number;
  /** What the file is called in an agent's folder and in an export. An agent finds the file by it. */
  name: string;
  mediaType: MediaType;
  format: string;
  /** As it is seen, after any rotation the file asks for. */
  width: number | null;
  height: number | null;
  durationMs: number | null;
  sizeBytes: number;
  /** not_yet: ask for an image and it is made; a video needs a still from the browser. none: sound, or it cannot be made. */
  picture: 'made' | 'not_yet' | 'none';
  /** The average of the picture, such as '#a39081'. Null until it is made. */
  colour: string | null;
  /** 0 to 359, its most vivid hue. Null when it is grey or not made yet. */
  hue: number | null;
  description: string;
  /** Its own name, such as IMG_2041.HEIC. */
  fileName: string | null;
  origin: Origin;
  /** The name of the agent that saved it, also when it has been disconnected since. Null when the person added the file on the page. */
  savedBy: string | null;
  sceneId: string | null;
  projectIds: string[];
  /** About the file as a whole. */
  tags: Tag[];
  characters: Label[];
  createdAt: string;
}

export interface Board {
  /** All of this person's, oldest first. */
  workspaces: { workspaceId: string; name: string }[];
  /** The one shown. Null when there is none yet, and then every list is empty. */
  workspaceId: string | null;
  /** Oldest first, like scenes and projects. */
  characters: { characterId: string; name: string; version: number }[];
  /** The page calls a scene a shoot. */
  scenes: { sceneId: string; name: string; anchorReferenceId: string | null; version: number }[];
  projects: { projectId: string; name: string; version: number }[];
  /** Newest first, at most 5,000. */
  files: BoardFile[];
  /** How many there are in all. */
  fileCount: number;
  /** Only where the server keeps backups: how many deletions are not yet written down for them. Until then those are not finished. */
  removalsWaiting?: number;
  /** Only once files are being deleted after a trial or plan ended. Nobody here deleted them, so it is said instead of what waits. */
  afterPlan?: AfterPlan;
  /** Only while this person still has to be asked about the terms. The session answer has the texts. */
  askTerms?: true;
}

export interface TagPatch {
  add?: Tag[];
  remove?: Tag[];
}

/** One entry of POST /v1/workspaces/files/change, which takes 1 to 100 of them, each file once. */
export interface Change {
  referenceId: string;
  expectedVersion: number;
  origin?: Origin;
  sceneId?: string | null;
  tags?: TagPatch;
  /** main: true takes the mark from the file that has it; if_free leaves it there when another file of this media type has become the main one meanwhile. */
  characters?: { set?: { characterId: string; role?: Role; main?: boolean | 'if_free'; tags?: TagPatch }[]; remove?: string[] };
  projects?: { add?: string[]; remove?: string[] };
}
