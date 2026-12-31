import { createHash, createHmac } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { Writable } from 'node:stream';
import type { Readable } from 'node:stream';
import { ClassifiedError } from '../diagnostics.ts';
import { MEDIA_KEY, namesOf, safe, WORKSPACE_KEY } from './store.ts';
import type { MediaStore, PendingFile } from './store.ts';

export interface S3StoreOptions {
  /** The storage endpoint, e.g. https://<account>.r2.cloudflarestorage.com. No path. */
  endpoint: string;
  bucket: string;
  /** Cloudflare R2 uses "auto". */
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The exact size of every part but the last. At least 5 MiB, the S3 minimum. */
  partSizeBytes?: number;
  /** A request that makes no progress for this long is dropped. */
  idleTimeoutMs?: number;
}

export interface S3Response {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}

const EMPTY_SHA256 = createHash('sha256').update('').digest('hex');
const OBJECT_KEY = new RegExp(`^${WORKSPACE_KEY}/(${MEDIA_KEY})$`);
const MIN_PART_BYTES = 5 * 1024 * 1024;
const DEFAULT_PART_BYTES = 8 * 1024 * 1024;
/** Pages of unfinished uploads examined in one sweep. The next sweep continues. */
const MAX_SWEEP_PAGES = 20;

const rfc3986 = (value: string): string => encodeURIComponent(value).replace(/[!'()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);
const hmac = (key: Buffer | string, data: string): Buffer => createHmac('sha256', key).update(data).digest();

/** The text between the first `<tag>` and `</tag>`, decoded. Enough for the flat answers S3 gives. */
function xmlText(xml: string, tag: string): string | undefined {
  const match = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml);
  return match?.[1]?.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/**
 * A small client for the handful of S3 calls the store needs, signed with AWS Signature
 * Version 4 in the Authorization header. It talks to exactly one endpoint, the one the
 * operator configured, and never produces a presigned address: there is no way to obtain a
 * link to an object from this code.
 */
export function createS3Client(options: S3StoreOptions) {
  const endpoint = new URL(options.endpoint);
  if (endpoint.pathname !== '/' || endpoint.search !== '' || endpoint.username !== '') throw new Error('invalid endpoint');
  const transport = endpoint.protocol === 'https:' ? https : http;
  const idleTimeoutMs = options.idleTimeoutMs ?? 60_000;
  const bucket = options.bucket;

  const signedHeaders = (method: string, path: string, query: Record<string, string>, payloadHash: string, extra: Record<string, string>): { headers: Record<string, string>; search: string } => {
    const now = new Date().toISOString().replace(/[-:]|\.\d{3}/g, ''); // 20261223T101500Z
    const date = now.slice(0, 8);
    const headers: Record<string, string> = { ...extra, host: endpoint.host, 'x-amz-content-sha256': payloadHash, 'x-amz-date': now };
    const names = Object.keys(headers).map((name) => name.toLowerCase()).sort();
    const search = Object.keys(query).sort().map((name) => `${rfc3986(name)}=${rfc3986(query[name] ?? '')}`).join('&');
    const canonical = [method, path, search, ...names.map((name) => `${name}:${(headers[name] ?? '').trim()}`), '', names.join(';'), payloadHash].join('\n');
    const scope = `${date}/${options.region}/s3/aws4_request`;
    const toSign = ['AWS4-HMAC-SHA256', now, scope, createHash('sha256').update(canonical).digest('hex')].join('\n');
    const key = hmac(hmac(hmac(hmac(`AWS4${options.secretAccessKey}`, date), options.region), 's3'), 'aws4_request');
    headers.authorization = `AWS4-HMAC-SHA256 Credential=${options.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${hmac(key, toSign).toString('hex')}`;
    return { headers, search };
  };

  /** Sends one request. `key` is the object key inside the bucket, already made of safe characters. */
  const open = (method: string, key: string, query: Record<string, string>, body: Buffer | undefined, extra: Record<string, string> = {}, signal?: AbortSignal): Promise<http.IncomingMessage> => {
    const path = `/${bucket}${key === '' ? '' : `/${key}`}`;
    const payloadHash = body === undefined ? EMPTY_SHA256 : createHash('sha256').update(body).digest('hex');
    const { headers, search } = signedHeaders(method, path, query, payloadHash, body === undefined ? extra : { ...extra, 'content-length': String(body.length) });
    return new Promise<http.IncomingMessage>((resolve, reject) => {
      const request = transport.request(
        { protocol: endpoint.protocol, hostname: endpoint.hostname, port: endpoint.port === '' ? undefined : Number(endpoint.port), method, path: search === '' ? path : `${path}?${search}`, headers, timeout: idleTimeoutMs, signal },
        resolve,
      );
      request.on('timeout', () => { request.destroy(new ClassifiedError('storage_timeout')); });
      request.on('error', reject);
      request.end(body);
    });
  };

  const send = async (method: string, key: string, query: Record<string, string> = {}, body?: Buffer, extra: Record<string, string> = {}, signal?: AbortSignal): Promise<S3Response> => {
    const response = await open(method, key, query, body, extra, signal);
    const chunks: Buffer[] = [];
    for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk);
    return { status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks) };
  };

  return { open, send };
}

/** The start of a refusal's body: enough for its error code, however much is sent. */
async function textOf(response: http.IncomingMessage): Promise<string> {
  let text = '';
  for await (const chunk of response as AsyncIterable<Buffer>) {
    text += chunk.toString('utf8');
    if (text.length > 16_384) break;
  }
  return text;
}

/** A storage refusal, reduced to something safe to log: the storage service's own text is never passed on. */
function refused(): Error {
  return new ClassifiedError('storage_refused');
}

/**
 * Files in a private S3-compatible bucket (Cloudflare R2 for the hosted installation), as
 * objects named `<workspace>/<media handle>`.
 *
 * Every byte still passes through this service, in both directions, under the same checks as
 * the local store: the bucket needs no public access and no link to an object is ever made.
 * A file is sent as a multipart upload that is completed only by `commit`, so an upload that
 * is interrupted or refused never becomes an object; `abort` withdraws it, and `sweep`
 * withdraws the ones a crashed process left behind. Files smaller than one part are held in
 * memory and stored with a single request at `commit`.
 */
export function createS3MediaStore(options: S3StoreOptions): MediaStore {
  const client = createS3Client(options);
  const partSize = Math.max(options.partSizeBytes ?? DEFAULT_PART_BYTES, MIN_PART_BYTES);
  const keyOf = (workspaceId: string, mediaId: string): string => `${safe(workspaceId)}/${safe(mediaId)}`;

  const expect = (response: S3Response, ...statuses: number[]): S3Response => {
    if (!statuses.includes(response.status)) throw refused();
    return response;
  };

  return {
    usable: async (signal) => {
      try {
        return (await client.send('HEAD', '', {}, undefined, {}, signal)).status === 200;
      } catch {
        return false;
      }
    },

    begin: (workspaceId, mediaId): Promise<PendingFile> => {
      const key = keyOf(workspaceId, mediaId);
      let uploadId: string | undefined;
      const etags: string[] = [];
      let buffered: Buffer[] = [];
      let bufferedBytes = 0;
      let settled = false;

      /**
       * Takes the next part off the front of what is buffered. Every part but the last is
       * exactly `partSize` bytes, whatever sizes the chunks arrived in: Cloudflare R2 refuses
       * to complete an upload whose parts differ. What is left over waits for the next part,
       * so at most one part and one chunk are ever held in memory.
       */
      const takePart = (bytes: number): Buffer => {
        const all = buffered.length === 1 && buffered[0] ? buffered[0] : Buffer.concat(buffered);
        const rest = all.subarray(bytes);
        buffered = rest.length > 0 ? [rest] : [];
        bufferedBytes = rest.length;
        return all.subarray(0, bytes);
      };

      const sendPart = async (body: Buffer): Promise<void> => {
        if (uploadId === undefined) {
          const started = expect(await client.send('POST', key, { uploads: '' }, undefined, { 'content-type': 'application/octet-stream' }), 200);
          uploadId = xmlText(started.body.toString('utf8'), 'UploadId');
          if (uploadId === undefined) throw refused();
        }
        const part = expect(await client.send('PUT', key, { partNumber: String(etags.length + 1), uploadId }, body), 200);
        const etag = part.headers.etag;
        if (typeof etag !== 'string') throw refused();
        etags.push(etag);
      };

      const sendFullParts = async (): Promise<void> => {
        while (bufferedBytes >= partSize) await sendPart(takePart(partSize));
      };

      const writable = new Writable({
        highWaterMark: 1024 * 1024,
        write(chunk: Buffer, _encoding, done) {
          buffered.push(chunk);
          bufferedBytes += chunk.length;
          if (bufferedBytes < partSize) {
            done();
            return;
          }
          sendFullParts().then(() => { done(); }, (error: unknown) => { done(error instanceof Error ? error : refused()); });
        },
        final(done) {
          // A file that never filled one part is stored whole at commit. Otherwise send what is left as the last part.
          if (uploadId === undefined || bufferedBytes === 0) {
            done();
            return;
          }
          sendPart(takePart(bufferedBytes)).then(() => { done(); }, (error: unknown) => { done(error instanceof Error ? error : refused()); });
        },
      });

      const withdraw = async (): Promise<void> => {
        if (uploadId !== undefined) await client.send('DELETE', key, { uploadId }).catch(() => undefined);
        buffered = [];
        bufferedBytes = 0;
      };

      return Promise.resolve({
        writable,
        commit: async () => {
          try {
            if (uploadId === undefined) {
              expect(await client.send('PUT', key, {}, Buffer.concat(buffered), { 'content-type': 'application/octet-stream' }), 200);
            } else {
              const parts = etags.map((etag, index) => `<Part><PartNumber>${index + 1}</PartNumber><ETag>${etag.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</ETag></Part>`).join('');
              const completed = expect(await client.send('POST', key, { uploadId }, Buffer.from(`<CompleteMultipartUpload>${parts}</CompleteMultipartUpload>`), { 'content-type': 'application/xml' }), 200);
              // This call can answer 200 and still report a failure in its body.
              if (/<Error>/.test(completed.body.toString('utf8'))) throw refused();
            }
            buffered = [];
            settled = true;
          } catch (error) {
            await withdraw();
            settled = true;
            throw error;
          }
        },
        abort: async () => {
          if (settled) return;
          settled = true;
          writable.destroy();
          await withdraw();
        },
      });
    },

    read: async (workspaceId, mediaId, range): Promise<Readable> => {
      const response = await client.open('GET', keyOf(workspaceId, mediaId), {}, undefined, range ? { range: `bytes=${range.start}-${range.end}` } : {});
      // Fails here, before any response header of ours is written, when the object is not there.
      if (response.statusCode !== (range ? 206 : 200)) {
        const text = await textOf(response).catch(() => '');
        // A bucket that is not there is a setting to repair; a file that is not there is gone.
        throw response.statusCode === 404 && xmlText(text, 'Code') !== 'NoSuchBucket' ? new ClassifiedError('stored_file_missing') : refused();
      }
      return response;
    },

    remove: async (workspaceId, mediaId) => {
      const answers = await Promise.all(namesOf(mediaId).map((name) => client.send('DELETE', keyOf(workspaceId, name))));
      for (const response of answers) {
        // Only the bucket itself can say that a file is not there. Any other 404 is about the bucket or the address.
        if (response.status === 404 && xmlText(response.body.toString('utf8'), 'Code') === 'NoSuchKey') continue;
        expect(response, 204, 200);
      }
    },

    sweep: async (olderThanMs, active) => {
      let removed = 0;
      let marker: { key: string; uploadId: string } | undefined;
      for (let page = 0; page < MAX_SWEEP_PAGES; page += 1) {
        const query: Record<string, string> = { uploads: '', 'max-uploads': '1000' };
        if (marker) Object.assign(query, { 'key-marker': marker.key, 'upload-id-marker': marker.uploadId });
        const listed = expect(await client.send('GET', '', query), 200).body.toString('utf8');
        for (const [, upload] of listed.matchAll(/<Upload>([\s\S]*?)<\/Upload>/g)) {
          const key = xmlText(upload ?? '', 'Key');
          const uploadId = xmlText(upload ?? '', 'UploadId');
          const initiated = Date.parse(xmlText(upload ?? '', 'Initiated') ?? '');
          // Only uploads this service started, `<workspace>/<media handle>`, and none it is still receiving.
          const mediaId = OBJECT_KEY.exec(key ?? '')?.[1];
          if (key === undefined || uploadId === undefined || mediaId === undefined || active.has(mediaId)) continue;
          if (Number.isNaN(initiated) || Date.now() - initiated <= olderThanMs) continue;
          const withdrawn = await client.send('DELETE', key, { uploadId });
          if (withdrawn.status === 204 || withdrawn.status === 200) removed += 1;
        }
        const nextKey = xmlText(listed, 'NextKeyMarker');
        const nextUpload = xmlText(listed, 'NextUploadIdMarker');
        if (xmlText(listed, 'IsTruncated') !== 'true' || !nextKey || !nextUpload) break;
        marker = { key: nextKey, uploadId: nextUpload };
      }
      return removed;
    },
  };
}
