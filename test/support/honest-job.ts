import { readFile } from 'node:fs/promises';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { fixture } from './library.ts';
import type { TestAgent } from './library.ts';

/** As many as one upload takes. */
const AT_ONCE = 20;

/**
 * The largest honest job we know: one agent saves many files and has helpers do it side by side.
 * Each helper is an MCP client of its own with the same credential. It takes twenty files at a time: one
 * upload_prepare, a transfer for each file, one after the other as the lines of the command are, and one
 * save of all of them, with nothing slower in between than this service. `calls` is every request that was sent.
 */
export async function saveFiles(baseUrl: string, agent: TestAgent, options: { files: number; helpers: number }): Promise<{ saved: number; refused: number; calls: number; ms: number }> {
  const photo = await readFile(fixture('face.jpg'));
  const left = Array.from({ length: options.files }, (_, index) => `photo-${String(index + 1)}.jpg`);
  let saved = 0;
  let refused = 0;
  let calls = 0;
  const counted: typeof fetch = (input, init) => {
    calls += 1;
    return fetch(input, init);
  };
  const started = performance.now();
  await Promise.all(
    Array.from({ length: options.helpers }, async () => {
      const client = new Client({ name: 'helper', version: '1' }, { versionNegotiation: { mode: 'auto' } });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), { fetch: counted, requestInit: { headers: { authorization: `Bearer ${agent.key}` } } }));
      await client.listTools();
      for (let names = left.splice(0, AT_ONCE); names.length > 0; names = left.splice(0, AT_ONCE)) {
        const prepared = await client.callTool({ name: 'upload_prepare', arguments: { fileNames: names } });
        const { upload, files = [] } = (prepared.structuredContent ?? {}) as { upload?: string; files?: { name: string; url: string }[] };
        const arrived: string[] = [];
        for (const { name, url } of files) {
          const sent = await counted(url, { method: 'PUT', body: photo });
          await sent.arrayBuffer();
          if (sent.status === 201) arrived.push(name);
        }
        const answer = arrived.length === 0 ? undefined : await client.callTool({ name: 'reference_save', arguments: { mutationKey: agent.nextKey(), upload, files: arrived.map((name) => ({ name, origin: 'captured' })) } });
        const kept = answer === undefined || answer.isError === true ? 0 : arrived.length;
        saved += kept;
        refused += names.length - kept;
      }
      await client.close();
    }),
  );
  return { saved, refused, calls, ms: Math.round(performance.now() - started) };
}
