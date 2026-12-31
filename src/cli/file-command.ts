import { createHash, randomUUID } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { open, readFile, rename, stat, unlink } from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { pipeline } from 'node:stream/promises';

/**
 * The Model Me file command: files in and out of a library, for an agent that has a key.
 *
 *   model-me-file upload <path>...                  prints the upload id to give to reference_save
 *   model-me-file download <referenceId> <path>     writes the file of a saved reference
 *
 * It talks to one address only, the Model Me service the operator configured, and it takes
 * the agent key from the environment or from a private configuration file: never from the
 * command line, where other users of the machine and shell history could see it. It uses
 * nothing but Node's standard library, so it runs from a checkout without installing anything.
 */
const USAGE = [
  'usage: model-me-file upload <path>... [--to <upload id>]',
  '       model-me-file download <referenceId> <path> [--force]',
  '',
  'upload sends up to 20 files, prints a line for each that arrived, and last the upload id.',
  'With --to a file that failed is sent again to the same upload.',
  '',
  'Settings come from the environment, or from a private configuration file:',
  '  MODEL_ME_URL   the service address, for example http://127.0.0.1:8787',
  '  MODEL_ME_KEY   the agent key',
  '  MODEL_ME_CONFIG   path of a JSON file {"url": "...", "key": "..."} readable only by you',
  '                    (default: ~/.config/model-me/config.json)',
  'The key is never accepted as an argument.',
].join('\n');

export interface FileCommandIo {
  env: NodeJS.ProcessEnv;
  out: (line: string) => void;
  err: (line: string) => void;
  /** Ends a transfer that made no progress for this long. */
  stallTimeoutMs?: number;
}

/** Longer than the service may be silent while it finishes storing a large file. */
const STALL_TIMEOUT_MS = 10 * 60_000;

class Failure extends Error {}

const stalled = (): Failure =>
  new Failure('The transfer stopped making progress and was ended. Trying again is safe: run the same command once more.');
const localProblem = (): Failure =>
  new Failure('Could not write to that local path. Check that the folder exists, that you may write to it and that the disk is not full. The service is not the problem.');
const alreadyThere = (): Failure => new Failure('A file already exists at that path. Choose another path or add --force.');

interface Settings { url: URL; key: string }

async function loadSettings(env: NodeJS.ProcessEnv): Promise<Settings> {
  let url = env.MODEL_ME_URL?.trim();
  let key = env.MODEL_ME_KEY?.trim();
  if (!url || !key) {
    const path = env.MODEL_ME_CONFIG?.trim() || join(homedir(), '.config', 'model-me', 'config.json');
    const info = await stat(path).catch(() => null);
    if (info) {
      if (process.platform !== 'win32' && (info.mode & 0o077) !== 0) {
        throw new Failure('The configuration file can be read by other users. Make it private first: chmod 600 <file>');
      }
      let parsed: { url?: unknown; key?: unknown };
      try {
        parsed = JSON.parse(await readFile(path, 'utf8')) as { url?: unknown; key?: unknown };
      } catch {
        throw new Failure('The configuration file is not valid JSON. It should look like {"url": "...", "key": "..."}.');
      }
      if (!url && typeof parsed.url === 'string') url = parsed.url.trim();
      if (!key && typeof parsed.key === 'string') key = parsed.key.trim();
    }
  }
  if (!url) throw new Failure('No service address. Set MODEL_ME_URL or put "url" in the configuration file.');
  if (!key) throw new Failure('No agent key. Set MODEL_ME_KEY or put "key" in the configuration file. Do not pass it as an argument.');
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Failure('MODEL_ME_URL is not a valid address.');
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') throw new Failure('MODEL_ME_URL must start with http:// or https://');
  return { url: parsedUrl, key };
}

function request(settings: Settings, method: string, path: string, headers: Record<string, string | number>, io: FileCommandIo): http.ClientRequest {
  const client = settings.url.protocol === 'https:' ? https : http;
  const outgoing = client.request(new URL(path, settings.url), { method, headers });
  // Counts only time without a byte moving in either direction.
  outgoing.setTimeout(io.stallTimeoutMs ?? STALL_TIMEOUT_MS, () => { outgoing.destroy(stalled()); });
  return outgoing;
}

async function bodyOf(response: http.IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of response as AsyncIterable<Buffer>) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

/** The service's own words for a refusal: its error code and fixed message. */
async function refusal(response: http.IncomingMessage): Promise<Failure> {
  const text = await bodyOf(response).catch(() => '');
  try {
    const { error } = JSON.parse(text) as { error?: { code?: unknown; message?: unknown; issues?: { message?: unknown }[]; nextStep?: unknown } };
    if (typeof error?.code === 'string' && typeof error.message === 'string') {
      const issues = (error.issues ?? []).flatMap(({ message }) => (typeof message === 'string' ? [message] : []));
      return new Failure([`${error.code}: ${error.message}`, ...issues, ...(typeof error.nextStep === 'string' ? [error.nextStep] : [])].join(' '));
    }
  } catch {
    // fall through
  }
  return new Failure(`The service answered HTTP ${response.statusCode ?? 0}.`);
}

/** Why a transfer broke off: this command's own words when it ended it, otherwise the connection. */
function broken(error: unknown, settings: Settings): Failure {
  if (error instanceof Failure) return error;
  return new Failure(`Could not complete the transfer with Model Me at ${settings.url.origin}. Check the address and that the service is running, then try again.`);
}

interface Prepared { upload: string; files: { name: string; url: string }[] }

/** The same operation every agent calls. Answers the upload id and an address for each name. */
async function prepare(settings: Settings, names: string[], upload: string | undefined, io: FileCommandIo): Promise<Prepared> {
  const body = Buffer.from(JSON.stringify({ fileNames: names, ...(upload === undefined ? {} : { upload }) }));
  const outgoing = request(settings, 'POST', '/v1/ops/upload_prepare', { 'content-type': 'application/json', 'content-length': body.length, authorization: `Bearer ${settings.key}` }, io);
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    outgoing.on('response', resolve);
    outgoing.on('error', reject);
    outgoing.end(body);
  }).catch((error: unknown) => {
    throw broken(error, settings);
  });
  if (response.statusCode !== 200) throw await refusal(response);
  return (JSON.parse(await bodyOf(response)) as { result: Prepared }).result;
}

/** Sends one file to its one-time address, which stands in for the key. */
async function send(settings: Settings, path: string, address: string, io: FileCommandIo): Promise<void> {
  const info = await stat(path).catch(() => null);
  if (!info?.isFile()) throw new Failure('No such file to upload.');
  // Hashed before sending, so the service can refuse a transfer that was damaged or cut short.
  const hash = createHash('sha256');
  await pipeline(createReadStream(path), hash);
  // Only the path of the address counts: this command talks to the configured service and to nobody else.
  const outgoing = request(settings, 'PUT', new URL(address).pathname, {
    'content-type': 'application/octet-stream',
    'content-length': info.size,
    'x-content-sha256': hash.digest('hex'),
  }, io);
  const answered = new Promise<http.IncomingMessage>((resolve, reject) => {
    outgoing.on('response', resolve);
    outgoing.on('error', reject);
  });
  // If the service refuses early it answers and stops reading; the answer matters, not the broken pipe.
  const sent = pipeline(createReadStream(path), outgoing).catch(() => undefined);
  let response: http.IncomingMessage;
  try {
    response = await answered;
  } catch (error) {
    throw broken(error, settings);
  }
  if (response.statusCode !== 201) {
    // Refused, possibly before the whole file was sent. Read why, then stop sending the rest.
    const failure = await refusal(response);
    outgoing.destroy();
    await sent;
    throw failure;
  }
  await sent;
  await bodyOf(response);
}

/** One file after the other. One that fails is named and does not stop the others. Answers how many failed. */
async function upload(settings: Settings, paths: string[], earlier: string | undefined, io: FileCommandIo): Promise<number> {
  const failed = (path: string, why: string): void => { io.err(`model-me-file: ${basename(path)}: ${why}`); };
  const there: string[] = [];
  for (const path of paths) {
    const info = await stat(path).catch(() => null);
    if (!info?.isFile()) failed(path, 'No such file to upload.');
    else if (info.size === 0) failed(path, 'The file is empty.');
    else there.push(path);
  }
  if (there.length === 0) return paths.length;
  const prepared = await prepare(settings, there.map((path) => basename(path)), earlier, io);
  let arrived = 0;
  for (const [index, path] of there.entries()) {
    try {
      await send(settings, path, prepared.files[index]?.url ?? '', io);
      arrived += 1;
      io.out(`arrived ${basename(path)}`);
    } catch (error) {
      failed(path, error instanceof Failure ? error.message : 'The transfer failed unexpectedly.');
    }
  }
  io.out(`upload ${prepared.upload}`);
  return paths.length - arrived;
}

async function download(settings: Settings, referenceId: string, path: string, force: boolean, io: FileCommandIo): Promise<void> {
  if (!/^ref_[0-9a-z]{26}$/.test(referenceId)) throw new Failure('That is not a reference id. It looks like ref_ followed by 26 letters and digits.');
  if (!force && (await stat(path).catch(() => null))) throw alreadyThere();
  const outgoing = request(settings, 'GET', `/v1/files/references/${referenceId}`, { authorization: `Bearer ${settings.key}` }, io);
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    outgoing.on('response', resolve);
    outgoing.on('error', reject);
    outgoing.end();
  }).catch((error: unknown) => {
    throw broken(error, settings);
  });
  if (response.statusCode !== 200) throw await refusal(response);
  const expected = response.headers['x-content-sha256'];
  const partial = `${path}.part-${randomUUID()}`;
  const file = await open(partial, 'wx', 0o600).catch(() => {
    outgoing.destroy();
    throw localProblem();
  });
  const hash = createHash('sha256');
  let bytes = 0;
  try {
    try {
      for await (const chunk of response as AsyncIterable<Buffer>) {
        hash.update(chunk);
        bytes += chunk.length;
        await file.writeFile(chunk).catch(() => { throw localProblem(); });
      }
    } finally {
      await file.close();
    }
    if (typeof expected !== 'string' || hash.digest('hex') !== expected) throw new Failure('The file arrived damaged (its SHA-256 does not match). Nothing was written; try again.');
    // Taking the name first, in one step that fails when it is taken, is what keeps two downloads from replacing each other.
    if (!force) await (await open(path, 'wx', 0o600).catch((error: unknown) => { throw (error as { code?: unknown }).code === 'EEXIST' ? alreadyThere() : localProblem(); })).close();
    await rename(partial, path).catch(async () => {
      if (!force) await unlink(path).catch(() => undefined);
      throw localProblem();
    });
  } catch (error) {
    await unlink(partial).catch(() => undefined);
    throw broken(error, settings);
  }
  io.out(`saved ${path} (${bytes} bytes, SHA-256 verified)`);
}

/** Returns the process exit code: 0 success, 1 failure, 2 usage. */
export async function runFileCommand(argv: string[], io: FileCommandIo): Promise<number> {
  const force = argv.includes('--force');
  const to = argv.indexOf('--to');
  const earlier = to === -1 ? undefined : argv[to + 1];
  const [command, ...rest] = argv.filter((argument, index) => argument !== '--force' && (to === -1 || (index !== to && index !== to + 1)));
  if (argv.some((argument) => /^mmk_/.test(argument) || /^--?(?:key|token)\b/i.test(argument))) {
    io.err('The agent key must not be passed as an argument. Set MODEL_ME_KEY or use the configuration file.');
    return 2;
  }
  const [first, second] = rest;
  const valid = (command === 'upload' && rest.length >= 1 && !force && (to === -1 || earlier !== undefined)) || (command === 'download' && rest.length === 2 && to === -1);
  if (!valid || first === undefined) {
    io.err(USAGE);
    return 2;
  }
  try {
    const settings = await loadSettings(io.env);
    if (command === 'upload') return (await upload(settings, rest, earlier, io)) === 0 ? 0 : 1;
    await download(settings, first, second ?? '', force, io);
    return 0;
  } catch (error) {
    io.err(`model-me-file: ${error instanceof Failure ? error.message : 'The transfer failed unexpectedly.'}`);
    return 1;
  }
}
