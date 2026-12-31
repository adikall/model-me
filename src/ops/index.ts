import type pg from 'pg';
import type { RemovalOutbox } from '../backup/outbox.ts';
import { PLANNED_OPERATIONS } from '../contract/planned.ts';
import type { Readiness } from '../http/readiness.ts';
import { createLibraryOperations } from '../library/operations.ts';
import type { UploadRefusal } from '../quota/allowance.ts';
import { CONTRACT_VERSION } from '../version.ts';
import { createRegistry } from './registry.ts';
import type { OperationRegistry } from './registry.ts';
import { createStatusOperation } from './status.ts';

export interface RegistryDependencies {
  version: string;
  edition: 'community' | 'cloud';
  readiness: () => Promise<Readiness>;
  /** The runtime database pool. Without one the library operations are listed but answer service_unavailable. */
  pool?: pg.Pool;
  /** Where the service is reached. Without one, as when only the contract is made, an example stands in. */
  publicUrl?: string;
  /** Where people open our pages. Without one, as above. */
  siteUrl?: string;
  signIn?: boolean;
  /** How long a file that arrived waits to be saved. A day unless the operator says otherwise. */
  uploadsWaitMs?: number;
  /** Why an account cannot take a new file now. Absent where the operator set no limit. */
  newFilesRefused?: ((workspaceId: string) => Promise<UploadRefusal | null>) | undefined;
  /** About how large a part of an export is. Only tests say. */
  exportPartBytes?: number;
  /** What still has to go into the removal log. Only where the operator keeps backups. */
  removals?: RemovalOutbox | undefined;
}

/**
 * The production operation registry. An operation is callable over REST and MCP if, and
 * only if, it is in this list.
 */
export function buildRegistry(deps: RegistryDependencies): OperationRegistry {
  const operations = { implemented: [] as string[], planned: PLANNED_OPERATIONS.map((operation) => operation.name) };
  const registry = createRegistry([
    createStatusOperation({ ...deps, contractVersion: CONTRACT_VERSION, operations }),
    ...createLibraryOperations({ pool: deps.pool, publicUrl: deps.publicUrl ?? 'https://api.example.com', siteUrl: deps.siteUrl ?? 'https://www.example.com', uploadsWaitMs: deps.uploadsWaitMs ?? 86_400_000, exportPartBytes: deps.exportPartBytes, newFilesRefused: deps.newFilesRefused, removals: deps.removals }),
  ]);
  operations.implemented.push(...registry.list().map((operation) => operation.name));
  return registry;
}
