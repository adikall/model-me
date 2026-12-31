import { randomUUID } from 'node:crypto';
import { validateHostHeader, validateOriginHeader } from '@modelcontextprotocol/server';
import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import express from 'express';
import type { ErrorRequestHandler, Express, Request, RequestHandler, Response, Router } from 'express';
import { AGENT_CALLS_PER_MINUTE, createCallLimit } from '../auth/call-limit.ts';
import type { CallLimitOptions } from '../auth/call-limit.ts';
import type { Authenticator } from '../auth/principal.ts';
import { RateLimited } from '../auth/rate-limit.ts';
import { diagnose } from '../diagnostics.ts';
import { ONE_TIME_PATH } from '../media/one-time.ts';
import { refuseMidBody } from '../media/routes.ts';
import type { Logger } from '../logger.ts';
import { noUsage } from '../monitoring/usage.ts';
import type { Usage } from '../monitoring/usage.ts';
import type { ErrorCode } from '../ops/errors.ts';
import { isUnavailable } from '../db/tx.ts';
import { OperationError } from '../ops/errors.ts';
import { executeOperation } from '../ops/execute.ts';
import { OPERATION_NAME_MAX_LENGTH, OPERATION_NAME_PATTERN } from '../ops/registry.ts';
import type { OperationRegistry } from '../ops/registry.ts';
import { issuedRequestIds, requestContext } from './context.ts';
import type { RequestContext } from './context.ts';
import { httpStatusOf, toEnvelope } from './envelope.ts';
import { createMcpEndpoint, lacksPermission, refusedOutright } from './mcp.ts';
import { contextOf, sendChallenge, sendError } from './respond.ts';
import { isReady, NOT_READY } from './readiness.ts';
import type { Readiness } from './readiness.ts';

export interface AppOptions {
  http: { allowedHosts: string[]; allowedOrigins: string[]; maxBodyBytes: number };
  version: string;
  registry: OperationRegistry;
  /** SKILL.md, for the agents that connect over MCP (src/http/skill.ts). The real service always has it. */
  skill?: SkillsExtension;
  authenticator: Authenticator;
  logger: Logger;
  /** Where outcomes are counted, when the operator configured it. */
  usage?: Usage;
  readiness: () => Promise<Readiness>;
  /** The machine-readable contract document served at GET /v1/contract. */
  contract: unknown;
  /**
   * How long a request may take to arrive in full. It applies to every route except the file
   * upload, whose body may be large: that route drops a client that stops sending instead.
   */
  requestTimeoutMs?: number;
  /** How often one agent may call. The default holds where nothing is said. */
  callLimit?: CallLimitOptions;
  /** The owner's account routes. Absent where no database is wired. */
  account?: Router;
  /** The pages for the owner's browser (src/http/pages.ts). Absent where the website is somewhere else. */
  pages?: Router;
  /** The file routes, given the shared authentication step. Absent where no database is wired. */
  files?: (authenticate: RequestHandler) => Router;
}

const REQUEST_ID = /^[A-Za-z0-9._-]{8,64}$/;
const CORS_ALLOW_HEADERS = 'Content-Type, X-Request-Id';
const CORS_EXPOSE_HEADERS = 'X-Request-Id, Retry-After';
const CORS_MAX_AGE_SECONDS = '600';

/**
 * CORS for one REST route, so a browser frontend on its own origin can call it.
 *
 * It grants nothing by itself. By the time it runs, the Origin has already passed the
 * ALLOWED_ORIGINS check that guards every route (any other Origin was answered 403 with no
 * CORS header). It echoes that exact Origin, never `*`, and never allows credentials, so a
 * browser will not attach cookies. It is mounted on the REST routes only: not on /mcp, not
 * on the health routes.
 */
function cors(method: 'GET' | 'POST'): RequestHandler {
  return (req, res, next) => {
    res.vary('Origin');
    const origin = req.headers.origin;
    if (origin === undefined || origin === '') {
      next();
      return;
    }
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Expose-Headers', CORS_EXPOSE_HEADERS);
    if (req.method === 'OPTIONS' && req.headers['access-control-request-method'] !== undefined) {
      res.vary('Access-Control-Request-Method');
      res.vary('Access-Control-Request-Headers');
      res.removeHeader('Access-Control-Expose-Headers');
      res.setHeader('Access-Control-Allow-Methods', method);
      res.setHeader('Access-Control-Allow-Headers', CORS_ALLOW_HEADERS);
      res.setHeader('Access-Control-Max-Age', CORS_MAX_AGE_SECONDS);
      res.status(204).end();
      return;
    }
    next();
  };
}
const RETRY_AFTER_SECONDS = '5';

const isUpload = (req: Request): boolean =>
  (req.method === 'PUT' || req.method === 'POST') && req.path.startsWith(`${ONE_TIME_PATH}/`);

const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);

/** The route pattern that handled a request. A fixed vocabulary: never the path that was sent. */
function routeOf(req: Request, res: Response): string {
  if (res.locals.rejected === true) return 'rejected';
  const pattern = (req.route as { path?: unknown } | undefined)?.path;
  return typeof pattern === 'string' ? pattern : 'unmatched';
}

/** Maps body-parser and router failures caused by the request, and a database out of reach, to catalogued errors; everything else is `internal`. */
function codeOfThrown(error: unknown): ErrorCode {
  // The router could not percent-decode a path parameter: the caller's mistake, not ours.
  if (error instanceof URIError) return 'invalid_request';
  const type = (error as { type?: unknown } | null)?.type;
  if (type === 'entity.too.large') return 'payload_too_large';
  if (type === 'entity.parse.failed' || type === 'entity.verify.failed' || type === 'request.aborted') return 'invalid_request';
  if (type === 'charset.unsupported' || type === 'encoding.unsupported') return 'unsupported_media_type';
  return isUnavailable(error) ? 'service_unavailable' : 'internal';
}

export function createApp(options: AppOptions): { app: Express; close: () => Promise<void> } {
  const { logger, registry, usage = noUsage } = options;
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  const callLimit = createCallLimit(options.callLimit ?? { agentCallsPerMinute: AGENT_CALLS_PER_MINUTE });

  // 1. Request id, response hardening and access log.
  //
  // The access log is built from fixed vocabulary only: the method, the matched route
  // pattern (never the raw path or query), the name of each registered operation the
  // request ran (`operation`, or `operations` when one MCP request ran several), the status
  // and the duration. No header or body value is logged, with one deliberate exception: a
  // well-formed X-Request-Id (8–64 of A-Z a-z 0-9 . _ -). It is what lets an operator match
  // the failure an agent reports to the line that explains it, so it is kept.
  app.use((req, res, next) => {
    const inbound = req.get('x-request-id');
    const chosen = inbound !== undefined && REQUEST_ID.test(inbound) ? inbound : undefined;
    const requestId = chosen ?? randomUUID();
    if (chosen === undefined) {
      issuedRequestIds.add(requestId);
      res.on('close', () => { issuedRequestIds.delete(requestId); });
    }
    /** A refused call after the first of its agent in a minute. A flood of them must not flood the log. */
    let unremarkable = false;
    const overLimit: RequestContext['overLimit'] = (credential, caller, calls) => {
      const refusal = caller ? callLimit.count(caller, credential, calls) : callLimit.known(credential);
      if (!refusal) return 0;
      const { limit, first, seconds } = refusal;
      unremarkable = !first;
      if (first) {
        logger.info('agents.limit_reached', { requestId, limit });
        usage.record('limit_reached', { workspaceId: refusal.caller.workspaceId, agentId: refusal.caller.id }, { limit });
      }
      return seconds;
    };
    const context: RequestContext = { requestId, principal: null, operations: new Set(), overLimit };
    res.locals.context = context;
    res.setHeader('X-Request-Id', requestId);
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    const started = process.hrtime.bigint();
    // Logged once per request: when the response was sent in full, or, failing that, when
    // its connection closed first (a client that went away, or a response this process cut
    // short after a late failure). The second case is marked `incomplete`.
    let logged = false;
    const record = (incomplete: boolean): void => {
      if (logged || unremarkable) return;
      logged = true;
      const operations = [...context.operations].sort();
      logger.info('http.request', {
        requestId,
        method: METHODS.has(req.method) ? req.method : 'other',
        route: routeOf(req, res),
        operation: operations.length === 1 ? operations[0] : undefined,
        operations: operations.length > 1 ? operations : undefined,
        status: res.statusCode,
        durationMs: Number((process.hrtime.bigint() - started) / 1_000_000n),
        incomplete: incomplete ? true : undefined,
      });
    };
    res.on('finish', () => { record(false); });
    res.on('close', () => { record(true); });
    // A client that never finishes sending its request is cut off. The two upload routes are
    // exempt because a large file legitimately takes long; they have their own idle limit.
    if (options.requestTimeoutMs !== undefined && !isUpload(req)) {
      const timer = setTimeout(() => {
        if (!req.complete) req.destroy();
      }, options.requestTimeoutMs);
      res.on('close', () => { clearTimeout(timer); });
    }
    next();
  });

  // 2. Host and Origin allowlists (DNS-rebinding and cross-site protection) on every route.
  app.use((req, res, next) => {
    if (!validateHostHeader(req.headers.host, options.http.allowedHosts).ok) {
      res.locals.rejected = true;
      sendError(res, 'host_not_allowed');
      return;
    }
    if (!validateOriginHeader(req.headers.origin, options.http.allowedOrigins).ok) {
      res.locals.rejected = true;
      sendError(res, 'origin_not_allowed');
      return;
    }
    next();
  });

  // 3. Liveness and readiness.
  app.get('/healthz', (_req, res) => {
    res.json({ status: 'ok' });
  });
  app.get('/readyz', async (_req, res) => {
    const checks = await options.readiness().catch((error: unknown) => {
      logger.warn('readiness.probe_failed', { ...diagnose(error) });
      return NOT_READY;
    });
    if (isReady(checks)) {
      res.json({ status: 'ready', checks });
    } else {
      res.setHeader('Retry-After', RETRY_AFTER_SECONDS);
      res.status(503).json({ status: 'not_ready', checks });
    }
  });

  app
    .route('/v1/contract')
    .all(cors('GET'))
    .get((_req, res) => {
      res.json(options.contract);
    })
    .all((_req, res) => {
      res.setHeader('Allow', 'GET, OPTIONS');
      sendError(res, 'method_not_allowed');
    });

  // 4. Authentication, through the one seam both transports share.
  //    Then, for all of them, the limit on how often an agent may call.
  const { authenticator } = options;
  const authenticated = (refuse: (seconds: number, ...args: Parameters<RequestHandler>) => void): RequestHandler => async (req, res, next) => {
    const context = contextOf(res);
    const credential = req.headers.authorization ?? '';
    // Said without asking the database, so that a flood of refused calls does not reach it.
    const known = context.overLimit(credential);
    if (known > 0) {
      refuse(known, req, res, next);
      return;
    }
    context.challenge = (code) =>
      authenticator.challenge?.(req, code === 'forbidden' ? 'scope' : req.headers.authorization === undefined ? 'missing' : 'invalid') ?? 'Bearer';
    try {
      context.principal = await authenticator.authenticate(req);
    } catch (error) {
      if (error instanceof RateLimited) {
        sendError(res, 'rate_limited', { retryAfterSeconds: error.retryAfterSeconds });
        return;
      }
      if (error instanceof OperationError) {
        if (error.code === 'service_unavailable') logger.error('auth.database_unavailable', { requestId: contextOf(res).requestId, ...diagnose(error.cause) }, error.cause);
        sendError(res, error.code);
        return;
      }
      throw error;
    }
    const seconds = context.principal ? context.overLimit(credential, context.principal) : 0;
    if (seconds > 0) refuse(seconds, req, res, next);
    else next();
  };
  const authenticate = authenticated((waitSeconds, req, res) => { refuseMidBody(req, res, { waitSeconds }); });
  const json = express.json({ limit: options.http.maxBodyBytes, type: 'application/json', strict: true });

  // 5. REST transport.
  app
    .route('/v1/ops/:name')
    .all(cors('POST'))
    .post(authenticate, (req, res, next) => {
      if (!req.is('application/json')) {
        sendError(res, 'unsupported_media_type');
        return;
      }
      next();
    }, json, async (req, res) => {
      const context = contextOf(res);
      const name = req.params.name;
      const wellFormed = name.length <= OPERATION_NAME_MAX_LENGTH && OPERATION_NAME_PATTERN.test(name);
      const outcome = await executeOperation(registry, wellFormed ? name : '', req.body as unknown, {
        principal: context.principal,
        requestId: context.requestId,
        counted: { usage, transport: 'rest' },
        onFailure: (error, operation, code) => {
          logger.error(code === 'internal' ? 'operation.internal_error' : 'operation.service_unavailable', { requestId: context.requestId, operation, transport: 'rest', ...diagnose(error) }, error);
        },
      });
      // Only the name of a registered operation is logged; anything else is caller text.
      if (outcome.operation !== undefined) context.operations.add(outcome.operation);
      if (!outcome.ok && outcome.error.retryable) res.setHeader('Retry-After', RETRY_AFTER_SECONDS);
      if (!outcome.ok) sendChallenge(res, outcome.error.code);
      res.status(httpStatusOf(outcome)).json(toEnvelope(outcome, context.requestId));
    })
    .all((_req, res) => {
      res.setHeader('Allow', 'POST, OPTIONS');
      sendError(res, 'method_not_allowed');
    });

  // 6. MCP Streamable HTTP transport.
  const mcp = createMcpEndpoint({ registry, skill: options.skill, version: options.version, logger, usage, maxBodyBytes: options.http.maxBodyBytes });
  // Nothing is answered without a good credential, not even which tools there are: a refusal
  // here is what makes an agent open the browser and ask its person to sign in.
  const known: RequestHandler = (_req, res, next) => {
    const { principal, waitSeconds } = contextOf(res);
    if (principal === null && waitSeconds === undefined) sendError(res, 'unauthenticated');
    else next();
  };
  // The answer to an agent that calls too often depends on what it asked, so that is read first.
  const authenticateMcp = authenticated((waitSeconds, _req, res, next) => {
    contextOf(res).waitSeconds = waitSeconds;
    next();
  });
  app.all('/mcp', authenticateMcp, known, json, (req, res, next) => {
    const context = contextOf(res);
    // One request can carry many calls. The first was counted above.
    const more = Array.isArray(req.body) ? req.body.length - 1 : 0;
    if (context.waitSeconds === undefined && context.principal && more > 0) {
      const seconds = context.overLimit(req.headers.authorization ?? '', context.principal, more);
      if (seconds > 0) context.waitSeconds = seconds;
    }
    if (context.waitSeconds !== undefined) {
      if (!refusedOutright(res, req.body, context.waitSeconds)) requestContext.run(context, () => { void mcp.handle(req, res, next); });
      return;
    }
    // An agent that signed in can ask its person for more, if the refusal is one of HTTP. One
    // with a key cannot; it is told in the tool's own answer.
    if (context.principal?.bySignIn === true && lacksPermission(registry, context.principal, req.body)) {
      sendError(res, 'forbidden');
      return;
    }
    requestContext.run(context, () => {
      void mcp.handle(req, res, next);
    });
  });

  // 7. The owner's account routes, the file bridge and the pages.
  if (options.account) app.use(options.account);
  if (options.files) app.use(options.files(authenticate));
  if (options.pages) app.use(options.pages);

  app.use((_req, res) => {
    sendError(res, 'not_found');
  });

  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- Express recognises an error handler by its four parameters; the fourth is never called
  const onError: ErrorRequestHandler = (error, _req, res, _next) => {
    const code = error instanceof OperationError ? error.code : codeOfThrown(error);
    if (code === 'internal') logger.error('http.unhandled_error', { requestId: contextOf(res).requestId, ...diagnose(error) }, error);
    if (code === 'service_unavailable') {
      const cause: unknown = error instanceof OperationError ? error.cause : error;
      logger.error('http.service_unavailable', { requestId: contextOf(res).requestId, ...diagnose(cause) }, cause);
    }
    // The response has already started, so no error body can be sent and the status cannot
    // change. The error is never passed on: Express's default handler would print it, stack
    // and all, to stderr. An unfinished response is cut off so the client sees a failed
    // transfer instead of a truncated success; one that was already complete is left alone.
    if (res.headersSent) {
      if (!res.writableEnded) res.destroy();
      return;
    }
    sendError(res, code);
  };
  app.use(onError);

  return { app, close: () => mcp.close() };
}
