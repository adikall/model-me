import { createHash } from 'node:crypto';
import { finished, pipeline } from 'node:stream/promises';
import { Router } from 'express';
import type { Request, RequestHandler, Response } from 'express';
import type { Readable, Writable } from 'node:stream';
import type pg from 'pg';
import type { Admitted } from '../auth/admission.ts';
import type { Principal } from '../auth/principal.ts';
import { inWorkspace, isUnavailable } from '../db/tx.ts';
import type { Tx } from '../db/tx.ts';
import { ClassifiedError, diagnose } from '../diagnostics.ts';
import { contextOf, sendCalledTooOften, sendError } from '../http/respond.ts';
import { newMediaHandle } from '../ids.ts';
import type { Logger } from '../logger.ts';
import { ageBand, sizeBand } from '../monitoring/usage.ts';
import type { Usage } from '../monitoring/usage.ts';
import type { StorageGate } from '../quota/storage.ts';
import type { ErrorCode } from '../ops/errors.ts';
import { contentType, HEAD_BYTES, measure, settle, sniff, SNIFF_BYTES } from './sniff.ts';
import type { Detected } from './sniff.ts';
import { findOneTimeAddress, keepWaiting, ONE_TIME_PATH } from './one-time.ts';
import type { FoundAddress } from './one-time.ts';
import type { Pictures } from './pictures.ts';
import type { MediaStore, PendingFile } from './store.ts';
import { createTrackReader } from './tracks.ts';
import { boardFiles } from '../library/board.ts';
import { partName } from '../library/export.ts';
import { turnIn } from '../library/store.ts';
import * as uploads from '../library/uploads.ts';
import type { Place } from '../library/uploads.ts';
import { preparePart } from './export.ts';
import type { ExportAddress } from './one-time.ts';

export interface FileRoutesOptions {
  pool: pg.Pool;
  store: MediaStore;
  logger: Logger;
  usage: Usage;
  admitted: Admitted;
  /** Makes the small pictures of a file that has arrived. */
  pictures: Pick<Pictures, 'soon'>;
  /** Deletes stored files that no record needs any more, without anybody waiting for it. */
  removeFiles: (workspaceId: string, mediaIds: string[]) => void;
  /** Exact origins of the website, whose pages may send a person's files here. */
  browserOrigins: readonly string[];
  maxUploadBytes: number;
  /** An upload that sends nothing for this long is dropped. */
  idleTimeoutMs: number;
  /** Media handles being received by this process right now. The sweep leaves these alone. */
  active: Set<string>;
  /** How long a file that arrived waits to be saved. */
  abandonAfterMs: number;
  /** How much an account may store. Absent where the operator set no limit, and then nothing is asked. */
  storage?: StorageGate | undefined;
  /** How often a file that is still arriving keeps the addresses of its upload alive. Shorter only in tests. */
  keepWaitingEveryMs?: number;
}

/** How long the rest of a refused upload is still read, so that the refusal reaches the caller. */
const UNWANTED_BODY_GRACE_MS = 5_000;
const KEEP_WAITING_EVERY_MS = 60_000;
/** How much space is held at a time for a file that does not say how large it is. */
const UNKNOWN_SIZE_STEP = 64 * 1024 ** 2;
const SHA256_HEX = /^[0-9a-f]{64}$/;
const REFERENCE_ID = /^ref_[0-9a-hjkmnp-tv-z]{26}$/;

class Refused extends Error {
  readonly code: ErrorCode;

  constructor(code: ErrorCode) {
    super(code);
    this.code = code;
  }
}

/** Whatever the storage failed with, kept as the cause. Trying again later can help. */
class StorageFailure extends Error {}

export const fromStorage = <T>(work: Promise<T>): Promise<T> =>
  work.catch((error: unknown) => {
    throw new StorageFailure('storage failed', { cause: error });
  });

/** A saved file its storage no longer has is the one storage failure that trying again cannot help. */
export const codeOf = (error: unknown): 'service_unavailable' | 'internal' =>
  (error instanceof StorageFailure && diagnose(error).reason !== 'stored_file_missing') || isUnavailable(error) ? 'service_unavailable' : 'internal';

function allowed(res: Response, scope: string): Principal | null {
  const { principal } = contextOf(res);
  if (!principal) {
    sendError(res, 'unauthenticated');
    return null;
  }
  if (!principal.scopes.includes(scope)) {
    sendError(res, 'forbidden');
    return null;
  }
  return principal;
}

/**
 * Answers a request whose body is still arriving and is no longer wanted.
 *
 * The caller is busy sending and reads the answer only if the connection stays open long
 * enough: closing it at once resets the connection and the answer is lost, which looks to
 * the caller like a service that is down. So answer, keep taking what arrives for a short
 * while without keeping any of it, then hang up.
 */
export function refuseMidBody(req: Request, res: Response, code: ErrorCode | { waitSeconds: number }): void {
  if (typeof code === 'string') sendError(res, code);
  else sendCalledTooOften(res, code.waitSeconds);
  if (req.complete) return;
  req.resume();
  const hangUp = setTimeout(() => { req.destroy(); }, UNWANTED_BODY_GRACE_MS);
  hangUp.unref();
  req.once('close', () => { clearTimeout(hangUp); });
}

/** One inclusive byte range, `null` for the whole file, or `'unsatisfiable'`. Several ranges mean the whole file. */
export function parseRange(header: string | undefined, size: number): { start: number; end: number } | null | 'unsatisfiable' {
  if (header === undefined) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match) return header.trim().startsWith('bytes=') && header.includes(',') ? null : 'unsatisfiable';
  const [, first, last] = match;
  if (first === '' && last === '') return 'unsatisfiable';
  if (first === '') {
    const suffix = Number(last);
    if (suffix === 0) return 'unsatisfiable';
    return { start: Math.max(size - suffix, 0), end: size - 1 };
  }
  const start = Number(first);
  const end = last === '' ? size - 1 : Math.min(Number(last), size - 1);
  if (!Number.isSafeInteger(start) || start >= size || end < start) return 'unsatisfiable';
  return { start, end };
}

export interface StoredFile {
  mediaId: string;
  type: Detected;
  sizeBytes: number;
  /** Sent with the file, and with no refusal. */
  headers: Record<string, string>;
  /** Uses up a one-time address, just before the first byte. False when somebody else was first. */
  claim?: () => Promise<boolean>;
  /** Told how the sending of the whole file ended, or that it could not begin. */
  ended?: (ok: boolean) => void;
}

/** Whether the caller has this very file already. They were allowed to see it before this is asked. */
export function hasIt(req: Request, res: Response, tag: string): boolean {
  res.setHeader('ETag', tag);
  const fresh = req.fresh;
  // Not on a refusal, which may still follow.
  res.removeHeader('ETag');
  return fresh;
}

/** Sends a stored file, or the one byte range of it that was asked for. */
export async function sendStored(req: Request, res: Response, { store, logger }: Pick<FileRoutesOptions, 'store' | 'logger'>, workspaceId: string, file: StoredFile): Promise<void> {
  if (file.headers.ETag !== undefined && hasIt(req, res, file.headers.ETag)) {
    for (const [name, value] of Object.entries(file.headers)) res.setHeader(name, value);
    res.status(304).end();
    return;
  }
  const { sizeBytes: size, claim } = file;
  const range = parseRange(req.get('range'), size);
  const ended = (ok: boolean): void => { if (range === null && req.method !== 'HEAD') file.ended?.(ok); };
  res.setHeader('Accept-Ranges', 'bytes');
  if (range === 'unsatisfiable') {
    res.setHeader('Content-Range', `bytes */${size}`);
    sendError(res, 'range_not_satisfiable');
    return;
  }
  let body: Readable;
  try {
    body = await fromStorage(store.read(workspaceId, file.mediaId, range ?? undefined));
  } catch (error) {
    logger.error('files.download_failed', { requestId: contextOf(res).requestId, ...diagnose(error) }, error);
    ended(false);
    sendError(res, codeOf(error));
    return;
  }
  if (claim && req.method !== 'HEAD' && !(await claim().catch((error: unknown) => {
    body.destroy();
    throw error;
  }))) {
    body.destroy();
    res.removeHeader('Accept-Ranges');
    sendError(res, 'file_address_gone');
    return;
  }
  res.status(range ? 206 : 200);
  res.setHeader('Content-Type', contentType(file.type));
  res.setHeader('Content-Length', String(range ? range.end - range.start + 1 : size));
  if (range) res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${size}`);
  for (const [name, value] of Object.entries(file.headers)) res.setHeader(name, value);
  if (req.method === 'HEAD') {
    body.destroy();
    res.end();
    return;
  }
  // A failure after the headers went out cannot become an error body: the transfer is cut instead.
  // The storage failed if it is the first to fail; when the caller leaves, the response is gone by then.
  let storageFailed = false;
  body.once('error', (error) => {
    if (res.destroyed) return;
    storageFailed = true;
    logger.error('files.download_interrupted', { requestId: contextOf(res).requestId, ...diagnose(error) }, error);
  });
  // Sending a stream adds listeners of its own to the few this service has: eleven in all, one
  // more than Node takes for a leak by default. All of them end with this response.
  res.setMaxListeners(20);
  await pipeline(body, res).then(() => { ended(true); }, (error: unknown) => {
    ended(false);
    if (!storageFailed && !req.destroyed) logger.warn('files.download_interrupted', { requestId: contextOf(res).requestId, ...diagnose(error) });
    if (!res.writableEnded) res.destroy();
  });
}

/**
 * The file bridge: the only way bytes enter or leave. The first route takes the agent's
 * credential, like the operations do, and acts in its workspace only. The second takes a
 * one-time address (one-time.ts) in its place.
 *
 *   GET  /v1/files/references/{referenceId}    the file of a saved reference; supports Range
 *   PUT, GET /v1/files/once/{address}          one file of an upload, one download, or one part of an export
 *
 * The browser of a person sends files to such addresses too, from the website's origin. What it shows
 * comes from src/account/picture-routes.ts.
 *
 * An upload is recorded as `uploading` first and becomes `ready` only after the whole body
 * arrived, its size and SHA-256 matched what the client announced, and its content was
 * recognised as a supported format. Until then no operation will save it.
 */
export function createFileRoutes(options: FileRoutesOptions, authenticate: RequestHandler): Router {
  const { pool, store, logger, usage, storage } = options;
  const router = Router();

  /**
   * Removes the record of an upload that was refused or failed and keeps the reason with its name, for whoever
   * tries to save it. False when the file is complete after all, or when nobody can tell now: then its stored
   * file stays, and the handle on the cleanup list lets the sweep find out.
   */
  const discard = (workspaceId: string, mediaId: string, place: Place, code: ErrorCode | 'interrupted'): Promise<boolean> =>
    inWorkspace(pool, workspaceId, async (tx) => {
      // Of a file that is complete after all nothing is held any more: that ended with the same commit.
      await storage?.release(tx, mediaId);
      const dropped = await uploads.dropUnfinished(tx, place, mediaId, code);
      await keepWaiting(tx, place.uploadId);
      return dropped;
    }).catch((error: unknown) => {
      logger.warn('files.discard_failed', { ...diagnose(error) });
      return false;
    });

  /** `once` is the address that stands in for a credential. It is used up before the first byte is taken. `place` is what it is for. */
  const upload = async (req: Request, res: Response, once: FoundAddress, place: Place): Promise<void> => {
    const { principal } = once;
    /** Counts how the upload ended. */
    const count = (code: ErrorCode | 'interrupted' | null, bytes?: number, mediaType?: Detected['mediaType']): void => {
      usage.record('file_uploaded', { workspaceId: principal.workspaceId, ...(once.byPerson ? {} : { agentId: principal.id }) }, {
        ok: code === null,
        ...(code === null ? {} : { error_code: code }),
        ...(mediaType === undefined ? {} : { media_type: mediaType }),
        ...(bytes === undefined ? {} : { size_band: sizeBand(bytes) }),
      });
    };
    const announcedHash = req.get('x-content-sha256')?.toLowerCase();
    const lengthHeader = req.get('content-length');
    const announcedSize = lengthHeader === undefined ? undefined : Number(lengthHeader);
    /** Refused before the first byte: the address is still good, and the name says why nothing arrived. */
    const note = (code: ErrorCode): Promise<void> => inWorkspace(pool, principal.workspaceId, (tx) => uploads.notArrived(tx, place, null, code));
    // A plain curl command cannot say the hash. A body that was cut off still ends here as an interrupted request.
    if ((announcedHash !== undefined && !SHA256_HEX.test(announcedHash)) || announcedSize === 0 || (announcedSize !== undefined && !Number.isSafeInteger(announcedSize))) {
      count('invalid_request');
      await note('invalid_request');
      sendError(res, 'invalid_request');
      return;
    }
    if (announcedSize !== undefined && announcedSize > options.maxUploadBytes) {
      count('payload_too_large', announcedSize);
      await note('payload_too_large');
      refuseMidBody(req, res, 'payload_too_large');
      return;
    }
    const { workspaceId } = principal;
    const noRoom = await storage?.mayUpload(workspaceId, announcedSize ?? 1);
    if (noRoom) {
      count(noRoom, announcedSize);
      await note(noRoom);
      refuseMidBody(req, res, noRoom);
      return;
    }
    if (!(await once.claim())) {
      refuseMidBody(req, res, 'file_address_gone');
      return;
    }

    const mediaId = newMediaHandle();
    options.active.add(mediaId);
    // One command sends an upload file by file, so the others wait for this one.
    const keeping = setInterval(() => {
      void inWorkspace(pool, workspaceId, async (tx) => {
        await storage?.renew(tx, mediaId);
        await keepWaiting(tx, place.uploadId);
      }).catch((error: unknown) => { logger.warn('files.keep_waiting_failed', { ...diagnose(error) }); });
    }, options.keepWaitingEveryMs ?? KEEP_WAITING_EVERY_MS);
    let recorded = false;
    /** Up to here the file may grow without asking for more space. */
    let held = storage ? 0 : Infinity;
    const hold = async (tx: Tx, atLeast: number, upTo: number): Promise<void> => {
      const answer = await storage?.reserve(tx, mediaId, { atLeast, upTo });
      if (!answer) return;
      if ('refused' in answer) throw new Refused(answer.refused);
      held = answer.heldBytes;
    };
    let pending: PendingFile | undefined;
    /** True from the moment the store may hold the finished file. */
    let stored = false;
    let committed = false;

    const hash = createHash('sha256');
    const trackReader = createTrackReader();
    const head: Buffer[] = [];
    let headLength = 0;
    let received = 0;
    let detected: Detected | null | undefined;
    let idle: NodeJS.Timeout | undefined;
    const touch = (): void => {
      clearTimeout(idle);
      idle = setTimeout(() => { req.destroy(); }, options.idleTimeoutMs);
    };
    // The store can fail at any moment, also between two chunks, when nothing is waiting on it.
    // Remember the failure here, so the next write reports it instead of waiting for room
    // in a stream that will never have any.
    let storeFailure: Error | undefined;
    const storeChunk = (writable: Writable, chunk: Buffer): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        if (storeFailure || writable.destroyed) {
          reject(storeFailure ?? new ClassifiedError('storage_refused'));
          return;
        }
        // The callback runs when the chunk was taken, or with the failure: unlike 'drain', it always runs.
        writable.write(chunk, (error) => {
          if (error) reject(storeFailure ?? error);
          else resolve();
        });
      });

    try {
      // The handle goes on the cleanup list together with its row, so an upload that is never
      // finished or never saved can be found later whatever happens to this process or to the key.
      await inWorkspace(pool, workspaceId, async (tx) => {
        // The workspace first, then the storage of the person, then rows: decision 0028 says why, and nothing takes them in another order.
        // Somebody waiting for the workspace must hold nothing that a press needs, and whoever has it knows that it is still there to count for.
        if (!(await turnIn(tx))) throw new Refused('file_address_gone');
        // Before anything else is held, because it waits for the other uploads of the same person.
        await hold(tx, announcedSize ?? 1, announcedSize ?? UNKNOWN_SIZE_STEP);
        await tx.query("INSERT INTO model_me.media (workspace_id, id, status, created_by) VALUES (model_me.current_workspace(), $1, 'uploading', $2)", [mediaId, principal.id]);
        await tx.query('INSERT INTO model_me.media_cleanup (workspace_id, media_id) VALUES (model_me.current_workspace(), $1)', [mediaId]);
        await uploads.startArriving(tx, place, mediaId);
      });
      recorded = true;
      const file = await fromStorage(store.begin(workspaceId, mediaId));
      pending = file;
      const { writable } = file;
      writable.on('error', (error: Error) => { storeFailure ??= error; });
      touch();
      // Stopping early must not destroy the request: a refusal still has to be answered on it.
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        touch();
        received += chunk.length;
        if (received > options.maxUploadBytes) throw new Refused('payload_too_large');
        // Only a file that did not say how large it is, or that is larger than it said, gets here.
        if (received > held) {
          clearTimeout(idle);
          await inWorkspace(pool, workspaceId, async (tx) => {
            // The rest of a file whose workspace is gone need not be taken.
            if (!(await turnIn(tx))) throw new Refused('file_address_gone');
            await hold(tx, received, received + UNKNOWN_SIZE_STEP);
          });
          touch();
        }
        hash.update(chunk);
        trackReader.push(chunk);
        if (headLength < HEAD_BYTES) {
          const part = chunk.subarray(0, HEAD_BYTES - headLength);
          head.push(part);
          headLength += part.length;
        }
        if (detected === undefined && headLength >= SNIFF_BYTES) {
          detected = sniff(Buffer.concat(head));
          if (detected === null) throw new Refused('unsupported_file_type');
        }
        // Storage may take longer than a client is allowed to stay silent: only the client is timed.
        clearTimeout(idle);
        await fromStorage(storeChunk(writable, chunk));
        touch();
      }
      clearTimeout(idle);
      const start = Buffer.concat(head);
      detected ??= sniff(start);
      if (received === 0) throw new Refused('invalid_request');
      if (detected === null) throw new Refused('unsupported_file_type');
      const digest = hash.digest();
      if ((announcedSize !== undefined && announcedSize !== received) || (announcedHash !== undefined && digest.toString('hex') !== announcedHash)) throw new Refused('checksum_mismatch');
      // Judged last: the track list may be the end of the file, and a cut-off file is damaged, not unsupported.
      const settled = settle(detected, trackReader.tracks);
      if (settled === null) throw new Refused('unsupported_file_type');

      writable.end();
      await fromStorage(finished(writable));
      stored = true;
      await fromStorage(file.commit());
      committed = true;
      const measured = measure(start, settled, trackReader.tracks, received);
      const { mediaType, format } = settled;
      const saved = await inWorkspace(pool, workspaceId, async (tx) => {
        // A large file takes long. The workspace may be gone by now, and then its files are being deleted, whatever room there is.
        if (!(await turnIn(tx))) throw new Refused('file_address_gone');
        // An agent saves its files later. A person's is saved here, and the same file sent twice at once is one.
        if (once.byPerson) await uploads.oneOfThese(tx, digest);
        // The same order as at the start: the workspace, the storage, then rows.
        const full = await storage?.settle(tx, mediaId, received);
        if (full) throw new Refused(full);
        // An agent that was disconnected meanwhile leaves nothing behind, and neither does a person who signed out or was shut out.
        if (!(await once.still(tx))) throw new Refused('file_address_gone');
        // Sent twice at once: the one that was complete first is the one that can be saved.
        if (!(await uploads.arrived(tx, place, mediaId, options.abandonAfterMs))) throw new Refused('file_address_gone');
        await keepWaiting(tx, place.uploadId);
        await tx.query(
          `UPDATE model_me.media SET status = 'ready', media_type = $2, format = $3, size_bytes = $4, sha256 = $5, width = $6, height = $7, duration_ms = $8, picture = $9, completed_at = now()
            WHERE id = $1 AND status = 'uploading'`,
          [mediaId, mediaType, format, received, digest, measured.width, measured.height, measured.durationMs, mediaType === 'audio' ? 'none' : 'not_yet'],
        );
        if (!once.byPerson) return null;
        const { referenceId, spare } = await uploads.saveArrived(tx, place, mediaId, digest, principal.id);
        // As the board shows it, so that the page can show it without asking for the board again.
        return { spare, file: (await boardFiles(tx, [referenceId]))[0] };
      });
      storage?.arrived(workspaceId);
      // The transaction is committed: only now may a stored file go.
      if (saved?.spare === true) options.removeFiles(workspaceId, [mediaId]);
      else if (mediaType === 'image') options.pictures.soon(workspaceId, mediaId);
      count(null, received, mediaType);
      res.status(201).json(saved ? { alreadyThere: saved.spare, file: saved.file } : { mediaType, format, sizeBytes: received, ...measured });
    } catch (error) {
      clearTimeout(idle);
      await pending?.abort().catch(() => undefined);
      // A request destroyed before its body completed was abandoned; one destroyed after is just finished.
      const abandoned = res.headersSent || (req.destroyed && !req.complete);
      // A refusal is the caller's to fix and is not logged. A storage or database failure is
      // worth trying again later; anything else is a fault of ours.
      const code = error instanceof Refused ? error.code : codeOf(error);
      if (recorded) {
        // First the record, then the file: what a record still points at must stay.
        if (await discard(workspaceId, mediaId, place, abandoned ? 'interrupted' : code)) {
          const removed = !stored || (await store.remove(workspaceId, mediaId).then(() => true, () => false));
          // The storage may still finish a commit that failed, so its entry stays for the sweep, as it does when the file cannot be deleted.
          if (removed && stored === committed) await pool.query('DELETE FROM model_me.media_cleanup WHERE workspace_id = $1 AND media_id = $2', [workspaceId, mediaId]).catch(() => undefined);
        }
      } else if (error instanceof Refused) {
        // The last space went to another file in the moment before: there is no row yet, only the name.
        await note(error.code).catch(() => undefined);
      }
      if (abandoned) {
        // The client went away or stalled. There is nobody to answer.
        count('interrupted', received, detected?.mediaType);
        if (!res.writableEnded) res.destroy();
        return;
      }
      count(code, received, detected?.mediaType);
      if (!(error instanceof Refused)) logger.error('files.upload_failed', { requestId: contextOf(res).requestId, ...diagnose(storeFailure ?? error) }, storeFailure ?? error);
      refuseMidBody(req, res, code);
    } finally {
      clearInterval(keeping);
      options.active.delete(mediaId);
    }
  };

  /** With `once`, that address is used up just before the first byte is sent. Asking for the headers does not. */
  const download = async (req: Request, res: Response, once?: FoundAddress): Promise<void> => {
    const principal = allowed(res, 'library:read');
    if (!principal) return;
    const rawId: unknown = once ? (once.purpose.kind === 'download' ? once.purpose.referenceId : undefined) : req.params.referenceId;
    const referenceId = typeof rawId === 'string' ? rawId : '';
    const file = REFERENCE_ID.test(referenceId)
      ? await inWorkspace(pool, principal.workspaceId, async (tx) =>
          (await tx.query<{ id: string; media_type: Detected['mediaType']; format: Detected['format']; size_bytes: string; sha256: string; own: boolean; age_seconds: number }>(
            `SELECT m.id, m.media_type, m.format, m.size_bytes, encode(m.sha256, 'hex') AS sha256,
                    r.created_by = $2 AS own, extract(epoch FROM now() - r.created_at)::float8 AS age_seconds
               FROM model_me.refs r JOIN model_me.media m ON m.workspace_id = r.workspace_id AND m.id = r.media_id
              WHERE r.id = $1 AND m.status = 'ready'`,
            [referenceId, principal.id],
          )).rows[0],
        )
      : undefined;
    if (!file) {
      sendError(res, 'not_found');
      return;
    }
    await sendStored(req, res, { store, logger }, principal.workspaceId, {
      mediaId: file.id,
      type: { mediaType: file.media_type, format: file.format },
      sizeBytes: Number(file.size_bytes),
      headers: { 'Content-Disposition': `attachment; filename="${referenceId}.${file.format}"`, 'X-Content-SHA256': file.sha256 },
      ...(once ? { claim: once.claim } : {}),
      // Whole files only: a player or a resumed transfer asks for many ranges of one file.
      ended: (ok) => {
        usage.record('file_downloaded', { workspaceId: principal.workspaceId, agentId: principal.id }, {
          ok,
          media_type: file.media_type,
          saved_by: file.own ? 'same_agent' : 'another_agent',
          saved_age: ageBand(file.age_seconds),
        });
      },
    });
  };

  /**
   * One part of an export. Whatever can be known beforehand is found out before the address is used
   * up: afterwards the only way to say that something went wrong is to cut the transfer. It is not
   * counted as a download: that shows whether saved characters are used again.
   */
  const exportPart = async (req: Request, res: Response, once: FoundAddress, address: ExportAddress): Promise<void> => {
    if (!allowed(res, 'library:read')) return;
    res.setHeader('Content-Type', 'application/x-tar');
    res.setHeader('Content-Disposition', `attachment; filename="${partName(address.part, address.parts)}"`);
    if (req.method === 'HEAD') {
      res.end();
      return;
    }
    const refuse = (code: ErrorCode): void => {
      res.removeHeader('Content-Type');
      res.removeHeader('Content-Disposition');
      sendError(res, code);
    };
    if (!(await store.usable())) {
      refuse('service_unavailable');
      return;
    }
    const { length, bytes } = await preparePart({ pool, store }, once, address);
    if (!(await once.claim())) {
      refuse('file_address_gone');
      return;
    }
    res.setHeader('Content-Length', String(length));
    res.setMaxListeners(20);
    await pipeline(bytes, res).catch((error: unknown) => {
      if (!req.destroyed) logger.error('files.export_interrupted', { requestId: contextOf(res).requestId, ...diagnose(error) }, error);
      if (!res.writableEnded) res.destroy();
    });
  };

  router
    .route('/v1/files/references/:referenceId')
    .get(authenticate, (req, res) => download(req, res))
    .all((_req, res) => {
      res.setHeader('Allow', 'GET, HEAD');
      sendError(res, 'method_not_allowed');
    });
  router.all(`${ONE_TIME_PATH}/:address`, async (req, res) => {
    if (answeredPreflight(req, res, options.browserOrigins)) return;
    const { overLimit } = contextOf(res);
    const { address } = req.params;
    const known = overLimit(address);
    const once = known > 0 ? undefined : await findOneTimeAddress(pool, address, options.admitted);
    // It counts as a call of the agent it was given to. Refused here, it is not used up. A person is no loop.
    const waitSeconds = once && !once.byPerson ? overLimit(address, once.principal) : known;
    if (waitSeconds > 0) {
      refuseMidBody(req, res, { waitSeconds });
      return;
    }
    // The same answer for every address that does not work, so that nothing is learnt by trying.
    if (!once) {
      refuseMidBody(req, res, 'file_address_gone');
      return;
    }
    const { purpose } = once;
    const methods = purpose.kind === 'upload' ? ['PUT', 'POST'] : ['GET', 'HEAD'];
    if (!methods.includes(req.method)) {
      res.setHeader('Allow', methods.join(', '));
      refuseMidBody(req, res, 'method_not_allowed');
      return;
    }
    contextOf(res).principal = once.principal;
    await (purpose.kind === 'upload' ? upload(req, res, once, purpose) : purpose.kind === 'download' ? download(req, res, once) : exportPart(req, res, once, purpose));
  });
  return router;
}

/**
 * Lets the website's own pages send a file to an address and read the answer. It grants nothing: the address
 * does. Cookies are never allowed, and a preflight, for which this is true, learns nothing about the address.
 */
function answeredPreflight(req: Request, res: Response, browserOrigins: readonly string[]): boolean {
  const { origin } = req.headers;
  res.vary('Origin');
  if (origin === undefined || !browserOrigins.includes(origin)) return false;
  res.setHeader('Access-Control-Allow-Origin', origin);
  if (req.method !== 'OPTIONS' || req.headers['access-control-request-method'] === undefined) return false;
  res.setHeader('Access-Control-Allow-Methods', 'PUT');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.status(204).end();
  return true;
}

/** Entries of the cleanup list handled by one sweep. The next sweep continues. */
const SWEEP_BATCH = 500;

/**
 * Removes uploads nobody finished or saved, once they are older than `olderThanMs`: rows
 * still `uploading`, and files that became `ready` but were never saved as a reference.
 *
 * The work is found on the cleanup list (`model_me.media_cleanup`), which holds only ids and
 * does not depend on a workspace still having an agent key. Each entry is then handled
 * inside its own workspace, like any other access to it. The order matters: the row goes
 * first, so the handle can no longer be saved; then the stored file; and only when the file
 * is gone is the entry taken off the list. If deleting the file fails, the entry stays and
 * a later sweep tries again.
 *
 * The files of a removal are on the same list with a time long past, so the next sweep takes them,
 * however long an abandoned upload is kept.
 */
export async function sweepAbandonedUploads(options: Pick<FileRoutesOptions, 'pool' | 'store' | 'logger' | 'active'> & { olderThanMs: number }): Promise<number> {
  const { pool, store, logger } = options;
  let removed = 0;
  let incomplete = 0;
  let lastFailure: unknown;
  try {
    const due = await pool.query<{ workspace_id: string; media_id: string; listed_at: string }>(
      `SELECT workspace_id, media_id, created_at::text AS listed_at FROM model_me.media_cleanup
        WHERE created_at < now() - ($1::bigint * interval '1 millisecond') AND media_id <> ALL($2::text[])
        ORDER BY created_at LIMIT ${SWEEP_BATCH}`,
      [options.olderThanMs, [...options.active]],
    );
    for (const { workspace_id: workspaceId, media_id: mediaId, listed_at: listedAt } of due.rows) {
      try {
        const saved = await inWorkspace(pool, workspaceId, async (tx) => {
          if (((await tx.query('SELECT 1 FROM model_me.refs WHERE media_id = $1', [mediaId])).rowCount ?? 0) > 0) return true;
          // A save racing with this fails one of the two on the reference's foreign key; either way nothing is lost.
          await tx.query('DELETE FROM model_me.media WHERE id = $1', [mediaId]);
          return false;
        });
        if (!saved) {
          await store.remove(workspaceId, mediaId);
          removed += 1;
        }
        // Only the entry that was read: a removal may have written a new one for the same file since.
        await pool.query('DELETE FROM model_me.media_cleanup WHERE workspace_id = $1 AND media_id = $2 AND created_at = $3::timestamptz', [workspaceId, mediaId, listedAt]);
      } catch (error) {
        incomplete += 1;
        lastFailure = error;
      }
    }
    if (incomplete > 0) logger.warn('files.cleanup_incomplete', { count: incomplete, ...diagnose(lastFailure) });
    removed += await store.sweep(options.olderThanMs, options.active);
    if (removed > 0) logger.info('files.abandoned_uploads_removed', { count: removed });
  } catch (error) {
    logger.error('files.sweep_failed', { ...diagnose(error) }, error);
  }
  return removed;
}
