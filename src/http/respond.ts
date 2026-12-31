import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import type { Response } from 'express';
import type { ErrorCode, InputIssue } from '../ops/errors.ts';
import { calledTooOften, ERROR_CATALOG, failure } from '../ops/errors.ts';
import type { RequestContext } from './context.ts';

/** Shared by every route: the request's context, and the one way an error body is written. */
export function contextOf(res: Response): RequestContext {
  return res.locals.context as RequestContext;
}

/** Tells an agent that was refused what it could do about it. Every refusal goes through here, whichever route it is on. */
export function sendChallenge(res: Response, code: ErrorCode): void {
  if (code !== 'unauthenticated' && code !== 'forbidden') return;
  const challenge = contextOf(res).challenge?.(code);
  if (challenge !== undefined) res.setHeader('WWW-Authenticate', challenge);
}

/** Tells an agent that calls too often how long to wait, in the header and in the body. */
export function sendCalledTooOften(res: Response, seconds: number): void {
  const { requestId } = contextOf(res);
  res.setHeader('Retry-After', String(seconds));
  res.status(ERROR_CATALOG.rate_limited.httpStatus).json({ ok: false, error: calledTooOften(seconds), requestId });
}

export function sendError(res: Response, code: ErrorCode, options: { issues?: InputIssue[]; retryAfterSeconds?: number } = {}): void {
  const { requestId } = contextOf(res);
  if (options.retryAfterSeconds !== undefined) res.setHeader('Retry-After', String(options.retryAfterSeconds));
  else if (ERROR_CATALOG[code].retryable) res.setHeader('Retry-After', '5');
  sendChallenge(res, code);
  res.status(ERROR_CATALOG[code].httpStatus).json({ ok: false, error: failure(code, options.issues), requestId });
}

/**
 * The address a request came from, for rate limits.
 *
 * With `hops` 0 it is the socket's peer and no header is read. With `hops` N the last N
 * entries of X-Forwarded-For were each appended by a proxy the operator vouches for, so the
 * client is the entry N from the end. Anything to the left of that was written by the client
 * itself and is ignored. A header that is too short or not an address falls back to the peer.
 */
export function clientAddress(request: IncomingMessage, hops: number): string {
  const peer = request.socket.remoteAddress ?? 'unknown';
  if (hops <= 0) return peer;
  const header = request.headers['x-forwarded-for'];
  const entries = (Array.isArray(header) ? header.join(',') : header ?? '').split(',').map((entry) => entry.trim()).filter((entry) => entry !== '');
  const candidate = entries[entries.length - hops];
  return candidate !== undefined && isIP(candidate) !== 0 ? candidate : peer;
}
