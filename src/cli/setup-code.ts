import { installFatalHandlers } from '../fatal.ts';
import { createLogger } from '../logger.ts';
import { runSetupCodeCommand } from './setup-code-command.ts';

/** Process entry point for the owner setup command. The behaviour lives in setup-code-command.ts. */
const logger = createLogger('info', (line) => process.stderr.write(line));
installFatalHandlers(logger);
process.exitCode = await runSetupCodeCommand(process.env, (line) => process.stdout.write(`${line}\n`), logger);
