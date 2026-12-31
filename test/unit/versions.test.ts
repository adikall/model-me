import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as z from 'zod';
import { buildContract } from '../../src/contract/build.ts';
import type { ContractExample, ContractScenario } from '../../src/contract/build.ts';
import { PLANNED_OPERATIONS } from '../../src/contract/planned.ts';
import { characterInspectOutput, librarySearchOutput, referenceRetrieveOutput } from '../../src/library/schemas.ts';
import { buildRegistry } from '../../src/ops/index.ts';
import { VERSION } from '../../src/version.ts';

/**
 * The rule under test: an agent never invents an expectedVersion. Every one it sends was
 * returned, for that same record, by something it read earlier. So the reads must actually
 * carry the versions of characters, scenes and references, and the worked examples must show
 * it. The examples use illustrative ids, so this checks them against the schemas and against
 * each other; the behaviour itself is exercised against PostgreSQL by the integration tests.
 */
const registry = buildRegistry({ version: VERSION, edition: 'community', readiness: () => Promise.resolve({ database: 'ok', schema: 'current', media: 'ok' } as const) });
const contract = buildContract(registry);

const READS = new Set(contract.operations.filter((operation) => !operation.mutation).map((operation) => operation.name));
const ID_KEYS = ['referenceId', 'sceneId', 'characterId'] as const;

interface Seen { version: number; operation: string; step: string }

/** Every record (an object with its own id and a version) anywhere in a response. */
function recordsIn(value: unknown, found = new Map<string, number>()): Map<string, number> {
  if (Array.isArray(value)) {
    for (const item of value) recordsIn(item, found);
  } else if (typeof value === 'object' && value !== null) {
    const object = value as Record<string, unknown>;
    const key = ID_KEYS.find((candidate) => typeof object[candidate] === 'string');
    if (key !== undefined && typeof object.version === 'number') found.set(object[key] as string, object.version);
    for (const child of Object.values(object)) recordsIn(child, found);
  }
  return found;
}

interface VersionedRequest { expectedVersion: number; mutationKey: string; sceneId?: string; referenceId?: string | null; target?: Record<string, string> }
interface Correction { mutationKey: string; files: { referenceId: string; expectedVersion: number }[] }
interface Corrected { outcome: string; notCorrected?: { referenceId: string; version: number }[]; files: { referenceId: string; version: number }[] }

/** What a write changes, each record with the version sent for it: every file of a correction, the one record of the others. */
function targetsOf(example: ContractExample): { target: string; sent: number }[] {
  if (example.operation === 'reference_correct') return (example.request as Correction).files.map((file) => ({ target: file.referenceId, sent: file.expectedVersion }));
  const request = example.request as VersionedRequest;
  if (typeof request.expectedVersion !== 'number') return [];
  const id = example.operation === 'scene_anchor_set' ? request.sceneId : Object.entries(request.target ?? {}).find(([key]) => key !== 'kind')?.[1];
  assert.ok(id, `${example.name}: cannot tell which record the write targets`);
  return [{ target: id, sent: request.expectedVersion }];
}

const isVersioned = (example: ContractExample): boolean => targetsOf(example).length > 0;
/** Whether the write was carried out for this record: not refused, and not left as it was because it had changed. */
const isDone = (example: ContractExample, target: string): boolean => example.response.body.ok && !((resultOf(example) as Partial<Corrected>).notCorrected ?? []).some((file) => file.referenceId === target);
const errorCode = (example: ContractExample): string | undefined => (example.response.body as { error?: { code: string } }).error?.code;
const resultOf = (example: ContractExample): unknown => (example.response.body as { result?: unknown }).result;

interface Write { example: ContractExample; target: string; sent: number; known: Seen | undefined; history: number[] }

/** Replays a scenario, tracking what the agent has been told about each record's version. */
function trace(scenario: ContractScenario): Write[] {
  const latest = new Map<string, Seen>();
  const history = new Map<string, number[]>();
  const writes: Write[] = [];
  for (const example of scenario.steps) {
    for (const { target, sent } of targetsOf(example)) writes.push({ example, target, sent, known: latest.get(target), history: [...(history.get(target) ?? [])] });
    if (!example.response.body.ok) continue;
    const removed = (resultOf(example) as { removed?: { id: string } } | undefined)?.removed;
    if (removed) latest.delete(removed.id);
    for (const [id, version] of recordsIn(resultOf(example))) {
      latest.set(id, { version, operation: example.operation, step: example.name });
      history.set(id, [...(history.get(id) ?? []), version]);
    }
  }
  return writes;
}

const scenario = (name: string): ContractScenario => {
  const found = contract.scenarios.find((candidate) => candidate.name === name);
  assert.ok(found, `missing scenario ${name}`);
  return found;
};

interface Node { properties?: Record<string, Node>; items?: Node; required?: string[]; oneOf?: Node[]; anyOf?: Node[]; type?: string; minimum?: number }

function outputOf(name: string): Node {
  const operation = contract.operations.find((candidate) => candidate.name === name);
  assert.ok(operation, name);
  return operation.outputSchema;
}

const requiresVersion = (node: Node | undefined, where: string, idKey: (typeof ID_KEYS)[number]): void => {
  assert.ok(node, where);
  const required = node.required ?? [];
  assert.ok(required.includes('version'), `${where} does not carry the record’s version`);
  assert.ok(required.includes(idKey), `${where} does not carry ${idKey} beside the version`);
  assert.equal(node.properties?.version?.type, 'integer', where);
  assert.equal(node.properties.version.minimum, 1, where);
};
const objectIn = (node: Node | undefined): Node | undefined => node?.anyOf?.find((candidate) => candidate.type === 'object');
const allowsNull = (node: Node | undefined): boolean => node?.anyOf?.some((candidate) => candidate.type === 'null') ?? false;

test('library_search returns every matching character, scene and reference with its current version beside its id', () => {
  const output = outputOf('library_search');
  requiresVersion(output.properties?.characters?.items, 'library_search characters[]', 'characterId');
  requiresVersion(output.properties?.scenes?.items, 'library_search scenes[]', 'sceneId');
  requiresVersion(output.properties?.references?.items, 'library_search references[]', 'referenceId');
});

test('character_inspect returns the character, and each of its scenes, with a current version', () => {
  const variants = outputOf('character_inspect').oneOf ?? [];
  const found = variants[0];
  requiresVersion(found?.properties?.character, 'character_inspect character', 'characterId');
  requiresVersion(found?.properties?.scenes?.items, 'character_inspect scenes[]', 'sceneId');
  // Even the candidates offered when a name is ambiguous say which version each one is at.
  const asked = variants.find((variant) => variant.properties?.candidates !== undefined);
  requiresVersion(asked?.properties?.candidates?.items, 'character_inspect candidates[]', 'characterId');
});

test('reference_retrieve returns the continued scene and every reference with a current version; a new shoot has no scene at all', () => {
  const ready = outputOf('reference_retrieve').oneOf?.[0];
  const sceneNode = objectIn(ready?.properties?.scene);
  requiresVersion(sceneNode, 'reference_retrieve scene', 'sceneId');
  assert.ok(allowsNull(ready?.properties?.scene), 'new_scene still answers scene: null');
  requiresVersion(objectIn(sceneNode?.properties?.anchor), 'reference_retrieve scene.anchor', 'referenceId');
  requiresVersion(objectIn(sceneNode?.properties?.previousFrame), 'reference_retrieve scene.previousFrame', 'referenceId');
  requiresVersion(ready?.properties?.characters?.items?.properties?.identity?.items, 'reference_retrieve characters[].identity[]', 'referenceId');
});

test('every write returns the record it changed at its new version', () => {
  // A save answers with the id and the version of each file, beside the name the call gave it.
  const saved = (outputOf('reference_save').oneOf?.[0] ?? {}).properties?.files as { items?: Node } | undefined;
  requiresVersion(saved?.items, 'reference_save files', 'referenceId');
  // So does a correction, and what it left as it was comes back whole.
  const [done, left] = (outputOf('reference_correct').oneOf ?? []).map((node) => (node.properties ?? {}) as Record<string, { items?: Node } | undefined>);
  for (const list of [done?.files, left?.files, left?.notCorrected]) requiresVersion(list?.items, 'reference_correct', 'referenceId');
  const record: Record<string, [string, (typeof ID_KEYS)[number]]> = {
    character_define: ['character', 'characterId'],
    scene_define: ['scene', 'sceneId'],
    scene_anchor_set: ['scene', 'sceneId'],
    library_rename: ['character', 'characterId'],
  };
  // upload_prepare gives out an address and changes no record. What library_remove changed on the way is in its answer, with versions. A project has no version for agents.
  const implementedWrites = contract.operations.filter((operation) => operation.mutation && operation.status === 'implemented' && !['upload_prepare', 'reference_save', 'reference_correct', 'project_update', 'library_remove'].includes(operation.name)).map((operation) => operation.name);
  assert.deepEqual(implementedWrites.sort(), Object.keys(record).sort());
  for (const [name, [property, idKey]] of Object.entries(record)) {
    const output = outputOf(name);
    const written = (output.oneOf?.[0] ?? output).properties?.[property];
    requiresVersion(written, `${name} ${property}`, idKey);
  }
});

test('the source schemas refuse a character, scene or reference read without a version, and a version below 1', () => {
  const ulid = (suffix: string) => `01jf8zq3m5n7p9r2s4t6v8w0${suffix}`;
  const chr = { characterId: `chr_${ulid('a1')}`, name: 'Mina', aliases: [] };
  const scn = { sceneId: `scn_${ulid('c1')}`, name: 'Rooftop at dusk', anchorReferenceId: null, characterIds: [] };
  const ref = {
    referenceId: `ref_${ulid('d1')}`, mediaType: 'image', format: 'jpeg', width: 1536, height: 2048, durationMs: null, sizeBytes: 412_388,
    origin: 'captured', description: 'Mina, front-facing portrait.', fileName: null, tags: [], characters: [], scene: null, projects: [], createdAt: '2026-12-21T10:15:00.000Z',
  };
  const page = (fields: { characters?: unknown[]; scenes?: unknown[]; references?: unknown[] }) =>
    librarySearchOutput.safeParse({ characters: [], nextCharacterCursor: null, scenes: [], nextSceneCursor: null, projects: [], references: [], nextCursor: null, ...fields }).success;

  assert.ok(page({ characters: [{ ...chr, version: 2 }], scenes: [{ ...scn, version: 7 }], references: [{ ...ref, version: 3 }] }));
  assert.ok(!page({ characters: [chr] }), 'a character without a version was accepted');
  assert.ok(!page({ scenes: [scn] }), 'a scene without a version was accepted');
  assert.ok(!page({ references: [ref] }), 'a reference without a version was accepted');
  assert.ok(!page({ characters: [{ ...chr, version: 0 }] }));
  assert.ok(!page({ scenes: [{ ...scn, version: 1.5 }] }));
  assert.ok(!page({ references: [{ ...ref, version: -1 }] }));

  const inspected = (character: unknown, scenes: unknown[]) =>
    characterInspectOutput.safeParse({ outcome: 'found', character, scenes, moreScenes: false, referenceCounts: { primaryIdentity: 1, secondaryContext: 0 } }).success;
  const inScene = { sceneId: scn.sceneId, name: scn.name, anchorReferenceId: null };
  assert.ok(inspected({ ...chr, version: 2 }, [{ ...inScene, version: 7 }]));
  assert.ok(!inspected(chr, []), 'an inspected character without a version was accepted');
  assert.ok(!inspected({ ...chr, version: 2 }, [inScene]), 'an inspected scene without a version was accepted');

  const retrieved = (scene: unknown) =>
    referenceRetrieveOutput.safeParse({ outcome: 'ready', characters: [{ characterId: chr.characterId, name: chr.name, trustedFiles: { image: 1, video: 0, audio: 0 }, identity: [{ ...ref, version: 3, fromEarlierShoot: false, usage: 'Use it only for who this character is.' }] }], scene }).success;
  const continued = { sceneId: scn.sceneId, name: scn.name, anchor: null, previousFrame: null };
  assert.ok(retrieved({ ...continued, version: 7 }));
  assert.ok(retrieved(null));
  assert.ok(!retrieved(continued), 'a continued scene without a version was accepted');
  assert.ok(!retrieved({ ...continued, version: 0 }));
  assert.ok(retrieved({ ...continued, version: 7, anchor: { ...ref, version: 3, usage: 'The scene follows this file.' } }));
  assert.ok(!retrieved({ ...continued, version: 7, anchor: { ...ref, usage: 'The scene follows this file.' } }), 'an anchor without a version was accepted');
});

test('in every scenario, each expectedVersion was returned earlier for that same record: nothing is guessed', () => {
  const traced: string[] = [];
  for (const candidate of contract.scenarios) {
    for (const { example, target, sent, known, history } of trace(candidate)) {
      traced.push(`${candidate.name}/${example.name}`);
      assert.ok(history.includes(sent), `${candidate.name}/${example.name}: expectedVersion ${String(sent)} for ${target} was never returned by an earlier step`);
      if (isDone(example, target)) {
        assert.equal(sent, known?.version, `${candidate.name}/${example.name}: an accepted write must send the latest version the agent was given`);
      } else {
        const now = (resultOf(example) as Corrected).notCorrected?.find((file) => file.referenceId === target);
        assert.ok(now && now.version > sent, `${candidate.name}/${example.name}: a file that was left must really be stale`);
      }
    }
  }
  // Every versioned write the scenarios contain: an accepted correction, one that was left out, the fresh decision with the version from that answer, two new files of which the user moved one, a deliberate anchor change, and the mark of a main photo.
  assert.deepEqual(traced, [
    'two_people_one_photo/correct_one_persons_tag',
    'two_people_one_photo/stale_correction_is_left_out',
    'two_people_one_photo/decide_afresh_with_the_version_from_the_answer',
    'label_what_the_user_added/label_both_in_one_call',
    'label_what_the_user_added/label_both_in_one_call',
    'label_what_the_user_added/label_the_one_that_was_left',
    'anchor_changes_only_on_purpose/deliberately_change_the_anchor',
    'one_main_photo/mark_the_main_photo',
    'put_a_name_right/rename_lena',
  ]);
  // And every operation that takes an expectedVersion and is callable is shown in a scenario.
  const versionedOperations = contract.operations
    .filter((operation) => operation.status === 'implemented' && (operation.name === 'reference_correct' || (operation.inputSchema as Node).required?.includes('expectedVersion')))
    .map((operation) => operation.name);
  assert.deepEqual(versionedOperations.sort(), ['library_rename', 'reference_correct', 'scene_anchor_set']);
  for (const name of versionedOperations) {
    assert.ok(contract.scenarios.some((candidate) => trace(candidate).some(({ example }) => example.operation === name && example.response.body.ok)), `no scenario shows an accepted ${name}`);
  }
});

test('a scene anchor change takes its version from a read, never from memory or arithmetic', () => {
  const covered = new Set<string>();
  for (const candidate of contract.scenarios) {
    for (const { example, known } of trace(candidate)) {
      if (example.operation !== 'scene_anchor_set') continue;
      assert.ok(known, `${candidate.name}/${example.name}: no earlier step returned this record`);
      assert.ok(READS.has(known.operation), `${candidate.name}/${example.name}: the version came from ${known.operation} (${known.step}), not from a read`);
      if (example.response.body.ok) covered.add(`${example.operation}<-${known.operation}`);
    }
  }
  assert.deepEqual([...covered], ['scene_anchor_set<-reference_retrieve']);

  // Any of the three reads could have supplied it: each returns the scene’s version in an example,
  // and they all report the same one, which is the one the anchor change sends.
  const [, change] = scenario('anchor_changes_only_on_purpose').steps;
  assert.ok(change);
  const request = change.request as VersionedRequest;
  const sceneId = request.sceneId ?? '';
  const reported = new Map<string, Set<number>>();
  for (const operation of contract.operations.filter((candidate) => READS.has(candidate.name))) {
    for (const example of operation.examples) {
      const version = recordsIn(resultOf(example)).get(sceneId);
      if (version !== undefined) reported.set(operation.name, (reported.get(operation.name) ?? new Set<number>()).add(version));
    }
  }
  assert.deepEqual([...reported.keys()].sort(), ['character_inspect', 'library_search', 'reference_retrieve']);
  for (const [name, versions] of reported) assert.deepEqual([...versions], [request.expectedVersion], `${name} reports a different version of the scene`);
});

test('the anchor walk-through uses a version that cannot be guessed, and the change produces the next one', () => {
  const [read, change] = scenario('anchor_changes_only_on_purpose').steps;
  assert.ok(read && change);
  assert.deepEqual([read.operation, change.operation], ['reference_retrieve', 'scene_anchor_set']);
  const request = change.request as VersionedRequest;
  assert.ok(request.expectedVersion > 1, 'a version of 1 would pass by accident');
  const sceneId = request.sceneId ?? '';
  assert.equal(recordsIn(resultOf(read)).get(sceneId), request.expectedVersion);

  const after = (resultOf(change) as { scene: { sceneId: string; version: number; anchorReferenceId: string | null } }).scene;
  assert.equal(after.sceneId, sceneId);
  assert.equal(after.version, request.expectedVersion + 1);
  assert.equal(after.anchorReferenceId, request.referenceId);
  // The versions in play differ from record to record, so one cannot stand in for another.
  const seen = recordsIn(resultOf(read));
  assert.ok(new Set(seen.values()).size >= 3, 'the scene, the character’s references and the frames must not all share a version');
  assert.notEqual(seen.get(request.referenceId ?? ''), request.expectedVersion, 'the frame’s own version must not happen to equal the scene’s');
  assert.match(scenario('anchor_changes_only_on_purpose').description, /expectedVersion is the scene version a read just returned/);
});

test('a stale correction changes nothing and says so, and the next call is a new decision with the version from its answer', () => {
  const [, accepted, stale, fresh] = scenario('two_people_one_photo').steps;
  assert.ok(accepted && stale && fresh);
  assert.deepEqual([accepted, stale, fresh].map((step) => step.operation), ['reference_correct', 'reference_correct', 'reference_correct']);
  const [first, second, third] = [accepted, stale, fresh].map((step) => step.request as Correction);
  assert.ok(first && second && third);
  // It is stale because an accepted write moved the record on: the version it holds was once true and no longer is.
  assert.deepEqual(second.files.map((file) => file.expectedVersion), first.files.map((file) => file.expectedVersion));
  const { outcome, notCorrected = [], files } = resultOf(stale) as Corrected;
  assert.deepEqual([outcome, notCorrected.length, files], ['changed_meanwhile', 1, []]);
  assert.equal(third.files[0]?.referenceId, notCorrected[0]?.referenceId);
  assert.equal(third.files[0]?.expectedVersion, notCorrected[0]?.version, 'the version sent is the one from the answer');
  assert.equal(new Set([first, second, third].map((request) => request.mutationKey)).size, 3, 'a new decision is a new key');
  assert.equal(everyStep().filter((step) => (step.request as { mutationKey?: string }).mutationKey === second.mutationKey).length, 1, 'the call that was left out is never sent again');
  // In every scenario a conflict is either the end, or is followed by a read.
  for (const candidate of contract.scenarios) {
    candidate.steps.forEach((step, position) => {
      const next = candidate.steps[position + 1];
      if (errorCode(step) === 'version_conflict' && next) assert.ok(READS.has(next.operation), `${candidate.name}/${step.name} is followed by a write`);
    });
  }
  assert.match(contract.retry.conflicts ?? '', /Never resend it, and never try a later or guessed version/);
  assert.match(contract.retry.conflicts ?? '', /Read the record again/);
  assert.match(contract.retry.conflicts ?? '', /a new mutationKey/);
  assert.match(contract.retry.conflicts ?? '', /ask the user again/);
  assert.match(contract.retry.conflicts ?? '', /reference_correct .*changed_meanwhile/);
  assert.match(contract.conventions.versions ?? '', /never computed or guessed/);
});

function everyStep(): ContractExample[] {
  return contract.scenarios.flatMap((candidate) => candidate.steps);
}

test('standalone examples that send an expectedVersion show where it came from', () => {
  const standalone = contract.operations.flatMap((operation) => operation.examples).filter(isVersioned);
  const everyResponse = contract.operations.flatMap((operation) => operation.examples).filter((example) => example.response.body.ok);
  assert.ok(standalone.filter((candidate) => candidate.response.body.ok).length >= 5);
  for (const [example, { target, sent }] of standalone.flatMap((candidate) => targetsOf(candidate).filter(({ target }) => isDone(candidate, target)).map((item) => [candidate, item] as const))) {
    const sources = everyResponse.filter((other) => other !== example && recordsIn(resultOf(other)).get(target) === sent);
    assert.ok(sources.length > 0, `${example.name}: no example returns ${target} at version ${String(sent)}`);
  }
});

test('every accepted versioned write, standalone or not, answers with the next version of the same record', () => {
  const accepted = contract.operations.flatMap((operation) => operation.examples).filter((example) => isVersioned(example) && example.response.body.ok);
  assert.ok(accepted.length >= 5);
  for (const example of accepted) {
    if ((resultOf(example) as { outcome?: string }).outcome === 'needs_disambiguation') continue; // a question changes nothing
    for (const { target, sent } of targetsOf(example)) if (isDone(example, target)) assert.equal(recordsIn(resultOf(example)).get(target), sent + 1, example.name);
  }
});

test('version tracking adds no write by name and no defaulted version: expectedVersion is always sent', () => {
  const versioned = ['reference_correct', 'scene_anchor_set', 'library_rename'];
  assert.deepEqual(
    contract.operations.filter((operation) => (operation.inputSchema as Node).properties?.expectedVersion !== undefined).map((operation) => operation.name),
    versioned.slice(1),
  );
  for (const name of versioned) {
    const source = registry.get(name)?.input ?? PLANNED_OPERATIONS.find((operation) => operation.name === name)?.input;
    assert.ok(source, name);
    interface Fields { required: string[]; properties: Record<string, { default?: unknown; minimum?: number; type?: string; items?: Fields }> }
    const whole = z.toJSONSchema(source, { io: 'input' }) as unknown as Fields;
    // A correction sends one for each of its files.
    const published = whole.properties.files?.items ?? whole;
    assert.ok(published.required.includes('expectedVersion'), `${name}: expectedVersion must be sent, never defaulted`);
    assert.deepEqual({ type: published.properties.expectedVersion?.type, minimum: published.properties.expectedVersion?.minimum, default: published.properties.expectedVersion?.default }, { type: 'integer', minimum: 1, default: undefined }, name);
    assert.equal(JSON.stringify(published).includes('"name"'), name === 'library_rename', `${name}: a name goes in only where it is what changes`);
    assert.ok(!source.safeParse({}).success);
  }
});

interface Item { referenceId?: string; characterId?: string; sceneId?: string; expectedVersion: number }
test('a removal sends the version of every record that goes, each as another example returned it', () => {
  const examples = contract.operations.flatMap((operation) => operation.examples);
  const removals = examples.filter((example) => example.operation === 'library_remove' && example.response.body.ok);
  assert.ok(removals.length >= 3);
  for (const example of removals) {
    const { references = [], characters = [], scenes = [] } = example.request as { references?: Item[]; characters?: Item[]; scenes?: Item[] };
    const sent = [...references, ...characters, ...scenes].map((item) => [item.referenceId ?? item.characterId ?? item.sceneId ?? '', item.expectedVersion] as const);
    for (const [id, version] of sent) assert.ok(examples.some((other) => recordsIn(resultOf(other)).get(id) === version), `${example.name}: no example returns ${id} at version ${String(version)}`);
  }
  // Never defaulted, and never by name.
  const input = registry.get('library_remove')?.input;
  assert.ok(input);
  const id = `ref_${'0'.repeat(26)}`;
  const send = (call: object): boolean => input.safeParse({ mutationKey: 'k'.repeat(16), ...call }).success;
  assert.ok(send({ references: [{ referenceId: id, expectedVersion: 1 }] }));
  assert.ok(!send({ references: [{ referenceId: id }] }));
  assert.ok(!send({ characters: [{ characterId: id.replace('ref', 'chr') }] }) && !send({ scenes: [{ sceneId: id.replace('ref', 'scn') }] }));
  assert.ok(!JSON.stringify(z.toJSONSchema(input, { io: 'input' })).includes('"name"'));
});
