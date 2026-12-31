import * as z from 'zod';

export type JsonSchema = Record<string, unknown>;

/**
 * The JSON Schema published for an operation, for MCP tools/list and for the generated
 * contract alike. Both call these two functions and nothing else, so a client can never be
 * told one thing by a tool listing and another by the contract.
 */

/**
 * What a caller may send. Zod's input view is used on purpose: a field with a default is
 * optional to send, even though the handler always receives a value for it. Strictness and
 * every constraint are kept as declared.
 */
export function inputJsonSchema(schema: z.ZodType): JsonSchema {
  return objectRooted(z.toJSONSchema(schema, { io: 'input' }), 'input');
}

/** What the operation returns, after parsing (Zod's output view). */
export function outputJsonSchema(schema: z.ZodType): JsonSchema {
  return objectRooted(z.toJSONSchema(schema), 'output');
}

function isRecord(value: unknown): value is JsonSchema {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** True when every value the schema admits is a JSON object. */
function admitsOnlyObjects(schema: unknown, root: JsonSchema, depth = 0): boolean {
  if (!isRecord(schema) || depth > 16) return false;
  if (schema.type === 'object') return true;
  if (typeof schema.$ref === 'string') {
    const name = /^#\/\$defs\/([^/]+)$/.exec(schema.$ref)?.[1];
    const definitions = root.$defs;
    return name !== undefined && isRecord(definitions) && admitsOnlyObjects(definitions[name], root, depth + 1);
  }
  for (const keyword of ['oneOf', 'anyOf'] as const) {
    const members = schema[keyword];
    if (Array.isArray(members)) return members.length > 0 && members.every((member) => admitsOnlyObjects(member, root, depth + 1));
  }
  return false;
}

/**
 * MCP requires a tool's input and output schema to have `type: "object"` at the root. A
 * union of objects (`oneOf`/`anyOf`) is emitted by Zod without one, although every value it
 * admits is an object. Adding the root type states that fact; the union stays beside it
 * untouched, so each variant is still validated in full.
 *
 * Anything that can be something other than an object is refused, never wrapped or
 * relabelled: declaring it an object would be a lie a client would act on.
 */
function objectRooted(schema: JsonSchema, side: 'input' | 'output'): JsonSchema {
  if (schema.type === 'object') return schema;
  if (schema.type === undefined && admitsOnlyObjects(schema, schema)) {
    const { $schema, ...rest } = schema;
    return { ...($schema === undefined ? {} : { $schema }), type: 'object', ...rest };
  }
  throw new Error(`An operation ${side} schema must describe a JSON object or a union of JSON objects`);
}
