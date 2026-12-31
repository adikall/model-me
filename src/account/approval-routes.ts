import { Router } from 'express';
import type { Request, Response } from 'express';
import type pg from 'pg';
import type { RemovalOutbox } from '../backup/outbox.ts';
import type { OwnerSessions } from '../auth/owner-session.ts';
import { sendError } from '../http/respond.ts';
import { deleteForGood, keepEverything, filesThatLoseThem, showRemoval } from '../library/removal.ts';
import { jsonBody, parseInput, sameOriginOnly } from './http.ts';
import { APPROVAL_ROUTES } from './schemas.ts';

export interface ApprovalRoutesOptions {
  pool: pg.Pool;
  sessions: OwnerSessions;
  browserOrigins: readonly string[];
  maxBodyBytes: number;
  /** Deletes stored files once their removal is committed, without anybody waiting for it. */
  removeFiles: (workspaceId: string, mediaIds: string[]) => void;
  /** Where a removal log was begun, a removal is done once the log has it, and not before. */
  removals: RemovalOutbox;
}

/**
 * What /approve asks: what an agent wants deleted, and the person's press. The only way to a
 * deletion, behind the checks of every account route: our own origin, JSON, and the session of the
 * person who has the workspace. An agent's key or token opens nothing here.
 */
export function createApprovalRoutes(options: ApprovalRoutesOptions): Router {
  const { pool, sessions, removals } = options;
  const router = Router();
  const guards = [sameOriginOnly(options.browserOrigins), jsonBody(options.maxBodyBytes)];

  const person = async (req: Request, res: Response): Promise<{ userId: string; email: string } | undefined> => {
    const { userId, email, setCookie } = await sessions.current(req.headers);
    if (setCookie.length > 0) res.append('Set-Cookie', setCookie);
    if (userId !== null) return { userId, email };
    sendError(res, 'unauthenticated');
    return undefined;
  };

  router.post(APPROVAL_ROUTES.approval.path, ...guards, async (req, res) => {
    const who = await person(req, res);
    const body = who && parseInput(APPROVAL_ROUTES.approval.request, res, req.body);
    if (!who || !body) return;
    const shown = await showRemoval(pool, who.userId, body.approval);
    if (typeof shown === 'string') {
      // Answered with a yes, and opened again: say how far that is.
      const state = shown === 'ended' ? await removals.state(who.userId, body.approval) : undefined;
      if (state === 'finished') {
        res.json(APPROVAL_ROUTES.approval.response.parse({ deleted: true }));
        return;
      }
      if (state === 'waiting') {
        sendError(res, 'removal_not_logged');
        return;
      }
      sendError(res, shown === 'ended' ? 'approval_ended' : 'approval_changed');
      return;
    }
    const { request, outlook, seen } = shown;
    const names = (items: { name: string }[]): string[] => items.map((item) => item.name);
    res.json(APPROVAL_ROUTES.approval.response.parse({
      agent: request.agent,
      workspace: request.workspace,
      email: who.email,
      characters: names(outlook.characters),
      scenes: names(outlook.scenes),
      files: outlook.references.map(({ description, fileName, mediaType }) => ({ description, fileName, mediaType })),
      filesThatLoseThem: filesThatLoseThem(request.wish, outlook),
      scenesWithoutAnchor: names(outlook.scenesWithoutAnchor),
      charactersWithoutTrustedFile: names(outlook.charactersWithoutTrustedFile),
      seen,
    }));
  });

  router.post(APPROVAL_ROUTES.answerApproval.path, ...guards, async (req, res) => {
    const who = await person(req, res);
    const body = who && parseInput(APPROVAL_ROUTES.answerApproval.request, res, req.body);
    if (!who || !body) return;
    const done = body.delete ? await deleteForGood(pool, who.userId, body.approval, body.seen ?? '', removals.note) : await keepEverything(pool, who.userId, body.approval);
    if (done === 'ended' && body.delete) {
      // Pressed again after `removal_not_logged`: the deletion itself is long committed.
      const state = await removals.finish(who.userId, body.approval);
      if (state === 'waiting') sendError(res, 'removal_not_logged');
      if (state === 'finished') res.json(APPROVAL_ROUTES.answerApproval.response.parse({ deleted: true }));
      if (state !== 'unknown') return;
    }
    if (done === 'ended' || done === 'changed') {
      sendError(res, done === 'ended' ? 'approval_ended' : 'approval_changed');
      return;
    }
    // The transaction is committed: only now may a stored file go.
    if (typeof done === 'object' && done.storedFiles.length > 0) options.removeFiles(done.workspaceId, done.storedFiles);
    if (typeof done === 'object' && done.noted && (await removals.finish(who.userId, body.approval)) !== 'finished') {
      sendError(res, 'removal_not_logged');
      return;
    }
    res.json(APPROVAL_ROUTES.answerApproval.response.parse({ deleted: typeof done === 'object' }));
  });

  return router;
}
