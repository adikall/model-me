import { ConfigError, loadConfig, loadErrorReporting } from './config/index.ts';
import { diagnose } from './diagnostics.ts';
import { installFatalHandlers } from './fatal.ts';
import { createLogger } from './logger.ts';
import type { ErrorRecord, Logger } from './logger.ts';
import { createErrorReporter } from './monitoring/errors.ts';
import { MONITORING_CLOSE_MS, startRuntime } from './runtime.ts';

/** Process entry point. */
// Error reports come first, so that a start that fails can be reported too.
const reporting = loadErrorReporting(process.env);
const reporter = reporting && createErrorReporter(reporting, (failure) => { logger.warn('monitoring.delivery_failed', { service: 'sentry', ...failure }); });
const onError = reporter && ((record: ErrorRecord): void => { reporter.report(record); });
let logger: Logger = createLogger('info', undefined, onError);
const bootLogger = logger;
installFatalHandlers(bootLogger, reporter && (() => reporter.close(MONITORING_CLOSE_MS)));

try {
  const config = loadConfig(process.env);
  logger = createLogger(config.logLevel, undefined, onError);
  const runtime = await startRuntime(config, logger, reporter);

  const shutdown = (signal: 'SIGTERM' | 'SIGINT'): void => {
    logger.info('server.signal', { signal });
    void runtime.stop().then(() => {
      process.exitCode = 0;
    });
  };
  process.once('SIGTERM', () => { shutdown('SIGTERM'); });
  process.once('SIGINT', () => { shutdown('SIGINT'); });
} catch (error) {
  if (error instanceof ConfigError) {
    // `problems` names each setting that is missing or malformed, never its value.
    bootLogger.error('server.config_invalid', { code: error.code, problems: error.problems, hint: 'Set or correct the settings named in problems, then start again. See README, Settings.' });
  } else {
    bootLogger.error('server.start_failed', { ...diagnose(error) }, error);
  }
  process.exitCode = 1;
  await reporter?.close(MONITORING_CLOSE_MS);
}
