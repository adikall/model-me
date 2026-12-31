import type net from 'node:net';
import pg from 'pg';

/** Where a process can die: at every statement and at every call outside, before it or right after it. */
export interface Mortal { pool: pg.Pool; point: <T>(work: () => Promise<T>) => Promise<T>; count: () => number; bury: () => void }
export function mortal(connectionString: string, at: number, side: 'before' | 'after'): Mortal {
  const real = new pg.Pool({ connectionString, max: 4 });
  real.on('error', () => undefined);
  // Once for each connection, however often it is taken out.
  real.on('connect', (client) => { client.on('error', () => undefined); });
  const clients = new Set<pg.PoolClient>();
  let points = 0;
  let dead = false;
  const die = (): never => {
    dead = true;
    // As the end of a process does it: no goodbye, and the server ends what was open.
    for (const client of clients) (client as unknown as { connection: { stream: net.Socket } }).connection.stream.destroy();
    throw new Error('the process is dead');
  };
  const point = async <T>(work: () => Promise<T>): Promise<T> => {
    if (dead) throw new Error('the process is dead');
    points += 1;
    const here = points === at;
    if (here && side === 'before') die();
    const result = await work();
    if (here) die();
    return result;
  };
  const connect = async (): Promise<pg.PoolClient> => {
    if (dead) throw new Error('the process is dead');
    const client = await real.connect();
    clients.add(client);
    return new Proxy(client, {
      get: (target, name) => {
        if (name === 'query') return (sql: string, params?: unknown[]) => point(() => target.query(sql, params));
        if (name === 'release') return (broken?: boolean) => { clients.delete(target); target.release(broken ?? dead); };
        const value: unknown = Reflect.get(target, name);
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  };
  const pool = {
    options: real.options,
    connect,
    query: async (sql: string, params?: unknown[]) => {
      const client = await connect();
      try { return await client.query(sql, params); } finally { client.release(); }
    },
  } as unknown as pg.Pool;
  // Not waited for: a connection that was cut never says that it ended.
  return { pool, point, count: () => points, bury: () => { void real.end().catch(() => undefined); } };
}
