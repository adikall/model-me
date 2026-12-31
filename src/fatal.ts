import { diagnose } from './diagnostics.ts';
import type { Logger } from './logger.ts';

/**
 * Without these handlers Node prints the stack trace and message of an uncaught failure to
 * stderr, which is exactly the free text the logging rule forbids. The process still exits
 * with status 1: after an unanticipated failure its state is not trusted.
 *
 * `beforeExit`, given only when error reports are configured, may hold that exit for the
 * short time it takes to send the report. A second failure meanwhile exits at once.
 */
export function installFatalHandlers(logger: Logger, beforeExit?: () => Promise<void>): void {
  let ending = false;
  const fatal = (kind: 'uncaught_exception' | 'unhandled_rejection') => (error: unknown) => {
    logger.error('process.fatal', { kind, ...diagnose(error) }, error);
    if (!beforeExit || ending) process.exit(1);
    ending = true;
    void beforeExit().finally(() => process.exit(1));
  };
  process.on('uncaughtException', fatal('uncaught_exception'));
  process.on('unhandledRejection', fatal('unhandled_rejection'));
}
