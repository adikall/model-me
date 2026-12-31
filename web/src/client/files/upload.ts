/**
 * Sends files of the person into their library: straight to the server's own address, past the website, with one
 * address for each file (docs/frontend-contract.md, "Files"). A file is in the library the moment its answer is here.
 */
import type { BoardFile } from '../../lib/board/model.ts';

export interface Sending {
  key: string;
  file: File;
  projectId?: string;
  /** Bytes. */
  sent: number;
  state: 'waiting' | 'sending' | 'saved' | 'failed';
  /** The file as the board has it. */
  saved?: BoardFile;
  /** The library had these very bytes, so `saved` is the file there was. It is in the project now. */
  alreadyThere?: boolean;
  why?: Why;
}
/** The last two: the account has no room left, or no trial or plan runs. Sending it again helps with neither. */
export type Why = 'type' | 'size' | 'connection' | 'signed-out' | 'full' | 'no-plan';
type Address = { url: string } | { why: Why };

export interface Uploads {
  add(files: Iterable<File>, projectId?: string): Sending[];
  retry(key: string): void;
  dismiss(key: string): void;
}

const AT_ONCE = 3;
/** The most addresses one request gives. While one of its files arrives, the server keeps the others good. */
const ADDRESSES = 50;
/** A connection that was just lost is often back after this. */
const PAUSE_MS = 1_000;
/** An upload of which no byte has moved for so long is as good as lost. */
const SILENT_MS = 60_000;
/** The same for a request for addresses, which is answered at once or not at all. */
const PATIENCE_MS = 20_000;

const NO_ROOM: Record<string, Why> = { storage_full: 'full', no_plan: 'no-plan' };
/** Why the account takes no file, when that is what an error of the server says. */
const noRoom = (body: { error?: { code?: string } } | null): Why | undefined => NO_ROOM[body?.error?.code ?? ''];
const parsed = (text: string) => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

/** What the server takes as a name. A system that allows a line break or a backslash in one must not stop the others. */
const nameOf = (file: File) => file.name.replace(/[/\\\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, '_').trim().slice(-255) || 'file';

export function createUploads({ workspaceId, onChange }: { workspaceId: string; onChange(all: readonly Sending[]): void }): Uploads {
  const all = new Map<string, Sending>();
  const addresses = new Map<Sending, Promise<Address>>();
  const running = new Map<Sending, XMLHttpRequest | null>();
  let count = 0;
  const changed = () => onChange([...all.values()]);
  const waiting = () => [...all.values()].filter((item) => item.state === 'waiting').sort((a, b) => a.file.size - b.file.size);

  async function ask(items: Sending[]): Promise<Address[]> {
    const refuse = (why: Why): Address[] => items.map(() => ({ why }));
    const files = items.map(({ file }) => ({ name: nameOf(file), sizeBytes: file.size }));
    try {
      const response = await fetch('/v1/workspaces/uploads', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ workspaceId, projectId: items[0]?.projectId, files }),
        signal: AbortSignal.timeout(PATIENCE_MS),
      });
      const body = await response.json();
      if (response.ok) return body.files;
      if (response.status === 401) return refuse('signed-out');
      if (response.status !== 413) return refuse(noRoom(body) ?? 'connection');
      // None of them has an address now. Those that are not too large get theirs without the others.
      const tooLarge = new Set<number>((body.error.issues as { path: string }[]).map(({ path }) => Number(path.split('.')[1])));
      if (tooLarge.size === 0) return refuse('size');
      const rest = items.filter((_, index) => !tooLarge.has(index));
      const given = rest.length > 0 ? await ask(rest) : [];
      return items.map((item, index) => (tooLarge.has(index) ? { why: 'size' } : (given[rest.indexOf(item)] ?? { why: 'connection' })));
    } catch {
      return refuse('connection');
    }
  }

  /** Takes the address of this file. When it has none, those that come after it get theirs with the same request. */
  function addressOf(item: Sending): Promise<Address> {
    if (!addresses.has(item)) {
      const items = [item, ...waiting().filter((other) => other.projectId === item.projectId && !addresses.has(other))].slice(0, ADDRESSES);
      const given = ask(items);
      items.forEach((one, index) => addresses.set(one, given.then((list) => list[index] ?? { why: 'connection' })));
    }
    const address = addresses.get(item) as Promise<Address>;
    addresses.delete(item);
    return address;
  }

  /** Undefined when it is saved. fetch cannot say how much of a file has been sent, so this is the older way. */
  const put = (item: Sending, url: string) =>
    new Promise<Why | undefined>((resolve) => {
      const request = new XMLHttpRequest();
      running.set(item, request);
      request.open('PUT', url);
      let silent: ReturnType<typeof setTimeout> | undefined;
      const moved = () => {
        clearTimeout(silent);
        silent = setTimeout(() => request.abort(), SILENT_MS);
      };
      request.upload.onprogress = ({ loaded }) => {
        if (loaded !== item.sent) moved();
        item.sent = loaded;
        changed();
      };
      request.onloadend = () => {
        clearTimeout(silent);
        if (request.status === 201) {
          try {
            const { alreadyThere, file } = JSON.parse(request.responseText);
            Object.assign(item, { saved: file, alreadyThere, sent: item.file.size });
            resolve(undefined);
          } catch {
            // It broke off. Sent again, the server says that it has the file.
            resolve('connection');
          }
        } else resolve(request.status === 415 ? 'type' : request.status === 413 ? 'size' : (noRoom(parsed(request.responseText)) ?? 'connection'));
      };
      moved();
      request.send(item.file);
    });

  async function send(item: Sending) {
    let why: Why | undefined = 'connection';
    // An empty file has nothing to save.
    if (item.file.size === 0) why = 'size';
    for (let tries = 0; tries < 2 && why === 'connection' && all.has(item.key); tries += 1) {
      if (tries > 0) await new Promise((resolve) => setTimeout(resolve, PAUSE_MS));
      item.sent = 0;
      const address = await addressOf(item);
      // Dismissed meanwhile.
      if (!all.has(item.key)) break;
      why = 'why' in address ? address.why : await put(item, address.url);
    }
    running.delete(item);
    item.state = why ? 'failed' : 'saved';
    if (why) item.why = why;
    next();
    if (all.has(item.key)) changed();
  }

  function next() {
    while (running.size < AT_ONCE) {
      const [item] = waiting();
      if (!item) return;
      item.state = 'sending';
      running.set(item, null);
      void send(item);
    }
  }

  return {
    add: (files, projectId) => {
      const added = [...files].map((file): Sending => ({ key: `upload-${(count += 1)}`, file, ...(projectId === undefined ? {} : { projectId }), sent: 0, state: 'waiting' }));
      for (const item of added) all.set(item.key, item);
      next();
      changed();
      return added;
    },
    retry: (key) => {
      const item = all.get(key);
      if (item?.state !== 'failed') return;
      item.state = 'waiting';
      delete item.why;
      next();
      changed();
    },
    dismiss: (key) => {
      const item = all.get(key);
      if (!item) return;
      all.delete(key);
      running.get(item)?.abort();
      changed();
    },
  };
}
