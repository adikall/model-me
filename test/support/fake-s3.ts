import { createHash } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeS3 {
  endpoint: string;
  /** The size of every part body received, in the order sent. */
  partSizes: number[];
  /** Whole objects stored with a single PUT. */
  singlePuts: number[];
  /** What a completed upload adds up to. */
  completed: Buffer | undefined;
  aborted: number;
  requests: string[];
  /** Whole files kept, by path. */
  objects: Map<string, Buffer>;
  /** Unfinished uploads the bucket lists, all started two days ago. */
  unfinished: string[];
  withdrawn: string[];
  /** The keys of deleted objects. */
  removed: string[];
  /** Nothing fails any more. */
  recover(): void;
  /** Makes the next matching requests fail. `after` lets that many matching requests through first. */
  fail(match: (method: string, query: URLSearchParams) => boolean, options?: { status?: number; after?: number; delayMs?: number; code?: string }): void;
  close(): Promise<void>;
}

/**
 * The few S3 calls the object store makes, answered in memory by a loopback server. It checks
 * no signature: its job is to record exactly what was sent, which a real gateway does not show,
 * and to fail on demand.
 */
export async function startFakeS3(): Promise<FakeS3> {
  const parts = new Map<number, Buffer>();
  const objects = new Map<string, Buffer>();
  let failure: { match: (method: string, query: URLSearchParams) => boolean; status: number; after: number; delayMs: number; code: string } | undefined;
  const state: FakeS3 = {
    endpoint: '',
    partSizes: [],
    singlePuts: [],
    completed: undefined,
    aborted: 0,
    requests: [],
    objects,
    unfinished: [],
    withdrawn: [],
    removed: [],
    fail: (match, options = {}) => { failure = { match, status: options.status ?? 503, after: options.after ?? 0, delayMs: options.delayMs ?? 0, code: options.code ?? 'ServiceUnavailable' }; },
    recover: () => { failure = undefined; },
    close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => { resolve(); }); }),
  };
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake');
    const query = url.searchParams;
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const method = req.method ?? '';
      state.requests.push(`${method} ${[...query.keys()].sort().join(',')}`);
      const answer = (status: number, text = '', headers: Record<string, string> = {}): void => { res.writeHead(status, headers).end(text); };
      if (failure?.match(method, query)) {
        if (failure.after > 0) failure.after -= 1;
        else {
          const { status, delayMs, code } = failure;
          setTimeout(() => { answer(status, `<Error><Code>${code}</Code><Message>storage-text-sentinel</Message></Error>`); }, delayMs);
          return;
        }
      }
      if (method === 'HEAD') answer(200);
      else if (method === 'POST' && query.has('uploads')) answer(200, '<InitiateMultipartUploadResult><UploadId>upload-1</UploadId></InitiateMultipartUploadResult>');
      else if (method === 'PUT' && query.has('partNumber')) {
        state.partSizes.push(body.length);
        parts.set(Number(query.get('partNumber')), body);
        answer(200, '', { etag: `"${createHash('md5').update(body).digest('hex')}"` });
      } else if (method === 'POST' && query.has('uploadId')) {
        const numbers = [...body.toString('utf8').matchAll(/<PartNumber>(\d+)<\/PartNumber>/g)].map((match) => Number(match[1]));
        state.completed = Buffer.concat(numbers.map((number) => parts.get(number) ?? Buffer.alloc(0)));
        answer(200, '<CompleteMultipartUploadResult></CompleteMultipartUploadResult>');
      } else if (method === 'PUT') {
        state.singlePuts.push(body.length);
        state.completed = body;
        objects.set(url.pathname, body);
        answer(200);
      } else if (method === 'DELETE' && query.has('uploadId')) {
        state.aborted += 1;
        state.withdrawn.push(url.pathname.split('/').slice(2).join('/'));
        parts.clear();
        answer(204);
      } else if (method === 'DELETE') {
        state.removed.push(url.pathname.split('/').slice(2).join('/'));
        objects.delete(url.pathname);
        answer(204);
      } else if (method === 'GET' && objects.has(url.pathname)) res.writeHead(200).end(objects.get(url.pathname));
      else if (method === 'GET' && query.has('uploads')) answer(200, `<ListMultipartUploadsResult><IsTruncated>false</IsTruncated>${state.unfinished.map((key) => `<Upload><Key>${key}</Key><UploadId>u</UploadId><Initiated>${new Date(Date.now() - 2 * 86_400_000).toISOString()}</Initiated></Upload>`).join('')}</ListMultipartUploadsResult>`);
      else if (method === 'GET' && query.get('list-type') === '2') answer(200, `<ListBucketResult><IsTruncated>false</IsTruncated>${[...objects].map(([path, item]) => `<Contents><Key>${path.split('/').slice(2).join('/')}</Key><Size>${item.length}</Size></Contents>`).join('')}</ListBucketResult>`);
      else if (method === 'GET' && query.size === 0) answer(404, '<Error><Code>NoSuchKey</Code></Error>');
      else answer(400);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  state.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return state;
}
