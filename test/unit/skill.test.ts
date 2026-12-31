import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { SkillsClient } from '@modelcontextprotocol/client/ext/skills';
import * as z from 'zod';
import { loadSkill, SKILL_FILE } from '../../src/http/skill.ts';
import { createLogger } from '../../src/logger.ts';
import { toolHints } from '../../src/ops/registry.ts';
import { guardedMutation, guardedProbe, injectedPrincipal, postJson, startTestApp } from '../support/app.ts';
import type { TestApp } from '../support/app.ts';

/** SKILL.md as the server gives it to agents, on both generations of the protocol. */
const URI = 'skill://model-me/SKILL.md';
const VERSIONS = [['legacy', '2025-11-25'], ['auto', '2026-07-28']] as const;

let reader: TestApp;
let anonymous: TestApp;
before(async () => {
  reader = await startTestApp({ extraOperations: [guardedProbe, guardedMutation], authenticator: injectedPrincipal({ id: 'prn_reader', workspaceId: 'wsp_test', scopes: ['library:read'] }) });
  anonymous = await startTestApp();
});
after(async () => {
  await reader.close();
  await anonymous.close();
});

async function withClient<T>(mode: 'legacy' | 'auto', run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ name: 'model-me-test-client', version: '0.0.0' }, { versionNegotiation: { mode } });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${reader.baseUrl}/mcp`)));
  try {
    return await run(client);
  } finally {
    await client.close();
  }
}

for (const [mode, version] of VERSIONS) {
  test(`[${version}] an agent that may only read lists the skill, gets it and reads exactly the file`, async () => {
    const file = await readFile(SKILL_FILE, 'utf8');
    await withClient(mode, async (client) => {
      assert.equal(client.getNegotiatedProtocolVersion(), version);
      const skills = new SkillsClient(client);
      const listed = (await skills.list()).skills;
      assert.deepEqual(listed.map((skill) => [skill.uri, skill.frontmatter.name]), [[URI, 'model-me']]);
      assert.deepEqual((await skills.get(URI)).skill, listed[0]);
      const resources = listed[0]?.resources;
      assert.deepEqual(Array.isArray(resources) ? resources.map((item) => [item.uri, item.size]) : resources, [[URI, Buffer.byteLength(file)]]);

      const [content, ...others] = (await client.readResource({ uri: URI })).contents;
      assert.deepEqual([content && 'text' in content ? content.text : undefined, others], [file, []]);
      assert.deepEqual((await client.listResources()).resources.map((resource) => resource.uri), [URI]);
    });
  });

  test(`[${version}] an unknown address gives a plain error`, async () => {
    await withClient(mode, async (client) => {
      for (const uri of ['skill://model-me/OTHER.md', 'skill://other/SKILL.md', 'skill://model-me/../../package.json', 'file:///etc/passwd']) {
        await assert.rejects(client.readResource({ uri }), (error: Error) => {
          assert.doesNotMatch(error.message, /ENOENT|\/home|\/app|node_modules|\bat /);
          return true;
        }, uri);
      }
      await assert.rejects(new SkillsClient(client).get('skill://other/SKILL.md'), /No skill is served/);
    });
  });

  test(`[${version}] the tools are announced as before, and nothing says that a list may change`, async () => {
    await withClient(mode, async (client) => {
      const capabilities = client.getServerCapabilities();
      assert.deepEqual([capabilities?.tools, capabilities?.resources], [{}, { listChanged: false }]);
      const { tools } = await client.listTools();
      assert.deepEqual(tools.map((tool) => tool.name), ['service_status', 'test_guarded_probe', 'test_guarded_mutation']);
      assert.deepEqual(tools[2], {
        name: guardedMutation.name, title: guardedMutation.title, description: guardedMutation.description,
        inputSchema: z.toJSONSchema(guardedMutation.input), outputSchema: z.toJSONSchema(guardedMutation.output), annotations: toolHints(guardedMutation.effect),
      });
    });
  });

  test(`[${version}] a call without permission and with bad input is refused as forbidden first`, async () => {
    const answer = await withClient(mode, (client) => client.callTool({ name: 'test_guarded_mutation', arguments: { wrong: 1 } }));
    const [content] = answer.content;
    assert.equal(content?.type, 'text');
    assert.equal((JSON.parse(content.text) as { error: { code: string } }).error.code, 'forbidden');
  });
}

test('without a key every request for the skill is 401', async () => {
  for (const [method, params] of [['skills/list', {}], ['skills/get', { uri: URI }], ['resources/list', {}], ['resources/templates/list', {}], ['resources/read', { uri: URI }], ['resources/directory/read', { uri: 'skill://model-me' }]] as const) {
    const response = await postJson(anonymous.baseUrl, '/mcp', { jsonrpc: '2.0', id: 1, method, params });
    assert.equal(response.status, 401, method);
    assert.doesNotMatch(await response.text(), /skill/i);
  }
});

test('an agent that calls too often gets 429 for the skill as for everything else', async () => {
  const app = await startTestApp({ callLimit: { agentCallsPerMinute: 2 }, authenticator: injectedPrincipal({ id: 'prn_often', workspaceId: 'wsp_test', scopes: ['library:read'] }) });
  try {
    const read = () => postJson(app.baseUrl, '/mcp', { jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: URI } }, { accept: 'application/json, text/event-stream' });
    assert.deepEqual([(await read()).status, (await read()).status, (await read()).status], [200, 200, 429]);
  } finally {
    await app.close();
  }
});

test('a missing or malformed file is an error, and its path is in no log', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'skill-'));
  const logs: string[] = [];
  const logger = createLogger('debug', (line) => logs.push(line));
  try {
    const file = join(folder, 'SKILL.md');
    await assert.rejects(loadSkill(logger, file));
    for (const text of ['', '# No frontmatter', '---\nname: model-me\n---\nNo description', '---\nname: another\ndescription: Not the name of its folder.\n---\n']) {
      await writeFile(file, text);
      await assert.rejects(loadSkill(logger, file), Error, JSON.stringify(text));
    }
    assert.equal(logs.filter((line) => line.includes('"event":"skill.unusable"')).length, 5);
    assert.ok(!logs.some((line) => line.includes(folder)));
  } finally {
    await rm(folder, { recursive: true });
  }
});
