import net from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * TEST-ONLY FIXTURE. A local TCP server that speaks just enough of the PostgreSQL wire
 * protocol to put the real `pg` driver into failure states that a healthy database cannot
 * produce on demand: a connection that never answers, a query that never returns, a
 * connection dropped mid-query or while idle, and a server error carrying chosen text.
 * It stores nothing and understands no SQL.
 */
export type FakeMode =
  /** Accept the TCP connection and never answer the startup message. */
  | 'stall-connect'
  /** Refuse the startup with a FATAL error carrying `errorText`. */
  | 'reject'
  /** Authenticate, then never answer a query. */
  | 'stall-query'
  /** Authenticate, then drop the connection when a query arrives. */
  | 'drop-on-query'
  /** Authenticate, then answer every query with an ERROR carrying `errorText`. */
  | 'error-on-query'
  /** Authenticate and answer every query with zero rows, after `delayMs`. */
  | 'empty';

export interface FakePostgres {
  url: string;
  port: number;
  mode: FakeMode;
  delayMs: number;
  errorText: string;
  sqlState: string;
  /** Connections accepted since start. */
  connections: number;
  /** Connections currently open. */
  open: () => number;
  /** Queries received since start. */
  queries: number;
  /** The highest number of queries that were unanswered at the same moment. */
  maxConcurrentQueries: number;
  /** Destroys every open connection, as a crashed or failed-over server would. */
  dropAll: () => void;
  close: () => Promise<void>;
}

function message(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(5);
  header.write(type, 0, 'latin1');
  header.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([header, body]);
}

const cstr = (text: string): Buffer => Buffer.concat([Buffer.from(text, 'utf8'), Buffer.from([0])]);
const AUTH_OK = message('R', Buffer.from([0, 0, 0, 0]));
const READY = message('Z', Buffer.from('I'));
const SELECT_ZERO = message('C', cstr('SELECT 0'));
const errorResponse = (severity: string, code: string, text: string): Buffer =>
  message('E', Buffer.concat([Buffer.from('S'), cstr(severity), Buffer.from('C'), cstr(code), Buffer.from('M'), cstr(text), Buffer.from([0])]));

export async function startFakePostgres(mode: FakeMode = 'empty'): Promise<FakePostgres> {
  const sockets = new Set<net.Socket>();
  let pending = 0;
  const server = net.createServer((socket) => {
    fake.connections += 1;
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
    socket.on('error', () => undefined);
    let started = false;
    let buffered = Buffer.alloc(0);

    const answer = (): void => {
      fake.queries += 1;
      if (fake.mode === 'drop-on-query') {
        socket.destroy();
        return;
      }
      if (fake.mode === 'stall-query' || fake.mode === 'stall-connect') {
        pending += 1;
        fake.maxConcurrentQueries = Math.max(fake.maxConcurrentQueries, pending);
        socket.once('close', () => (pending -= 1));
        return;
      }
      pending += 1;
      fake.maxConcurrentQueries = Math.max(fake.maxConcurrentQueries, pending);
      const reply = fake.mode === 'error-on-query' ? errorResponse('ERROR', fake.sqlState, fake.errorText) : SELECT_ZERO;
      setTimeout(() => {
        pending -= 1;
        if (!socket.destroyed) socket.write(Buffer.concat([reply, READY]));
      }, fake.delayMs);
    };

    socket.on('data', (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      for (;;) {
        if (!started) {
          if (buffered.length < 4) return;
          const length = buffered.readInt32BE(0);
          if (buffered.length < length) return;
          buffered = buffered.subarray(length);
          started = true;
          if (fake.mode === 'stall-connect') return;
          if (fake.mode === 'reject') {
            socket.end(errorResponse('FATAL', fake.sqlState, fake.errorText));
            return;
          }
          socket.write(Buffer.concat([AUTH_OK, READY]));
          continue;
        }
        if (buffered.length < 5) return;
        const type = String.fromCharCode(buffered.readUInt8(0));
        const length = buffered.readInt32BE(1);
        if (buffered.length < length + 1) return;
        buffered = buffered.subarray(length + 1);
        // Q: simple query. S: Sync, which ends an extended-protocol (parameterised) query.
        if (type === 'Q' || type === 'S') answer();
        if (type === 'X') socket.end();
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;

  const fake: FakePostgres = {
    url: `postgres://fake_user:fake-password-sentinel@127.0.0.1:${port}/fake_db`,
    port,
    mode,
    delayMs: 0,
    errorText: 'synthetic failure',
    sqlState: '28P01',
    connections: 0,
    open: () => sockets.size,
    queries: 0,
    maxConcurrentQueries: 0,
    dropAll: () => {
      for (const socket of sockets) socket.destroy();
    },
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
  return fake;
}
