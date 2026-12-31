import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { Browser, TestAgent, TestService } from './library.ts';

/** What the tests of one operation after another ask for again and again. Every helper fails the test when the service refuses. */
export interface Named { characterId: string; name: string; aliases: string[]; version: number }
export interface Shoot { sceneId: string; name: string; anchorReferenceId: string | null; version: number }
export interface Saved {
  referenceId: string; description: string; fileName: string | null; version: number;
  tags: { category: string; value: string }[];
  characters: { characterId: string; name: string; role: string; tags: { category: string; value: string }[] }[];
  scene: { sceneId: string; name: string } | null;
}
export interface Found { characters: Named[]; scenes: (Shoot & { characterIds: string[] })[]; references: Saved[] }

export async function ok<T = Record<string, unknown>>(who: TestAgent, name: string, input: object = {}): Promise<T> {
  const response = await who.op<T>(name, input);
  assert.equal(response.status, 200, `${name}: ${JSON.stringify(response.error)}`);
  return response.result;
}
/** The code of a refusal, and where in the input it points. */
export async function refusal(who: TestAgent, name: string, input: object): Promise<[number, string, string[]]> {
  const { status, error } = await who.op(name, input);
  assert.notEqual(status, 200, `${name} was expected to be refused`);
  return [status, error.code, (error.issues ?? []).map((issue) => issue.path)];
}
export const define = async (who: TestAgent, name: string, aliases: string[] = []): Promise<Named> =>
  (await ok<{ character: Named }>(who, 'character_define', { mutationKey: who.nextKey(), name, aliases, confirmDistinct: true })).character;
export const shoot = async (who: TestAgent, name: string): Promise<Shoot> => (await ok<{ scene: Shoot }>(who, 'scene_define', { mutationKey: who.nextKey(), name })).scene;
export interface SaveAnswer { outcome: 'saved'; files: { name: string; referenceId: string; version: number; defaultedRoles: string[] }[]; notice: string | null; replayed: boolean }
/** Saves files that were sent and answers with their records, as a search shows them right after. */
export async function saveCall(who: TestAgent, call: object): Promise<Saved[]> {
  const { files } = await ok<SaveAnswer>(who, 'reference_save', call);
  return recordsOf(who, files.map((file) => file.referenceId));
}
/** What is recorded about these files, which have to be among the fifty newest. */
export async function recordsOf<T extends { referenceId: string } = Saved>(who: TestAgent, ids: string[]): Promise<T[]> {
  const { references } = await ok<{ references: T[] }>(who, 'library_search', { limit: 50 });
  return ids.map((id) => references.find((item) => item.referenceId === id) ?? assert.fail('a saved file is not listed'));
}
export const save = async (who: TestAgent, file: string, input: object = {}): Promise<Saved> =>
  (await saveCall(who, { mutationKey: who.nextKey(), ...(await who.sent(file, input)) }))[0] ?? assert.fail('nothing was saved');
export interface Corrected<T = Saved> {
  outcome: 'corrected' | 'changed_meanwhile'; files: { referenceId: string; version: number }[]; replayed: boolean;
  nextStep?: string; notCorrected?: T[]; noLongerMain?: { characterId: string; referenceId: string; version: number }[];
}
/** The input of a correction of one file, as the caller last read it. */
export const correction = (who: TestAgent, { referenceId, version }: { referenceId: string; version: number }, change: object, mutationKey = who.nextKey()) =>
  ({ mutationKey, files: [{ referenceId, expectedVersion: version, ...change }] });
/** Corrects one file and answers with its record, as a search shows it right after. */
export async function correct<T extends { referenceId: string } = Saved>(who: TestAgent, file: { referenceId: string; version: number }, change: object): Promise<T> {
  const { outcome } = await ok<Corrected>(who, 'reference_correct', correction(who, file, change));
  assert.equal(outcome, 'corrected');
  return (await recordsOf<T>(who, [file.referenceId]))[0] ?? assert.fail();
}
export const find = (who: TestAgent, input: object = {}): Promise<Found> => ok<Found>(who, 'library_search', input);

export interface Waiting {
  outcome: 'needs_approval'; approvalUrl: string; expiresAt: string; filesThatLoseThem: number | null; nextStep: string;
  wouldGo: { references: { referenceId: string; name: string }[]; characters: { characterId: string; name: string }[]; scenes: { sceneId: string; name: string }[] };
  scenesWithoutAnchor: { sceneId: string; name: string }[]; charactersWithoutTrustedFile: { characterId: string; name: string }[];
}
export interface Removed {
  outcome: 'removed'; removed: { references: string[]; characters: string[]; scenes: string[] }; filesThatLoseThem: number | null;
  scenesWithoutAnchor: { sceneId: string; name: string; version: number }[]; charactersWithoutTrustedFile: { characterId: string; name: string; version: number }[];
}
/** What an approval link carries, and the two things the page does with it, as the person whose browser it is. */
export const approvalIn = (url: string): string => new URL(url).searchParams.get('approval') ?? '';
export const opened = (person: Browser, url: string) => person('POST', '/v1/account/approval', { approval: approvalIn(url) });
export async function pressed(person: Browser, url: string, yes = true) {
  const { body } = await opened(person, url);
  return person('POST', '/v1/account/approval/answer', { approval: approvalIn(url), delete: yes, ...(yes ? { seen: body.seen } : {}) });
}
/** The whole way: the agent asks, the person presses, the agent asks again. */
export async function removeFor(person: Browser, who: TestAgent, wish: object, mutationKey = who.nextKey()): Promise<Removed> {
  const call = { ...wish, mutationKey };
  const { approvalUrl } = await ok<Waiting>(who, 'library_remove', call);
  const answer = await pressed(person, approvalUrl);
  assert.deepEqual([answer.status, answer.body], [200, { deleted: true }]);
  return ok<Removed>(who, 'library_remove', call);
}

/** The same call over MCP. Answers the structured result, or the error of a refusal. */
export async function viaMcp(service: TestService, who: TestAgent, name: string, input: object): Promise<unknown> {
  const client = new Client({ name: 'asking', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${service.baseUrl}/mcp`), { requestInit: { headers: { authorization: `Bearer ${who.key}` } } }));
  try {
    const { isError, content, structuredContent } = await client.callTool({ name, arguments: input as Record<string, unknown> });
    return isError === true ? JSON.parse((content[0] as { text: string }).text) : structuredContent;
  } finally {
    await client.close();
  }
}
