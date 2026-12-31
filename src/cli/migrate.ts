import { installFatalHandlers } from '../fatal.ts';
import { createLogger } from '../logger.ts';
import { runMigrateCommand } from './migrate-command.ts';

/** Process entry point for `migrate <up|status>`. The behaviour lives in migrate-command.ts. */
const logger = createLogger('info');
installFatalHandlers(logger);
process.exitCode = await runMigrateCommand(process.argv[2], process.env, { logger });
