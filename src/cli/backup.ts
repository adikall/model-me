import { loadErrorReporting } from '../config/index.ts';
import { installFatalHandlers } from '../fatal.ts';
import { createLogger } from '../logger.ts';
import type { Logger } from '../logger.ts';
import { createErrorReporter } from '../monitoring/errors.ts';
import { MONITORING_CLOSE_MS } from '../runtime.ts';
import { runBackupCommand } from './backup-command.ts';

/** Process entry point for `backup <create|list|check|restore>`. The behaviour lives in backup-command.ts. */
// A backup that a timer of the operator starts fails where nobody looks, so it is reported like one of the service.
const reporting = loadErrorReporting(process.env);
const reporter = reporting && createErrorReporter(reporting, (failure) => { logger.warn('monitoring.delivery_failed', { service: 'sentry', ...failure }); });
const logger: Logger = createLogger('info', (line) => process.stderr.write(line), reporter && ((record) => { reporter.report(record); }));
installFatalHandlers(logger, reporter && (() => reporter.close(MONITORING_CLOSE_MS)));
const ending = new AbortController();
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => { ending.abort(); });
process.exitCode = await runBackupCommand(process.argv.slice(2), process.env, (line) => process.stdout.write(`${line}\n`), logger, ending.signal);
await reporter?.close(MONITORING_CLOSE_MS);
