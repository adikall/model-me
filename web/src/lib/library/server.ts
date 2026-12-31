/**
 * What the library page asks of the server: the board in one read, and the changes a person makes. Same origin only, except
 * the one-time addresses files are sent to. The shapes are the server's (docs/frontend-contract.md, "The library page").
 */
import type { Board, BoardFile, Change } from '../board/model.ts';

/** A file as the page last saw it. */
export interface Seen {
  referenceId: string;
  expectedVersion: number;
}
/** What changes besides the files when they go. `seen` stands for exactly this answer, and goes back with a yes. */
export interface Removal {
  seen: string;
  scenes: { sceneId: string; name: string }[];
  characters: { characterId: string; name: string }[];
}
export interface Project {
  projectId: string;
  name: string;
  version: number;
}

/** The server said no, and why. `message` is its own fixed sentence, which is safe to show. */
export class Refused extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'Refused';
    this.code = code;
  }
}
/** No answer that says anything: no connection, or a server that asks to come back later. The change may or may not have arrived. */
export class Unreachable extends Error {
  /** How long the server asks to wait, or 0. */
  readonly seconds: number;
  constructor(seconds = 0) {
    super('unreachable');
    this.name = 'Unreachable';
    this.seconds = seconds;
  }
}

/** A server that takes a request and says nothing for so long counts as one that is not there. */
export const PATIENCE_MS = 20_000;

export const boardPath = (workspaceId?: string): string => `/v1/workspaces/board${workspaceId ? `?workspaceId=${encodeURIComponent(workspaceId)}` : ''}`;

export function libraryServer(fetcher: typeof fetch, patience = PATIENCE_MS) {
  async function ask(path: string, init?: RequestInit): Promise<Response> {
    const over = new AbortController();
    const timer = setTimeout(() => over.abort(), patience);
    // Until the answer begins. A long one may then take its time on a slow line.
    const response = await fetcher(path, { ...init, signal: over.signal })
      .catch(() => {
        throw new Unreachable();
      })
      .finally(() => clearTimeout(timer));
    if (response.ok || response.status === 304) return response;
    const { error } = ((await response.json().catch(() => null)) ?? {}) as { error?: { code: string; message: string } };
    if (!error || response.status >= 500 || response.status === 429) throw new Unreachable(Number(response.headers.get('retry-after')) || 0);
    throw new Refused(error.code, error.message);
  }
  /** An answer that breaks off is no answer. */
  const read = <T>(response: Response) =>
    response.json().catch(() => {
      throw new Unreachable();
    }) as Promise<T>;
  const post = async <T>(path: string, body: object) => read<T>(await ask(`/v1/workspaces/${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }));
  return {
    /** Without `etag` this is exactly what the page's head asks for already, so the browser hands over that answer. */
    async board(workspaceId?: string, etag?: string | null): Promise<{ board: Board; etag: string | null } | 'unchanged'> {
      const response = await (etag ? ask(boardPath(workspaceId), { headers: { 'if-none-match': etag } }) : ask(boardPath(workspaceId)));
      return response.status === 304 ? 'unchanged' : { board: await read<Board>(response), etag: response.headers.get('etag') };
    },
    change: async (workspaceId: string, changes: Change[]) => (await post<{ files: BoardFile[] }>('files/change', { workspaceId, changes })).files,
    removal: (workspaceId: string, files: Seen[]) => post<Removal>('files/removal', { workspaceId, files }),
    remove: (workspaceId: string, files: Seen[], seen: string) => post<{ removed: string[] }>('files/remove', { workspaceId, files, seen }),
    makeProject: (workspaceId: string, name: string) => post<Project>('projects', { workspaceId, name }),
    renameProject: (workspaceId: string, projectId: string, expectedVersion: number, name: string) => post<Project>('projects/rename', { workspaceId, projectId, expectedVersion, name }),
    removeProject: (workspaceId: string, projectId: string, expectedVersion: number, expectedFiles: number) => post<{ projectId: string }>('projects/remove', { workspaceId, projectId, expectedVersion, expectedFiles }),
  };
}
export type LibraryServer = ReturnType<typeof libraryServer>;
