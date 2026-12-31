import { ERROR_CATALOG, failure } from '../ops/errors.ts';
import type { ErrorCode } from '../ops/errors.ts';
import type { OperationOutcome } from '../ops/execute.ts';

/** The body both transports return: REST as the HTTP body, MCP as the tool result text on failure. */
export type Envelope = OperationOutcome & { requestId: string };

export function toEnvelope(outcome: OperationOutcome, requestId: string): Envelope {
  return { ...outcome, requestId };
}

export function errorEnvelope(code: ErrorCode, requestId: string): Envelope {
  return { ok: false, error: failure(code), requestId };
}

export function httpStatusOf(outcome: OperationOutcome): number {
  return outcome.ok ? 200 : ERROR_CATALOG[outcome.error.code].httpStatus;
}
