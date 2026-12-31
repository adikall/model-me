import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import * as z from 'zod';
import { buildContract, CONTRACT_PATH } from '../../src/contract/build.ts';
import type { Contract } from '../../src/contract/build.ts';
import { PLANNED_OPERATIONS } from '../../src/contract/planned.ts';
import { buildRegistry } from '../../src/ops/index.ts';
import { createRegistry } from '../../src/ops/registry.ts';
import { postJson, READY, startTestApp, variantProbe, withoutScopes } from '../support/app.ts';
import type { TestApp } from '../support/app.ts';

/**
 * What a client is told (MCP tools/list and the generated contract) must be what the service
 * accepts and returns. `test_variant_probe` is a test-only implemented operation with the
 * two shapes that are easy to describe wrongly: defaulted inputs and a union-of-objects result.
 */
interface Schema {
  type?: string;
  required?: string[];
  additionalProperties?: unknown;
  properties?: Record<string, Schema & Record<string, unknown>>;
  oneOf?: Schema[];
  anyOf?: Schema[];
}

let app: TestApp;
before(async () => {
  app = await startTestApp({ extraOperations: [variantProbe], authenticator: withoutScopes });
});
after(() => app.close());

async function withClient<T>(mode: 'legacy' | 'auto', run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'schema-test', version: '0.0.0' }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${app.baseUrl}/mcp`)));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

const fixtureContract = buildContract(createRegistry([variantProbe]));
/** The production registry without a database: its operations are listed, which is all these tests need. */
const production = buildRegistry({ version: '0.0.0-test', edition: 'community', readiness: () => Promise.resolve(READY) });
const contractEntry = (contract: Contract, name: string): Contract['operations'][number] & { inputSchema: Schema; outputSchema: Schema } => {
  const found = contract.operations.find((operation) => operation.name === name);
  assert.ok(found, name);
  return found;
};

for (const mode of ['legacy', 'auto'] as const) {
  test(`[${mode}] tools/list describes defaulted inputs as optional and keeps the schema strict and constrained`, async () => {
    const { tools } = await withClient(mode, (client) => client.listTools());
    const input = tools.find((tool) => tool.name === 'test_variant_probe')?.inputSchema as Schema | undefined;
    assert.ok(input);
    assert.equal(input.type, 'object');
    assert.deepEqual(input.required ?? [], [], 'a field with a default (or an optional one) was advertised as required');
    assert.equal(input.additionalProperties, false, 'strictness was lost');
    assert.deepEqual(input.properties?.want, { default: 'found', type: 'string', enum: ['found', 'not_found', 'malformed'] });
    assert.deepEqual(input.properties.limit, { default: 3, type: 'integer', minimum: 1, maximum: 5 });
    assert.deepEqual(input.properties.note, { type: 'string', maxLength: 16 });
  });

  test(`[${mode}] tools/list describes a union-of-objects result with an object root and every variant intact`, async () => {
    const { tools } = await withClient(mode, (client) => client.listTools());
    const output = tools.find((tool) => tool.name === 'test_variant_probe')?.outputSchema as Schema | undefined;
    assert.ok(output);
    assert.equal(output.type, 'object', 'MCP requires an output schema whose root type is object');
    assert.deepEqual(output.oneOf, [
      {
        type: 'object',
        properties: { outcome: { type: 'string', const: 'found' }, limit: { type: 'integer', minimum: 1, maximum: 5 }, version: { type: 'integer', minimum: 1, maximum: 9007199254740991 } },
        required: ['outcome', 'limit', 'version'],
        additionalProperties: false,
      },
      {
        type: 'object',
        properties: { outcome: { type: 'string', const: 'not_found' }, reason: { type: 'string', maxLength: 40 } },
        required: ['outcome', 'reason'],
        additionalProperties: false,
      },
    ]);

    // The advertised schema still tells the variants apart: it is not a bare "any object".
    const advertised = z.fromJSONSchema(output as Parameters<typeof z.fromJSONSchema>[0]);
    for (const valid of [{ outcome: 'found', limit: 3, version: 7 }, { outcome: 'not_found', reason: 'nothing matched' }]) {
      assert.ok(advertised.safeParse(valid).success, JSON.stringify(valid));
    }
    for (const invalid of [
      { outcome: 'found', reason: 'mixed variants' },
      { outcome: 'found', limit: 3, version: 7, reason: 'extra' },
      { outcome: 'found', limit: 9, version: 7 },
      { outcome: 'not_found' },
      { outcome: 'other', reason: 'x' },
      {},
      'found',
      [],
    ]) {
      assert.ok(!advertised.safeParse(invalid).success, `accepted ${JSON.stringify(invalid)}`);
    }
  });

  test(`[${mode}] a real client can omit defaulted inputs and receives each variant as structured content`, async () => {
    await withClient(mode, async (client) => {
      await client.listTools(); // the client now validates results against the advertised output schema
      const omitted = await client.callTool({ name: 'test_variant_probe', arguments: {} });
      assert.notEqual(omitted.isError, true);
      assert.deepEqual(omitted.structuredContent, { outcome: 'found', limit: 3, version: 7 });

      const noArguments = await client.callTool({ name: 'test_variant_probe' });
      assert.deepEqual(noArguments.structuredContent, { outcome: 'found', limit: 3, version: 7 });

      const explicit = await client.callTool({ name: 'test_variant_probe', arguments: { limit: 5, note: 'n' } });
      assert.deepEqual(explicit.structuredContent, { outcome: 'found', limit: 5, version: 7 });

      const other = await client.callTool({ name: 'test_variant_probe', arguments: { want: 'not_found' } });
      assert.notEqual(other.isError, true);
      assert.deepEqual(other.structuredContent, { outcome: 'not_found', reason: 'nothing matched' });
    });
  });

  test(`[${mode}] invalid input and a result that fits no variant are refused over MCP exactly as over REST`, async () => {
    await withClient(mode, async (client) => {
      await client.listTools();
      for (const [args, code] of [
        [{ limit: 6 }, 'invalid_input'],
        [{ want: 'everything' }, 'invalid_input'],
        [{ limit: 3, surprise: true }, 'invalid_input'],
        [{ want: null }, 'invalid_input'],
        [{ want: 'malformed' }, 'internal'],
      ] as const) {
        const viaMcp = await client.callTool({ name: 'test_variant_probe', arguments: args });
        const viaRest = (await (await postJson(app.baseUrl, '/v1/ops/test_variant_probe', args)).json()) as { ok: boolean; error: unknown };
        assert.equal(viaMcp.isError, true, JSON.stringify(args));
        assert.equal(viaMcp.structuredContent, undefined);
        const envelope = JSON.parse((viaMcp.content as { text: string }[])[0]?.text ?? '') as { error: { code: string } };
        assert.equal(envelope.error.code, code, JSON.stringify(args));
        assert.deepEqual(envelope.error, viaRest.error);
      }
    });
  });
}

test('the generated contract gives an implemented operation the same schemas as tools/list', async () => {
  const { tools } = await withClient('auto', (client) => client.listTools());
  const tool = tools.find((candidate) => candidate.name === 'test_variant_probe');
  const entry = contractEntry(fixtureContract, 'test_variant_probe');
  assert.equal(entry.status, 'implemented');
  assert.deepEqual(entry.inputSchema, tool?.inputSchema);
  assert.deepEqual(entry.outputSchema, tool?.outputSchema);
  assert.deepEqual(entry.inputSchema.required ?? [], []);
  assert.equal(entry.outputSchema.type, 'object');
});

test('every schema in the committed contract has an object root; union results keep their variants', async () => {
  const committed = JSON.parse(await readFile(CONTRACT_PATH, 'utf8')) as Contract;
  assert.equal(committed.operations.length, production.list().length + PLANNED_OPERATIONS.length);
  const unions: Record<string, (string | undefined)[]> = {};
  for (const operation of committed.operations) {
    const { inputSchema, outputSchema } = contractEntry(committed, operation.name);
    assert.equal(inputSchema.type, 'object', `${operation.name} input`);
    assert.equal(inputSchema.additionalProperties, false, `${operation.name} input is not strict`);
    assert.equal(outputSchema.type, 'object', `${operation.name} output`);
    if (outputSchema.oneOf === undefined) {
      assert.equal(outputSchema.additionalProperties, false, `${operation.name} output is not strict`);
      continue;
    }
    for (const variant of outputSchema.oneOf) {
      assert.equal(variant.type, 'object', operation.name);
      assert.equal(variant.additionalProperties, false, operation.name);
      assert.ok(variant.required?.includes('outcome'), `${operation.name}: a variant cannot be told apart without its outcome`);
    }
    unions[operation.name] = outputSchema.oneOf.map((variant) => (variant.properties?.outcome as { const?: string } | undefined)?.const);
  }
  assert.deepEqual(unions, {
    character_inspect: ['found', 'needs_disambiguation', 'not_found'],
    reference_retrieve: ['ready', 'incomplete', 'needs_disambiguation', 'not_found'],
    character_define: ['created', 'needs_disambiguation'],
    library_remove: ['needs_approval', 'files_remain', 'removed', 'declined'],
    library_rename: ['character_renamed', 'scene_renamed', 'needs_disambiguation'],
    reference_save: ['saved', 'file_bridge_required'],
    reference_correct: ['corrected', 'changed_meanwhile'],
    project_update: ['updated', 'no_such_project'],
  });
});

test('for every operation, implemented or planned, the contract schemas accept and reject exactly what the source schemas do', async () => {
  const committed = JSON.parse(await readFile(CONTRACT_PATH, 'utf8')) as Contract;
  const sources: { name: string; input: z.ZodObject; output: z.ZodType }[] = [...production.list(), ...PLANNED_OPERATIONS];
  assert.deepEqual(sources.map((source) => source.name), committed.operations.map((operation) => operation.name));
  let examples = 0;
  for (const source of sources) {
    const entry = contractEntry(committed, source.name);
    // Defaulted input fields are optional to send.
    const shape = source.input.shape as Record<string, z.ZodType>;
    const optional = Object.keys(shape).filter((key) => shape[key]?.safeParse(undefined).success);
    for (const key of optional) assert.ok(!(entry.inputSchema.required ?? []).includes(key), `${source.name}.${key} is optional to send but listed as required`);
    for (const key of Object.keys(shape).filter((name) => !optional.includes(name))) {
      assert.ok((entry.inputSchema.required ?? []).includes(key), `${source.name}.${key} is required but not listed`);
    }
    assert.deepEqual(Object.keys(entry.inputSchema.properties ?? {}), Object.keys(shape), `${source.name}: the published input fields are not the source’s`);
    // Every documented example passes the published schemas exactly when it passes the source ones,
    // and a stray field or a bare value does not.
    const published = {
      input: z.fromJSONSchema(entry.inputSchema as Parameters<typeof z.fromJSONSchema>[0]),
      output: z.fromJSONSchema(entry.outputSchema as Parameters<typeof z.fromJSONSchema>[0]),
    };
    for (const example of entry.examples) {
      const body = example.response.body as { ok: boolean; result?: Record<string, unknown> };
      assert.equal(published.input.safeParse(example.request).success, source.input.safeParse(example.request).success, `${example.name}: published and source input schemas disagree`);
      if (!body.ok) continue;
      examples += 1;
      assert.ok(published.input.safeParse(example.request).success, `${example.name}: request rejected by the published input schema`);
      assert.ok(published.output.safeParse(body.result).success, `${example.name}: result rejected by the published output schema`);
      assert.ok(source.output.safeParse(body.result).success, `${example.name}: result rejected by the source output schema`);
      assert.ok(!published.input.safeParse({ ...(example.request as object), strayField: 1 }).success, `${example.name}: published input schema is not strict`);
      assert.ok(!published.output.safeParse({ ...body.result, strayField: 1 }).success, `${example.name}: published output schema is not strict`);
      assert.ok(!source.output.safeParse({ ...body.result, strayField: 1 }).success, `${example.name}: source output schema is not strict`);
      assert.ok(!published.output.safeParse({ ...body.result, outcome: 'no_such_outcome' }).success || !('outcome' in (body.result ?? {})), `${example.name}: an unknown variant was accepted`);
    }
    assert.ok(!published.output.safeParse('text').success, source.name);
    assert.ok(!published.output.safeParse({}).success, source.name);
    assert.ok(!published.input.safeParse('text').success, source.name);
  }
  assert.ok(examples >= 25, `only ${String(examples)} examples were checked`);
});

test('the published library schemas keep the constraints a client must respect', async () => {
  const committed = JSON.parse(await readFile(CONTRACT_PATH, 'utf8')) as Contract;
  const input = (name: string) => z.fromJSONSchema(contractEntry(committed, name).inputSchema as Parameters<typeof z.fromJSONSchema>[0]);
  const ulid = '01jf8zq3m5n7p9r2s4t6v8w0';
  const character = `chr_${ulid}a1`;

  // Ids are typed by prefix: a scene id is not a character id, and a name is not an id.
  const inspect = input('character_inspect');
  assert.ok(inspect.safeParse({ character: { by: 'id', characterId: character } }).success);
  assert.ok(inspect.safeParse({ character: { by: 'name', name: 'Mina' } }).success);
  for (const wrong of [{ by: 'id', characterId: `scn_${ulid}a1` }, { by: 'id', characterId: 'Mina' }, { by: 'id', name: 'Mina' }, { by: 'name', characterId: character }, { by: 'name', name: '' }]) {
    assert.ok(!inspect.safeParse({ character: wrong }).success, `accepted ${JSON.stringify(wrong)}`);
  }

  // A save needs a key and a list of files, each with a name and an origin; the upload and every role are optional, and a role is one of two words.
  const save = input('reference_save');
  const only = { name: 'a.jpg', origin: 'captured' };
  const minimal = { mutationKey: 'save:schema-test:0001', files: [only] };
  const having = (fields: object) => ({ ...minimal, files: [{ ...only, ...fields }] });
  assert.ok(save.safeParse(minimal).success);
  assert.ok(save.safeParse(having({ characters: [{ characterId: character }] })).success, 'a role may be left out');
  assert.ok(save.safeParse(having({ characters: [{ characterId: character, role: 'primary_identity', tags: [{ category: 'outfit', value: 'cream dress' }] }] })).success);
  for (const wrong of [
    { files: [only] },
    { mutationKey: minimal.mutationKey, origin: 'captured' },
    { ...minimal, mutationKey: 'short' },
    { ...minimal, upload: 'not-an-upload' },
    { ...minimal, files: [] },
    { ...minimal, files: Array.from({ length: 21 }, (_, index) => ({ ...only, name: `${String(index)}.jpg` })) },
    having({ name: '../a.jpg' }),
    having({ origin: 'photographed' }),
    having({ characters: [{ characterId: character, role: 'identity' }] }),
    having({ characters: [{ name: 'Mina' }] }),
    having({ tags: [{ category: 'outfit' }] }),
    having({ tags: ['outfit: cream dress'] }),
    { ...minimal, anchor: true },
  ]) {
    assert.ok(!save.safeParse(wrong).success, `accepted ${JSON.stringify(wrong)}`);
  }

  // Writes to existing records are refused without a version, with a version below 1, or by name.
  const anchor = input('scene_anchor_set');
  const change = { sceneId: `scn_${ulid}c1`, expectedVersion: 4, mutationKey: 'anchor:schema-test:0001', referenceId: `ref_${ulid}d1` };
  assert.ok(anchor.safeParse(change).success);
  assert.ok(anchor.safeParse({ ...change, referenceId: null }).success, 'null clears the anchor');
  const unversioned = { sceneId: change.sceneId, mutationKey: change.mutationKey, referenceId: change.referenceId };
  const undecided = { sceneId: change.sceneId, expectedVersion: change.expectedVersion, mutationKey: change.mutationKey };
  for (const wrong of [unversioned, undecided, { ...change, expectedVersion: 0 }, { ...change, expectedVersion: 1.5 }, { ...change, sceneId: 'Rooftop at dusk' }, { ...change, referenceId: character }]) {
    assert.ok(!anchor.safeParse(wrong).success, `accepted ${JSON.stringify(wrong)}`);
  }
});

/** Every field of the tools' inputs, however deep, with the tool it belongs to. */
function inputFields(): { tool: string; name: string; field: Record<string, unknown> }[] {
  const found: { tool: string; name: string; field: Record<string, unknown> }[] = [];
  const walk = (tool: string, node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'properties') for (const [name, field] of Object.entries(value as object)) found.push({ tool, name, field: field as Record<string, unknown> });
      walk(tool, value);
    }
  };
  for (const { name, inputSchema } of buildContract(production).operations) walk(name, inputSchema);
  return found;
}
const textOf = (tool: string, name: string): string => String(inputFields().find((item) => item.tool === tool && item.name === name)?.field.description);

test('every value of origin and of role is named where the field is described, in every tool that takes it', () => {
  const fields = inputFields().filter(({ name }) => name === 'origin' || name === 'role');
  assert.deepEqual([...new Set(fields.map(({ tool, name }) => `${tool} ${name}`))].sort(), [
    'library_search origin', 'library_search role', 'reference_correct origin', 'reference_correct role', 'reference_save origin', 'reference_save role',
  ]);
  for (const { tool, name, field } of fields) {
    const values = field.enum as string[];
    assert.ok(values.length > 1, `${tool} ${name}`);
    for (const value of values) assert.ok(String(field.description).includes(value), `${tool} ${name} does not say what ${value} is`);
  }
});

test('both tools that set the main file say all of it, for an agent that reads only one, and quote nobody', () => {
  for (const tool of ['reference_save', 'reference_correct']) {
    const text = textOf(tool, 'main');
    for (const part of [/single out, in whatever words/, /user decides, never you/, /primary_identity/, /reference_retrieve returns it first; without one the newest come first/, /each media type/, /keeps its role/, /noLongerMain/]) assert.match(text, part, tool);
    assert.doesNotMatch(text, /THE reference|also a reference|every later agent/, tool);
  }
});

test('a search says what main marks and that a tag has to match whole, and a retrieval says where to see the main file', () => {
  const summaryOf = (tool: string): string => String(buildContract(production).operations.find(({ name }) => name === tool)?.summary);
  assert.match(summaryOf('library_search'), /main: true at a character marks the file the user wants followed for them/);
  assert.match(summaryOf('reference_retrieve'), /a main file says so in its usage/);
  assert.match(textOf('library_search', 'tags'), /whole value has to match: .*query finds a part/);
});

test('the examples of a tag belong where they stand: no outfit at the file, no lighting at a person', () => {
  const kinds = inputFields().filter(({ tool, name }) => name === 'category' && ['reference_save', 'reference_correct'].includes(tool)).flatMap(({ field }) => field.description ?? []) as string[];
  assert.equal(kinds.length, 4);
  for (const text of kinds) assert.notEqual(/outfit|hair/.test(text), /lighting|location|shot type/.test(text), text);
});

test('the version an anchor is set with is said to be the scene’s', () => {
  assert.match(textOf('scene_anchor_set', 'expectedVersion'), /version of the scene, not of the reference/);
});

test('the aliases of a new character say what they are for, and the example of a name is true', () => {
  assert.match(textOf('character_define', 'aliases'), /such as the first name: Mina for Mina Park/);
  for (const tool of ['character_inspect', 'reference_retrieve']) assert.match(textOf(tool, 'name'), /Mina finds Mina Park only if Mina is an alias/, tool);
});

test('sending and fetching files is announced as a line of curl for each, to be run together', () => {
  for (const { name, summary } of buildContract(production).operations.filter((item) => ['upload_prepare', 'download_prepare'].includes(item.name))) {
    assert.match(summary, /a line of curl for each.*together/, name);
    assert.doesNotMatch(summary, /one (curl )?command/, name);
  }
});
