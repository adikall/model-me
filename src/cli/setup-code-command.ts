import pg from 'pg';
import { ownerWithPassword } from '../auth/owner-account.ts';
import { issueSetupCode, SETUP_CODE_TTL_MINUTES } from '../auth/setup-codes.ts';
import { ConfigError, loadSetupConfig } from '../config/index.ts';
import { clientConfig } from '../db/pool.ts';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';

/**
 * The owner's command. It prints a link that is good once, for fifteen minutes, and withdraws
 * any earlier one: to make the owner's account, or, once there is one, to set a new password.
 *
 * It is how the owner proves control of the installation: whoever can run a command inside it
 * is the operator. It runs as a one-off command in the running container:
 *
 *   docker compose exec app node dist/cli/setup-code.js
 *
 * The code is after the number sign, which a browser never sends to a server, so it is in no log.
 * It goes to this command's own output, for the person who ran it, and never to the logger.
 * Returns the process exit code.
 */
export async function runSetupCodeCommand(env: NodeJS.ProcessEnv, print: (line: string) => void, logger: Logger): Promise<number> {
  let client: pg.Client | undefined;
  try {
    const { database, site, password } = loadSetupConfig(env);
    if (!password) {
      print(`This installation signs in with Google or GitHub: open ${site}/login`);
      print('For an email address and a password besides, set PASSWORD_SIGN_IN to on and start it again.');
      return 1;
    }
    client = new pg.Client({ ...clientConfig(database.connection, database.connectionTimeoutMs), query_timeout: database.statementTimeoutMs });
    client.on('error', () => undefined);
    await client.connect();
    const owner = await ownerWithPassword(client);
    const code = await issueSetupCode(client);
    print(owner === undefined ? 'Open this link to make your account:' : `Open this link to set a new password for ${owner}:`);
    print('');
    print(`  ${site}/login#code=${code}`);
    print('');
    print(`Setup code: ${code}`);
    print(`Good for ${SETUP_CODE_TTL_MINUTES} minutes and once. Running this command again replaces it.`);
    return 0;
  } catch (error) {
    if (error instanceof ConfigError) logger.error('setup_code.config_invalid', { code: error.code, problems: error.problems });
    else logger.error('setup_code.failed', { ...diagnose(error) });
    return 1;
  } finally {
    await client?.end().catch(() => undefined);
  }
}
