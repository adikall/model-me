import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as z from 'zod';
import { buildContract } from '../../src/contract/build.ts';
import { createMcpEndpoint } from '../../src/http/mcp.ts';
import { silentLogger } from '../../src/logger.ts';
import { createRegistry, defineOperation } from '../../src/ops/registry.ts';
import type { AnyOperation } from '../../src/ops/registry.ts';
import { inputJsonSchema, outputJsonSchema } from '../../src/ops/schema.ts';

const a = z.strictObject({ kind: z.literal('a'), n: z.number().int().min(2).max(9) });
const b = z.strictObject({ kind: z.literal('b'), s: z.string().regex(/^x+$/).max(4) });

test('an object schema is published exactly as Zod describes it', () => {
  assert.deepEqual(outputJsonSchema(a), z.toJSONSchema(a));
  assert.deepEqual(inputJsonSchema(a), z.toJSONSchema(a, { io: 'input' }));
});

test('a union of objects gains only the root type: every variant and constraint is unchanged', () => {
  for (const union of [z.discriminatedUnion('kind', [a, b]), z.union([a, b]), z.union([a, z.discriminatedUnion('kind', [b])])]) {
    const published = outputJsonSchema(union);
    const { type, ...rest } = published;
    assert.equal(type, 'object');
    assert.deepEqual(rest, z.toJSONSchema(union));
    assert.equal(Object.keys(published)[0], '$schema');
  }
});

test('a recursive union of objects is recognised through its references', () => {
  const tree: z.ZodType = z.lazy(() => z.discriminatedUnion('kind', [z.strictObject({ kind: z.literal('leaf') }), z.strictObject({ kind: z.literal('node'), children: z.array(tree).max(4) })]));
  assert.equal(outputJsonSchema(tree).type, 'object');
});

test('a schema that can be something other than an object is refused, not relabelled or wrapped', () => {
  const notObjects: z.ZodType[] = [z.string(), z.array(a), z.union([a, z.string()]), a.nullable(), z.union([a, z.array(b)]), z.unknown(), z.record(z.string(), z.number()).or(z.null())];
  for (const schema of notObjects) {
    assert.throws(() => outputJsonSchema(schema), /must describe a JSON object or a union of JSON objects/);
    assert.throws(() => inputJsonSchema(schema), /must describe a JSON object or a union of JSON objects/);
  }
});

test('an operation whose result is not an object cannot be served or published at all', () => {
  const bare = { ...defineOperation({
    name: 'test_bare_result',
    title: 'Bare result',
    description: 'Test-only.',
    access: { kind: 'public' },
    effect: { kind: 'read' },
    input: z.strictObject({}),
    output: z.strictObject({}),
    handler: () => ({}),
  }), output: z.string() } as AnyOperation;
  const registry = createRegistry([bare]);
  assert.throws(() => createMcpEndpoint({ registry, version: '0.0.0-test', logger: silentLogger, maxBodyBytes: 1024 }), /must describe a JSON object/);
  assert.throws(() => buildContract(registry), /must describe a JSON object/);
});
