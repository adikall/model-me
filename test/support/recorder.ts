import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface Recorded {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}
export interface PostHogEvent {
  event: string;
  distinct_id: string;
  timestamp: string;
  properties: Record<string, unknown>;
}

/**
 * Stands in for Sentry and PostHog on this machine and keeps what it was sent. Placeholder
 * keys only. `mode` makes it refuse, take a request and never answer, or answer with a change
 * of protocol (status 101) and keep the connection.
 */
export async function startRecorder(mode: 'accept' | 'refuse' | 'stall' | 'switch' = 'accept') {
  const requests: Recorded[] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('error', () => undefined);
    req.on('end', () => {
      requests.push({ path: req.url ?? '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (mode === 'stall') return;
      if (mode === 'switch') {
        res.socket?.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: other\r\n\r\n');
        return;
      }
      res.writeHead(mode === 'refuse' ? 503 : 200).end('{}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    requests,
    /** Settings that send both services here. */
    env: { SENTRY_DSN: `http://placeholderkey@127.0.0.1:${port}/42`, POSTHOG_KEY: 'phc_placeholder', POSTHOG_HOST: `http://127.0.0.1:${port}` },
    reports: () => requests.filter((item) => item.path === '/api/42/envelope/').map((item) => JSON.parse(item.body.split('\n')[2] ?? '') as Record<string, unknown>),
    events: () => requests.filter((item) => item.path === '/batch/').flatMap((item) => (JSON.parse(item.body) as { batch: PostHogEvent[] }).batch),
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}
export type Recorder = Awaited<ReturnType<typeof startRecorder>>;
