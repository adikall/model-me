import { readFileSync } from 'node:fs';

/** The build version, read from package.json (one level above both `src/` and `dist/`). */
export const VERSION: string = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

/**
 * Version of the API contract. While the major is 0: bump the minor when operations or
 * fields are added or an implemented shape changes incompatibly, and the patch when only
 * planned shapes, errors or examples change. From 1.0.0 an incompatible change to an
 * implemented shape bumps the major. Planned shapes may change freely until implemented.
 */
export const CONTRACT_VERSION = '0.20.0';
