import { ConfigError, loadRuntimeDatabaseConfig } from '../config/index.ts';
import { createPool } from '../db/pool.ts';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';
import { recountStorage } from '../quota/storage.ts';

/**
 * Works out again what every workspace stores, from its files, and puts right what was counted wrong:
 *
 *   npm run storage:recount        (in a container: node dist/cli/storage-recount.js)
 *
 * It connects as the service does and may run beside it. It deletes nothing and prints numbers only.
 * Returns the process exit code.
 */
export async function runStorageRecount(env: NodeJS.ProcessEnv, print: (line: string) => void, logger: Logger): Promise<number> {
  try {
    const database = loadRuntimeDatabaseConfig(env);
    const pool = createPool({ ...database, poolMax: 1 }, logger);
    try {
      const { workspaces, corrected } = await recountStorage(pool);
      print(`Counted ${workspaces} ${workspaces === 1 ? 'workspace' : 'workspaces'}. Corrected: ${corrected}.`);
    } finally {
      await pool.end();
    }
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) logger.error('storage_recount.config_invalid', { code: error.code, problems: error.problems });
    else logger.error('storage_recount.failed', { ...diagnose(error) });
    return 1;
  }
}
