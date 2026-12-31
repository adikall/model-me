import express from 'express';
import type { RequestHandler, Response } from 'express';
import type * as z from 'zod';
import { sendError } from '../http/respond.ts';
import type { InputIssue } from '../ops/errors.ts';

/**
 * The checks between a web page and the owner's routes. The request's Origin must be one of
 * the configured browser origins exactly, scheme and port included; a browser request without
 * Origin must say it is same-origin; and every POST must be JSON, which a cross-site form
 * cannot send. No CORS header is ever set, so no other origin can read a response either.
 */
export function sameOriginOnly(browserOrigins: readonly string[]): RequestHandler {
  return (req, res, next) => {
    const origin = req.headers.origin;
    const site = req.headers['sec-fetch-site'];
    const fromElsewhere = origin !== undefined ? !browserOrigins.includes(origin) : site !== undefined && site !== 'same-origin' && site !== 'none';
    if (fromElsewhere) {
      sendError(res, 'origin_not_allowed');
      return;
    }
    if (req.method === 'POST' && !req.is('application/json')) {
      sendError(res, 'unsupported_media_type');
      return;
    }
    next();
  };
}

export const jsonBody = (maxBodyBytes: number): RequestHandler => express.json({ limit: maxBodyBytes, type: 'application/json', strict: true });

/** The request in the shape its schema says, or undefined after having answered 400. */
export function parseInput<S extends z.ZodType>(schema: S, res: Response, raw: unknown): z.output<S> | undefined {
  const parsed = schema.safeParse(raw ?? {});
  if (parsed.success) return parsed.data;
  const issues: InputIssue[] = parsed.error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.code === 'unrecognized_keys' ? 'Unrecognized field.' : issue.message,
  }));
  sendError(res, 'invalid_input', { issues });
  return undefined;
}
