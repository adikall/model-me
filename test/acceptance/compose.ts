import { execFile } from 'node:child_process';
import { runAcceptance } from './flow.ts';

/**
 * Runs the acceptance walk-through against a running installation and prints the transcript.
 *
 *   node test/acceptance/compose.ts <baseUrl> <setup command...>
 *   MODEL_ME_SESSION_COOKIE='<name>=<value>' node test/acceptance/compose.ts <baseUrl>
 *
 * The setup command is run as given (for Compose: `docker compose exec -T app node
 * dist/cli/setup-code.js`); its output is read for the code and is not printed.
 *
 * If the owner's account is there already, MODEL_ME_OWNER_EMAIL and MODEL_ME_OWNER_PASSWORD sign in.
 *
 * An installation that signs in only with Google or GitHub has no setup code. There, sign in with
 * a browser, copy the session cookie (its name ends in `session_token`) into the environment
 * variable, and give the website's address. It creates two workspaces in that account, is
 * never printed, and is signed out at the end.
 */
const [baseUrl, command, ...args] = process.argv.slice(2);
const sessionCookie = process.env.MODEL_ME_SESSION_COOKIE?.trim();
if (baseUrl === undefined || (command === undefined) === (sessionCookie === undefined || sessionCookie === '')) {
  process.stderr.write('usage: node test/acceptance/compose.ts <baseUrl> <setup command...>\n   or: MODEL_ME_SESSION_COOKIE=<name>=<value> node test/acceptance/compose.ts <baseUrl>\n');
  process.exit(2);
}

const { MODEL_ME_OWNER_EMAIL: email, MODEL_ME_OWNER_PASSWORD: password } = process.env;

await runAcceptance({
  ...(email && password ? { owner: { email, password } } : {}),
  baseUrl: baseUrl.replace(/\/$/, ''),
  ...(command === undefined
    ? { sessionCookie: sessionCookie ?? '' }
    : {
        setupCommand: () =>
          new Promise<string>((resolve, reject) => {
            execFile(command, args, (error, stdout) => {
              if (error) reject(new Error('the setup command failed'));
              else resolve(stdout);
            });
          }),
      }),
  log: (line) => process.stdout.write(`${line}\n`),
});
