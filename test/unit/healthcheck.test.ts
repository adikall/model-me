import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { test } from 'node:test';
import { runHealthcheck } from '../../src/cli/healthcheck-command.ts';

/**
 * The container health probe against loopback peers that misbehave. Each case has its own
 * outer deadline, independent of the probe's: if the probe hangs, the test fails on time
 * instead of waiting with it.
 */
type Behaviour = 'silent' | 'drip-headers' | 'ready-then-drip-body' | 'ready' | 'not-ready';

async function startPeer(behaviour: Behaviour): Promise<{ port: number; open: () => number; close: () => Promise<void> }> {
  const sockets = new Set<net.Socket>();
  const timers = new Set<NodeJS.Timeout>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on('error', () => undefined);
    socket.on('close', () => sockets.delete(socket));
    const drip = (text: string): void => {
      const timer = setInterval(() => { if (!socket.destroyed) socket.write(text); }, 40);
      timers.add(timer);
    };
    socket.once('data', () => {
      if (behaviour === 'silent') return;
      if (behaviour === 'drip-headers') {
        // A byte arrives well inside every idle window, but the response head never completes.
        socket.write('HTTP/1.1 200 OK\r\n');
        drip('X-Drip: 1\r\n');
      } else if (behaviour === 'ready-then-drip-body') {
        socket.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n');
        drip('1\r\n \r\n');
      } else {
        const status = behaviour === 'ready' ? '200 OK' : '503 Service Unavailable';
        socket.end(`HTTP/1.1 ${status}\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`);
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    port: (server.address() as net.AddressInfo).port,
    open: () => sockets.size,
    close: async () => {
      for (const timer of timers) clearInterval(timer);
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}

const envFor = (port: number): NodeJS.ProcessEnv => ({ PORT: String(port) });

/** Resolves with the probe's answer, or with 'hung' when the outer deadline passes first. */
async function within(outerMs: number, probe: Promise<number>): Promise<{ answer: number | 'hung'; elapsedMs: number }> {
  const started = Date.now();
  let timer: NodeJS.Timeout | undefined;
  const answer = await Promise.race([probe, new Promise<'hung'>((resolve) => { timer = setTimeout(() => { resolve('hung'); }, outerMs); })]);
  clearTimeout(timer);
  return { answer, elapsedMs: Date.now() - started };
}

async function eventually(condition: () => boolean, withinMs: number): Promise<boolean> {
  const deadline = Date.now() + withinMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  return condition();
}

const PROBE_MS = 300;
const OUTER_MS = 2_500;

for (const [behaviour, expected] of [
  ['ready', 0],
  ['not-ready', 1],
  ['silent', 1],
  ['drip-headers', 1],
  ['ready-then-drip-body', 0],
] as const) {
  test(`the health probe answers ${String(expected)} within its own deadline and lets go of the connection: peer is ${behaviour}`, async () => {
    const peer = await startPeer(behaviour);
    try {
      const { answer, elapsedMs } = await within(OUTER_MS, runHealthcheck(envFor(peer.port), PROBE_MS));
      assert.equal(answer, expected, `after ${String(elapsedMs)} ms`);
      assert.ok(elapsedMs < PROBE_MS + 700, `took ${String(elapsedMs)} ms against a ${String(PROBE_MS)} ms deadline`);
      assert.ok(await eventually(() => peer.open() === 0, 700), 'the probe left its connection open');
    } finally {
      await peer.close();
    }
  });
}

test('five probes at once against a stalled peer all fail promptly', async () => {
  const peer = await startPeer('silent');
  try {
    const results = await Promise.all(Array.from({ length: 5 }, () => within(OUTER_MS, runHealthcheck(envFor(peer.port), PROBE_MS))));
    assert.deepEqual(results.map((result) => result.answer), [1, 1, 1, 1, 1]);
    for (const result of results) assert.ok(result.elapsedMs < PROBE_MS + 700);
  } finally {
    await peer.close();
  }
});

for (const [behaviour, expected] of [
  ['drip-headers', 1],
  ['ready-then-drip-body', 0],
] as const) {
  test(`the probe process itself exits ${String(expected)} on time and prints nothing: peer is ${behaviour}`, { timeout: 15_000 }, async () => {
    const peer = await startPeer(behaviour);
    const child = spawn(process.execPath, ['src/cli/healthcheck.ts'], { env: { PATH: process.env.PATH ?? '', ...envFor(peer.port) }, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', (chunk: Buffer) => (output += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (output += chunk.toString()));
    const started = Date.now();
    try {
      // The default deadline is 2.5 s, inside the 3 s the Compose healthcheck allows.
      const code = await Promise.race([
        new Promise<number | null>((resolve) => child.once('exit', (exit) => { resolve(exit); })),
        new Promise<'hung'>((resolve) => setTimeout(() => { resolve('hung'); }, 6_000)),
      ]);
      assert.equal(code, expected, `after ${String(Date.now() - started)} ms`);
      assert.ok(Date.now() - started < 4_500);
      assert.equal(output, '');
    } finally {
      child.kill('SIGKILL');
      await peer.close();
    }
  });
}
