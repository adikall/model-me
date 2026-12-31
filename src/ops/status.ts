import * as z from 'zod';
import { isReady, NOT_READY } from '../http/readiness.ts';
import type { Readiness } from '../http/readiness.ts';
import { FILE_STEPS } from '../library/operations.ts';
import { defineOperation } from './registry.ts';

export const serviceStatusInput = z.strictObject({});

export const serviceStatusOutput = z.strictObject({
  service: z.literal('model-me-core'),
  version: z.string().describe('Version of the running core build.'),
  contractVersion: z.string().describe('Version of the API contract this build serves.'),
  edition: z.enum(['community', 'cloud']),
  ready: z.boolean().describe('True when the database, its schema and the media volume are all usable.'),
  database: z.enum(['ok', 'unavailable']),
  schema: z
    .enum(['current', 'behind', 'ahead', 'mismatch', 'uninitialized', 'unknown'])
    .describe('How the database schema relates to the migrations this build ships.'),
  media: z.enum(['ok', 'unavailable']),
  authentication: z
    .enum(['agent_key', 'sign_in_or_agent_key'])
    .describe(
      'What every operation except this one needs. sign_in_or_agent_key: connect to the MCP address without a key, and your user signs in and ' +
        'allows it in a browser. A key the owner created works in both cases, sent as `Authorization: Bearer <key>`.',
    ),
  authenticated: z.boolean().describe('Whether this request came from an agent that is connected: with a valid key, or allowed by signing in.'),
  scopes: z.array(z.string()).describe('What this agent may do: library:read, library:write. Empty when not authenticated.'),
  files: z
    .strictObject({
      upload: z.string(),
      download: z.string(),
    })
    .describe('How files move. They never travel through operations.'),
  operations: z.strictObject({
    implemented: z.array(z.string()).describe('Operations that can be called now.'),
    planned: z.array(z.string()).describe('Operations described in the contract but not callable yet.'),
  }),
});

export type ServiceStatus = z.infer<typeof serviceStatusOutput>;

export interface StatusDependencies {
  version: string;
  contractVersion: string;
  edition: 'community' | 'cloud';
  readiness: () => Promise<Readiness>;
  operations: { implemented: string[]; planned: string[] };
  /** Whether an agent can connect by signing in. */
  signIn?: boolean;
}

/**
 * The one operation callable without a credential, over REST. It answers the first question a fresh agent
 * has — "can I use this service, and for what?" — and exposes nothing about libraries or
 * infrastructure.
 */
export function createStatusOperation(deps: StatusDependencies) {
  return defineOperation({
    name: 'service_status',
    title: 'Service status',
    description:
      'Report whether Model Me is ready, whether you are connected and what you may do, how files move, and which operations exist. ' +
      'Returns no library data. Call it first if anything fails. Safe to retry.',
    access: { kind: 'public' },
    effect: { kind: 'read' },
    input: serviceStatusInput,
    output: serviceStatusOutput,
    handler: async (_input, context): Promise<ServiceStatus> => {
      const readiness = await deps.readiness().catch(() => NOT_READY);
      return {
        service: 'model-me-core',
        version: deps.version,
        contractVersion: deps.contractVersion,
        edition: deps.edition,
        ready: isReady(readiness),
        ...readiness,
        authentication: deps.signIn === true ? 'sign_in_or_agent_key' : 'agent_key',
        authenticated: context.principal !== null,
        scopes: [...(context.principal?.scopes ?? [])],
        files: FILE_STEPS,
        operations: deps.operations,
      };
    },
  });
}
