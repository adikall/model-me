import { provisionBackupRole } from '../backup/reader-role.ts';
import { ConfigError, loadDatabaseConfig } from '../config/index.ts';
import { provisionAppRole } from '../db/app-role.ts';
import * as migrations from '../db/migrations.ts';
import { diagnose } from '../diagnostics.ts';
import { MigrationError } from '../db/migrations.ts';
import type { Logger } from '../logger.ts';

export interface MigrateCommandDependencies {
  logger: Logger;
  loadMigrations?: () => Promise<migrations.MigrationSet>;
  migrate?: typeof migrations.migrate;
  getSchemaStatus?: typeof migrations.getSchemaStatus;
  provisionAppRole?: typeof provisionAppRole;
  provisionBackupRole?: typeof provisionBackupRole;
}

const MIGRATION_NAME = /^(?:V\d{4}|R)__[a-z0-9]+(?:_[a-z0-9]+)*$/;

/**
 * What is logged about a failure: its fixed classification, the migration's name when it
 * is a well-formed one (a name read from disk or from the ledger that is not, is withheld),
 * and what `diagnose` keeps of the underlying error: a SQLSTATE such as 42P01 from a
 * genuine server error, or an allowlisted reason such as ECONNREFUSED or query_timeout.
 * The message, detail, hint, query and position of the error stay out of the log.
 */
function describeFailure(error: MigrationError): Record<string, string | undefined> {
  return {
    code: error.code,
    migration: error.migration !== undefined && MIGRATION_NAME.test(error.migration) ? error.migration : undefined,
    ...(error.cause === undefined ? {} : diagnose(error.cause)),
  };
}

/**
 * The explicit migration command.
 *
 *   migrate up       apply pending migrations and let the application role log in; exit 0 when the schema is current
 *   migrate status   report the schema status; exit 0 only when it is current
 *
 * Returns the process exit code: 0 success, 1 failure, 2 usage.
 *
 * Failures are logged as a fixed classification (`code`), the migration name and an
 * allowlisted reason or SQLSTATE. No driver text, path or thrown message is logged.
 * A failure of the last steps, the passwords of the roles, has its own code: app_role_failed or backup_role_failed.
 * Both commands obey the configured connect and statement timeouts.
 */
export async function runMigrateCommand(command: string | undefined, env: NodeJS.ProcessEnv, deps: MigrateCommandDependencies): Promise<number> {
  const { logger } = deps;
  const loadMigrations = deps.loadMigrations ?? (() => migrations.loadMigrations());
  const migrate = deps.migrate ?? migrations.migrate;
  const getSchemaStatus = deps.getSchemaStatus ?? migrations.getSchemaStatus;

  if (command !== 'up' && command !== 'status') {
    logger.error('migrate.usage', { usage: 'migrate <up|status>' });
    return 2;
  }
  try {
    const database = loadDatabaseConfig(env);
    const set = await loadMigrations();
    const limits = {
      connectionTimeoutMs: database.connectionTimeoutMs,
      statementTimeoutMs: database.statementTimeoutMs,
      onCleanupIncomplete: (step: migrations.CleanupStep) => { logger.warn('migrate.cleanup_incomplete', { step }); },
    };
    if (command === 'status') {
      const schema = await getSchemaStatus(database.connection, set, limits).catch((error: unknown) => {
        throw error instanceof MigrationError ? error : new MigrationError('database_unavailable', undefined, { cause: error });
      });
      logger.info('migrate.status', { schema });
      return schema === 'current' ? 0 : 1;
    }
    const result = await migrate(database.connection, set, {
      ...limits,
      migrationStatementTimeoutMs: database.migrationStatementTimeoutMs,
      onApplied: (migration, executionMs) => { logger.info('migrate.applied', { migration: migration.name, executionMs }); },
    });
    // The running service connects as the application role. When its password is configured
    // here too, this step lets it log in; otherwise the operator sets the password themselves.
    if (database.appRolePassword === undefined) {
      logger.warn('migrate.app_role_password_not_configured');
    } else {
      await (deps.provisionAppRole ?? provisionAppRole)(database.connection, database.appRolePassword, limits);
      logger.info('migrate.app_role_ready');
    }
    // Every time, because a migration may have made a table that a backup has to hold too.
    if (database.backupRolePassword !== undefined) {
      await (deps.provisionBackupRole ?? provisionBackupRole)(database.connection, database.backupRolePassword, limits);
      logger.info('migrate.backup_role_ready');
    }
    logger.info('migrate.complete', { applied: result.applied, schema: 'current' });
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error('migrate.config_invalid', { code: error.code, problems: error.problems });
    } else if (error instanceof MigrationError) {
      logger.error('migrate.failed', describeFailure(error));
    } else {
      // Deliberately nothing from the thrown value: its name, message and properties are arbitrary.
      logger.error('migrate.failed', { code: 'unexpected' });
    }
    return 1;
  }
}
