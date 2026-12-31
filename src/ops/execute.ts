import type { Principal } from '../auth/principal.ts';
import type { Usage } from '../monitoring/usage.ts';
import { failure, OperationError } from './errors.ts';
import type { InputIssue, OperationFailure } from './errors.ts';
import type { OperationAccess, OperationContext, OperationRegistry } from './registry.ts';

export type OperationOutcome =
  | { ok: true; operation: string; result: unknown }
  | { ok: false; operation?: string; error: OperationFailure };

export interface ExecutionContext {
  principal: Principal | null;
  requestId: string;
  /** Where outcomes are counted, and which transport this call came over. */
  counted?: { usage: Usage; transport: 'rest' | 'mcp' };
  /** Receives the cause of a failure that is ours and not the caller's, for server-side logging. */
  onFailure?: (error: unknown, operation: string, code: 'internal' | 'service_unavailable') => void;
}

function authorize(access: OperationAccess, principal: Principal | null): 'unauthenticated' | 'forbidden' | null {
  if (access.kind === 'public') return null;
  if (!principal) return 'unauthenticated';
  return principal.scopes.includes(access.scope) ? null : 'forbidden';
}

/**
 * The one path every transport uses to run an operation.
 *
 * Order is part of the contract: resolve, authorize, validate, run. Authorizing first means
 * an unauthorized caller learns nothing about the input schema's verdict, and a replayed
 * mutation can never be answered before the caller is known to be allowed to see it.
 */
export async function executeOperation(
  registry: OperationRegistry,
  name: string,
  rawInput: unknown,
  context: ExecutionContext,
): Promise<OperationOutcome> {
  const started = performance.now();
  const outcome = await run(registry, name, rawInput, context);
  const { counted, principal } = context;
  // Calls without a valid agent key are not counted: there is nobody to count.
  if (counted && principal) {
    const operation = outcome.operation === undefined ? undefined : registry.get(outcome.operation);
    counted.usage.record('operation_completed', { workspaceId: principal.workspaceId, agentId: principal.id }, {
      operation: operation?.name ?? 'unknown',
      transport: counted.transport,
      ok: outcome.ok,
      duration_ms: Math.round(performance.now() - started),
      ...(outcome.ok
        ? {
            ...(operation?.effect.kind === 'mutation' ? { replayed: (outcome.result as { replayed?: unknown }).replayed === true } : {}),
            ...(operation?.foundNothing ? { empty: (operation.foundNothing as (result: unknown) => boolean)(outcome.result) } : {}),
          }
        : { error_code: outcome.error.code }),
    });
  }
  return outcome;
}

async function run(
  registry: OperationRegistry,
  name: string,
  rawInput: unknown,
  context: ExecutionContext,
): Promise<OperationOutcome> {
  const operation = registry.get(name);
  if (!operation) return { ok: false, error: failure('unknown_operation') };

  const denied = authorize(operation.access, context.principal);
  if (denied) return { ok: false, operation: name, error: failure(denied) };

  const input = operation.input.safeParse(rawInput ?? {});
  if (!input.success) {
    const issues: InputIssue[] = input.error.issues.map((issue) => ({
      path: issue.path.map(String).join('.'),
      message: issue.code === 'unrecognized_keys' ? 'Unrecognized field.' : issue.message,
    }));
    return { ok: false, operation: name, error: failure('invalid_input', issues) };
  }

  try {
    const handler = operation.handler as (input: unknown, context: OperationContext) => unknown;
    const raw = await handler(input.data, { principal: context.principal, requestId: context.requestId });
    const output = operation.output.safeParse(raw);
    if (!output.success) throw new Error(`Operation ${name} returned a result that violates its output schema`);
    return { ok: true, operation: name, result: output.data };
  } catch (error) {
    if (error instanceof OperationError && error.code === 'service_unavailable') context.onFailure?.(error.cause, name, error.code);
    if (error instanceof OperationError) return { ok: false, operation: name, error: failure(error.code, error.issues) };
    context.onFailure?.(error, name, 'internal');
    return { ok: false, operation: name, error: failure('internal') };
  }
}
