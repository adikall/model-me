import http from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Authenticator } from '../../src/auth/principal.ts';
import { installFatalHandlers } from '../../src/fatal.ts';
import { createApp } from '../../src/http/app.ts';
import { trackConnections } from '../../src/http/drain.ts';
import { createLogger } from '../../src/logger.ts';
import { createRegistry } from '../../src/ops/registry.ts';
import { createStatusOperation } from '../../src/ops/status.ts';

/**
 * TEST-ONLY PROCESS. It runs the real `createApp` with the real logger writing to the real
 * stdout, so a test can read everything the process prints. The one synthetic part is the
 * authenticator: on request it starts a response and then fails, or fails before anything
 * was sent, throwing an error that carries a made-up sentinel. Nothing here is a real secret.
 */
const SENTINEL = 'late-error-sentinel connect ECONNREFUSED 10.9.8.7:5432 postgres://modelme:hunter2-sentinel@db/modelme';

const authenticator: Authenticator = {
  authenticate: (request: IncomingMessage) => {
    const mode = request.headers['x-test-fail'];
    if (mode === 'late' || mode === 'late-ended') {
      const response = (request as IncomingMessage & { res: ServerResponse }).res;
      response.writeHead(200, { 'content-type': 'application/json' });
      if (mode === 'late') response.write('{"partial":');
      else response.end('{"complete":true}');
    }
    if (mode !== undefined) return Promise.reject(new Error(SENTINEL));
    return Promise.resolve(null);
  },
};

const logger = createLogger('info');
installFatalHandlers(logger);
const readiness = () => Promise.resolve({ database: 'ok', schema: 'current', media: 'ok' } as const);
const { app, close } = createApp({
  http: { allowedHosts: ['127.0.0.1'], allowedOrigins: ['127.0.0.1'], maxBodyBytes: 65_536 },
  version: '0.0.0-test',
  registry: createRegistry([
    createStatusOperation({
      version: '0.0.0-test',
      contractVersion: '0.0.0-test',
      edition: 'community',
      readiness,
      operations: { implemented: ['service_status'], planned: [] },
    }),
  ]),
  authenticator,
  logger,
  readiness,
  contract: {},
});

const server = http.createServer(app);
const connections = trackConnections(server);
server.listen(0, '127.0.0.1', () => {
  logger.info('server.listening', { port: (server.address() as AddressInfo).port, env: app.get('env') as string });
});
process.once('SIGTERM', () => {
  void connections
    .drain(2_000, () => { logger.warn('server.grace_period_elapsed'); })
    .then(close)
    .then(() => {
      logger.info('server.stopped');
      process.exitCode = 0;
    });
});
