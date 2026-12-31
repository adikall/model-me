import { mkdir } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Router } from 'express';
import type { Request } from 'express';
import { countSignIn, createAccountRoutes } from './account/routes.ts';
import { giveFirstWorkspace } from './account/first-workspace.ts';
import { createClosings } from './account/close.ts';
import type { ClosingOptions } from './account/close.ts';
import { createClosingRoutes } from './account/closing-routes.ts';
import { createPlanEndings } from './account/plan-endings.ts';
import { createApprovalRoutes } from './account/approval-routes.ts';
import { createBoardRoutes } from './account/board-routes.ts';
import { createAgentSignInRoutes } from './account/agent-sign-in-routes.ts';
import { createPictureRoutes } from './account/picture-routes.ts';
import { createPasswordRoutes } from './account/password-routes.ts';
import { createSignInRoutes } from './account/sign-in-routes.ts';
import { createBackup } from './backup/create.ts';
import { finishedBackups, takenAtOf } from './backup/manifest.ts';
import { createRemovalOutbox, rememberLog } from './backup/outbox.ts';
import { createPlace } from './backup/place.ts';
import { createRemovalLog } from './backup/removal-log.ts';
import { startSchedule } from './backup/schedule.ts';
import { createVault } from './backup/vault.ts';
import { createAdmission, PERSON, personIn } from './auth/admission.ts';
import type { PersonRow } from './auth/admission.ts';
import { disconnectUninvited } from './auth/agents.ts';
import { createCredentialAuthenticator } from './auth/credentials.ts';
import { createOwnerSessions } from './auth/owner-session.ts';
import type { Config } from './config/index.ts';
import { buildContract } from './contract/build.ts';
import { loadMigrations } from './db/migrations.ts';
import { createPool } from './db/pool.ts';
import { asOwner } from './db/tx.ts';
import { diagnose } from './diagnostics.ts';
import { createApp } from './http/app.ts';
import { trackConnections } from './http/drain.ts';
import { createPageRoutes, loadPages } from './http/pages.ts';
import type { Pages } from './http/pages.ts';
import { createReadinessProbe, drainingReadiness } from './http/readiness.ts';
import { clientAddress } from './http/respond.ts';
import { loadSkill } from './http/skill.ts';
import { sweepRemovalRequests } from './library/removal.ts';
import { sweepUploads } from './library/uploads.ts';
import type { Logger } from './logger.ts';
import { asStart, createLooks, watchUse } from './looks.ts';
import type { ErrorReporter } from './monitoring/errors.ts';
import { createUsage, noUsage } from './monitoring/usage.ts';
import { createFileRoutes, sweepAbandonedUploads } from './media/routes.ts';
import { sweepOneTimeAddresses } from './media/one-time.ts';
import { createPictures, sweepPictures } from './media/pictures.ts';
import { createFileRemover } from './media/removal.ts';
import { createS3MediaStore } from './media/s3-store.ts';
import { createLocalMediaStore } from './media/store.ts';
import type { MediaStore } from './media/store.ts';
import { buildRegistry } from './ops/index.ts';
import { VERSION } from './version.ts';

export interface Runtime {
  /** The port actually bound (differs from the configured one when that is 0). */
  port: number;
  /** Stops accepting work, lets in-flight requests finish within the grace period, then releases everything. */
  stop: () => Promise<void>;
}

const isProtected = (origin: string): boolean => {
  const { protocol, hostname } = new URL(origin);
  return protocol === 'https:' || ['localhost', '127.0.0.1', '[::1]'].includes(hostname);
};

/** So often everything is looked for, also when nothing is waiting (looks.ts). */
const SWEEP_INTERVAL_MS = 60 * 60_000;
/** Somebody who closes their account is not kept waiting an hour because of one failure: while one is unfinished it is tried again after this long. */
const CLOSING_INTERVAL_MS = 5 * 60_000;
/** How often a removal that could not be written into the removal log is tried again. */
const DRAIN_INTERVAL_MS = 60_000;
/** A person waits while a removal is written down, so a silent storage is given up sooner than for a backup. */
const LOG_IDLE_TIMEOUT_MS = 10_000;
const BACKUP_STOP_MS = 2_000;
/** The longest that writing into the removal log may hold up the end of the process. */
const DRAIN_STOP_MS = 2_000;
/** The longest that reports still waiting to be sent may hold up the end of the process. */
export const MONITORING_CLOSE_MS = 2_000;
/** The same for a small picture that is just being made. One that is cut off is made again when it is asked for. */
const PICTURES_CLOSE_MS = 3_000;

/**
 * Wires the production process. There is no parameter for an authenticator: production
 * always authenticates agents by key and the owner by session, wired here in one place.
 *
 * The database is never migrated from here; an unmigrated or unreachable database makes
 * the service report not ready, and the operator runs the explicit migrate command.
 *
 * `reporter` is the optional error report the logger feeds; it is given only to be closed.
 * `load` reads the built pages; they are asked for only where this service shows them itself.
 * `now` is the clock of the limit on calls, for tests that do not wait a minute.
 * `beforeClosing` is what else comes before an account is erased (decision 0027). In Cloud the plan is ended first; in Community there is nothing.
 */
export async function startRuntime(config: Config, logger: Logger, reporter?: Pick<ErrorReporter, 'close'>, load: () => Promise<Pages | undefined> = loadPages, now?: () => number, beforeClosing: Pick<ClosingOptions, 'steps' | 'removalLog'> = {}): Promise<Runtime> {
  const skill = await loadSkill(logger);
  const { posthog } = config.monitoring;
  const usage = posthog ? createUsage(posthog, config.auth.secret, (failure) => { logger.warn('monitoring.delivery_failed', { service: 'posthog', ...failure }); }) : noUsage;
  let store: MediaStore;
  if (config.media.store.kind === 's3') {
    store = createS3MediaStore(config.media.store);
  } else {
    // Create only the leaf directory. The parent (a mounted volume, or .local/ from
    // `npm run local:init`) must already exist; if it does not, readiness reports it.
    await mkdir(config.media.root).catch((error: unknown) => {
      if ((error as { code?: unknown }).code !== 'EEXIST') logger.warn('media.root_unavailable', { ...diagnose(error) });
    });
    store = createLocalMediaStore(config.media.root);
  }

  const pool = createPool(config.database, logger);
  // Everything that is looked for in the database happens at the same moments, and seldom while nobody uses it.
  const looks = createLooks(Math.min(SWEEP_INTERVAL_MS, config.media.abandonAfterMs));
  const { lastAsked } = watchUse(pool, looks.used);
  /** Uploads this process is receiving right now. */
  const active = new Set<string>();
  let shuttingDown = false;
  // One readiness source for /readyz and service_status, so they agree while draining too.
  const readiness = drainingReadiness(
    createReadinessProbe({
      pool,
      migrations: await loadMigrations(),
      mediaRoot: config.media.root,
      media: (signal) => store.usable(signal),
      requireRestrictedRole: true,
      lastAsked,
      logger,
      timeoutMs: Math.min(config.database.statementTimeoutMs, 2_000),
    }),
    () => shuttingDown,
  );
  const { trustedProxyHops, browserProxyHops } = config.http;
  const { admitted, invited } = createAdmission(config.signIn);
  const pictures = createPictures({ pool, store, logger });
  const removeFiles = createFileRemover({ pool, store, logger });
  const { publicUrl, ownOrigins, browserOrigins, maxBodyBytes } = config.http;
  const files = { pool, store, logger, usage, active, admitted, pictures, removeFiles, browserOrigins, maxUploadBytes: config.media.maxUploadBytes, abandonAfterMs: config.media.abandonAfterMs, idleTimeoutMs: config.http.requestTimeoutMs };

  // The website's forwarding adds its own hops in front of the ones every request passes.
  const browserAddress = (request: Request): string => clientAddress(request, trustedProxyHops === 0 ? 0 : trustedProxyHops + browserProxyHops);
  /** Asked before a token is made. Row security shows a person their own agents only. */
  const workspaceOf = (agentId: string, userId: string): Promise<string | null> =>
    asOwner(pool, userId, async (tx) => {
      const found = (await tx.query<PersonRow & { workspace_id: string }>(
        `SELECT a.workspace_id, ${PERSON} FROM model_me.agents a, model_me_auth."user" u
          WHERE a.id = $1 AND a.program IS NOT NULL AND a.revoked_at IS NULL AND u."id" = model_me.current_owner()`,
        [agentId],
      )).rows[0];
      return found && admitted(personIn(found)) ? found.workspace_id : null;
    });
  // The sign-in library asks the database by itself while it is made, and nobody waits for that.
  const sessions = asStart(() => createOwnerSessions({
    pool,
    secret: config.auth.secret,
    publicUrl,
    browserOrigins,
    signInConfig: config.signIn,
    onSignIn: async (userId) => {
      // Without it the person is signed in all the same, and the start page offers to make one.
      const first = await giveFirstWorkspace(pool, userId).catch((error: unknown) => {
        logger.warn('account.first_workspace_failed', { ...diagnose(error) });
        return null;
      });
      if (first !== null) usage.record('workspace_created', { workspaceId: first }, {});
      void countSignIn(pool, usage, userId);
    },
    // Tokens travel in the open anywhere but over https or inside this computer, so there it is not offered.
    ...(isProtected(publicUrl) && isProtected(browserOrigins[0] ?? publicUrl) ? { agentSignIn: { resource: `${publicUrl}/mcp`, workspaceOf } } : {}),
  }));
  const { agents } = sessions;
  // Only where the operator set up a place for backups.
  const { backup } = config;
  const removalLog = backup && createRemovalLog(createVault(createPlace(backup.place.kind === 's3' ? { ...backup.place, idleTimeoutMs: LOG_IDLE_TIMEOUT_MS } : backup.place), backup.key), async () => {
    const row = (await pool.query<{ instance_id: string }>('SELECT instance_id FROM model_me.instance')).rows[0];
    if (!row) throw new Error('this installation has no id');
    return row.instance_id;
  }, {
    known: async () => (await pool.query('SELECT 1 FROM model_me.removal_log')).rowCount === 1,
    remember: () => rememberLog(pool),
  });
  // Also without one: a database that has begun a log goes on needing it, and says so.
  const removals = createRemovalOutbox({ pool, logger, log: removalLog, noted: () => { drain.soon(); } });
  let logBegun = false;
  let logTold = false;
  // One at a time: a place that is slow to answer is not asked by several at once.
  const drain = looks.add(removalLog ? DRAIN_INTERVAL_MS : SWEEP_INTERVAL_MS, async () => {
    // Only here is a log ever begun, and never for a removal that waits for its answer. A place that is away now may be there in a minute.
    if (removalLog && !logBegun) {
      await removalLog.begin().then(() => { logBegun = true; }, (error: unknown) => {
        // Told at the start, and not first to the person whose deletion then does not finish.
        if (!logTold) logger.error('removals.log_unusable', { ...diagnose(error) }, error);
        logTold = true;
      });
    }
    return (await removals.drain()) || (removalLog && !logBegun) ? 0 : null;
  });
  // Loaded here and nowhere else: a Community service never has it (decision 0028).
  const cloud = config.cloud && (await import('./billing/cloud.ts')).createCloud({ config: config.cloud, pool, logger, sessions, browserOrigins, publicUrl, maxBodyBytes, store, removals, looks });
  const registry = buildRegistry({ version: VERSION, edition: config.edition, readiness, pool, publicUrl, signIn: agents !== undefined, uploadsWaitMs: config.media.abandonAfterMs, siteUrl: browserOrigins[0] ?? publicUrl, newFilesRefused: cloud?.newFilesRefused, removals });
  const account = Router();
  const { signUp, askTerms, supportEmail, accountPage } = config.signIn;
  const closings = createClosings({
    pool,
    store,
    logger,
    // What is paid for ends first: once the account is erased nobody could find it any more.
    steps: [...(cloud ? [cloud.closing] : []), ...(beforeClosing.steps ?? [])],
    planOf: cloud?.planOf,
    removalLog: beforeClosing.removalLog ?? removalLog,
  });
  account.use(createAccountRoutes({ logger, usage, pool, sessions, publicUrl, browserOrigins, maxBodyBytes, signUp, askTerms, supportEmail, accountPage, planPage: cloud !== undefined }));
  if (config.signIn.password) account.use(createPasswordRoutes({ pool, sessions, browserOrigins, maxBodyBytes, addressOf: browserAddress, invited }));
  account.use(createSignInRoutes({ sessions, logger, invited, browserOrigins, maxBodyBytes, addressOf: browserAddress, accountPage }));
  account.use(createApprovalRoutes({ pool, sessions, browserOrigins, maxBodyBytes, removeFiles, removals }));
  account.use(createBoardRoutes({ pool, sessions, browserOrigins, maxBodyBytes, removeFiles, removals, afterPlan: cloud?.gone, askTerms: askTerms !== null }));
  account.use(createPictureRoutes({ pool, sessions, store, pictures, logger, admitted, publicUrl, ownOrigins, browserOrigins, maxBodyBytes, maxUploadBytes: config.media.maxUploadBytes, uploadsWaitMs: config.media.abandonAfterMs, storage: cloud?.storage }));
  // Off, nobody begins to close anything. What was begun before is finished all the same, below.
  if (accountPage) account.use(createClosingRoutes({ pool, sessions, closings, publicUrl, browserOrigins, maxBodyBytes }));
  if (agents) account.use(createAgentSignInRoutes({ pool, sessions, agents, logger, usage, browserOrigins, maxBodyBytes, addressOf: browserAddress }));
  if (cloud) account.use(cloud.routes);

  // The pages are here where the owner's browser is meant to come to this address.
  const ownPages = browserOrigins[0] === publicUrl;
  const pages = ownPages ? await load() : undefined;
  if (ownPages && !pages) logger.warn('pages.not_built');

  const { app, close: closeApp } = createApp({
    http: config.http,
    version: VERSION,
    registry,
    skill,
    authenticator: createCredentialAuthenticator({ pool, admitted, tokens: agents?.tokens, addressOf: (request) => clientAddress(request, trustedProxyHops) }),
    logger,
    readiness,
    contract: buildContract(registry),
    requestTimeoutMs: config.http.requestTimeoutMs,
    usage,
    callLimit: { agentCallsPerMinute: config.http.agentCallsPerMinute, ...(now ? { now } : {}) },
    account,
    files: (authenticate) => createFileRoutes({ ...files, storage: cloud?.storage }, authenticate),
    ...(pages ? { pages: createPageRoutes(pages) } : {}),
  });

  const server = http.createServer(app);
  const connections = trackConnections(server);
  // Node's own limit covers the whole request including its body, which would end a large
  // upload. The app applies the same limit itself to every route but the upload (http/app.ts).
  server.requestTimeout = 0;
  server.headersTimeout = Math.min(config.http.requestTimeoutMs, 15_000);
  server.keepAliveTimeout = 5_000;
  server.maxHeadersCount = 100;

  try {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(config.http.port, config.http.host, () => {
        server.off('error', reject);
        resolve();
      });
    });
  } catch (error) {
    await pool.end().catch(() => undefined);
    throw error;
  }
  const { port } = server.address() as AddressInfo;
  logger.info('server.listening', { host: config.http.host, port, edition: config.edition, version: VERSION, mediaStore: config.media.store.kind });

  looks.add(SWEEP_INTERVAL_MS, () => {
    void sweepAbandonedUploads({ pool, store, logger, active, olderThanMs: config.media.abandonAfterMs });
    void sweepPictures(pool, store).catch((error: unknown) => { logger.warn('pictures.sweep_failed', { ...diagnose(error) }); });
    void (async () => {
      await sweepOneTimeAddresses(pool);
      await sweepUploads(pool);
      await sweepRemovalRequests(pool);
      if (!agents) return;
      // A list that is not in use says nothing about anybody.
      const count = Object.keys(config.signIn.providers).length === 0 ? 0 : await disconnectUninvited(pool, invited);
      if (count > 0) logger.info('agents.uninvited_disconnected', { count });
      await agents.tidy();
    })().catch((error: unknown) => { logger.warn('agents.sweep_failed', { ...diagnose(error) }); });
    return Promise.resolve(null);
  });
  // Without the payment settings nothing can end a plan here. It is kept and said (decision 0031).
  if (!cloud) {
    const endings = createPlanEndings({ pool, logger });
    looks.add(SWEEP_INTERVAL_MS, async () => { await endings.look(); return null; });
  }
  looks.add(CLOSING_INTERVAL_MS, async () => ((await closings.sweep()) ? 0 : null));

  looks.start();
  let schedule: ReturnType<typeof startSchedule> | undefined;
  if (backup?.everyHours !== undefined && backup.reader) {
    const vault = createVault(createPlace(backup.place), backup.key);
    const connection = { connectionString: backup.reader.connectionString };
    schedule = startSchedule({
      everyMs: backup.everyHours * 60 * 60_000,
      logger,
      newest: async () => takenAtOf((await finishedBackups(vault)).at(-1) ?? ''),
      make: (signal) => createBackup({ vault, connection, connectionTimeoutMs: config.database.connectionTimeoutMs, store, keepDays: backup.keepDays, readAgain: true, signal }),
    });
  }

  let stopping: Promise<void> | undefined;
  const stop = (): Promise<void> => {
    stopping ??= (async () => {
      shuttingDown = true;
      looks.stop();
      const backupEnded = schedule?.stop(BACKUP_STOP_MS);
      logger.info('server.stopping', { graceMs: config.http.shutdownGraceMs });
      await connections.drain(config.http.shutdownGraceMs, () => { logger.warn('server.grace_period_elapsed'); });
      await Promise.all([closings.stop(), pictures.close(PICTURES_CLOSE_MS)]);
      await closeApp().catch((error: unknown) => { logger.warn('mcp.close_failed', { ...diagnose(error) }); });
      await backupEnded;
      // What is not written by then waits in the database for the next start.
      await Promise.race([drain.running, new Promise((resolve) => { setTimeout(resolve, DRAIN_STOP_MS).unref(); })]);
      await cloud?.stop();
      await pool.end().catch((error: unknown) => { logger.warn('db.pool_close_failed', { ...diagnose(error) }); });
      // Last, because the work that just ended may still have been reported or counted.
      await Promise.all([usage.close(MONITORING_CLOSE_MS), reporter?.close(MONITORING_CLOSE_MS)]);
      logger.info('server.stopped');
    })();
    return stopping;
  };
  return { port, stop };
}
