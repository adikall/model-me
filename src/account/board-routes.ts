import { randomUUID } from 'node:crypto';
import { promisify } from 'node:util';
import { brotliCompress, constants, gzip } from 'node:zlib';
import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type pg from 'pg';
import type * as z from 'zod';
import type { OwnerSessions } from '../auth/owner-session.ts';
import type { RemovalOutbox } from '../backup/outbox.ts';
import { asOwner, enterWorkspace } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { sendError } from '../http/respond.ts';
import { newId } from '../ids.ts';
import { boardFiles, readBoard } from '../library/board.ts';
import type { BoardRequest } from '../library/board.ts';
import { corrections } from '../library/correcting.ts';
import { createProject, removeProject, renameProject } from '../library/projects.ts';
import { removeFiles, showFileRemoval } from '../library/removal.ts';
import { turnInOwn } from '../library/store.ts';
import { OperationError } from '../ops/errors.ts';
import { BOARD_ROUTES } from './board-schemas.ts';
import type { BoardRouteName } from './board-schemas.ts';
import { hasAgreed } from './first-workspace.ts';
import { jsonBody, parseInput, sameOriginOnly } from './http.ts';

export interface BoardRoutesOptions {
  pool: pg.Pool;
  sessions: OwnerSessions;
  browserOrigins: readonly string[];
  maxBodyBytes: number;
  /** Deletes stored files once their removal is committed, without anybody waiting for it. */
  removeFiles: (workspaceId: string, mediaIds: string[]) => void;
  /** Where a removal log was begun, a deletion is done once the log has it, and not before (decision 0026). */
  removals: RemovalOutbox;
  /** Cloud, and only with its setting: what the board says while the files are deleted after a plan ended, and afterwards (decision 0032). */
  afterPlan?: BoardRequest['afterPlan'];
  /** Whether the operator asks people who are here already about the terms (ASK_TERMS, decision 0027). */
  askTerms: boolean;
}

/** A hundred files with everything that was on them, put back in one step, are more than one call of an agent. */
const BODY_BYTES = 1_048_576;

// Both work beside the thread that answers requests. More effort than this costs more time than it saves on the way.
const smaller = {
  br: (body: string) => promisify(brotliCompress)(body, { params: { [constants.BROTLI_PARAM_QUALITY]: 5, [constants.BROTLI_PARAM_SIZE_HINT]: body.length } }),
  gzip: (body: string) => promisify(gzip)(body),
};

type Body<N extends BoardRouteName> = z.output<(typeof BOARD_ROUTES)[N]['request']>;
type Reply<N extends BoardRouteName> = z.input<(typeof BOARD_ROUTES)[N]['response']>;

/** What the page at /library reads and changes, for the session of the person who has the library (decision 0022). */
export function createBoardRoutes(options: BoardRoutesOptions): Router {
  const { pool, sessions, removals } = options;
  const router = Router();
  // New with every start, because no number is sure to rise with every change of what an answer says.
  const servedBy = randomUUID();

  const person: RequestHandler = async (req, res, next) => {
    const { userId, setCookie } = await sessions.current(req.headers);
    if (setCookie.length > 0) res.append('Set-Cookie', setCookie);
    if (userId === null) {
      sendError(res, 'unauthenticated');
      return;
    }
    res.locals.userId = userId;
    next();
  };

  const route = <N extends BoardRouteName>(name: N, handler: (body: Body<N>, userId: string, req: Request, res: Response) => Promise<Reply<N> | undefined>): void => {
    const { method, path, request, response } = BOARD_ROUTES[name];
    const answer: RequestHandler = async (req, res) => {
      const body = parseInput(request, res, method === 'GET' ? req.query : req.body) as Body<N> | undefined;
      if (!body) return;
      try {
        const reply = await handler(body, res.locals.userId as string, req, res);
        if (reply !== undefined) res.json(response.parse(reply));
      } catch (error) {
        // Anything else is answered, and logged, where every other failure is (http/app.ts), which knows of no issues.
        if (!(error instanceof OperationError && error.issues)) throw error;
        sendError(res, error.code, { issues: error.issues });
      }
    };
    const guards = [sameOriginOnly(options.browserOrigins), person];
    const methods = router.route(path);
    if (method === 'GET') methods.get(...guards, answer);
    else methods.post(...guards, jsonBody(Math.max(options.maxBodyBytes, BODY_BYTES)), answer);
    methods.all((_req, res) => {
      res.setHeader('Allow', method);
      sendError(res, 'method_not_allowed');
    });
  };

  /** Finds the library among the person's own first: once it is entered, row security shows it to anybody. */
  const inOwn = <T>(userId: string, workspaceId: string, work: (tx: Tx) => Promise<T>, snapshot = false): Promise<T> =>
    asOwner(pool, userId, async (tx) => {
      if ((await tx.query('SELECT 1 FROM model_me.workspaces WHERE id = $1', [workspaceId])).rowCount !== 1) throw new OperationError('not_found');
      await enterWorkspace(tx, workspaceId);
      return work(tx);
    }, { snapshot });
  /** The look of every write (store.turnIn). In a library that is being deleted meanwhile nothing is saved, nor answered as saved: it is not there. */
  const change = <T>(userId: string, workspaceId: string, alone: boolean, work: (tx: Tx) => Promise<T>): Promise<T> =>
    asOwner(pool, userId, async (tx) => {
      if (!(await turnInOwn(tx, workspaceId, alone))) throw new OperationError('not_found');
      return work(tx);
    });
  /** Deletes something for good, and writes down in the same transaction what still has to go into the removal log. */
  const remove = async (userId: string, workspaceId: string, work: (tx: Tx) => Promise<{ recordIds: string[]; mediaIds: string[] }>): Promise<{ waitsForLog?: true }> => {
    const removalId = newId('rmv');
    const { mediaIds, noted } = await change(userId, workspaceId, true, async (tx) => {
      const gone = await work(tx);
      return { ...gone, noted: await removals.note(tx, { removalId, workspaceId, ...gone, wholeWorkspace: false }) };
    });
    // The transaction is committed: only now may a stored file go.
    if (mediaIds.length > 0) options.removeFiles(workspaceId, mediaIds);
    // Said only where the log does not answer. The board says when it has it.
    return noted && (await removals.finish(userId, removalId)) !== 'finished' ? { waitsForLog: true } : {};
  };

  route('board', async ({ workspaceId }, userId, req, res) => {
    const had = (req.headers['if-none-match'] ?? '').split(',').map((tag) => tag.trim());
    const { etag, board } = await readBoard(pool, { userId, workspaceId, servedBy, known: (tag) => had.includes(tag), afterPlan: options.afterPlan, hasAgreed: options.askTerms ? hasAgreed : undefined });
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'private, no-cache');
    res.vary('Accept-Encoding');
    if (board === null) {
      res.status(304).end();
      return undefined;
    }
    const text = JSON.stringify(BOARD_ROUTES.board.response.parse(board));
    // Asked one by one: asked for both, Express follows the browser's order, and browsers name gzip first.
    const encoding = req.acceptsEncodings('br') || req.acceptsEncodings('gzip');
    res.type('json');
    if (encoding === 'br' || encoding === 'gzip') {
      const body = await smaller[encoding](text);
      res.setHeader('Content-Encoding', encoding);
      res.send(body);
    } else {
      res.send(text);
    }
    return undefined;
  });

  route('changeFiles', ({ workspaceId, changes }, userId) => {
    const correction = corrections(changes, 'changes');
    return change(userId, workspaceId, correction.alone, async (tx) => {
      const { noLongerMain, stale } = await correction.apply(tx);
      // A person sees all of a move or none of it, so here one stale file takes back the rest.
      if (stale.length > 0) throw new OperationError('version_conflict', { issues: stale.map(({ index }) => ({ path: `changes.${index}.expectedVersion`, message: 'Not its current version.' })) });
      return { files: await boardFiles(tx, [...new Set([...changes, ...noLongerMain].map((item) => item.referenceId))]) };
    });
  });

  route('fileRemoval', async ({ workspaceId, files }, userId) => {
    const { seen, scenes, characters } = await inOwn(userId, workspaceId, (tx) => showFileRemoval(tx, files), true);
    return { seen, scenes: scenes.map(({ id, name }) => ({ sceneId: id, name })), characters: characters.map(({ id, name }) => ({ characterId: id, name })) };
  });
  route('removeFiles', async ({ workspaceId, files, seen }, userId) => {
    const waits = await remove(userId, workspaceId, async (tx) => {
      const { removed, storedFiles } = await removeFiles(tx, files, seen);
      return { recordIds: removed, mediaIds: storedFiles };
    });
    return { removed: files.map((file) => file.referenceId), ...waits };
  });

  route('createProject', ({ workspaceId, name }, userId) => change(userId, workspaceId, false, (tx) => createProject(tx, name)));
  route('renameProject', ({ workspaceId, ...wish }, userId) => change(userId, workspaceId, true, (tx) => renameProject(tx, wish)));
  route('removeProject', async ({ workspaceId, ...project }, userId) => {
    // Its name is gone for good as well, and a restore must not bring it back.
    const waits = await remove(userId, workspaceId, async (tx) => {
      await removeProject(tx, project);
      return { recordIds: [project.projectId], mediaIds: [] };
    });
    return { projectId: project.projectId, ...waits };
  });

  return router;
}
