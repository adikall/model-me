import { installFatalHandlers } from '../fatal.ts';
import { createLogger } from '../logger.ts';
import { runStorageRecount } from './storage-recount-command.ts';

/** Process entry point for the recount of storage. The behaviour lives in storage-recount-command.ts. */
const logger = createLogger('info', (line) => process.stderr.write(line));
installFatalHandlers(logger);
process.exitCode = await runStorageRecount(process.env, (line) => process.stdout.write(`${line}\n`), logger);
