import { Router } from 'express';
import type { Request, Response } from 'express';
import type pg from 'pg';
import type { OwnerSessions } from '../auth/owner-session.ts';
import { asOwner } from '../db/tx.ts';
import { sendError } from '../http/respond.ts';
import { partName, planExport } from '../library/export.ts';
import { turnInOwn } from '../library/store.ts';
import { giveExportAddresses } from '../media/one-time.ts';
import type { Closings } from './close.ts';
import { accountStays } from './first-workspace.ts';
import { jsonBody, parseInput, sameOriginOnly } from './http.ts';
import { CLOSING_ROUTES, FRESH_MINUTES, NAMES_SHOWN } from './schemas.ts';

export interface ClosingRoutesOptions {
  pool: pg.Pool;
  sessions: OwnerSessions;
  closings: Closings;
  /** Where the addresses of an export are. */
  publicUrl: string;
  browserOrigins: readonly string[];
  maxBodyBytes: number;
  /** How long the page waits for the work itself before it is told that it goes on. */
  patienceMs?: number;
}

const PATIENCE_MS = 15_000;

/**
 * What /account asks: a copy of a workspace, deleting one, and closing the account. Behind the checks
 * of every account route: our own origin, JSON, and the person's session. There is no operation for
 * any of it, so an agent cannot do it.
 */
export function createClosingRoutes(options: ClosingRoutesOptions): Router {
  const { pool, sessions, closings } = options;
  const router = Router();
  const guards = [sameOriginOnly(options.browserOrigins), jsonBody(options.maxBodyBytes)];

  const person = async (req: Request, res: Response): Promise<{ userId: string; email: string; recently: boolean } | undefined> => {
    const { userId, email, signedInAt, setCookie } = await sessions.current(req.headers);
    if (setCookie.length > 0) res.append('Set-Cookie', setCookie);
    if (userId !== null) return { userId, email, recently: Date.now() - signedInAt.getTime() < FRESH_MINUTES * 60_000 };
    sendError(res, 'unauthenticated');
    return undefined;
  };

  router.post(CLOSING_ROUTES.exportWorkspace.path, ...guards, async (req, res) => {
    const who = await person(req, res);
    const body = who && parseInput(CLOSING_ROUTES.exportWorkspace.request, res, req.body);
    if (!who || !body) return;
    const given = await asOwner(pool, who.userId, async (tx) => {
      // The person first and then the workspace, as the press takes them: the addresses name the person, and that waits for the press.
      if (!(await accountStays(tx)) || !(await turnInOwn(tx, body.workspaceId))) return null;
      const parts = await planExport(tx);
      return { parts, ...(await giveExportAddresses(tx, options.publicUrl, { userId: who.userId }, parts)) };
    });
    if (given === null) {
      sendError(res, 'not_found');
      return;
    }
    const { parts, urls, expiresAt } = given;
    res.json(CLOSING_ROUTES.exportWorkspace.response.parse({
      fileCount: parts.reduce((sum, part) => sum + part.files, 0),
      sizeBytes: parts.reduce((sum, part) => sum + part.bytes, 0),
      parts: parts.map((part, index) => ({ fileName: partName(index + 1, parts.length), fileCount: part.files, sizeBytes: part.bytes, url: urls[index] ?? '' })),
      expiresAt,
    }));
  });

  router.post(CLOSING_ROUTES.closing.path, ...guards, async (req, res) => {
    const who = await person(req, res);
    const body = who && parseInput(CLOSING_ROUTES.closing.request, res, req.body);
    if (!who || !body) return;
    const shown = await closings.show(who.userId, body.workspaceId);
    if (!shown) {
      sendError(res, 'not_found');
      return;
    }
    const names = (items: { name: string }[]): string[] => items.slice(0, NAMES_SHOWN).map((item) => item.name);
    res.json(CLOSING_ROUTES.closing.response.parse({
      email: who.email,
      workspaces: shown.workspaces.map((item) => ({
        workspaceId: item.workspaceId,
        name: item.name,
        characters: names(item.characters),
        characterCount: item.characters.length,
        scenes: names(item.scenes),
        sceneCount: item.scenes.length,
        projects: names(item.projects),
        projectCount: item.projects.length,
        fileCount: item.files.count,
        sizeBytes: item.files.bytes,
        agents: item.agents.map((agent) => agent.name),
      })),
      ...(shown.plan === null ? {} : { plan: shown.plan }),
      signedInRecently: who.recently,
      seen: shown.seen,
    }));
  });

  router.post(CLOSING_ROUTES.close.path, ...guards, async (req, res) => {
    const who = await person(req, res);
    const body = who && parseInput(CLOSING_ROUTES.close.request, res, req.body);
    if (!who || !body) return;
    const wholeAccount = body.workspaceId === undefined;
    if (wholeAccount && !who.recently) {
      sendError(res, 'sign_in_again');
      return;
    }
    const done = await closings.begin(who.userId, body.seen, body.workspaceId);
    if (done !== 'begun') {
      sendError(res, done === 'changed' ? 'closing_changed' : 'not_found');
      return;
    }
    let timer: NodeJS.Timeout | undefined;
    const waited = new Promise<false>((resolve) => { timer = setTimeout(() => { resolve(false); }, options.patienceMs ?? PATIENCE_MS); });
    // The session is worth nothing any more; this only tidies the browser, whatever becomes of it.
    const cookies = wholeAccount ? await sessions.signOut(req.headers).catch(() => []) : [];
    const finished = await Promise.race([closings.finish(who.userId, body.workspaceId), waited]).finally(() => { clearTimeout(timer); });
    if (cookies.length > 0) {
      res.removeHeader('Set-Cookie');
      res.append('Set-Cookie', cookies);
    }
    res.json(CLOSING_ROUTES.close.response.parse({ finished }));
  });

  return router;
}
