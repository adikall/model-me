import type { DatabaseConnection } from '../config/index.ts';
import { provisionRole } from '../db/app-role.ts';
import type { ConnectionLimits } from '../db/migrations.ts';
import { NOT_COPIED } from './database.ts';
import { BACKUP_ROLE } from './settings.ts';

/**
 * Lets the role that reads for the backups log in, and see every row. Run by `migrate up`, as the database
 * owner, after every migration, and only where BACKUP_DATABASE_URL is set.
 *
 * The role can read what a backup holds and nothing else, so no session or key either: it owns nothing, writes nothing and does not bypass row security,
 * which some hosts do not let anybody grant. Each table with row security has a policy of its own for it
 * instead. They are made here and not in a migration, so that a table made later is never forgotten, and an
 * installation without backups has neither the role nor the policies.
 */
export async function provisionBackupRole(connection: DatabaseConnection, password: string, limits: ConnectionLimits = {}): Promise<void> {
  await provisionRole(BACKUP_ROLE, connection, password, limits, async (client) => {
    await client.query(`DO $$
      DECLARE
        t regclass;
      BEGIN
        IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = '${BACKUP_ROLE}') THEN
          CREATE ROLE ${BACKUP_ROLE} NOLOGIN NOINHERIT;
        END IF;
        GRANT USAGE ON SCHEMA model_me, model_me_auth, model_me_meta TO ${BACKUP_ROLE};
        GRANT SELECT ON ALL TABLES IN SCHEMA model_me, model_me_auth, model_me_meta TO ${BACKUP_ROLE};
        FOR t IN
          SELECT c.oid FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname || '.' || c.relname IN (${NOT_COPIED.map((table) => `'${table}'`).join(', ')})
        LOOP
          EXECUTE format('REVOKE ALL ON %s FROM ${BACKUP_ROLE}', t);
        END LOOP;
        FOR t IN
          SELECT c.oid FROM pg_catalog.pg_class c
           WHERE c.relnamespace IN ('model_me'::regnamespace, 'model_me_auth'::regnamespace) AND c.relrowsecurity
             AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_policy p WHERE p.polrelid = c.oid AND p.polname = 'read_for_backup')
        LOOP
          EXECUTE format('CREATE POLICY read_for_backup ON %s FOR SELECT TO ${BACKUP_ROLE} USING (true)', t);
        END LOOP;
      END
    $$`);
  });
}
