import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import * as z from 'zod';
import type { Authenticator } from '../../src/auth/principal.ts';
import { denyAllAuthenticator } from '../../src/auth/principal.ts';
import { buildContract, CONTRACT_PATH, serializeContract } from '../../src/contract/build.ts';
import type { ContractExample } from '../../src/contract/build.ts';
import { statusExample } from '../../src/contract/examples.ts';
import { PLANNED_ERRORS, PLANNED_OPERATIONS } from '../../src/contract/planned.ts';
import { createApp } from '../../src/http/app.ts';
import { FILE_STEPS, NO_SUCH_NAME } from '../../src/library/operations.ts';
import { referenceSaveInput, tag as tagSchema } from '../../src/library/schemas.ts';
import { silentLogger } from '../../src/logger.ts';
import { ERROR_CATALOG } from '../../src/ops/errors.ts';
import { buildRegistry } from '../../src/ops/index.ts';
import { CONTRACT_VERSION, VERSION } from '../../src/version.ts';
import { injectedPrincipal } from '../support/app.ts';

const READY = { database: 'ok', schema: 'current', media: 'ok' } as const;
// No pool: the library operations are registered and described, but cannot reach a database.
const registry = buildRegistry({ version: VERSION, edition: 'community', readiness: () => Promise.resolve(READY) });
const contract = buildContract(registry);
const allErrors: Record<string, { httpStatus: number; retryable: boolean; message: string }> = { ...ERROR_CATALOG, ...PLANNED_ERRORS };

const IMPLEMENTED = [
  'service_status',
  'library_search',
  'tags_in_use',
  'character_inspect',
  'reference_retrieve',
  'character_define',
  'scene_define',
  'upload_prepare',
  'reference_save',
  'download_prepare',
  'reference_correct',
  'project_update',
  'scene_anchor_set',
  'library_rename',
  'library_remove',
  'library_export',
];
const PLANNED: string[] = [];

interface Served { baseUrl: string; stop: () => Promise<void> }
async function serve(authenticator: Authenticator): Promise<Served> {
  const { app, close } = createApp({
    http: { allowedHosts: ['127.0.0.1'], allowedOrigins: ['127.0.0.1'], maxBodyBytes: 65_536 },
    version: VERSION,
    registry,
    authenticator,
    logger: silentLogger,
    readiness: () => Promise.resolve(READY),
    contract,
  });
  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    baseUrl: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`,
    stop: async () => {
      await close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => { resolve(); }));
    },
  };
}

/** `anonymous` recognises nobody, like a caller without a key. `keyed` is a TEST-ONLY injected agent with both scopes. */
let anonymous: Served;
let keyed: Served;
before(async () => {
  anonymous = await serve(denyAllAuthenticator);
  keyed = await serve(
    injectedPrincipal({ id: 'agt_01jf8zq3m5n7p9r2s4t6v8w0f1', workspaceId: 'wsp_01jf8zq3m5n7p9r2s4t6v8w0f2', scopes: ['library:read', 'library:write'] }),
  );
});
after(async () => {
  await anonymous.stop();
  await keyed.stop();
});

const post = (served: Served, path: string, body: unknown) =>
  fetch(`${served.baseUrl}${path}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

async function withMcp<T>(served: Served, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'contract-test', version: '0.0.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${served.baseUrl}/mcp`)));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

function schemasFor(name: string): { input: z.ZodType; output: z.ZodType } {
  const live = registry.get(name);
  if (live) return live;
  const planned = PLANNED_OPERATIONS.find((operation) => operation.name === name);
  assert.ok(planned, `example refers to unknown operation ${name}`);
  return { input: planned.input, output: planned.output };
}

const everyExample = (): ContractExample[] => [
  ...contract.operations.flatMap((operation) => operation.examples),
  ...contract.scenarios.flatMap((scenario) => scenario.steps),
];

interface SuccessBody { ok: true; operation: string; result: Record<string, unknown>; requestId: string }
interface FailureBody { ok: false; operation?: string; error: { code: string; message: string; retryable: boolean }; requestId: string }
const success = (example: ContractExample) => {
  assert.equal(example.response.body.ok, true, example.name);
  return example.response.body as unknown as SuccessBody;
};
const failureOf = (example: ContractExample) => {
  assert.equal(example.response.body.ok, false, example.name);
  return example.response.body as unknown as FailureBody;
};
const scenario = (name: string) => {
  const found = contract.scenarios.find((candidate) => candidate.name === name);
  assert.ok(found, `missing scenario ${name}`);
  return found;
};
const operation = (name: string) => {
  const found = contract.operations.find((candidate) => candidate.name === name);
  assert.ok(found, `missing operation ${name}`);
  return found;
};
const example = (operationName: string, exampleName: string) => {
  const found = operation(operationName).examples.find((candidate) => candidate.name === exampleName);
  assert.ok(found, `missing example ${operationName}/${exampleName}`);
  return found;
};

// The shapes the examples use, as a client would read them.
interface Tag { category: string; value: string }
interface Who { characterId: string; name: string; role: string; tags: Tag[] }
interface Ref {
  referenceId: string;
  mediaType: string;
  format: string;
  width: number | null;
  height: number | null;
  durationMs: number | null;
  sizeBytes: number;
  origin: string;
  description: string;
  tags: Tag[];
  characters: Who[];
  scene: { sceneId: string; name: string } | null;
  createdAt: string;
  version: number;
}
interface Candidate { characterId: string; name: string; aliases: string[]; version: number }
interface SceneMatch { sceneId: string; name: string; anchorReferenceId: string | null; characterIds: string[]; version: number }
interface SearchResult { characters: Candidate[]; scenes: SceneMatch[]; references: Ref[]; nextCursor: string | null }
interface SearchRequest { query?: string; characterIds?: string[]; mediaType?: string; tags?: { category: string; value?: string }[]; limit?: number }
interface Selector { by: string; characterId?: string; name?: string }
interface RetrieveRequest { characters: Selector[]; intent: { kind: string; sceneId?: string } }
interface Ready { outcome: string; characters: { characterId: string; name: string; identity: Ref[] }[]; scene: { sceneId: string; name: string; anchor: Ref | null; previousFrame: Ref | null; version: number } | null }
interface SaveFile { name: string; origin: string; description?: string; tags?: Tag[]; characters?: { characterId: string; role?: string; tags?: Tag[] }[]; sceneId?: string }
interface SaveRequest { mutationKey: string; upload?: string; files: SaveFile[] }
interface Saved { outcome: string; files: { name: string; referenceId: string; version: number; defaultedRoles: string[] }[]; notice: string | null; replayed: boolean }
interface TermList { scope: string; categories: { category: string; count: number; values: { value: string; count: number }[] }[]; truncated: boolean }
interface ObjectSchema { type?: string; required?: string[]; properties?: Record<string, unknown>; items?: ObjectSchema }

const sameTag = (a: Tag) => (b: Tag) => a.category === b.category && a.value === b.value;
const propertiesOf = (schema: unknown): string[] => Object.keys((schema as ObjectSchema).properties ?? {}).sort();

test('every tool and every field that SKILL.md names under Projects is there', async () => {
  const section = /^## Projects\n(.*?)^## /ms.exec(await readFile(new URL('../../SKILL.md', import.meta.url), 'utf8'))?.[1] ?? assert.fail('no section Projects');
  const named = new Set([...section.matchAll(/`([^`]+)`/g)].map(([, words = '']) => words.replace(/: .*/, '')));
  const input = (tool: string): string[] => propertiesOf(operation(tool).inputSchema);
  const filesOf = (tool: string): string[] => propertiesOf((operation(tool).inputSchema as { properties: { files: { items: unknown } } }).properties.files.items);
  const listed = (operation('library_search').outputSchema as { properties: { projects: { items: unknown } } }).properties.projects.items;
  // Where the section says that each field stands. The names left over are tools.
  const fields: Record<string, string[]> = { project: input('library_search'), query: input('library_search'), url: propertiesOf(listed), projects: filesOf('reference_save'), create: input('project_update') };
  for (const [field, there] of Object.entries(fields)) assert.ok(named.delete(field) && there.includes(field), field);
  assert.deepEqual([...named].sort(), ['library_remove', 'library_search', 'project_update', 'reference_retrieve', 'reference_save']);
  for (const tool of named) operation(tool);
});

test('the committed contract file is exactly what the source generates', async () => {
  assert.equal(await readFile(CONTRACT_PATH, 'utf8'), serializeContract(contract), 'run `npm run contract:generate`');
});

test('the contract is versioned and names its transports, including the file bridge', () => {
  assert.match(contract.contractVersion, /^\d+\.\d+\.\d+$/);
  assert.equal(contract.contractVersion, CONTRACT_VERSION);
  assert.equal(contract.transports.rest.invoke, 'POST /v1/ops/{operation}');
  assert.equal(contract.transports.mcp.endpoint, '/mcp');
  assert.equal(contract.transports.mcp.stateless, true);
  // Files have their own two routes; operations and MCP never carry them.
  assert.match(contract.transports.files.upload ?? '', /^PUT \/v1\/files\/once\/\{address\} /);
  assert.match(contract.transports.files.download ?? '', /^GET \/v1\/files\/references\/\{referenceId\} /);
  assert.match(contract.transports.files.summary ?? '', /never through an operation/);
  for (const authentication of [contract.transports.rest.authentication, contract.transports.mcp.authentication, contract.transports.files.authentication ?? '']) {
    assert.match(authentication, /Authorization: Bearer <agent key>, or/);
  }
});

test('the account section is for the owner’s browser: plain routes, outside the operation registry and MCP', () => {
  assert.match(contract.account.summary, /not for agents/i);
  assert.ok(contract.account.routes.length > 0);
  const operationNames = new Set(contract.operations.map((candidate) => candidate.name));
  for (const route of contract.account.routes) {
    assert.match(route.method, /^(GET|POST)$/, route.name);
    assert.match(route.path, /^\/(v1\/(account|workspaces|agents)(\/[a-z-]+){0,2}|api\/auth\/[a-z-]+(\/(social|email))?)$/, route.name);
    assert.ok(!route.path.startsWith('/v1/ops') && !route.path.startsWith('/mcp'), route.name);
    assert.ok(!operationNames.has(route.name), `${route.name} is also an operation`);
    assert.equal(route.requestSchema.type, 'object', route.name);
    assert.equal(route.requestSchema.additionalProperties, false, `${route.name} request is not strict`);
    // One object, or one of several.
    for (const answer of (route.responseSchema.anyOf as { type?: unknown }[] | undefined) ?? [route.responseSchema]) assert.equal(answer.type, route.name === 'listMethods' ? 'array' : 'object', route.name);
  }
  assert.equal(new Set(contract.account.routes.map((route) => `${route.method} ${route.path}`)).size, contract.account.routes.length);
});

test('every operation is labelled implemented or planned, and only registered ones are implemented', () => {
  const implemented = contract.operations.filter((candidate) => candidate.status === 'implemented').map((candidate) => candidate.name);
  const planned = contract.operations.filter((candidate) => candidate.status === 'planned').map((candidate) => candidate.name);
  assert.deepEqual(implemented, registry.list().map((candidate) => candidate.name));
  assert.deepEqual(implemented, IMPLEMENTED);
  assert.deepEqual(planned, PLANNED_OPERATIONS.map((candidate) => candidate.name));
  assert.deepEqual(planned, PLANNED);
  assert.equal(implemented.length + planned.length, contract.operations.length);
  for (const candidate of contract.operations) {
    assert.equal(candidate.status === 'implemented', registry.get(candidate.name) !== undefined, candidate.name);
  }
});

test('every verb is implemented and nothing is planned any more', () => {
  const verbs = new Set(IMPLEMENTED.filter((name) => name !== 'service_status' && name !== 'tags_in_use').map((name) => name.split('_').at(-1)));
  assert.deepEqual([...verbs].sort(), ['correct', 'define', 'export', 'inspect', 'prepare', 'remove', 'rename', 'retrieve', 'save', 'search', 'set', 'update']);
  // Reads need library:read and change nothing; writes need library:write. Only service_status is public.
  for (const candidate of contract.operations) {
    if (candidate.name === 'service_status') {
      assert.deepEqual({ access: candidate.access, mutation: candidate.mutation }, { access: { kind: 'public' }, mutation: false });
    } else if (candidate.status === 'implemented') {
      assert.deepEqual(candidate.access, { kind: 'scope', scope: candidate.mutation ? 'library:write' : 'library:read' }, candidate.name);
    }
  }
  assert.deepEqual(
    contract.operations.filter((candidate) => candidate.status === 'implemented' && !candidate.mutation).map((candidate) => candidate.name),
    ['service_status', 'library_search', 'tags_in_use', 'character_inspect', 'reference_retrieve', 'download_prepare', 'library_export'],
  );
});

test('an operation that does not exist is not callable, whoever asks', async () => {
  for (const served of [anonymous, keyed]) {
    for (const name of ['library_empty', ...PLANNED_OPERATIONS.map((planned) => planned.name)]) {
      const response = await post(served, `/v1/ops/${name}`, {});
      assert.equal(response.status, 404, name);
      assert.equal(((await response.json()) as FailureBody).error.code, 'unknown_operation');
    }
  }
  const tools = await withMcp(keyed, async (client) => (await client.listTools()).tools.map((tool) => tool.name));
  assert.deepEqual(tools, IMPLEMENTED);
});

test('without a key every library operation answers unauthenticated, before its input is even looked at', async () => {
  for (const candidate of contract.operations.filter((entry) => entry.status === 'implemented' && entry.access.kind === 'scope')) {
    const valid = candidate.examples.find((entry) => entry.response.body.ok);
    assert.ok(valid, candidate.name);
    for (const body of [valid.request, { nonsense: true }]) {
      const response = await post(anonymous, `/v1/ops/${candidate.name}`, body);
      assert.equal(response.status, 401, candidate.name);
      assert.deepEqual(((await response.json()) as FailureBody).error, { code: 'unauthenticated', message: ERROR_CATALOG.unauthenticated.message, retryable: false }, candidate.name);
    }
  }
});

test('without a database a library operation answers service_unavailable: it never makes up library data', async () => {
  let checked = 0;
  for (const documented of everyExample()) {
    const entry = operation(documented.operation);
    if (entry.status !== 'implemented' || entry.name === 'service_status' || !documented.response.body.ok) continue;
    // The one answer that needs no database: nothing was sent to save. Checked on its own below.
    if (success(documented).result.outcome === 'file_bridge_required') continue;
    const response = await post(keyed, `/v1/ops/${documented.operation}`, documented.request);
    const body = (await response.json()) as FailureBody;
    assert.equal(response.status, 503, documented.name);
    assert.equal(body.ok, false, documented.name);
    assert.deepEqual(body.error, { code: 'service_unavailable', message: ERROR_CATALOG.service_unavailable.message, retryable: true }, documented.name);
    checked += 1;
  }
  assert.ok(checked >= 20, `only ${String(checked)} documented calls were replayed`);
});

test('the contract schemas for implemented operations are the ones the MCP endpoint advertises', async () => {
  const tools = await withMcp(keyed, async (client) => (await client.listTools()).tools);
  const implemented = contract.operations.filter((candidate) => candidate.status === 'implemented');
  assert.equal(implemented.length, IMPLEMENTED.length);
  assert.equal(tools.length, implemented.length);
  for (const candidate of implemented) {
    const tool = tools.find((entry) => entry.name === candidate.name);
    assert.ok(tool, candidate.name);
    assert.deepEqual(tool.inputSchema, candidate.inputSchema, candidate.name);
    assert.deepEqual(tool.outputSchema, candidate.outputSchema, candidate.name);
  }
});

test('the served contract is the generated contract', async () => {
  assert.deepEqual(await (await fetch(`${anonymous.baseUrl}/v1/contract`)).json(), JSON.parse(serializeContract(contract)));
});

test('every operation documents at least one example', () => {
  for (const candidate of contract.operations) assert.ok(candidate.examples.length > 0, candidate.name);
  // Every scenario step is also listed under its operation, and names are unique within a scenario.
  for (const candidate of contract.scenarios) {
    assert.equal(new Set(candidate.steps.map((step) => step.name)).size, candidate.steps.length, candidate.name);
    for (const step of candidate.steps) assert.ok(operation(step.operation).examples.includes(step), `${candidate.name}/${step.name}`);
  }
});

test('every documented request and response validates against the operation schemas', () => {
  for (const documented of everyExample()) {
    const { input, output } = schemasFor(documented.operation);
    const body = documented.response.body as unknown as SuccessBody | FailureBody;
    const request = input.safeParse(documented.request);
    if (body.ok) {
      assert.ok(request.success, `${documented.name}: request does not match the input schema`);
      assert.equal(documented.response.status, 200, documented.name);
      assert.equal(body.operation, documented.operation, documented.name);
      const result = output.safeParse(body.result);
      assert.ok(result.success, `${documented.name}: ${result.success ? '' : z.prettifyError(result.error)}`);
    } else {
      const catalogued = allErrors[body.error.code];
      if (!catalogued) assert.fail(`${documented.name}: undocumented error code ${body.error.code}`);
      assert.equal(documented.response.status, catalogued.httpStatus, documented.name);
      assert.equal(body.error.retryable, catalogued.retryable, documented.name);
      assert.equal(body.error.message, catalogued.message, documented.name);
      assert.equal(request.success, body.error.code !== 'invalid_input', `${documented.name}: only invalid_input examples may carry an invalid request`);
    }
    assert.match(body.requestId, /^[A-Za-z0-9._-]{8,64}$/, documented.name);
  }
});

test('examples marked reproducible match what the running service actually returns', async () => {
  const reproducible = contract.operations.filter((candidate) => candidate.status === 'implemented').flatMap((candidate) => candidate.examples).filter((candidate) => candidate.reproducible);
  assert.deepEqual(reproducible.map((candidate) => candidate.name), ['status_ready', 'status_rejects_unknown_fields']);
  for (const documented of reproducible) {
    const response = await post(anonymous, `/v1/ops/${documented.operation}`, documented.request);
    assert.equal(response.status, documented.response.status, documented.name);
    const actual = (await response.json()) as Record<string, unknown>;
    assert.deepEqual({ ...actual, requestId: documented.response.body.requestId }, documented.response.body, documented.name);
  }
});

test('service_status tells a fresh agent how to authenticate, what its key may do, how files move and what exists', async () => {
  const documented = success(example('service_status', 'status_ready')).result;
  assert.deepEqual(documented, statusExample(IMPLEMENTED));
  assert.deepEqual(
    { authentication: documented.authentication, authenticated: documented.authenticated, scopes: documented.scopes, files: documented.files, contractVersion: documented.contractVersion },
    { authentication: 'agent_key', authenticated: false, scopes: [], files: FILE_STEPS, contractVersion: CONTRACT_VERSION },
  );
  assert.deepEqual(documented.operations, { implemented: IMPLEMENTED, planned: PLANNED });
  assert.deepEqual(operation('service_status').outputSchema.required, [
    'service', 'version', 'contractVersion', 'edition', 'ready', 'database', 'schema', 'media', 'authentication', 'authenticated', 'scopes', 'files', 'operations',
  ]);

  // The same call with a key reports that key, and nothing else changes.
  const response = await post(keyed, '/v1/ops/service_status', {});
  assert.equal(response.status, 200);
  const withKey = ((await response.json()) as SuccessBody).result;
  assert.deepEqual(withKey, { ...documented, authenticated: true, scopes: ['library:read', 'library:write'] });
});

test('the error catalogue lists every code with status, retryability and whether it is implemented', () => {
  assert.deepEqual(PLANNED_ERRORS, {}, 'every code this build documents is one it can return');
  assert.deepEqual(
    contract.errors.map((error) => [error.code, error.status]),
    Object.keys(ERROR_CATALOG).map((code) => [code, 'implemented']),
  );
  assert.deepEqual(
    contract.errors.filter((error) => error.retryable).map((error) => error.code),
    ['removal_not_logged', 'checksum_mismatch', 'rate_limited', 'service_unavailable'],
  );
  for (const code of ['version_conflict', 'mutation_key_reused', 'media_not_ready', 'media_already_saved', 'unauthenticated', 'not_found']) {
    assert.ok(contract.errors.some((error) => error.code === code), code);
  }
  for (const error of contract.errors) assert.deepEqual({ httpStatus: error.httpStatus, retryable: error.retryable, message: error.message }, allErrors[error.code], error.code);
});

test('two shoots: continuing the rooftop returns identity, the explicit anchor and the previous frame', () => {
  const [continued] = scenario('two_shoots').steps;
  assert.ok(continued);
  assert.equal(continued.operation, 'reference_retrieve');
  const request = continued.request as RetrieveRequest;
  const result = success(continued).result as unknown as Ready;
  assert.equal(request.intent.kind, 'continue_scene');
  assert.equal(result.outcome, 'ready');
  assert.ok(result.scene);
  assert.equal(result.scene.sceneId, request.intent.sceneId);
  assert.ok(result.scene.anchor, 'the explicit anchor');
  assert.ok(result.scene.previousFrame, 'the previous frame');
  assert.notEqual(result.scene.anchor.referenceId, result.scene.previousFrame.referenceId);
  for (const frame of [result.scene.anchor, result.scene.previousFrame]) assert.equal(frame.scene?.sceneId, result.scene.sceneId, 'both belong to the continued scene');

  const [mina] = result.characters;
  assert.ok(mina);
  assert.ok(mina.identity.length > 0);
  for (const likeness of mina.identity) {
    assert.deepEqual(likeness.characters.filter((who) => who.characterId === mina.characterId).map((who) => who.role), ['primary_identity'], likeness.referenceId);
    assert.equal(likeness.scene, null, 'identity is not tied to a shoot');
  }
  // Identity covers more than one kind of media: a face and a voice.
  assert.ok(new Set(mina.identity.map((likeness) => likeness.mediaType)).size >= 2);
});

test('two shoots: a new shoot returns the same identity and nothing from the rooftop', () => {
  const [continued, fresh] = scenario('two_shoots').steps;
  assert.ok(continued && fresh);
  const rooftop = success(continued).result as unknown as Ready;
  const next = success(fresh).result as unknown as Ready;
  assert.deepEqual((fresh.request as RetrieveRequest).intent, { kind: 'new_scene' });
  assert.deepEqual((fresh.request as RetrieveRequest).characters, (continued.request as RetrieveRequest).characters);
  assert.equal(next.scene, null);
  // The same files in both; only the sentence beside each says, for the rooftop, where its look comes from.
  const files = (answer: Ready) => JSON.parse(JSON.stringify(answer.characters, (key, value: unknown) => (key === 'usage' ? undefined : value))) as unknown;
  assert.deepEqual(files(next), files(rooftop), 'identity must be the same in both shoots');
  assert.ok(rooftop.scene?.anchor && rooftop.scene.previousFrame);

  const text = JSON.stringify(fresh.response.body);
  const { anchor, previousFrame } = rooftop.scene;
  for (const leaked of [rooftop.scene.sceneId, rooftop.scene.name, anchor.referenceId, previousFrame.referenceId, anchor.description, previousFrame.description]) {
    assert.ok(!text.includes(leaked), `a new shoot must not inherit ${leaked}`);
  }
  // Not even what she wore there.
  for (const worn of [...anchor.characters, ...previousFrame.characters].flatMap((who) => who.tags)) {
    assert.ok(!text.includes(worn.value), `a new shoot must not inherit ${worn.category}: ${worn.value}`);
  }
});

/** The one file of a save, what the answer says about it, and the reference as the next search shows it. */
function savedFile(step: ContractExample): { file: SaveFile; saved: Saved; reference: Ref } {
  const { files } = step.request as SaveRequest;
  const saved = success(step).result as unknown as Saved;
  assert.deepEqual([files.length, saved.files.length], [1, 1], step.name);
  const [file] = files;
  const { references } = success(example('library_search', 'search_newest')).result as unknown as SearchResult;
  const reference = references.find((item) => item.referenceId === saved.files[0]?.referenceId);
  assert.ok(file && reference, step.name);
  assert.equal(reference.version, saved.files[0]?.version);
  return { file, saved, reference };
}

test('metadata-only correction keeps the reference id, bumps the version and preserves other characters', () => {
  const [saved, corrected, stale] = scenario('two_people_one_photo').steps;
  assert.ok(saved && corrected && stale);
  assert.deepEqual([saved.operation, corrected.operation, stale.operation], ['reference_save', 'reference_correct', 'reference_correct']);
  const before = savedFile(saved).reference;
  // The second writer, who held the old version, is shown the file as it was after the first one.
  const after = (success(stale).result as { notCorrected: [Ref] }).notCorrected[0];
  const [request] = (corrected.request as {
    files: [{ referenceId: string; expectedVersion: number; characters: { set: { characterId: string; role?: string; tags: { add: Tag[]; remove: Tag[] } }[] } }];
  }).files;
  assert.deepEqual(success(corrected).result.files, [{ referenceId: before.referenceId, version: before.version + 1 }]);

  assert.equal(request.referenceId, before.referenceId);
  assert.equal(request.expectedVersion, before.version);
  assert.ok(!JSON.stringify(operation('reference_correct').inputSchema).includes('"upload"'), 'a correction cannot carry media at all');
  assert.equal(after.referenceId, before.referenceId, 'the id must not change');
  assert.equal(after.version, before.version + 1);
  // Everything the patch did not name is exactly as it was: the file, its facts, its description and its shared tags.
  assert.deepEqual({ ...after, characters: [], version: 0 }, { ...before, characters: [], version: 0 });

  const edited = new Set(request.characters.set.map((item) => item.characterId));
  assert.equal(edited.size, 1);
  const untouched = (people: Who[]) => people.filter((who) => !edited.has(who.characterId));
  assert.ok(untouched(before.characters).length > 0, 'the example must include an unrelated character');
  assert.deepEqual(untouched(after.characters), untouched(before.characters), 'unrelated characters must be preserved');
  assert.deepEqual(after.characters.map((who) => who.characterId), before.characters.map((who) => who.characterId));

  for (const item of request.characters.set) {
    const was = before.characters.find((who) => who.characterId === item.characterId);
    const now = after.characters.find((who) => who.characterId === item.characterId);
    assert.ok(was && now);
    assert.equal(item.role, undefined, 'the example leaves the role out');
    assert.equal(now.role, was.role, 'a role left out of a patch is kept');
    assert.ok(item.tags.remove.length > 0 && item.tags.add.length > 0);
    for (const removed of item.tags.remove) assert.ok(was.tags.some(sameTag(removed)), 'the example must remove a tag that was there');
    assert.deepEqual(now.tags, [...was.tags.filter((kept) => !item.tags.remove.some(sameTag(kept))), ...item.tags.add]);
  }

  assert.equal(success(stale).result.outcome, 'changed_meanwhile');
  assert.deepEqual((stale.request as { files: { referenceId: string; expectedVersion: number }[] }).files.map((file) => [file.referenceId, file.expectedVersion]), [[before.referenceId, before.version]]);
});

/** How the contract says a tag is stored: lower case, single spaces. */
const storedAs = (item: Tag): Tag => ({ category: item.category.toLowerCase().replace(/\s+/g, ' '), value: item.value.toLowerCase().replace(/\s+/g, ' ') });

test('two people in one photo: shared tags describe the file, and each character keeps their own role and tags', () => {
  const [saved] = scenario('two_people_one_photo').steps;
  assert.ok(saved);
  const { file: request, reference } = savedFile(saved);
  const people = request.characters ?? [];
  assert.equal(people.length, 2);
  assert.equal(reference.characters.length, 2);
  assert.ok((request.tags ?? []).length > 0, 'the example must carry a tag about the whole file');

  // Tags are stored the way the contract says: lower case, single spaces.
  const stored = (tags: Tag[] | undefined) => (tags ?? []).map((item) => storedAs(tagSchema.parse(item)));
  assert.deepEqual(reference.tags, stored(request.tags));
  assert.notDeepEqual(reference.tags, request.tags, 'the example must show normalisation');
  for (const item of reference.tags) assert.doesNotMatch(item.category + item.value, /[A-Z]|\s{2,}/);

  for (const person of people) {
    const shown = reference.characters.find((who) => who.characterId === person.characterId);
    assert.ok(shown, person.characterId);
    assert.ok((person.tags ?? []).length > 0);
    assert.deepEqual(shown.tags, stored(person.tags), 'each character keeps exactly their own tags');
    // Nothing shared leaks onto a person, and nothing personal becomes a fact about the file.
    for (const shared of reference.tags) assert.ok(!shown.tags.some(sameTag(shared)));
    for (const own of shown.tags) assert.ok(!reference.tags.some(sameTag(own)));
  }
  const [first, second] = reference.characters;
  assert.ok(first && second);
  assert.notEqual(first.characterId, second.characterId);
  assert.deepEqual(first.tags.map((item) => item.category), second.tags.map((item) => item.category), 'the example gives both people the same kind of fact');
  assert.notDeepEqual(first.tags, second.tags, 'and each a different value: an outfit stays with the right person');
  assert.match(contract.conventions.tags ?? '', /kept apart/);
});

test('a role left out when saving is secondary context, and the answer says so in data and in words', () => {
  const [saved] = scenario('two_people_one_photo').steps;
  assert.ok(saved);
  const { file: request, saved: result, reference } = savedFile(saved);
  const omitted = (request.characters ?? []).filter((person) => person.role === undefined);
  const given = (request.characters ?? []).filter((person) => person.role !== undefined);
  assert.ok(omitted.length > 0 && given.length > 0, 'the example must show both an omitted and a given role');

  assert.deepEqual(result.files[0]?.defaultedRoles, omitted.map((person) => person.characterId), 'exactly the characters whose role was left out');
  for (const { characterId } of omitted) {
    const shown = reference.characters.find((who) => who.characterId === characterId);
    assert.equal(shown?.role, 'secondary_context');
    assert.ok(!JSON.stringify(result).includes(shown.name), 'a word that somebody wrote does not stay in an answer that is kept');
  }
  assert.match(result.notice ?? '', /secondary_context/);
  assert.match(result.notice ?? '', /reference_correct/, 'the notice says how to make it identity on purpose');
  for (const person of given) {
    assert.equal(reference.characters.find((who) => who.characterId === person.characterId)?.role, person.role);
  }

  // When every role is given nothing is defaulted and there is nothing to say.
  for (const documented of operation('reference_save').examples.filter((candidate) => candidate.response.body.ok)) {
    const answer = success(documented).result as unknown as Saved;
    if (answer.outcome !== 'saved') continue;
    const left = (documented.request as SaveRequest).files.map((file) => (file.characters ?? []).filter((person) => person.role === undefined).map((person) => person.characterId));
    assert.deepEqual(answer.files.map((file) => file.defaultedRoles), left, documented.name);
    assert.deepEqual(answer.files.map((file) => file.name), (documented.request as SaveRequest).files.map((file) => file.name), documented.name);
    assert.equal(answer.notice === null, left.flat().length === 0, documented.name);
  }

  // The default is the service’s, not the schema’s, and holds whatever the origin: no origin can turn an omitted role into identity.
  const saveSchema = operation('reference_save');
  const roleSchema = (saveSchema.inputSchema as { properties: { files: { items: { properties: { characters: { items: { required: string[]; properties: { role: { default?: unknown } } } } } } } } }).properties.files.items.properties.characters.items;
  assert.ok(!roleSchema.required.includes('role'));
  assert.equal(roleSchema.properties.role.default, undefined);
  for (const origin of ['captured', 'generated', 'unknown']) {
    const parsed = referenceSaveInput.parse({ ...(saved.request as SaveRequest), files: [{ ...request, origin }] });
    assert.deepEqual(parsed.files[0]?.characters.map((person) => person.role), (request.characters ?? []).map((person) => person.role), origin);
  }
  assert.match(contract.conventions.roles ?? '', /secondary_context\s+whatever the origin/);
  assert.match(saveSchema.summary, /secondary_context whatever the origin/);
});

test('saving a shot never changes the scene anchor: a generated frame becomes the previous frame, not the anchor', () => {
  const [, savedFrame] = scenario('reuse_terms_before_inventing').steps;
  const [read] = scenario('anchor_changes_only_on_purpose').steps;
  assert.ok(savedFrame && read);
  assert.equal(savedFrame.operation, 'reference_save');
  const { file: request, reference: saved } = savedFile(savedFrame);
  assert.equal(request.origin, 'generated');
  assert.ok(request.sceneId);
  assert.equal(saved.scene?.sceneId, request.sceneId);
  assert.ok(saved.characters.every((who) => who.role === 'secondary_context'));

  // The scene the shot was saved into has the anchor it had: the new shot is only its newest frame.
  const [earlier] = scenario('two_shoots').steps;
  assert.ok(earlier);
  const anchorBefore = (success(earlier).result as unknown as Ready).scene?.anchor?.referenceId;
  const after = (success(read).result as unknown as Ready).scene;
  assert.equal(read.operation, 'reference_retrieve');
  assert.ok(anchorBefore && after?.anchor && after.previousFrame);
  assert.equal(after.sceneId, request.sceneId);
  assert.equal(after.anchor.referenceId, anchorBefore, 'saving must not move the anchor');
  assert.notEqual(after.anchor.referenceId, saved.referenceId);
  assert.equal(after.previousFrame.referenceId, saved.referenceId, 'the saved shot is the previous frame, not the anchor');
  const { usage, ...frame } = after.previousFrame as Ref & { usage: string };
  assert.deepEqual(frame, saved);
  assert.match(usage, /newest picture or video of the scene/);

  // No save input can carry an anchor instruction at all, and no save result reports a scene’s anchor.
  assert.deepEqual(propertiesOf(operation('reference_save').inputSchema), ['files', 'mutationKey', 'upload']);
  assert.deepEqual(propertiesOf((operation('reference_save').inputSchema as { properties: { files: { items: unknown } } }).properties.files.items), ['characters', 'description', 'fileName', 'name', 'origin', 'projects', 'sceneId', 'tags']);
  assert.ok(!/anchor/i.test(JSON.stringify(success(savedFrame).result)));
  assert.match(contract.conventions.anchors ?? '', /Saving never changes a scene anchor/);
});

test('a deliberate anchor change is accepted whatever the origin or role of the new frame', () => {
  const [read, changed] = scenario('anchor_changes_only_on_purpose').steps;
  assert.ok(read && changed);
  const sceneBefore = (success(read).result as unknown as Ready).scene;
  assert.ok(sceneBefore?.anchor && sceneBefore.previousFrame);
  const request = changed.request as { sceneId: string; referenceId: string; expectedVersion: number; mutationKey: string };

  assert.equal(changed.operation, 'scene_anchor_set');
  assert.equal(request.sceneId, sceneBefore.sceneId);
  assert.equal(request.expectedVersion, sceneBefore.version, 'the version is the one the read just returned');
  const chosen = sceneBefore.previousFrame;
  assert.equal(request.referenceId, chosen.referenceId);
  assert.equal(chosen.origin, 'generated');
  assert.ok(chosen.characters.length > 0 && chosen.characters.every((who) => who.role === 'secondary_context'));

  const scene = (success(changed).result as { scene: { sceneId: string; anchorReferenceId: string | null; version: number } }).scene;
  assert.equal(scene.sceneId, request.sceneId);
  assert.equal(scene.anchorReferenceId, chosen.referenceId, 'the explicit change must take effect');
  assert.notEqual(scene.anchorReferenceId, sceneBefore.anchor.referenceId, 'the example must replace an existing anchor');
  assert.equal(scene.version, request.expectedVersion + 1);

  // Nothing in the contract can refuse an anchor because of where the frame came from.
  // (origin_not_allowed is about the HTTP Origin header, so match on anchors and generated media.)
  assert.deepEqual(contract.errors.filter((error) => /anchor|generated/i.test(error.code + error.message)), []);
  assert.deepEqual(propertiesOf(operation('scene_anchor_set').inputSchema), ['expectedVersion', 'mutationKey', 'referenceId', 'sceneId']);

  // The anchor can also be cleared on purpose, and a new scene starts without one.
  const cleared = example('scene_anchor_set', 'clear_scene_anchor');
  assert.equal((cleared.request as { referenceId: unknown }).referenceId, null);
  assert.equal((success(cleared).result as { scene: { anchorReferenceId: unknown } }).scene.anchorReferenceId, null);
  assert.equal((success(example('scene_define', 'define_scene')).result as { scene: { anchorReferenceId: unknown } }).scene.anchorReferenceId, null);
});

test('an ambiguous name asks with candidates; the follow-up uses a stable id', () => {
  const [byName, byId] = scenario('name_ambiguity').steps;
  assert.ok(byName && byId);
  assert.deepEqual([byName.operation, byId.operation], ['character_inspect', 'character_inspect']);
  const asked = success(byName).result as { outcome: string; question: string; candidates: Candidate[] };
  const named = (byName.request as { character: Selector }).character;
  assert.equal(named.by, 'name');
  assert.equal(asked.outcome, 'needs_disambiguation');
  assert.ok(asked.candidates.length >= 2);
  assert.equal(new Set(asked.candidates.map((candidate) => candidate.characterId)).size, asked.candidates.length);
  assert.ok(asked.question.endsWith('?'));
  // Each candidate really answers to the name, by name or alias, without regard to case.
  for (const candidate of asked.candidates) {
    assert.ok([candidate.name, ...candidate.aliases].some((known) => known.toLowerCase() === named.name?.toLowerCase()), candidate.name);
  }
  // Nothing was picked: the answer carries candidates and nothing about any one of them.
  assert.deepEqual(Object.keys(asked).sort(), ['candidateCount', 'candidates', 'outcome', 'question']);

  const selector = (byId.request as { character: Selector }).character;
  assert.equal(selector.by, 'id');
  assert.ok(asked.candidates.some((candidate) => candidate.characterId === selector.characterId));
  const found = success(byId).result as { outcome: string; character: Candidate };
  assert.equal(found.outcome, 'found');
  assert.equal(found.character.characterId, selector.characterId);
  assert.match(contract.conventions.names ?? '', /never picks/);
});

test('defining a character whose name is taken creates nothing and asks; a name nobody answers to is reported, not guessed', () => {
  const taken = example('character_define', 'define_character_name_taken');
  const asked = success(taken).result as { outcome: string; question: string; candidates: Candidate[]; character?: unknown };
  assert.equal(asked.outcome, 'needs_disambiguation');
  assert.equal(asked.character, undefined);
  assert.ok(asked.question.endsWith('?'));
  assert.ok(asked.candidates.some((candidate) => candidate.name === (taken.request as { name: string }).name));
  assert.ok(propertiesOf(operation('character_define').inputSchema).includes('confirmDistinct'));

  assert.deepEqual(success(example('character_inspect', 'inspect_unknown_name')).result, { outcome: 'not_found', nextStep: NO_SUCH_NAME });
  const missing = example('reference_retrieve', 'retrieve_unknown_name');
  assert.deepEqual(success(missing).result, { outcome: 'not_found', missing: (missing.request as RetrieveRequest).characters.map((selector) => selector.name), nextStep: NO_SUCH_NAME });
});

test('a retried mutation with the same key replays the original result', () => {
  const [first, retry, reused] = scenario('safe_retry').steps;
  assert.ok(first && retry && reused);
  assert.deepEqual(retry.request, first.request);
  const original = success(first).result as unknown as Saved;
  const replay = success(retry).result as unknown as Saved;
  assert.equal(original.replayed, false);
  assert.equal(replay.replayed, true);
  assert.deepEqual(replay.files, original.files);
  assert.deepEqual({ ...replay, replayed: false }, original, 'the replay is the first result in full, notice included');
  assert.equal((reused.request as { mutationKey: string }).mutationKey, (first.request as { mutationKey: string }).mutationKey);
  assert.notDeepEqual(reused.request, first.request);
  assert.equal(failureOf(reused).error.code, 'mutation_key_reused');
  assert.match(contract.retry.mutations ?? '', /replayed=true/);
});

test('writes to existing records require a stable id, a mutation key and a version check', () => {
  for (const name of ['reference_correct', 'scene_anchor_set', 'library_rename']) {
    const schema = operation(name).inputSchema as { required: string[]; properties: { files?: { items: { required: string[] } } } };
    assert.ok(schema.required.includes('mutationKey'), name);
    assert.ok((schema.properties.files?.items ?? schema).required.includes('expectedVersion'), name);
    assert.equal(JSON.stringify(schema).includes('"name"'), name === 'library_rename', `${name}: a name goes in only where it is what changes`);
    assert.ok(!JSON.stringify(schema).includes('"by"'), `${name} must not accept a selector`);
  }
  for (const candidate of contract.operations) {
    const schema = candidate.inputSchema as { required?: string[] };
    // Preparing an upload changes nothing in the library, and a second address is not a mistake.
    assert.equal(schema.required?.includes('mutationKey') ?? false, candidate.mutation && candidate.name !== 'upload_prepare', `${candidate.name}: a mutation key is required of every write and of no read`);
    assert.ok(!candidate.mutation || !JSON.stringify(schema).includes('"by"'), `${candidate.name}: a write must not select by name`);
  }
  // The only writes that take a name are the two that create the named record and the one that renames it, by its id. A project has nothing but its name.
  const takesName = contract.operations.filter((candidate) => candidate.mutation && propertiesOf(candidate.inputSchema).includes('name')).map((candidate) => candidate.name);
  assert.deepEqual(takesName, ['character_define', 'scene_define', 'project_update', 'library_rename']);
  assert.match(contract.conventions.identifiers ?? '', /never names/);
});

test('the contract carries no private bytes or secrets, and no link but the one-time addresses, the one to approve a removal and the one to the board of a project', () => {
  const prepared = ['upload_prepare', 'download_prepare', 'library_export'];
  const offenders: string[] = [];
  const visit = (value: unknown, path: string): void => {
    if (typeof value === 'string') {
      if (/[a-z][a-z0-9+.-]*:\/\/|data:[a-z]+\/|^[A-Za-z0-9+/=]{200,}$|-----BEGIN|\/(?:home|Users|var|tmp)\//.test(value.replaceAll(/https:\/\/models\.example\.test\/(?:v1\/files\/once\/[UVWDE]{43}|approve\?approval=[0-9a-f]{32}|library\?library=wsp_[0-9a-z]{26}&project=prj_[0-9a-z]{26})/g, ''))) offenders.push(path);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => { visit(item, `${path}[${String(index)}]`); });
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        if (key === '$schema') continue;
        visit(item, `${path}.${key}`);
      }
    }
  };
  visit(contract, 'contract');
  assert.deepEqual(offenders, []);

  // No operation, implemented or planned, has a field that could carry media by value, a location or a credential.
  const media = JSON.stringify(contract.operations.map((candidate) => [candidate.inputSchema, prepared.includes(candidate.name) ? {} : candidate.outputSchema]));
  const board = [operation('project_update'), operation('library_search')].map((candidate) => JSON.stringify(candidate.outputSchema).match(/"url":\{/g)?.length);
  assert.deepEqual(board, [1, 1], 'the page where the user sees a project, and nothing else');
  assert.ok(!/"(?:uri|href|link|bytes|base64|data|content|path|file|filePath|token|key|password|secret)"/i.test(media), 'no media-by-value or credential fields');
  for (const name of prepared) {
    const fields = JSON.stringify(operation(name).outputSchema);
    assert.match(fields, /"url"/, name);
    assert.ok(!/"(?:uri|href|link|bytes|base64|data|content|path|file|filePath|token|key|password|secret)"/i.test(fields), name);
  }
  // Examples name uploads by an opaque id, and a save answers with no word somebody wrote but the names of files and projects.
  const uploads = new Set<string>();
  const collect = (value: unknown, key: string): void => {
    if (typeof value === 'string') {
      if (key === 'upload') uploads.add(value);
    } else if (Array.isArray(value)) {
      for (const item of value) collect(item, key);
    } else if (value && typeof value === 'object') {
      for (const [name, item] of Object.entries(value)) collect(item, name);
    }
  };
  collect(everyExample().map((documented) => documented.request), '');
  assert.ok(uploads.size >= 1);
  for (const value of uploads) assert.match(value, /^upl_[0-9a-z]{26}$/);
  assert.ok(!/mediaHandle|"mh_/.test(JSON.stringify(contract)), 'there is no handle for a single file');
});

test('a save without an upload saves nothing and says how to move the file', async () => {
  const documented = example('reference_save', 'save_without_a_file_bridge');
  const request = documented.request as SaveRequest;
  assert.equal(request.upload, undefined);
  const result = success(documented).result as { outcome: string; nextStep: string; reference?: unknown; replayed?: unknown };
  assert.equal(result.outcome, 'file_bridge_required');
  assert.deepEqual(Object.keys(result).sort(), ['nextStep', 'outcome'], 'no reference, nothing saved');
  assert.match(result.nextStep, /^Nothing was saved\./);
  assert.match(result.nextStep, /upload_prepare.*upload id/);
  assert.match(result.nextStep, /ask the user/);
  assert.ok(!(operation('reference_save').inputSchema as { required: string[] }).required.includes('upload'));

  // This is what the running service answers, over both transports, and it needs no database to say it.
  const response = await post(keyed, '/v1/ops/reference_save', request);
  assert.equal(response.status, 200);
  const actual = (await response.json()) as SuccessBody;
  assert.deepEqual({ ...actual, requestId: documented.response.body.requestId }, documented.response.body);
  const viaMcp = await withMcp(keyed, (client) => client.callTool({ name: 'reference_save', arguments: request as unknown as Record<string, unknown> }));
  assert.notEqual(viaMcp.isError, true);
  assert.deepEqual(viaMcp.structuredContent, result);

  // A file that is not there yet is an error, not a save.
  assert.equal(failureOf(example('reference_save', 'save_with_an_unfinished_upload')).error.code, 'media_not_ready');
});

// ── Finding and choosing without downloading ───────────────────────────────────────────────
test('a fresh agent that knows only the name Mina finds her stable id and the file it wants in one search', () => {
  const found = scenario('find_by_name_and_choose_without_downloading');
  const [search] = found.steps;
  assert.ok(search);
  assert.equal(search.operation, 'library_search');
  // No id is known up front: the request carries words only.
  const request = search.request as SearchRequest;
  assert.ok(request.query);
  assert.ok(!/(chr|scn|ref)_/.test(JSON.stringify(request)));
  const result = success(search).result as unknown as SearchResult;
  assert.ok(result.characters.length > 0);
  for (const candidate of result.characters) assert.match(candidate.characterId, /^chr_/);

  // Every word of the query appears somewhere on each reference returned.
  const words = request.query.toLowerCase().split(/\s+/);
  assert.ok(words.length >= 2, 'the example must combine words');
  assert.ok(result.references.length > 0);
  for (const reference of result.references) {
    const haystack = JSON.stringify(reference).toLowerCase();
    for (const word of words) assert.ok(haystack.includes(word), `${reference.referenceId} does not mention ${word}`);
    assert.equal(reference.mediaType, request.mediaType);
    assert.ok(reference.characters.some((who) => result.characters.some((candidate) => candidate.characterId === who.characterId)));
  }
  // The scenario says the file is fetched only after choosing.
  assert.match(found.description, /Only then does the agent download it, with download_prepare/);
  assert.match(contract.conventions.names ?? '', /starts with library_search/);
});

test('search results carry what is needed to choose a file without downloading it', () => {
  const output = operation('library_search').outputSchema as { required: string[]; properties: Record<string, { items: ObjectSchema }> };
  assert.deepEqual(propertiesOf(output), ['characters', 'nextCharacterCursor', 'nextCursor', 'nextSceneCursor', 'nextStep', 'projects', 'references', 'scenes']);
  assert.deepEqual([...output.required].sort(), ['characters', 'nextCharacterCursor', 'nextCursor', 'nextSceneCursor', 'projects', 'references', 'scenes']);
  const referenceSchema = output.properties.references?.items;
  assert.deepEqual([...(referenceSchema?.required ?? [])].sort(), [
    'characters', 'createdAt', 'description', 'durationMs', 'fileName', 'format', 'height', 'mediaType', 'origin', 'projects', 'referenceId', 'scene', 'sizeBytes', 'tags', 'version', 'width',
  ]);
  assert.deepEqual(propertiesOf(referenceSchema), [...(referenceSchema?.required ?? [])].sort());
  assert.deepEqual([...(((referenceSchema?.properties?.characters as ObjectSchema | undefined)?.items?.required) ?? [])].sort(), ['characterId', 'name', 'role', 'tags']);
  assert.deepEqual([...(output.properties.characters?.items.required ?? [])].sort(), ['aliases', 'characterId', 'name', 'version']);
  assert.deepEqual([...(output.properties.scenes?.items.required ?? [])].sort(), ['anchorReferenceId', 'characterIds', 'name', 'sceneId', 'version']);

  const searches = operation('library_search').examples.filter((search) => search.response.body.ok);
  const references = searches.filter((search) => (search.request as { unlabelled?: boolean }).unlabelled !== true).flatMap((search) => (success(search).result as unknown as SearchResult).references);
  assert.ok(references.length >= 4);
  for (const reference of references) {
    assert.ok(reference.description.length > 0, `${reference.referenceId} has no description`);
    assert.ok(reference.characters.length > 0);
    for (const who of reference.characters) assert.match(who.role, /^(primary_identity|secondary_context)$/);
    assert.ok(reference.version >= 1);
    assert.match(reference.origin, /^(captured|generated|unknown)$/);
    // The facts fit the kind of media: pixels for pictures and video, a length for video and audio.
    assert.equal(reference.width !== null && reference.height !== null, reference.mediaType !== 'audio', reference.referenceId);
    assert.equal(reference.durationMs !== null, reference.mediaType !== 'image', reference.referenceId);
  }
  // The examples show an image and a video, a file in a scene and one outside any, shared tags and per-character tags.
  assert.ok(new Set(references.map((reference) => reference.mediaType)).size >= 2);
  assert.ok(references.some((reference) => reference.scene !== null) && references.some((reference) => reference.scene === null));
  assert.ok(references.some((reference) => reference.tags.length > 0));
  assert.ok(references.some((reference) => reference.characters.some((who) => who.tags.length > 0)));
  assert.ok(references.some((reference) => reference.characters.length >= 2));
});

test('search filters do what they say: tags match the file or a character in it, and ids narrow scenes; pages have a cursor', () => {
  const byTag = example('library_search', 'search_by_tag');
  const request = byTag.request as SearchRequest;
  const result = success(byTag).result as unknown as SearchResult;
  assert.ok(request.tags && request.characterIds && request.mediaType);
  assert.ok(result.references.length > 0);
  for (const reference of result.references) {
    assert.equal(reference.mediaType, request.mediaType);
    for (const wanted of request.tags) {
      const carried = [...reference.tags, ...reference.characters.flatMap((who) => who.tags)];
      assert.ok(carried.some((item) => item.category === wanted.category && (wanted.value === undefined || item.value === wanted.value)), `${reference.referenceId} lacks ${wanted.category}`);
    }
    for (const id of request.characterIds) assert.ok(reference.characters.some((who) => who.characterId === id));
  }
  for (const found of result.scenes) for (const id of request.characterIds) assert.ok(found.characterIds.includes(id), found.sceneId);
  assert.equal(result.nextCursor, null);

  const newest = example('library_search', 'search_newest');
  const page = success(newest).result as unknown as SearchResult;
  assert.equal(page.references.length, (newest.request as SearchRequest).limit);
  assert.ok(page.nextCursor, 'a full page says there is more');
  const times = page.references.map((reference) => reference.createdAt);
  assert.deepEqual(times, [...times].sort().reverse(), 'newest first');
  assert.ok(page.characters.length >= 2, 'the example shows two characters with similar names, told apart by id');
});

test('tags_in_use lists categories and values with counts, most used first, for the workspace or for one character', () => {
  const examples = operation('tags_in_use').examples;
  assert.deepEqual(examples.map((documented) => (success(documented).result as unknown as TermList).scope).sort(), ['character', 'workspace']);
  for (const documented of examples) {
    const result = success(documented).result as unknown as TermList;
    assert.equal(result.scope, (documented.request as { characterId?: string }).characterId === undefined ? 'workspace' : 'character', documented.name);
    assert.ok(result.categories.length >= 2, documented.name);
    assert.equal(new Set(result.categories.map((item) => item.category)).size, result.categories.length, documented.name);
    const totals = result.categories.map((item) => item.count);
    assert.deepEqual(totals, [...totals].sort((a, b) => b - a), `${documented.name}: categories most used first`);
    for (const item of result.categories) {
      assert.ok(item.values.length > 0, item.category);
      const counts = item.values.map((entry) => entry.count);
      assert.deepEqual(counts, [...counts].sort((a, b) => b - a), `${documented.name}/${item.category}: values most used first`);
      for (const entry of item.values) {
        assert.ok(Number.isInteger(entry.count) && entry.count >= 1 && entry.count <= item.count, `${item.category}: ${entry.value}`);
        assert.equal(entry.value, storedAs({ category: item.category, value: entry.value }).value, 'terms are listed as stored');
      }
      assert.ok(item.count <= counts.reduce((sum, count) => sum + count, 0), `${item.category}: more references than uses`);
    }
    assert.equal(result.truncated, false);
  }
});

test('an agent reuses an existing term before inventing one, so old and new files answer to the same search', () => {
  const reuse = scenario('reuse_terms_before_inventing');
  const [listed, saved] = reuse.steps;
  assert.ok(listed && saved);
  assert.deepEqual([listed.operation, saved.operation], ['tags_in_use', 'reference_save']);
  const terms = (success(listed).result as unknown as TermList).categories.flatMap((item) => item.values.map((entry) => ({ category: item.category, value: entry.value })));
  const { file: request, reference } = savedFile(saved);
  const asked = (listed.request as { characterId: string }).characterId;
  const person = request.characters?.find((item) => item.characterId === asked);
  assert.ok(person, 'the save is about the character whose terms were listed');
  const used = [...(request.tags ?? []), ...(person.tags ?? [])];
  assert.ok(used.length >= 2);
  for (const item of used) assert.ok(terms.some(sameTag(item)), `${item.category}: ${item.value} was invented, not reused`);
  // The term is stored as it was sent, so the search that found the earlier files finds this one.
  assert.deepEqual(reference.characters.find((who) => who.characterId === asked)?.tags, person.tags);
  const byTag = example('library_search', 'search_by_tag');
  assert.ok((success(byTag).result as unknown as SearchResult).references.some((found) => found.referenceId === reference.referenceId));
  for (const wanted of (byTag.request as SearchRequest).tags ?? []) assert.ok(terms.some((item) => item.category === wanted.category && item.value === wanted.value));
  assert.match(operation('reference_save').summary, /tags_in_use/);
});

// ── Vocabulary ─────────────────────────────────────────────────────────────────────────────
test('the words subject, cast and group appear in no operation name, schema property, value or example', () => {
  const BANNED = new Set(['subject', 'subjects', 'cast', 'casts', 'group', 'groups']);
  const wordsOf = (identifier: string): string[] =>
    identifier.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 0);
  const offenders: string[] = [];
  const check = (identifier: string, where: string): void => {
    if (wordsOf(identifier).some((word) => BANNED.has(word)) || /^(sub|sbj|grp|cst)_/.test(identifier)) offenders.push(`${where}: ${identifier}`);
  };
  // Every key anywhere in the generated contract: schema properties, example fields, section names.
  // Free prose (summaries, descriptions, conventions) is not an identifier and is skipped; example values are not.
  const PROSE = new Set(['summary', 'description', '$comment']);
  const visit = (value: unknown, where: string, inExample: boolean, inSchema: boolean): void => {
    if (typeof value === 'string') {
      if (inExample || inSchema) check(value, where);
    } else if (Array.isArray(value)) {
      value.forEach((item, index) => { visit(item, `${where}[${String(index)}]`, inExample, inSchema); });
    } else if (value && typeof value === 'object') {
      for (const [key, item] of Object.entries(value)) {
        check(key, where);
        const schemaHere = inSchema || /Schema$/.test(key);
        // Inside a schema only the words a client must send or will read count: names, enum members, constants.
        if (schemaHere && !inExample && typeof item === 'string' && key !== 'const') continue;
        if (schemaHere && !inExample && key === 'pattern') continue;
        if (!inExample && !schemaHere && PROSE.has(key)) continue;
        visit(item, `${where}.${key}`, inExample || key === 'request' || key === 'response', schemaHere);
      }
    }
  };
  visit({ operations: contract.operations, scenarios: contract.scenarios, account: { routes: contract.account.routes }, envelope: contract.envelope }, 'contract', false, false);
  for (const section of [contract.transports.rest, contract.transports.files, contract.transports.mcp, contract.retry, contract.conventions, contract.account.rules]) {
    for (const key of Object.keys(section)) check(key, 'section');
  }
  for (const candidate of contract.operations) check(candidate.name, 'operation');
  for (const documented of everyExample()) check(documented.name, 'example');
  for (const candidate of contract.scenarios) check(candidate.name, 'scenario');
  for (const error of contract.errors) check(error.code, 'error');
  assert.deepEqual(offenders, []);

  // The check itself can tell a whole word from a fragment.
  assert.deepEqual(wordsOf('subjectIds'), ['subject', 'ids']);
  assert.deepEqual(wordsOf('GROUPING_castAway'), ['grouping', 'cast', 'away']);
  assert.ok(!wordsOf('GROUPING broadcast').some((word) => BANNED.has(word)));

  // The same holds for the committed file’s keys, read as text.
  const keys = [...serializeContract(contract).matchAll(/"([A-Za-z_$][A-Za-z0-9_$]*)":/g)].map((match) => match[1] ?? '');
  assert.ok(keys.length > 500);
  assert.deepEqual([...new Set(keys.filter((key) => wordsOf(key).some((word) => BANNED.has(word))))], []);

  // Characters are what the old subjects became, with their own id prefix; groups are simply absent.
  assert.match(contract.conventions.identifiers ?? '', /chr_, scn_, ref_/);
  assert.match(contract.conventions.characters ?? '', /no character groups/);
  assert.deepEqual(contract.operations.map((candidate) => candidate.name).filter((name) => name.startsWith('character_')), ['character_inspect', 'character_define']);
});
