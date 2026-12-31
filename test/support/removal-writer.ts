import { createInterface } from 'node:readline';
import { createPlace } from '../../src/backup/place.ts';
import { createRemovalLog } from '../../src/backup/removal-log.ts';
import type { Removal } from '../../src/backup/removal-log.ts';
import { createVault } from '../../src/backup/vault.ts';
import { diagnose } from '../../src/diagnostics.ts';

/** One process that writes one removal and stops where it is told to, until a line arrives. For the tests of several processes. */
const given = JSON.parse(process.env.WRITER ?? '') as { root: string; key: string; instanceId: string; removal: Omit<Removal, 'at'> & { at: string }; before: string };
const vault = createVault(createPlace({ kind: 'folder', path: given.root }), Buffer.from(given.key, 'base64'));
const lines = createInterface({ input: process.stdin });
const told = new Promise<void>((resolve) => { lines.once('line', () => { resolve(); }); });
const slow = { ...vault, putJson: async (...what: Parameters<typeof vault.putJson>) => {
  if (what[0].startsWith(given.before)) { process.stdout.write('ready\n'); await told; }
  return vault.putJson(...what);
} };
const answer = await createRemovalLog(slow, () => Promise.resolve(given.instanceId)).record({ ...given.removal, at: new Date(given.removal.at) }).then(() => 'done', (error: unknown) => diagnose(error).reason ?? 'failed');
process.stdout.write(`${answer}\n`);
lines.close();
