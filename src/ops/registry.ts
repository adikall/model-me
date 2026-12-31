import type * as z from 'zod';
import type { Principal } from '../auth/principal.ts';

export type OperationAccess =
  /** Callable by anyone who can reach the service. Reserved for non-sensitive data. */
  | { readonly kind: 'public' }
  /** Requires an authenticated principal holding `scope`. */
  | { readonly kind: 'scope'; readonly scope: string };

/**
 * What calling the operation does, stated explicitly. It is independent of `access`: a
 * protected operation can be a read and a public one could be a write. The MCP tool hints
 * and the contract's `mutation` flag are both derived from this and from nothing else.
 */
export type OperationEffect =
  /** Changes nothing. Safe to repeat at any time. */
  | { readonly kind: 'read' }
  | {
      readonly kind: 'mutation';
      /** True when repeating the identical call has no further effect. */
      readonly idempotent: boolean;
      /** True when the call can remove or overwrite existing data. */
      readonly destructive: boolean;
    };

export interface ToolHints {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

/** MCP tool annotations for an effect. No operation reaches outside the service, so openWorldHint is false. */
export function toolHints(effect: OperationEffect): ToolHints {
  return effect.kind === 'read'
    ? { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    : { readOnlyHint: false, destructiveHint: effect.destructive, idempotentHint: effect.idempotent, openWorldHint: false };
}

export interface OperationContext {
  readonly principal: Principal | null;
  readonly requestId: string;
}

type ObjectSchema = z.ZodObject;

export interface Operation<I extends ObjectSchema = ObjectSchema, O extends z.ZodType = z.ZodType> {
  /** One name for both transports: the MCP tool name and the REST path segment. */
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly access: OperationAccess;
  readonly effect: OperationEffect;
  readonly input: I;
  readonly output: O;
  /** For searches and retrievals: whether this result found nothing. Used only for the optional usage counts. */
  readonly foundNothing?: (result: z.output<O>) => boolean;
  readonly handler: (input: z.output<I>, context: OperationContext) => z.input<O> | Promise<z.input<O>>;
}

/** An operation with its schema types erased, for collections of heterogeneous operations. */
export interface AnyOperation {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly access: OperationAccess;
  readonly effect: OperationEffect;
  readonly input: ObjectSchema;
  readonly output: z.ZodType;
  readonly foundNothing?: (result: never) => boolean;
  /** Only ever called by `executeOperation`, with input already parsed by `input`. */
  readonly handler: (input: never, context: OperationContext) => unknown;
}

export function defineOperation<I extends ObjectSchema, O extends z.ZodType>(operation: Operation<I, O>): Operation<I, O> {
  return operation;
}

/** Safe for MCP tool names across clients and for a URL path segment. */
export const OPERATION_NAME_PATTERN = /^[a-z][a-z0-9]*(?:_[a-z0-9]+)*$/;
export const OPERATION_NAME_MAX_LENGTH = 64;

export interface OperationRegistry {
  get(name: string): AnyOperation | undefined;
  list(): readonly AnyOperation[];
}

export function createRegistry(operations: readonly AnyOperation[]): OperationRegistry {
  const byName = new Map<string, AnyOperation>();
  for (const operation of operations) {
    if (operation.name.length > OPERATION_NAME_MAX_LENGTH || !OPERATION_NAME_PATTERN.test(operation.name)) {
      throw new Error(`Invalid operation name: ${operation.name}`);
    }
    if (byName.has(operation.name)) {
      throw new Error(`Duplicate operation: ${operation.name}`);
    }
    byName.set(operation.name, operation);
  }
  const ordered = [...byName.values()];
  return {
    get: (name) => byName.get(name),
    list: () => ordered,
  };
}
