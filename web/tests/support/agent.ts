/** The repository's own test agent, which is the official MCP client, as a program on this computer. */
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { expect, type Page } from '@playwright/test';

/** What these tests use of it. Loaded while running: the website is checked without the backend's packages. */
export interface Client {
  listTools(): Promise<{ tools: { name: string }[] }>;
  callTool(call: { name: string; arguments: object }): Promise<unknown>;
}
export interface AgentProgram {
  state: { tokens?: { access_token: string }; asked?: URL };
  ask(): Promise<URL>;
  finish(address: string): Promise<void>;
  use<T>(work: (client: Client) => Promise<T>): Promise<T>;
  token(): string;
}
const { agentProgram } = (await import(new URL('../../../test/support/agent-client.ts', import.meta.url).href)) as { agentProgram: (service: { baseUrl: string }, site: string, options: object) => AgentProgram };

/** It listens on a port of its own for the browser to come back. */
export async function onThisComputer(service: string, options: { name?: string; documentUrl?: string }) {
  let came: (address: string) => void = () => undefined;
  const server = createServer((request, response) => {
    response.writeHead(200, { 'content-type': 'text/html' }).end('<h1>Back in the agent</h1>');
    if (request.url?.startsWith('/callback')) came(`http://localhost${request.url}`);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  const program = agentProgram({ baseUrl: service }, service, { ...options, redirectUri: `http://localhost:${port}/callback` });
  return {
    program,
    /** Waits for the browser, which the test sends on its way meanwhile, and takes the code. */
    finish: async (press: () => Promise<void>) => {
      const address = new Promise<string>((resolve) => (came = resolve));
      await press();
      await program.finish(await address);
    },
    close: () => server.close(),
  };
}
export const tools = (program: AgentProgram) => program.use(async (client) => (await client.listTools()).tools.map((tool) => tool.name));
export const allow = (page: Page) => async () => {
  await page.getByRole('button', { name: 'Allow' }).click();
  await expect(page.getByRole('heading', { name: 'Back in the agent' })).toBeVisible();
};
