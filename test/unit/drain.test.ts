import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, test } from 'node:test';
import { trackConnections } from '../../src/http/drain.ts';
import type { ConnectionDrain } from '../../src/http/drain.ts';

/**
 * Real sockets against a real `http.Server` on Node 24: real client aborts, keep-alive,
 * pipelining and a response that is still being written when shutdown starts.
 */
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface Fixture {
  port: number;
  drain: ConnectionDrain;
  server: http.Server;
  /** Requests the handler has seen. */
  seen: () => number;
}

const BIG = Buffer.alloc(8 * 1024 * 1024, 0);
for (let i = 0; i < BIG.length; i += 4096) BIG.writeUInt32LE(i, i);
const BIG_SHA = createHash('sha256').update(BIG).digest('hex');

const servers: http.Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
});

async function start(): Promise<Fixture> {
  let seen = 0;
  const server = http.createServer((req, res) => {
    seen += 1;
    req.resume();
    const url = req.url ?? '/';
    if (url === '/never') return; // never answers
    if (url === '/late') {
      setTimeout(() => res.end('late'), 150); // answers after the client may have gone
      return;
    }
    if (url === '/slow') {
      setTimeout(() => res.end('slow-done'), 250);
      return;
    }
    if (url === '/big') {
      res.setHeader('content-type', 'application/octet-stream');
      let offset = 0;
      const step = (): void => {
        if (res.destroyed) return;
        const end = Math.min(offset + 256 * 1024, BIG.length);
        res.write(BIG.subarray(offset, end));
        offset = end;
        if (offset >= BIG.length) res.end();
        else setTimeout(step, 10);
      };
      step();
      return;
    }
    res.end('ok');
  });
  server.keepAliveTimeout = 30_000; // long, so only the drain logic can explain a prompt close
  const drain = trackConnections(server);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  servers.push(server);
  return { port: (server.address() as AddressInfo).port, drain, server, seen: () => seen };
}

async function until(condition: () => boolean, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('condition not reached');
    await sleep(5);
  }
}

function connect(port: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1', () => { resolve(socket); });
    socket.once('error', reject);
  });
}

function collect(socket: net.Socket): { text: () => string; closed: Promise<void> } {
  const chunks: Buffer[] = [];
  socket.on('data', (chunk: Buffer) => chunks.push(chunk));
  socket.on('error', () => undefined);
  const closed = new Promise<void>((resolve) => socket.once('close', () => { resolve(); }));
  return { text: () => Buffer.concat(chunks).toString('latin1'), closed };
}

const get = (path: string, extra = '') => `GET ${path} HTTP/1.1\r\nHost: x\r\n${extra}\r\n`;

test('100 requests aborted by the client before any response leave no tracked socket behind', { timeout: 20_000 }, async () => {
  const { port, drain, seen } = await start();
  for (let i = 0; i < 100; i += 1) {
    const socket = await connect(port);
    socket.write(get('/never'));
    await until(() => seen() === i + 1);
    socket.destroy();
  }
  await until(() => drain.tracked() === 0);
  assert.equal(drain.tracked(), 0);
});

test('100 aborts where the handler answers after the client has gone leave no tracked socket behind', { timeout: 20_000 }, async () => {
  const { port, drain, seen } = await start();
  const sockets: net.Socket[] = [];
  for (let i = 0; i < 100; i += 1) {
    const socket = await connect(port);
    socket.on('error', () => undefined);
    socket.write(get('/late'));
    sockets.push(socket);
  }
  await until(() => seen() === 100);
  for (const socket of sockets) socket.destroy();
  await sleep(400); // every late res.end() has now run against a closed socket
  assert.equal(drain.tracked(), 0);
});

test('100 aborts in the middle of a request body and in the middle of a response leave no tracked socket behind', { timeout: 30_000 }, async () => {
  const { port, drain, seen } = await start();
  for (let i = 0; i < 50; i += 1) {
    const socket = await connect(port);
    socket.on('error', () => undefined);
    socket.write('POST /never HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\npartial');
    await until(() => seen() === i + 1);
    socket.resetAndDestroy();
  }
  for (let i = 0; i < 50; i += 1) {
    const socket = await connect(port);
    socket.on('error', () => undefined);
    socket.write(get('/big'));
    await new Promise((resolve) => socket.once('data', resolve));
    socket.destroy();
  }
  await until(() => drain.tracked() === 0, 5_000);
  // A drain afterwards has nothing to wait for.
  const started = Date.now();
  await drain.drain(5_000);
  assert.ok(Date.now() - started < 500);
});

test('a response in flight when the drain starts is delivered in full, then its keep-alive socket is closed', { timeout: 20_000 }, async () => {
  const { port, drain } = await start();
  const agent = new http.Agent({ keepAlive: true });
  let onGrace = 0;
  const response = await new Promise<http.IncomingMessage>((resolve, reject) => {
    http.get({ port, host: '127.0.0.1', path: '/big', agent }, resolve).on('error', reject);
  });
  const hash = createHash('sha256');
  let bytes = 0;
  let draining: Promise<void> | undefined;
  let drainedAt = 0;
  const body = new Promise<void>((resolve, reject) => {
    response.on('data', (chunk: Buffer) => {
      hash.update(chunk);
      bytes += chunk.length;
      if (!draining && bytes > 1024 * 1024) {
        draining = drain.drain(10_000, () => (onGrace += 1)).then(() => { drainedAt = Date.now(); });
        response.pause(); // a slow reader: the server must not give up on it
        setTimeout(() => response.resume(), 200);
      }
    });
    response.on('end', resolve);
    response.on('error', reject);
  });
  await body;
  const finishedAt = Date.now();
  assert.equal(bytes, BIG.length);
  assert.equal(hash.digest('hex'), BIG_SHA, 'the body must arrive complete and unmodified');
  assert.ok(draining);
  await draining;
  assert.ok(drainedAt - finishedAt < 1_000, 'the drain ends promptly once the response is done, without waiting for the keep-alive timeout');
  assert.equal(onGrace, 0);
  await until(() => drain.tracked() === 0, 500);
  agent.destroy();
});

test('idle connections are closed at once: keep-alive after a response, and a client that never sent anything', { timeout: 10_000 }, async () => {
  const { port, drain } = await start();
  const agent = new http.Agent({ keepAlive: true });
  await new Promise<void>((resolve, reject) => {
    http.get({ port, host: '127.0.0.1', path: '/', agent }, (response) => {
      response.resume();
      response.on('end', resolve);
    }).on('error', reject);
  });
  const silent = collect(await connect(port));
  await until(() => drain.tracked() === 2);
  const started = Date.now();
  await drain.drain(10_000);
  assert.ok(Date.now() - started < 500, `took ${Date.now() - started} ms`);
  await silent.closed;
  await until(() => drain.tracked() === 0, 500);
  agent.destroy();
});

test('pipelined requests on one connection are all answered in order before it closes', { timeout: 10_000 }, async () => {
  const { port, drain, seen } = await start();
  const socket = await connect(port);
  const received = collect(socket);
  socket.write(get('/slow') + get('/slow') + get('/'));
  await until(() => seen() >= 1);
  await sleep(50);
  const started = Date.now();
  await drain.drain(10_000);
  await received.closed;
  const text = received.text();
  assert.equal(text.match(/HTTP\/1\.1 200 OK/g)?.length, 3, text);
  assert.ok(text.indexOf('slow-done') < text.lastIndexOf('slow-done') && text.lastIndexOf('slow-done') < text.lastIndexOf('ok'));
  assert.ok(text.endsWith('ok'), 'the last response is complete');
  assert.ok(Date.now() - started < 3_000);
});

test('a request arriving during the drain on a busy connection is answered and told the connection is closing', { timeout: 10_000 }, async () => {
  const { port, drain, seen } = await start();
  const socket = await connect(port);
  const received = collect(socket);
  socket.write(get('/slow'));
  await until(() => seen() === 1);
  const draining = drain.drain(10_000);
  socket.write(get('/'));
  await draining;
  await received.closed;
  const text = received.text();
  assert.equal(text.match(/HTTP\/1\.1 200 OK/g)?.length, 2, text);
  assert.match(text.slice(text.lastIndexOf('HTTP/1.1')), /connection: close/i);
});

test('a request that never finishes is cut off at the deadline, and only then', { timeout: 10_000 }, async () => {
  const { port, drain, seen } = await start();
  const socket = await connect(port);
  const received = collect(socket);
  socket.write(get('/never'));
  await until(() => seen() === 1);
  let onGrace = 0;
  const started = Date.now();
  await drain.drain(300, () => (onGrace += 1));
  const took = Date.now() - started;
  assert.ok(took >= 280 && took < 1_500, `took ${took} ms`);
  assert.equal(onGrace, 1);
  await received.closed;
  await until(() => drain.tracked() === 0, 500);
});

test('a zero grace period closes everything immediately', { timeout: 10_000 }, async () => {
  const { port, drain, seen } = await start();
  const socket = await connect(port);
  const received = collect(socket);
  socket.write(get('/never'));
  await until(() => seen() === 1);
  const started = Date.now();
  await drain.drain(0);
  assert.ok(Date.now() - started < 500);
  await received.closed;
});
