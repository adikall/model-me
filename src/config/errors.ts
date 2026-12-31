export type ConfigErrorCode = 'invalid_configuration';

/** Carries the names of offending settings and never their values. */
export class ConfigError extends Error {
  readonly code: ConfigErrorCode;
  readonly problems: string[];

  constructor(code: ConfigErrorCode, problems: string[]) {
    super(`Invalid or missing configuration: ${problems.join('; ')}`);
    this.name = 'ConfigError';
    this.code = code;
    this.problems = problems;
  }
}
