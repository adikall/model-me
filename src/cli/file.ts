#!/usr/bin/env node
import { runFileCommand } from './file-command.ts';

/** Process entry point for `model-me-file`. The behaviour lives in file-command.ts. */
process.exitCode = await runFileCommand(process.argv.slice(2), {
  env: process.env,
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
});
