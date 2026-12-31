import http from 'node:http';
import type { AddressInfo } from 'node:net';
import * as z from 'zod';
import type { Authenticator, Principal } from '../../src/auth/principal.ts';
import { denyAllAuthenticator } from '../../src/auth/principal.ts';
import { createApp } from '../../src/http/app.ts';
import type { AppOptions } from '../../src/http/app.ts';
import type { Usage } from '../../src/monitoring/usage.ts';
import type { Readiness } from '../../src/http/readiness.ts';
import { loadSkill } from '../../src/http/skill.ts';
import { createLogger } from '../../src/logger.ts';
import { createRegistry, defineOperation } from '../../src/ops/registry.ts';
import type { AnyOperation } from '../../src/ops/registry.ts';
import { createStatusOperation } from '../../src/ops/status.ts';

export const READY: Readiness = { database: 'ok', schema: 'current', media: 'ok' };

/**
 * TEST-ONLY HARNESS. An authenticator that trusts a header exists nowhere in `src/`; it is
 * defined here so tests can prove that an authorized principal reaches a protected
 * operation, and that the same operation is denied without one.
 */
export function injectedPrincipal(principal: Principal): Authenticator {
  return { authenticate: () => Promise.resolve(principal) };
}

/** An agent that is connected and may do nothing. MCP answers nobody who is not connected. */
export const withoutScopes = injectedPrincipal({ id: 'prn_without_scopes', workspaceId: 'wsp_test', scopes: [] });

/** Protected operation that exists only in tests. It persists nothing and fakes nothing. */
export const guardedProbe = defineOperation({
  name: 'test_guarded_probe',
  title: 'Guarded probe',
  description: 'Test-only protected operation.',
  access: { kind: 'scope', scope: 'library:read' },
  effect: { kind: 'read' },
  input: z.strictObject({ marker: z.string().max(32) }),
  output: z.strictObject({ marker: z.string(), actor: z.string() }),
  handler: (input, context) => ({ marker: input.marker, actor: context.principal?.id ?? 'anonymous' }),
});

let mutationCount = 0;

/**
 * Protected mutation that exists only in tests: it changes a counter in this test process
 * and nothing else. It stands in for a write, so the registry's explicit read/mutation
 * semantics can be checked without implementing any library operation.
 */
export const guardedMutation = defineOperation({
  name: 'test_guarded_mutation',
  title: 'Guarded mutation',
  description: 'Test-only protected mutation.',
  access: { kind: 'scope', scope: 'library:write' },
  effect: { kind: 'mutation', idempotent: false, destructive: false },
  input: z.strictObject({ marker: z.string().max(32) }),
  output: z.strictObject({ marker: z.string(), count: z.number().int() }),
  handler: (input) => ({ marker: input.marker, count: (mutationCount += 1) }),
});

/**
 * Test-only operation shaped like the planned ones that are hardest to describe to a client:
 * its input has defaulted fields (optional to send, always present to the handler) and its
 * result is a discriminated union of strict objects. `want: 'malformed'` makes the handler
 * return a value that fits no variant, which the service must refuse to pass on.
 */
export const variantProbe = defineOperation({
  name: 'test_variant_probe',
  title: 'Variant probe',
  description: 'Test-only operation with defaulted input and a discriminated union result.',
  access: { kind: 'public' },
  effect: { kind: 'read' },
  input: z.strictObject({
    want: z.enum(['found', 'not_found', 'malformed']).default('found'),
    limit: z.number().int().min(1).max(5).default(3),
    note: z.string().max(16).optional(),
  }),
  output: z.discriminatedUnion('outcome', [
    z.strictObject({ outcome: z.literal('found'), limit: z.number().int().min(1).max(5), version: z.number().int().min(1) }),
    z.strictObject({ outcome: z.literal('not_found'), reason: z.string().max(40) }),
  ]),
  handler: (input) => {
    if (input.want === 'found') return { outcome: 'found', limit: input.limit, version: 7 } as const;
    if (input.want === 'not_found') return { outcome: 'not_found', reason: 'nothing matched' } as const;
    // Deliberately wrong: a `found` result carrying the other variant's field.
    return { outcome: 'found', reason: 'mixed variants' } as never;
  },
});

export const explodingProbe = defineOperation({
  name: 'test_exploding_probe',
  title: 'Exploding probe',
  description: 'Test-only operation that fails with driver-like detail.',
  access: { kind: 'public' },
  effect: { kind: 'read' },
  input: z.strictObject({}),
  output: z.strictObject({}),
  handler: () => {
    throw new Error('connect ECONNREFUSED 10.9.8.7:5432 postgres://modelme:hunter2-sentinel@db/modelme');
  },
});

export interface TestApp {
  baseUrl: string;
  port: number;
  logs: string[];
  close: () => Promise<void>;
}

export interface TestAppOptions {
  authenticator?: Authenticator;
  readiness?: () => Promise<Readiness>;
  extraOperations?: AnyOperation[];
  maxBodyBytes?: number;
  /** Hostnames accepted in Origin. Defaults to the loopback names, like the real default. */
  allowedOrigins?: string[];
  callLimit?: AppOptions['callLimit'];
  usage?: Usage;
}

export async function startTestApp(options: TestAppOptions = {}): Promise<TestApp> {
  const logs: string[] = [];
  const logger = createLogger('debug', (line) => logs.push(line));
  const readiness = options.readiness ?? (() => Promise.resolve(READY));
  const registry = createRegistry([
    createStatusOperation({
      version: '0.0.0-test',
      contractVersion: '0.0.0-test',
      edition: 'community',
      readiness,
      operations: { implemented: ['service_status'], planned: [] },
    }),
    ...(options.extraOperations ?? []),
  ]);
  const { app, close } = createApp({
    http: {
      allowedHosts: ['localhost', '127.0.0.1', '[::1]'],
      allowedOrigins: options.allowedOrigins ?? ['localhost', '127.0.0.1', '[::1]'],
      maxBodyBytes: options.maxBodyBytes ?? 65_536,
    },
    version: '0.0.0-test',
    registry,
    skill: await loadSkill(logger),
    authenticator: options.authenticator ?? denyAllAuthenticator,
    logger,
    readiness,
    contract: { contractVersion: '0.0.0-test' },
    ...(options.callLimit ? { callLimit: options.callLimit } : {}),
    ...(options.usage ? { usage: options.usage } : {}),
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}`,
    port,
    logs,
    close: async () => {
      await close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}

export interface RawResponse {
  status: number;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** Sends a request with full control over headers such as Host, which fetch forbids. */
export function rawRequest(
  port: number,
  options: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const request = http.request(
      { host: '127.0.0.1', port, method: options.method ?? 'GET', path: options.path, headers: options.headers },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({ status: response.statusCode ?? 0, headers: response.headers, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    request.on('error', reject);
    request.end(options.body);
  });
}

export function postJson(baseUrl: string, path: string, body: unknown, headers: Record<string, string> = {}): Promise<Response> {
  return fetch(`${baseUrl}${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
}
