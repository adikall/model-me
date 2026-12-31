import http from 'node:http';
import https from 'node:https';
import { ClassifiedError, diagnose } from '../diagnostics.ts';

/** What may be said about a failed delivery: fixed words and a status, never an address or a message. */
export interface DeliveryFailure {
  reason: string;
  status?: number;
}

export interface OutboxOptions<T> {
  /** The one address this outbox posts to, from the operator's settings. */
  url: string;
  headers: Record<string, string>;
  /** Turns the waiting items into one request body. */
  encode: (items: T[]) => string;
  /** How many items may wait. More than that are dropped. */
  limit: number;
  /** How many items one request carries. */
  batch: number;
  /** How long the first waiting item may wait for company. */
  delayMs: number;
  onFailure: (failure: DeliveryFailure) => void;
}

export interface Outbox<T> {
  /** Never waits and never throws. */
  add: (item: T) => void;
  /** Sends what is waiting, for at most `withinMs`, and then drops the rest. */
  close: (withinMs: number) => Promise<void>;
}

const REQUEST_TIMEOUT_MS = 5_000;
const NOTICE_INTERVAL_MS = 60 * 60_000;

function post(url: string, headers: Record<string, string>, body: string, signal: AbortSignal): Promise<number> {
  return new Promise((resolve, reject) => {
    const transport = url.startsWith('https:') ? https : http;
    // Its own connection, closed afterwards. A redirect is not followed: it is a failure.
    const request = transport.request(url, { method: 'POST', agent: false, signal, headers: { ...headers, 'content-length': String(Buffer.byteLength(body)) } }, (response) => {
      resolve(response.statusCode ?? 0);
      response.on('error', () => undefined);
      response.destroy();
    });
    request.on('error', reject);
    // A connection can also end without a response and without an error, for example when the receiver changes protocol.
    request.on('close', () => { reject(new ClassifiedError('connection_terminated')); });
    request.end(body);
  });
}

/**
 * A bounded queue in memory with one request under way at a time. Nothing that serves a
 * person or an agent ever waits for it. A delivery that fails is not tried again, and a
 * queue that is full drops what comes next: these are reports, not data.
 */
export function createOutbox<T>(options: OutboxOptions<T>): Outbox<T> {
  const waiting: T[] = [];
  /** Aborted when closing has taken as long as it may. */
  const ending = new AbortController();
  let closed = false;
  let timer: NodeJS.Timeout | undefined;
  let sending: Promise<void> | undefined;
  let lastNotice = -Infinity;

  const failed = (failure: DeliveryFailure): void => {
    const now = performance.now();
    if (now - lastNotice < NOTICE_INTERVAL_MS) return;
    lastNotice = now;
    options.onFailure(failure);
  };

  const deliver = async (): Promise<void> => {
    while (waiting.length > 0 && !ending.signal.aborted) {
      const items = waiting.splice(0, options.batch);
      const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
      try {
        const status = await post(options.url, options.headers, options.encode(items), AbortSignal.any([timeout, ending.signal]));
        if (status < 200 || status > 299) failed({ reason: 'refused', status });
      } catch (error) {
        const late = [timeout, ending.signal].some((signal) => signal.aborted);
        failed(late ? { reason: 'timeout' } : { reason: diagnose(error).reason ?? 'unclassified' });
      }
    }
  };
  const start = (): Promise<void> => {
    clearTimeout(timer);
    timer = undefined;
    sending ??= deliver().finally(() => { sending = undefined; });
    return sending;
  };

  return {
    add: (item) => {
      if (closed) return;
      if (waiting.length >= options.limit) {
        failed({ reason: 'queue_full' });
        return;
      }
      waiting.push(item);
      if (waiting.length >= options.batch) void start();
      // Unreferenced: a waiting report is no reason for the process to stay alive.
      else timer ??= setTimeout(() => { void start(); }, options.delayMs).unref();
    },
    close: async (withinMs) => {
      closed = true;
      let deadline: NodeJS.Timeout | undefined;
      const limit = new Promise<void>((resolve) => {
        deadline = setTimeout(() => {
          ending.abort();
          // A moment for the delivery to end and be noted; not longer, whatever it does.
          setImmediate(resolve);
        }, withinMs);
      });
      const drain = async (): Promise<void> => {
        // Twice at most: what was under way, and anything that arrived just as it ended.
        while ((waiting.length > 0 || sending) && !ending.signal.aborted) await start();
      };
      await Promise.race([drain(), limit]);
      clearTimeout(deadline);
    },
  };
}
