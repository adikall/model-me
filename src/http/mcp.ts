import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler, McpServer, ProtocolError, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/server';
import type { CallToolResult, Tool } from '@modelcontextprotocol/server';
import type { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import type { RequestHandler, Response } from 'express';
import type { Principal } from '../auth/principal.ts';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import { noUsage } from '../monitoring/usage.ts';
import type { Usage } from '../monitoring/usage.ts';
import { calledTooOften } from '../ops/errors.ts';
import { executeOperation } from '../ops/execute.ts';
import { toolHints } from '../ops/registry.ts';
import { inputJsonSchema, outputJsonSchema } from '../ops/schema.ts';
import type { AnyOperation, OperationRegistry } from '../ops/registry.ts';
import { requestContext } from './context.ts';
import { toEnvelope } from './envelope.ts';

export interface McpEndpointOptions {
  registry: OperationRegistry;
  /** The guidance every connected agent may read (skill.ts). Absent where only the tools are looked at. */
  skill?: SkillsExtension | undefined;
  version: string;
  logger: Logger;
  usage?: Usage;
  maxBodyBytes: number;
}

/** Whether a request calls a tool that this caller was not allowed to use. */
export function lacksPermission(registry: OperationRegistry, principal: Principal | null, body: unknown): boolean {
  return (Array.isArray(body) ? body : [body]).some((message: unknown) => {
    const { method, params } = (message ?? {}) as { method?: unknown; params?: { name?: unknown } | null };
    const name = params?.name;
    const access = method === 'tools/call' && typeof name === 'string' ? registry.get(name)?.access : undefined;
    return access?.kind === 'scope' && principal?.scopes.includes(access.scope) !== true;
  });
}

const callsTool = (body: unknown): boolean =>
  (Array.isArray(body) ? body : [body]).some((message: unknown) => (message as { method?: unknown } | null)?.method === 'tools/call');

/** JSON-RPC leaves this code to the server. */
const SERVER_ERROR = -32_000;
const tooOften = (seconds: number) => {
  const { code, nextStep } = calledTooOften(seconds);
  return { code: SERVER_ERROR, message: `Too many requests. ${nextStep}`, data: { code, retryAfterSeconds: seconds } };
};

/**
 * Answers a request of an agent that calls too often, unless it calls a tool. That one is answered as the
 * tool's own result, because programs show an agent that and hide a failed request from it.
 */
export function refusedOutright(res: Response, body: unknown, seconds: number): boolean {
  if (callsTool(body)) return false;
  const id = (body as { id?: unknown } | null | undefined)?.id;
  res.setHeader('Retry-After', String(seconds));
  res.status(429).json({ jsonrpc: '2.0', id: typeof id === 'string' || typeof id === 'number' ? id : null, error: tooOften(seconds) });
  return true;
}

type JsonSchema = Tool['inputSchema'];

/**
 * The MCP protocol versions this endpoint negotiates, newest first.
 *
 * `legacy` versions are negotiated through `initialize`; the list is the SDK's own.
 * `modern` versions (2026-07-28 onwards) are negotiated per request through
 * `server/discover` and the MCP-Protocol-Version header. The SDK does not export its modern
 * list, so it is stated here, and a test compares it with what the running endpoint itself
 * reports: an SDK upgrade that changes the list fails that test instead of leaving the
 * contract wrong.
 */
export const MCP_PROTOCOL_VERSIONS: { readonly modern: readonly string[]; readonly legacy: readonly string[] } = {
  modern: ['2026-07-28'],
  legacy: [...SUPPORTED_PROTOCOL_VERSIONS],
};

function describeTool(operation: AnyOperation): Tool {
  return {
    name: operation.name,
    title: operation.title,
    description: operation.description,
    inputSchema: inputJsonSchema(operation.input) as JsonSchema,
    outputSchema: outputJsonSchema(operation.output),
    annotations: toolHints(operation.effect),
  };
}

/**
 * MCP Streamable HTTP endpoint backed by the shared operation registry.
 *
 * It is stateless: the SDK builds a fresh server per request and keeps no session, so a
 * client needs nothing from a previous process to continue after a restart or failover.
 *
 * `McpServer` is there for the skills extension only. Tools are never given to it with
 * `registerTool`: their two handlers are set on its inner server, on purpose, because every call
 * must go through `executeOperation`, which authorizes before it validates. Letting the SDK
 * validate tool input first would give MCP a different order of checks than REST.
 */
export function createMcpEndpoint(options: McpEndpointOptions): { handle: RequestHandler; close: () => Promise<void> } {
  const { registry, logger, usage = noUsage } = options;
  const tools = registry.list().map(describeTool);
  const onerror = (error: Error): void => { logger.warn('mcp.transport_error', { ...diagnose(error) }); };

  const handler = createMcpHandler(
    () => {
      const context = requestContext.getStore();
      if (!context) throw new Error('MCP request reached the server factory without a request context');

      // The SDK would announce that the list of resources may change, and a client would wait for that on an
      // open connection. It holds one file, read when the service started.
      const mcp = new McpServer({ name: 'model-me-core', version: options.version }, options.skill ? { extensions: [options.skill], capabilities: { resources: { listChanged: false } } } : {});
      const { server } = mcp;
      server.registerCapabilities({ tools: {} });
      const { waitSeconds } = context;
      server.setRequestHandler('tools/list', () => {
        if (waitSeconds === undefined) return { tools };
        const { code, message, data } = tooOften(waitSeconds);
        throw new ProtocolError(code, message, data);
      });
      server.setRequestHandler('tools/call', async (request): Promise<CallToolResult> => {
        if (waitSeconds !== undefined) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(toEnvelope({ ok: false, error: calledTooOften(waitSeconds) }, context.requestId)) }] };
        }
        const outcome = await executeOperation(registry, request.params.name, request.params.arguments, {
          principal: context.principal,
          requestId: context.requestId,
          counted: { usage, transport: 'mcp' },
          onFailure: (error, operation, code) => {
            logger.error(code === 'internal' ? 'operation.internal_error' : 'operation.service_unavailable', { requestId: context.requestId, operation, transport: 'mcp', ...diagnose(error) }, error);
          },
        });
        // For the access log: the registry's own name for what ran, never the name as sent.
        if (outcome.operation !== undefined) context.operations.add(outcome.operation);
        if (!outcome.ok) {
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(toEnvelope(outcome, context.requestId)) }] };
        }
        const advertised = tools.find((tool) => tool.name === outcome.operation)?.outputSchema;
        return server.projectCallToolResult(
          {
            content: [{ type: 'text', text: JSON.stringify(outcome.result) }],
            structuredContent: outcome.result,
          },
          advertised,
        );
      });
      return mcp;
    },
    { onerror, responseMode: 'json', logger: { debug: () => {}, warn: () => { logger.warn('mcp.sdk_warning'); } } },
  );

  const node = toNodeHandler(handler, { onerror, maxRequestBodySize: options.maxBodyBytes });
  return {
    handle: (req, res, next) => {
      node(req, res, req.body as unknown).catch(next);
    },
    close: () => handler.close(),
  };
}
