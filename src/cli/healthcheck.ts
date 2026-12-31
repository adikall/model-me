import { runHealthcheck } from './healthcheck-command.ts';

/** Process entry point for the container health probe. The behaviour lives in healthcheck-command.ts. */
process.exitCode = await runHealthcheck(process.env);
