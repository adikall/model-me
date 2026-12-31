import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as z from 'zod';
import { OperationError } from '../../src/ops/errors.ts';
import { executeOperation } from '../../src/ops/execute.ts';
import { createRegistry, defineOperation } from '../../src/ops/registry.ts';
import type { Principal } from '../../src/auth/principal.ts';

function fixture() {
  const calls: unknown[] = [];
  const echo = defineOperation({
    name: 'test_echo',
    title: 'Echo',
    description: 'Public echo used only by tests.',
    access: { kind: 'public' },
    effect: { kind: 'read' },
    input: z.strictObject({ text: z.string().max(10) }),
    output: z.strictObject({ text: z.string() }),
    handler: (input) => {
      calls.push(input);
      return { text: input.text };
    },
  });
  const guarded = defineOperation({
    name: 'test_guarded',
    title: 'Guarded',
    description: 'Protected operation used only by tests.',
    access: { kind: 'scope', scope: 'library:read' },
    effect: { kind: 'read' },
    input: z.strictObject({ id: z.string().min(1) }),
    output: z.strictObject({ id: z.string(), actor: z.string() }),
    handler: (input, ctx) => {
      calls.push(input);
      return { id: input.id, actor: ctx.principal?.id ?? 'none' };
    },
  });
  return { calls, echo, guarded, registry: createRegistry([echo, guarded]) };
}

const reader: Principal = { id: 'prn_test', workspaceId: 'wsp_test', scopes: ['library:read'] };
const ctx = (principal: Principal | null = null) => ({ principal, requestId: 'req-12345678' });

test('a public operation runs without a principal and returns its validated result', async () => {
  const { registry } = fixture();
  assert.deepEqual(await executeOperation(registry, 'test_echo', { text: 'hi' }, ctx()), {
    ok: true,
    operation: 'test_echo',
    result: { text: 'hi' },
  });
});

test('an unknown operation is rejected', async () => {
  const { registry } = fixture();
  const outcome = await executeOperation(registry, 'nope', {}, ctx());
  assert.equal(!outcome.ok && outcome.error.code, 'unknown_operation');
});

test('a protected operation denies an anonymous caller before looking at the input', async () => {
  const { registry, calls } = fixture();
  const outcome = await executeOperation(registry, 'test_guarded', { totally: 'invalid' }, ctx());
  assert.deepEqual(outcome, {
    ok: false,
    operation: 'test_guarded',
    error: { code: 'unauthenticated', message: 'Authentication is required for this operation.', retryable: false },
  });
  assert.equal(calls.length, 0);
});

test('a principal without the required scope is forbidden', async () => {
  const { registry, calls } = fixture();
  const outcome = await executeOperation(registry, 'test_guarded', { id: 'a' }, ctx({ id: 'prn_other', workspaceId: 'wsp_test', scopes: ['library:write'] }));
  assert.equal(!outcome.ok && outcome.error.code, 'forbidden');
  assert.equal(calls.length, 0);
});

test('a principal with the required scope reaches the handler', async () => {
  const { registry } = fixture();
  const outcome = await executeOperation(registry, 'test_guarded', { id: 'a' }, ctx(reader));
  assert.deepEqual(outcome, { ok: true, operation: 'test_guarded', result: { id: 'a', actor: 'prn_test' } });
});

test('invalid input reports issue paths without echoing the submitted values', async () => {
  const { registry, calls } = fixture();
  const outcome = await executeOperation(registry, 'test_echo', { text: 'x'.repeat(11) + 'SENTINEL', extra: 1 }, ctx());
  assert.ok(!outcome.ok);
  assert.equal(outcome.error.code, 'invalid_input');
  assert.deepEqual(outcome.error.issues?.map((issue) => issue.path).sort(), ['', 'text']);
  assert.ok(!JSON.stringify(outcome).includes('SENTINEL'));
  assert.equal(calls.length, 0);
});

test('an unexpected handler failure becomes a generic internal error', async () => {
  const boom = defineOperation({
    name: 'test_boom',
    title: 'Boom',
    description: 'Fails.',
    access: { kind: 'public' },
    effect: { kind: 'read' },
    input: z.strictObject({}),
    output: z.strictObject({}),
    handler: () => {
      throw new Error('connect ECONNREFUSED 10.1.2.3:5432 password=hunter2');
    },
  });
  const failures: unknown[] = [];
  const outcome = await executeOperation(createRegistry([boom]), 'test_boom', {}, { ...ctx(), onFailure: (e) => failures.push(e) });
  assert.deepEqual(outcome, {
    ok: false,
    operation: 'test_boom',
    error: { code: 'internal', message: 'The operation failed unexpectedly.', retryable: false },
  });
  assert.equal(failures.length, 1);
});

test('a handler result that violates the output schema is not returned', async () => {
  const bad = defineOperation({
    name: 'test_bad_output',
    title: 'Bad',
    description: 'Returns the wrong shape.',
    access: { kind: 'public' },
    effect: { kind: 'read' },
    input: z.strictObject({}),
    output: z.strictObject({ n: z.number() }),
    handler: () => ({ n: 'secret-ish' }) as unknown as { n: number },
  });
  const outcome = await executeOperation(createRegistry([bad]), 'test_bad_output', {}, ctx());
  assert.equal(!outcome.ok && outcome.error.code, 'internal');
  assert.ok(!JSON.stringify(outcome).includes('secret-ish'));
});

test('a handler can signal a retryable condition', async () => {
  const busy = defineOperation({
    name: 'test_busy',
    title: 'Busy',
    description: 'Unavailable.',
    access: { kind: 'public' },
    effect: { kind: 'read' },
    input: z.strictObject({}),
    output: z.strictObject({}),
    handler: () => {
      throw new OperationError('service_unavailable');
    },
  });
  const outcome = await executeOperation(createRegistry([busy]), 'test_busy', {}, ctx());
  assert.deepEqual(!outcome.ok && outcome.error, {
    code: 'service_unavailable',
    message: 'The service is temporarily unavailable. Retry with backoff.',
    retryable: true,
  });
});

test('the registry rejects duplicate and badly named operations', () => {
  const { echo } = fixture();
  assert.throws(() => createRegistry([echo, echo]), /duplicate/i);
  assert.throws(() => createRegistry([{ ...echo, name: 'Bad.Name' }]), /name/i);
});
