import pg from 'pg';
import { END_SUBSCRIPTION } from '../account/closing.ts';
import { accountOf, BLOCK_REASONS, blockAccount, isBlockReason, listBlocks, unblockAccount } from '../auth/blocks.ts';
import type { BlockRecord } from '../auth/blocks.ts';
import { giveUpLog } from '../backup/outbox.ts';
import { listCountdowns } from '../billing/countdown.ts';
import { endingOfBlocked } from '../billing/standing.ts';
import { ConfigError, loadSetupConfig } from '../config/index.ts';
import { clientConfig } from '../db/pool.ts';
import { diagnose } from '../diagnostics.ts';
import type { Logger } from '../logger.ts';

const USAGE = [
  'Shut one account out, or let it in again:',
  '',
  '  account block <email address> <reason>',
  '  account unblock <email address>',
  '  account blocks',
  '',
  'Whose files are to be deleted because their trial or plan ended, when, and what each waits for. Deletes nothing:',
  '',
  '  account countdowns',
  '',
  'Workspaces and accounts that are being deleted, and what each still needs:',
  '',
  '  account closings',
  '  account close-without backups [confirm]   for an installation that gives up its backups',
  '  account close-without plans [confirm]     for one that has left the Cloud edition',
  '',
  'Without `confirm`, close-without only says what would be lost.',
  '',
  'Reasons for a block:',
  ...Object.entries(BLOCK_REASONS).map(([code, meaning]) => `  ${code.padEnd(16)}${meaning}`),
];

type EndPlanNow = (env: NodeJS.ProcessEnv, logger: Logger, userId: string) => Promise<void>;
/** Loaded for the Cloud edition alone, like everything that asks Stripe (decision 0028). */
const inThisProcess: EndPlanNow = async (...about) => { await (await import('../billing/end-now.ts')).endPlanNow(...about); };

/**
 * The operator's command. Whoever can run it inside the installation is the operator, as with the
 * setup command, and it connects as the service does:
 *
 *   docker compose exec app node dist/cli/account.js block somebody@example.com abuse
 *
 * What it prints is for that person. The logger never hears an address. Returns the exit code.
 */
export async function runAccountCommand(args: readonly string[], env: NodeJS.ProcessEnv, print: (line: string) => void, logger: Logger, endPlan: EndPlanNow = inThisProcess): Promise<number> {
  const [action, email = '', reason = ''] = args;
  const count = { block: 3, unblock: 2, blocks: 1, closings: 1, countdowns: 1, 'close-without': reason === '' ? 2 : 3 }[action ?? ''];
  const without = action === 'close-without' ? (['backups', 'plans'] as const).find((item) => item === email) : undefined;
  if (count !== args.length || (action === 'block' && !isBlockReason(reason)) || (action === 'close-without' && (without === undefined || (args.length === 3 && reason !== 'confirm')))) {
    USAGE.forEach(print);
    return 1;
  }
  let client: pg.Client | undefined;
  try {
    const { database } = loadSetupConfig(env);
    client = new pg.Client({ ...clientConfig(database.connection, database.connectionTimeoutMs), query_timeout: database.statementTimeoutMs });
    client.on('error', () => undefined);
    await client.connect();
    if (action === 'blocks') {
      const blocks = await listBlocks(client);
      if (blocks.length === 0) print('No account was ever blocked here.');
      for (const block of blocks) print(`${block.blockedAt.toISOString()}  ${block.liftedAt === null ? 'blocked' : `lifted ${block.liftedAt.toISOString()}`}  ${block.reason}  ${block.email}${planIn(block)}`);
      return 0;
    }
    if (action === 'countdowns') {
      (await listCountdowns(client, isCloud(env) && env.DELETE_AFTER_PLAN?.trim() === 'on')).forEach(print);
      return 0;
    }
    if (action === 'closings') {
      const waiting = await closingsIn(client);
      if (waiting.length === 0) print('Nothing is being deleted.');
      for (const one of waiting) print(`${one.begun_at.toISOString()}  ${one.whole ? 'account  ' : 'workspace'}  ${one.id}  needs: ${needsOf(one).join(', ') || 'nothing more'}`);
      return 0;
    }
    if (without !== undefined) return await closeWithout(client, without, reason === 'confirm', env, print);
    const outcome = action === 'block' && isBlockReason(reason) ? await blockAccount(client, email, reason) : await unblockAccount(client, email);
    print({
      blocked: 'Blocked. From now on nothing of this account gets in: no browser, no agent, no key. Nothing was deleted.',
      blocked_before: 'This account is blocked already. The first block and its reason stand.',
      unblocked: 'The block is lifted. The person signs in again. Their agents and keys work as before.',
      not_blocked: 'This account is not blocked.',
      no_account: 'There is no account with this address here.',
    }[outcome]);
    if (outcome === 'unblocked') {
      const plan = (await listBlocks(client)).find((block) => block.email.toLowerCase() === email.trim().toLowerCase())?.plan;
      if (plan) print(`A plan that was ended does not come back. The person can choose one again on their plan page, without another trial${plan.doneAt === null ? ', as soon as Stripe has confirmed the end of the old one' : ''}.`);
    }
    if (outcome === 'blocked' || outcome === 'blocked_before') {
      const userId = await accountOf(client, email);
      if (userId !== undefined) {
        if (isCloud(env)) await endPlan(env, logger, userId);
        (await endingOfBlocked(client, userId, isCloud(env))).forEach(print);
      }
    }
    return outcome === 'no_account' ? 1 : 0;
  } catch (error) {
    if (error instanceof ConfigError) logger.error('account.config_invalid', { code: error.code, problems: error.problems });
    else logger.error('account.failed', { ...diagnose(error) });
    return 1;
  } finally {
    await client?.end().catch(() => undefined);
  }
}

const isCloud = (env: NodeJS.ProcessEnv): boolean => env.MODEL_ME_EDITION?.trim() === 'cloud';
/** What the list of blocks says of a plan. Nothing where there never was one. */
const planIn = ({ plan }: BlockRecord): string => {
  if (plan === null) return '';
  return `  plan: ${plan.doneAt === null ? `NOT ended yet, asked for ${plan.askedAt.toISOString()}, tries: ${plan.attempts}` : `ended, confirmed by Stripe ${plan.doneAt.toISOString()}`}`;
};

interface Waiting { id: string; begun_at: Date; whole: boolean; needs_steps: string[]; needs_log: boolean; ready: boolean; customers: string[] }
const closingsIn = async (client: pg.Client): Promise<Waiting[]> =>
  (await client.query<Waiting>(
    `SELECT c.id, c.begun_at, c.workspace_id IS NULL AS whole, c.needs_steps, c.needs_log OR EXISTS (SELECT 1 FROM model_me.removal_log) AS needs_log, c.ready_at IS NOT NULL AS ready,
            ARRAY(SELECT unnest(b.customer_id || b.others) FROM model_me.billing_customers b WHERE b.user_id = c.user_id) AS customers
       FROM model_me.closings c ORDER BY c.begun_at, c.id`,
  )).rows;
/** In the words the service reports them with (`account.closing_needs`). */
const needsOf = (one: Waiting): string[] => [...(one.ready ? [] : one.needs_steps), ...(one.needs_log ? ['removal_log'] : [])];

/**
 * The deliberate way to let closings go on that need something this installation no longer has (decision 0027). It says what is
 * lost, and does nothing until it is told to. It refuses where the running service has what is given up here: then nothing
 * waits for good, and giving it up would only lose something.
 */
async function closeWithout(client: pg.Client, what: 'backups' | 'plans', confirmed: boolean, env: NodeJS.ProcessEnv, print: (line: string) => void): Promise<number> {
  const waiting = await closingsIn(client);
  const again = `Nothing was changed. To do it: account close-without ${what} confirm`;
  if (what === 'backups') {
    if ((env.BACKUP_STORE ?? '').trim() !== '') {
      print('Backups are set up here (BACKUP_STORE), so nothing was changed. If their place is away, bring it back: closings then go on by themselves.');
      print('To give the backups up, take the BACKUP_ settings away from the service first and start it again.');
      return 1;
    }
    const singles = (await client.query('SELECT 1 FROM model_me.removal_outbox WHERE logged_at IS NULL')).rowCount ?? 0;
    print(`Closings that need an entry in the removal log: ${waiting.filter((one) => one.needs_log).length}. Deletions of single files, characters, scenes or projects that wait for one: ${singles}.`);
    print('Without the log, nothing records any more what is deleted for good. Whoever restores a backup that was made before brings back these accounts, workspaces and files, and everything that is deleted from now on.');
    print('So delete the old backups, wherever they lie, and never restore one. No new entry and no check will warn you.');
    if (!confirmed) {
      print(again);
      return 0;
    }
    await giveUpLog(client);
    print('Done. This installation has no removal log any more. What was waiting goes on within five minutes. For backups later, begin with an empty place.');
    return 0;
  }
  if (isCloud(env)) {
    print('This is the Cloud edition, which ends plans by itself, so nothing was changed. If Stripe is away, closings go on once it answers.');
    return 1;
  }
  const held = waiting.filter((one) => needsOf(one).includes(END_SUBSCRIPTION));
  print(`Closed accounts whose plan has to be ended at Stripe first: ${held.length}.`);
  if (held.length === 0) return 0;
  for (const one of held) print(`  ${one.id}  ${one.customers.length > 0 ? one.customers.join(', ') : 'no customer is known here; look in the Stripe dashboard by address'}`);
  print('Without this step nobody ends their plans: a subscription that runs goes on being charged, and a payment page that is still open can still be paid. Once the account is erased, nothing here knows whose it was.');
  print('So first end the subscriptions of these customers in the Stripe dashboard, let their open payment pages run out or close them, and keep this list.');
  if (!confirmed) {
    print(again);
    return 0;
  }
  // Exactly those that were named above. One that is pressed later waits again and is named again.
  await client.query('UPDATE model_me.closings SET needs_steps = array_remove(needs_steps, $2) WHERE id = ANY ($1)', [held.map((one) => one.id), END_SUBSCRIPTION]);
  print('Done. These accounts are erased within five minutes, unless they need something else as well.');
  return 0;
}
