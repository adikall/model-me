import { readFile, writeFile } from 'node:fs/promises';
import { buildContract, CONTRACT_PATH, serializeContract } from '../contract/build.ts';
import { NOT_READY } from '../http/readiness.ts';
import { buildRegistry } from '../ops/index.ts';
import { VERSION } from '../version.ts';

/**
 *   contract write   regenerate contract/model-me.contract.json from source
 *   contract check   exit 1 if the committed file is stale
 */
const registry = buildRegistry({ version: VERSION, edition: 'community', readiness: () => Promise.resolve(NOT_READY) });
const generated = serializeContract(buildContract(registry));
const command = process.argv[2];

if (command === 'write') {
  await writeFile(CONTRACT_PATH, generated);
  process.stdout.write(`wrote ${CONTRACT_PATH}\n`);
} else if (command === 'check') {
  const committed = await readFile(CONTRACT_PATH, 'utf8').catch(() => '');
  if (committed !== generated) {
    process.stderr.write('contract/model-me.contract.json is stale. Run `npm run contract:generate`.\n');
    process.exitCode = 1;
  }
} else {
  process.stderr.write('usage: contract <write|check>\n');
  process.exitCode = 2;
}
