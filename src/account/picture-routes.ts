import express, { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type pg from 'pg';
import { PERSON, personIn } from '../auth/admission.ts';
import type { Admitted, PersonRow } from '../auth/admission.ts';
import type { OwnerSessions } from '../auth/owner-session.ts';
import { asOwner, inWorkspace } from '../db/tx.ts';
import { diagnose } from '../diagnostics.ts';
import { contextOf, sendError } from '../http/respond.ts';
import { ULID_PATTERN } from '../ids.ts';
import { fileNameOf } from '../library/file-names.ts';
import { projectsThere } from '../library/projects.ts';
import { loadReferences, turnInOwn } from '../library/store.ts';
import { addNames } from '../library/uploads.ts';
import type { Logger } from '../logger.ts';
import { giveUploadAddresses } from '../media/one-time.ts';
import { NotNow } from '../media/pictures.ts';
import type { Pictures } from '../media/pictures.ts';
import { codeOf, hasIt, sendStored } from '../media/routes.ts';
import type { Detected } from '../media/sniff.ts';
import { PICTURE_SIZES } from '../media/store.ts';
import type { MediaStore, PictureSize } from '../media/store.ts';
import { OperationError } from '../ops/errors.ts';
import type { Allowance } from '../quota/allowance.ts';
import { jsonBody, parseInput, sameOriginOnly } from './http.ts';
import { FILE_PATH, MAX_STILL_BYTES, UPLOAD_ROUTES } from './picture-schemas.ts';

export interface PictureRoutesOptions {
  pool: pg.Pool;
  sessions: OwnerSessions;
  store: MediaStore;
  pictures: Pictures;
  logger: Logger;
  admitted: Admitted;
  publicUrl: string;
  /** The names of this service itself, as its settings say. */
  ownOrigins: readonly string[];
  browserOrigins: readonly string[];
  maxBodyBytes: number;
  maxUploadBytes: number;
  uploadsWaitMs: number;
  /** How much an account may store. Absent where the operator set no limit, and then nothing is asked. */
  storage?: Allowance | undefined;
}

const WORKSPACE_ID = new RegExp(`^wsp_${ULID_PATTERN}$`);
const REFERENCE_ID = new RegExp(`^ref_${ULID_PATTERN}$`);
/** What an address gives never changes, so one tag fits all. What does change is whether it gives anything, and that is asked first. */
const SAME_AS_EVER = '"1"';
/** Shown without asking for a day. An original can be large and is seen one at a time, so it is asked for each time. */
const FOR_A_DAY = 'private, max-age=86400';
const ASK_FIRST = 'private, no-cache';

interface Found { workspaceId: string; referenceId: string; mediaId: string; type: Detected; sizeBytes: number; picture: 'made' | 'none' | 'not_yet' }

/**
 * The files of a library in its owner's browser: small pictures, originals, and the way in for new files
 * (decision 0023). Like every account route they need our own origin and the session of the person who has
 * the workspace.
 */
export function createPictureRoutes(options: PictureRoutesOptions): Router {
  const { pool, sessions, store, pictures, logger } = options;
  const router = Router();
  const sameOrigin = sameOriginOnly(options.browserOrigins);

  /** The website's host may keep what it forwards when a header lets it. These are private pictures, so none does. */
  const notKeptOnTheWay: RequestHandler = (_req, res, next) => {
    res.setHeader('CDN-Cache-Control', 'no-store');
    next();
  };

  /**
   * The file somebody asks for, or undefined after having answered. A board asks for a hundred at once, so the
   * session, the person and the file are one statement, and nothing renews the session here.
   */
  const find = async (req: Request, res: Response): Promise<Found | undefined> => {
    const token = await sessions.tokenOf(req.headers);
    const [workspaceId, referenceId] = [String(req.params.workspaceId), String(req.params.referenceId)];
    const wellFormed = WORKSPACE_ID.test(workspaceId) && REFERENCE_ID.test(referenceId);
    const row = token === null ? undefined : (await pool.query<PersonRow & { unsafe: boolean | null; media_id: string | null; media_type: Detected['mediaType']; format: Detected['format']; size_bytes: string; picture: Found['picture'] }>(
      `SELECT (SELECT rolsuper OR rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user) AS unsafe, ${PERSON}, f.*
         FROM model_me_auth."session" s JOIN model_me_auth."user" u ON u."id" = s."userId"
         LEFT JOIN LATERAL model_me.file_of_person(u."id", $2, $3) f ON true
        WHERE s."token" = $1 AND s."expiresAt" > now()`,
      [token, wellFormed ? workspaceId : '', wellFormed ? referenceId : ''],
    )).rows[0];
    if (!row || !options.admitted(personIn(row))) sendError(res, 'unauthenticated');
    // The rule of db/tx.ts: nothing is read as a role that the policies do not bind.
    else if (row.unsafe !== false) sendError(res, 'service_unavailable');
    else if (row.media_id === null) sendError(res, 'not_found');
    else return { workspaceId, referenceId, mediaId: row.media_id, type: { mediaType: row.media_type, format: row.format }, sizeBytes: Number(row.size_bytes), picture: row.picture };
    return undefined;
  };

  const failed = (res: Response, error: unknown): void => {
    const code = error instanceof OperationError ? error.code : codeOf(error);
    if (code !== 'unsupported_file_type' && !(error instanceof NotNow)) logger.error('pictures.failed', { requestId: contextOf(res).requestId, ...diagnose(error) }, error);
    sendError(res, code);
  };
  /** Finds the file, then reads the body where a route takes one, so nobody else can make the service hold it. */
  const withFile = (handler: (file: Found, req: Request, res: Response) => Promise<void>, ...body: RequestHandler[]): RequestHandler[] => [
    async (req, res, next) => {
      try {
        const file = await find(req, res);
        if (!file) return;
        res.locals.file = file;
      } catch (error) {
        failed(res, error);
        return;
      }
      next();
    },
    ...body,
    async (req, res) => {
      try {
        await handler(res.locals.file as Found, req, res);
      } catch (error) {
        failed(res, error);
      }
    },
  ];
  const only = (allow: string): RequestHandler => (_req, res) => {
    res.setHeader('Allow', allow);
    sendError(res, 'method_not_allowed');
  };

  const bytesOf = async ({ workspaceId, mediaId, type, picture }: Found, size: PictureSize): Promise<Buffer | null> => {
    // Only a browser can take a still of a video, and sound has none.
    const state = picture === 'not_yet' && type.mediaType === 'image' ? await pictures.now(workspaceId, mediaId) : picture;
    if (state !== 'made') return null;
    return (await pictures.read(workspaceId, mediaId, size)) ?? ((await pictures.restore(workspaceId, mediaId)) === 'made' ? pictures.read(workspaceId, mediaId, size) : null);
  };

  for (const size of PICTURE_SIZES) {
    router.route(`${FILE_PATH}/${size}`).all(notKeptOnTheWay).get(sameOrigin, ...withFile(async (file, req, res) => {
      const known = file.picture === 'made' && hasIt(req, res, SAME_AS_EVER);
      const bytes = known ? undefined : await bytesOf(file, size);
      if (bytes === null) {
        sendError(res, 'not_found');
        return;
      }
      res.setHeader('Cache-Control', FOR_A_DAY);
      res.setHeader('ETag', SAME_AS_EVER);
      res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
      if (bytes) res.type('image/webp').send(bytes);
      else res.status(304).end();
    })).all(only('GET, HEAD'));
  }

  router.route(`${FILE_PATH}/original`).all(notKeptOnTheWay).get(sameOrigin, ...withFile(async (file, req, res) => {
    const { workspaceId, referenceId, mediaId, type, sizeBytes } = file;
    const named = req.query.download === '1' ? (await inWorkspace(pool, workspaceId, (tx) => loadReferences(tx, [referenceId])))[0] : undefined;
    await sendStored(req, res, { store, logger }, workspaceId, {
      mediaId,
      type,
      sizeBytes,
      headers: {
        'Cache-Control': ASK_FIRST,
        ETag: SAME_AS_EVER,
        'Cross-Origin-Resource-Policy': 'same-origin',
        'Content-Security-Policy': "default-src 'none'; sandbox",
        'Content-Disposition': named ? `attachment; filename="${fileNameOf(named)}"` : 'inline',
      },
    });
  })).all(only('GET, HEAD'));

  const stillBody = express.raw({ type: ['image/webp', 'image/jpeg'], limit: MAX_STILL_BYTES });
  router.route(`${FILE_PATH}/still`).all(notKeptOnTheWay).put(sameOrigin, ...withFile(async ({ workspaceId, mediaId, type, picture }, req, res) => {
    const still: unknown = req.body;
    if (type.mediaType === 'video' && picture === 'not_yet') {
      if (!Buffer.isBuffer(still)) throw new OperationError('unsupported_file_type');
      // It went while the still was on its way, or its library is being deleted.
      if ((await pictures.now(workspaceId, mediaId, still)) === 'gone') throw new OperationError('not_found');
    }
    res.status(204).end();
  }, stillBody)).all(only('PUT'));

  const { path, request, response } = UPLOAD_ROUTES.prepareUploads;
  router.route(path).post(sameOrigin, jsonBody(options.maxBodyBytes), async (req, res) => {
    const { userId, sessionId, setCookie } = await sessions.current(req.headers);
    if (setCookie.length > 0) res.append('Set-Cookie', setCookie);
    if (userId === null) {
      sendError(res, 'unauthenticated');
      return;
    }
    const body = parseInput(request, res, req.body);
    if (!body) return;
    const { workspaceId, projectId } = body;
    // Our own pages may only speak to where they come from, and that can be the other name of this address.
    const uploadsAt = options.ownOrigins.find((origin) => origin === req.headers.origin) ?? options.publicUrl;
    // Asked for the smallest: whichever of the others has no room is told so when it comes (media/routes.ts), and the small ones still get in.
    const room = await options.storage?.canUpload(userId, Math.max(1, Math.min(...body.files.map((file) => file.sizeBytes))));
    const files = await asOwner(pool, userId, async (tx) => {
      // The look of every write: false for a library of somebody else, and for one that is being deleted.
      if (!(await turnInOwn(tx, workspaceId))) return 'not_found';
      if (room?.ok === false) return room.reason;
      const tooLarge = body.files.flatMap(({ name, sizeBytes }, index) => (sizeBytes > options.maxUploadBytes ? [{ path: `files.${index}.sizeBytes`, message: `${name} is larger than this service takes.` }] : []));
      if (tooLarge.length > 0) return tooLarge;
      // One that was removed meanwhile does not keep the files out of the library. One of somebody else is answered the same way.
      const project = projectId !== undefined && (await projectsThere(tx, [projectId])).has(projectId) ? projectId : undefined;
      const { uploadId, positions } = await addNames(tx, undefined, body.files.map((file) => file.name), options.uploadsWaitMs, project);
      return giveUploadAddresses(tx, uploadsAt, sessionId, uploadId, positions);
    });
    if (typeof files === 'string') sendError(res, files);
    else if (files.some((file) => 'path' in file)) sendError(res, 'payload_too_large', { issues: files.filter((file) => 'path' in file) });
    else res.json(response.parse({ files }));
  }).all(only('POST'));

  return router;
}
