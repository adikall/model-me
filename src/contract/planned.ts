import type * as z from 'zod';

/**
 * PLANNED operations: schemas and worked examples only.
 *
 * Nothing in this file is registered with the operation registry, so none of it can be
 * called. Everything that is callable lives in src/library/ and src/ops/. Nothing is planned now.
 */
export interface PlannedOperation {
  name: string;
  capability: string;
  /** The issue that will build it. */
  owner: string;
  scope: 'library:read' | 'library:write';
  mutation: boolean;
  summary: string;
  input: z.ZodObject;
  output: z.ZodType;
}

export const PLANNED_OPERATIONS: readonly PlannedOperation[] = [];

/** Error codes that arrive with the planned operations. Every code this build can return is in ERROR_CATALOG. */
export const PLANNED_ERRORS: Record<string, { httpStatus: number; retryable: boolean; message: string }> = {};
