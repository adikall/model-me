import { installFatalHandlers } from '../fatal.ts';
import { createLogger } from '../logger.ts';
import { runAccountCommand } from './account-command.ts';

/** Process entry point for the operator's account command. The behaviour lives in account-command.ts. */
const logger = createLogger('info', (line) => process.stderr.write(line));
installFatalHandlers(logger);
process.exitCode = await runAccountCommand(process.argv.slice(2), process.env, (line) => process.stdout.write(`${line}\n`), logger);
